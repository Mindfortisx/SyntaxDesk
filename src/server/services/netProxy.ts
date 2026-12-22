import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { TtsProxyInfo } from '../../shared/types.js';

/** 内部解析后的代理配置（仅服务层使用，严禁直接序列化回传前端）。 */
export interface ResolvedProxyConfig {
  protocol: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
  source: Exclude<TtsProxyInfo['source'], 'none'>;
  rawMaskedUrl: string;
}

const SCUTIL_CACHE_TTL_MS = 30_000;
const PROXY_HANDSHAKE_TIMEOUT_MS = 8_000;

let cachedScutil: { expiresAt: number; config: ResolvedProxyConfig | null } | null = null;

/** 清理 scutil 内存探测缓存（供测试或网络环境切换后强制刷新）。 */
export function resetSystemProxyCache(): void {
  cachedScutil = null;
}

/** 格式化主机地址（为 IPv6 字面量补方括号）。 */
function formatEndpointHost(host: string): string {
  const cleaned = host.trim().replace(/^\[|\]$/g, '');
  return cleaned.includes(':') ? `[${cleaned}]` : cleaned;
}

/** 将代理 URL 字符串解析为结构化代理配置，仅允许 http/https/socks/socks5/socks5h。 */
export function parseProxyUrl(
  rawUrl: string,
  source: Exclude<TtsProxyInfo['source'], 'none'>
): ResolvedProxyConfig | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // 兼容未写协议头的 host:port 形式（如 HTTP_PROXY=127.0.0.1:7890）
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.toLowerCase();
  let protocol: ResolvedProxyConfig['protocol'];
  let defaultPort: number;
  if (scheme === 'http:') {
    protocol = 'http';
    defaultPort = 80;
  } else if (scheme === 'https:') {
    protocol = 'https';
    defaultPort = 443;
  } else if (scheme === 'socks5:' || scheme === 'socks5h:' || scheme === 'socks:') {
    protocol = 'socks5';
    defaultPort = 1080;
  } else {
    return null;
  }

  const host = parsed.hostname.trim().replace(/^\[|\]$/g, '');
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const rawMaskedUrl = `${protocol}://${formatEndpointHost(host)}:${port}`;

  return {
    protocol,
    host,
    port,
    username,
    password,
    source,
    rawMaskedUrl,
  };
}

/** 将 Electron PAC 风格字符串（如 "PROXY 127.0.0.1:1082; DIRECT"）解析为代理配置。 */
export function parsePacProxyDirective(
  pacValue: string,
  source: Exclude<TtsProxyInfo['source'], 'none'> = 'electron'
): ResolvedProxyConfig | null {
  if (!pacValue.trim()) return null;
  for (const part of pacValue.split(';')) {
    const entry = part.trim();
    if (!entry || /^DIRECT$/i.test(entry)) continue;
    const directUrl = parseProxyUrl(entry, source);
    if (directUrl && !entry.includes(' ')) {
      return directUrl;
    }
    const match = entry.match(/^(PROXY|HTTPS|SOCKS5|SOCKS)\s+([^\s;]+)$/i);
    if (!match) continue;
    const directive = match[1].toUpperCase();
    const endpoint = match[2].trim();
    const scheme =
      directive === 'SOCKS5' || directive === 'SOCKS'
        ? 'socks5'
        : directive === 'HTTPS'
          ? 'https'
          : 'http';
    const parsed = parseProxyUrl(`${scheme}://${endpoint}`, source);
    if (parsed) return parsed;
  }
  return null;
}

/** 解析 macOS `scutil --proxy` 命令输出文本，优先提取 HTTPS/HTTP 代理，其次 SOCKS 代理。 */
export function parseScutilProxyOutput(stdout: string): ResolvedProxyConfig | null {
  if (!stdout.trim()) return null;
  const kv = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (match) {
      kv.set(match[1], match[2]);
    }
  }

  /** 根据 scutil 开关、主机与端口前缀提取单个启用的代理配置。 */
  const pick = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    protocol: ResolvedProxyConfig['protocol']
  ): ResolvedProxyConfig | null => {
    if (kv.get(enableKey) !== '1') return null;
    const host = (kv.get(hostKey) ?? '').trim();
    const port = Number(kv.get(portKey) ?? '');
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const cleanHost = host.replace(/^\[|\]$/g, '');
    return {
      protocol,
      host: cleanHost,
      port,
      source: 'macos_scutil',
      rawMaskedUrl: `${protocol}://${formatEndpointHost(cleanHost)}:${port}`,
    };
  };

  return (
    pick('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http') ||
    pick('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http') ||
    pick('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5')
  );
}

/** 判断目标 URL 主机是否命中本机回环地址或 NO_PROXY / no_proxy 绕过规则。 */
export function shouldBypassProxy(targetUrl: string, noProxyRaw?: string): boolean {
  let host: string;
  let port: string;
  try {
    const parsed = new URL(targetUrl);
    host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    port = parsed.port || (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? '443' : '80');
  } catch {
    return false;
  }

  // 本机回环地址默认直接绕过系统代理，避免本地 TTS / Ollama 流量误打到外部代理
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
    return true;
  }

  const raw = (
    noProxyRaw ??
    process.env.NO_PROXY ??
    process.env.no_proxy ??
    ''
  ).trim();
  if (!raw) return false;

  for (const tokenRaw of raw.split(',')) {
    const token = tokenRaw.trim().toLowerCase();
    if (!token) continue;
    if (token === '*') return true;

    let patternHost = token;
    let patternPort: string | null = null;
    const colonIdx = token.lastIndexOf(':');
    if (colonIdx > 0 && !token.includes(']')) {
      const maybePort = token.slice(colonIdx + 1);
      if (/^\d+$/.test(maybePort)) {
        patternHost = token.slice(0, colonIdx);
        patternPort = maybePort;
      }
    }
    if (patternPort && patternPort !== port) continue;

    const cleanPattern = patternHost.replace(/^\*\./, '.').replace(/^\[|\]$/g, '');
    if (cleanPattern.startsWith('.')) {
      const suffix = cleanPattern.slice(1);
      if (host === suffix || host.endsWith(cleanPattern)) return true;
    } else if (host === cleanPattern || host.endsWith(`.${cleanPattern}`)) {
      return true;
    }
  }

  return false;
}

/** 通过 macOS `scutil --proxy` 读取系统代理配置并做 30s TTL 缓存。 */
function detectMacScutilProxy(): ResolvedProxyConfig | null {
  if (process.platform !== 'darwin') return null;
  const now = Date.now();
  if (cachedScutil && cachedScutil.expiresAt > now) {
    return cachedScutil.config;
  }
  let config: ResolvedProxyConfig | null = null;
  try {
    const stdout = execFileSync('scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    config = parseScutilProxyOutput(stdout);
  } catch {
    config = null;
  }
  cachedScutil = {
    expiresAt: now + SCUTIL_CACHE_TTL_MS,
    config,
  };
  return config;
}

/** 按优先级探测生效代理：① 显式环境变量 → ② Electron 注入 → ③ macOS scutil。 */
export function resolveEffectiveProxy(
  targetUrl = 'https://speech.platform.bing.com',
  env: NodeJS.ProcessEnv = process.env
): ResolvedProxyConfig | null {
  const noProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  if (shouldBypassProxy(targetUrl, noProxy)) {
    return null;
  }

  const envCandidates = [
    env.SYNTAXDESK_PROXY,
    env.HTTPS_PROXY,
    env.https_proxy,
    env.HTTP_PROXY,
    env.http_proxy,
    env.ALL_PROXY,
    env.all_proxy,
  ];
  for (const raw of envCandidates) {
    if (!raw?.trim()) continue;
    const parsed = parseProxyUrl(raw, 'env');
    if (parsed) return parsed;
  }

  if (env.SYNTAXDESK_SYSTEM_PROXY?.trim()) {
    const parsed =
      parseProxyUrl(env.SYNTAXDESK_SYSTEM_PROXY, 'electron') ||
      parsePacProxyDirective(env.SYNTAXDESK_SYSTEM_PROXY, 'electron');
    if (parsed) return parsed;
  }

  // 当调用方传入的是完整自定义 env（如单测）且未携带 darwin 上下文时，仅在默认进程环境中兜底查 scutil
  if (env === process.env) {
    return detectMacScutilProxy();
  }
  return null;
}

/** 将内部代理配置脱敏为可供前端诊断接口返回的安全摘要。 */
export function toSafeProxyInfo(config: ResolvedProxyConfig | null): TtsProxyInfo {
  if (!config) {
    return {
      enabled: false,
      source: 'none',
      protocol: null,
      endpoint: null,
      maskedUrl: null,
    };
  }
  return {
    enabled: true,
    source: config.source,
    protocol: config.protocol,
    endpoint: `${formatEndpointHost(config.host)}:${config.port}`,
    maskedUrl: config.rawMaskedUrl,
  };
}

/** 返回面向目标域名的脱敏代理探测状态（用于 /api/tts/voices 与 /api/tts/diagnose）。 */
export function detectSystemProxyInfo(
  targetUrl = 'https://speech.platform.bing.com'
): TtsProxyInfo {
  return toSafeProxyInfo(resolveEffectiveProxy(targetUrl));
}

/** 对目标主机执行 HTTP CONNECT 隧道升级并包裹 TLS，供 https.request / ws 复用，返回可立即中止握手的清理函数。 */
function establishHttpConnectTlsSocket(
  proxy: ResolvedProxyConfig,
  targetHost: string,
  targetPort: number,
  servername: string,
  timeoutMs: number,
  rejectUnauthorized: boolean,
  callback: (err: Error | null, socket?: net.Socket) => void
): () => void {
  let finished = false;
  let rawSocket: net.Socket | null = null;
  let tlsSocket: tls.TLSSocket | null = null;

  /** 确保连接回调函数只被触发一次，并在失败时彻底销毁底层与 TLS 套接字。 */
  const done = (err: Error | null, socket?: net.Socket) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (err) {
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        rawSocket?.destroy();
      } catch {
        // ignore
      }
    }
    callback(err, socket);
  };

  const formattedTarget = `${formatEndpointHost(targetHost)}:${targetPort}`;
  const headers: Record<string, string> = {
    Host: formattedTarget,
    'Proxy-Connection': 'keep-alive',
  };
  if (proxy.username !== undefined) {
    const cred = `${proxy.username}:${proxy.password ?? ''}`;
    headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`;
  }

  const requester = proxy.protocol === 'https' ? https.request : http.request;
  const req = requester({
    host: proxy.host,
    port: proxy.port,
    method: 'CONNECT',
    path: formattedTarget,
    headers,
    agent: false,
  });

  /** 主动中止仍在进行的 CONNECT 或 TLS 握手并释放全部底层套接字。 */
  const abortHandshake = (reason?: string) => {
    if (finished) return;
    const abortErr = new Error(reason ?? `代理 CONNECT/TLS 握手已取消（${proxy.rawMaskedUrl}）`);
    try {
      req.destroy();
    } catch {
      // ignore
    }
    done(abortErr);
  };

  // 全程覆盖 CONNECT + TLS 握手，防止代理返回 200 后远端 TLS 挂起导致 Promise 永久卡死
  const timer = setTimeout(() => {
    abortHandshake(`代理 CONNECT/TLS 握手超时（${proxy.rawMaskedUrl}）`);
  }, timeoutMs);

  req.once('error', (err) => {
    done(new Error(`代理连接失败（${proxy.rawMaskedUrl}）：${err.message}`));
  });

  req.once('close', () => {
    if (!finished && !rawSocket) {
      done(new Error(`代理 CONNECT 在握手完成前关闭（${proxy.rawMaskedUrl}）`));
    }
  });

  req.once('connect', (res, socket, head) => {
    if (finished) {
      socket.destroy();
      return;
    }
    if (res.statusCode !== 200) {
      socket.destroy();
      done(new Error(`代理 CONNECT 被拒绝（HTTP ${res.statusCode ?? 0}）`));
      return;
    }
    rawSocket = socket;
    if (head && head.length > 0) {
      socket.unshift(head);
    }

    const tlsOptions: tls.ConnectionOptions = {
      socket,
      rejectUnauthorized,
    };
    if (servername && !net.isIP(servername)) {
      tlsOptions.servername = servername;
    }
    const upgraded = tls.connect(tlsOptions);
    tlsSocket = upgraded;
    upgraded.once('error', (err) => {
      done(err);
    });
    upgraded.once('close', () => {
      if (!finished) {
        done(new Error(`代理 TLS 握手被提前关闭（${proxy.rawMaskedUrl}）`));
      }
    });
    upgraded.once('secureConnect', () => {
      done(null, upgraded);
    });
  });

  req.end();
  return () => abortHandshake();
}

/** 轻量 RFC 1928 SOCKS5 CONNECT 握手（支持无认证/账号密码与域名/IPv4/IPv6），返回可立即中止握手的清理函数。 */
function establishSocks5TlsSocket(
  proxy: ResolvedProxyConfig,
  targetHost: string,
  targetPort: number,
  servername: string,
  timeoutMs: number,
  rejectUnauthorized: boolean,
  callback: (err: Error | null, socket?: net.Socket) => void
): () => void {
  let finished = false;
  let stage: 'greeting' | 'auth' | 'connect' | 'tls' = 'greeting';
  let buffer = Buffer.alloc(0);
  let tlsSocket: tls.TLSSocket | null = null;

  const socket = net.connect({ host: proxy.host, port: proxy.port });

  /** 清理 SOCKS5 与 TLS 握手阶段监听并确保回调只触发一次。 */
  const fail = (err: Error) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    socket.removeAllListeners('data');
    try {
      tlsSocket?.destroy();
    } catch {
      // ignore
    }
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    callback(err);
  };

  /** 将已完成 SOCKS5 握手的 TCP 连接升级为 TLS socket，并保持总超时保护至 TLS 完成。 */
  const upgradeToTls = () => {
    if (finished) return;
    stage = 'tls';
    socket.removeListener('data', onData);
    socket.removeListener('error', onSocketError);

    const tlsOptions: tls.ConnectionOptions = {
      socket,
      rejectUnauthorized,
    };
    if (servername && !net.isIP(servername)) {
      tlsOptions.servername = servername;
    }
    const upgraded = tls.connect(tlsOptions);
    tlsSocket = upgraded;
    upgraded.once('error', (err) => {
      fail(err);
    });
    upgraded.once('close', () => {
      if (!finished) {
        fail(new Error(`SOCKS5 代理 TLS 握手被提前关闭（${proxy.rawMaskedUrl}）`));
      }
    });
    upgraded.once('secureConnect', () => {
      if (finished) {
        upgraded.destroy();
        return;
      }
      finished = true;
      clearTimeout(timer);
      callback(null, upgraded);
    });
  };

  const timer = setTimeout(() => {
    fail(new Error(`SOCKS5 代理握手超时（${proxy.rawMaskedUrl}）`));
  }, timeoutMs);

  /** 处理 SOCKS5 TCP 层网络错误。 */
  const onSocketError = (err: Error) => {
    fail(new Error(`SOCKS5 代理连接失败（${proxy.rawMaskedUrl}）：${err.message}`));
  };

  /** 构造并发送 RFC 1928 CONNECT 目标地址帧。 */
  const sendConnectFrame = () => {
    stage = 'connect';
    const ipType = net.isIP(targetHost);
    let addrPart: Buffer;
    if (ipType === 4) {
      addrPart = Buffer.from([0x01, ...targetHost.split('.').map((n) => Number(n))]);
    } else if (ipType === 6) {
      const expanded = expandIpv6Bytes(targetHost);
      addrPart = Buffer.concat([Buffer.from([0x04]), expanded]);
    } else {
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length > 255) {
        fail(new Error('目标域名长度超过 SOCKS5 协议上限'));
        return;
      }
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
  };

  /** 逐阶段消费代理返回的 SOCKS5 握手字节流。 */
  const onData = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);

    if (stage === 'greeting') {
      if (buffer.length < 2) return;
      const ver = buffer[0];
      const method = buffer[1];
      buffer = buffer.subarray(2);
      if (ver !== 0x05) {
        fail(new Error(`SOCKS5 代理版本不匹配：${ver}`));
        return;
      }
      if (method === 0x00) {
        sendConnectFrame();
        return;
      }
      if (method === 0x02 && proxy.username !== undefined) {
        stage = 'auth';
        const userBuf = Buffer.from(proxy.username, 'utf8');
        const passBuf = Buffer.from(proxy.password ?? '', 'utf8');
        socket.write(
          Buffer.concat([
            Buffer.from([0x01, userBuf.length]),
            userBuf,
            Buffer.from([passBuf.length]),
            passBuf,
          ])
        );
        return;
      }
      fail(new Error(`SOCKS5 代理要求不支持的认证方式：${method}`));
      return;
    }

    if (stage === 'auth') {
      if (buffer.length < 2) return;
      const status = buffer[1];
      buffer = buffer.subarray(2);
      if (status !== 0x00) {
        fail(new Error('SOCKS5 代理认证失败'));
        return;
      }
      sendConnectFrame();
      return;
    }

    if (stage === 'connect') {
      if (buffer.length < 4) return;
      const ver = buffer[0];
      const rep = buffer[1];
      const atyp = buffer[3];
      if (ver !== 0x05) {
        fail(new Error(`SOCKS5 CONNECT 响应版本无效：${ver}`));
        return;
      }
      if (rep !== 0x00) {
        fail(new Error(`SOCKS5 CONNECT 被拒绝（错误码 ${rep}）`));
        return;
      }

      let totalLen = 0;
      if (atyp === 0x01) {
        totalLen = 4 + 4 + 2;
      } else if (atyp === 0x04) {
        totalLen = 4 + 16 + 2;
      } else if (atyp === 0x03) {
        if (buffer.length < 5) return;
        totalLen = 4 + 1 + buffer[4] + 2;
      } else {
        fail(new Error(`SOCKS5 CONNECT 返回未知地址类型：${atyp}`));
        return;
      }

      if (buffer.length < totalLen) return;
      const trailing = buffer.subarray(totalLen);
      buffer = Buffer.alloc(0);
      if (trailing.length > 0) {
        socket.unshift(trailing);
      }
      upgradeToTls();
    }
  };

  socket.once('error', onSocketError);
  socket.once('close', () => {
    if (!finished) {
      fail(new Error(`SOCKS5 代理在握手完成前断开（${proxy.rawMaskedUrl}）`));
    }
  });
  socket.on('data', onData);

  socket.once('connect', () => {
    const methods = proxy.username !== undefined ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00];
    socket.write(Buffer.from(methods));
  });

  return () => {
    fail(new Error(`SOCKS5 代理握手已取消（${proxy.rawMaskedUrl}）`));
  };
}

/** 将简写或完整 IPv6 字符串展开为 16 字节二进制缓冲。 */
function expandIpv6Bytes(raw: string): Buffer {
  const clean = raw.replace(/^\[|\]$/g, '');
  const parts = clean.split('::');
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  const full = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    buf.writeUInt16BE(parseInt(full[i] || '0', 16), i * 2);
  }
  return buf;
}

/** 零依赖 HTTP/HTTPS CONNECT 代理 Agent，可将 ws 与 https 请求透传至本机 HTTP 代理。 */
export class HttpConnectHttpsAgent extends https.Agent {
  private readonly proxy: ResolvedProxyConfig;
  private readonly handshakeTimeoutMs: number;
  private readonly inFlightAborts = new Set<() => void>();
  private destroyed = false;

  constructor(proxy: ResolvedProxyConfig, options?: https.AgentOptions & { timeoutMs?: number }) {
    super({ keepAlive: false, ...options });
    this.proxy = proxy;
    this.handshakeTimeoutMs = options?.timeoutMs ?? PROXY_HANDSHAKE_TIMEOUT_MS;
  }

  /** 销毁 Agent 并立即中止全部仍在进行的 CONNECT/TLS 握手，防止慢路竞速泄漏套接字。 */
  override destroy(): void {
    this.destroyed = true;
    const aborts = Array.from(this.inFlightAborts);
    this.inFlightAborts.clear();
    for (const abortFn of aborts) {
      try {
        abortFn();
      } catch {
        // ignore abort errors
      }
    }
    super.destroy();
  }

  /** 重写连接创建逻辑，先建立 CONNECT 隧道再叠加 TLS。 */
  createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void
  ): Duplex | null | undefined {
    const cb = callback ?? (() => {});
    if (this.destroyed) {
      queueMicrotask(() => {
        cb(new Error(`代理 Agent 已销毁（${this.proxy.rawMaskedUrl}）`), undefined as unknown as Duplex);
      });
      return undefined;
    }

    const targetHost = String(options.hostname || options.host || '').replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port) || 443;
    const servername =
      typeof options.servername === 'string' && options.servername
        ? options.servername
        : targetHost;
    const rejectUnauthorized = options.rejectUnauthorized !== false;

    let abortFn: (() => void) | null = null;
    abortFn = establishHttpConnectTlsSocket(
      this.proxy,
      targetHost,
      targetPort,
      servername,
      this.handshakeTimeoutMs,
      rejectUnauthorized,
      (err, socket) => {
        if (abortFn) this.inFlightAborts.delete(abortFn);
        if (err || !socket) {
          cb(err ?? new Error('代理 CONNECT 未返回有效 socket'), undefined as unknown as Duplex);
          return;
        }
        if (this.destroyed) {
          socket.destroy();
          cb(new Error(`代理 Agent 已销毁（${this.proxy.rawMaskedUrl}）`), undefined as unknown as Duplex);
          return;
        }
        cb(null, socket);
      }
    );
    if (!this.destroyed) {
      this.inFlightAborts.add(abortFn);
    } else {
      abortFn();
    }
    return undefined;
  }
}

/** 零依赖 SOCKS5 代理 Agent，可将 ws 与 https 请求透传至本机 SOCKS5 代理。 */
export class Socks5HttpsAgent extends https.Agent {
  private readonly proxy: ResolvedProxyConfig;
  private readonly handshakeTimeoutMs: number;
  private readonly inFlightAborts = new Set<() => void>();
  private destroyed = false;

  constructor(proxy: ResolvedProxyConfig, options?: https.AgentOptions & { timeoutMs?: number }) {
    super({ keepAlive: false, ...options });
    this.proxy = proxy;
    this.handshakeTimeoutMs = options?.timeoutMs ?? PROXY_HANDSHAKE_TIMEOUT_MS;
  }

  /** 销毁 Agent 并立即中止全部仍在进行的 SOCKS5/TLS 握手，防止慢路竞速泄漏套接字。 */
  override destroy(): void {
    this.destroyed = true;
    const aborts = Array.from(this.inFlightAborts);
    this.inFlightAborts.clear();
    for (const abortFn of aborts) {
      try {
        abortFn();
      } catch {
        // ignore abort errors
      }
    }
    super.destroy();
  }

  /** 重写连接创建逻辑，先完成 RFC 1928 握手再叠加 TLS。 */
  createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void
  ): Duplex | null | undefined {
    const cb = callback ?? (() => {});
    if (this.destroyed) {
      queueMicrotask(() => {
        cb(new Error(`SOCKS5 代理 Agent 已销毁（${this.proxy.rawMaskedUrl}）`), undefined as unknown as Duplex);
      });
      return undefined;
    }

    const targetHost = String(options.hostname || options.host || '').replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port) || 443;
    const servername =
      typeof options.servername === 'string' && options.servername
        ? options.servername
        : targetHost;
    const rejectUnauthorized = options.rejectUnauthorized !== false;

    let abortFn: (() => void) | null = null;
    abortFn = establishSocks5TlsSocket(
      this.proxy,
      targetHost,
      targetPort,
      servername,
      this.handshakeTimeoutMs,
      rejectUnauthorized,
      (err, socket) => {
        if (abortFn) this.inFlightAborts.delete(abortFn);
        if (err || !socket) {
          cb(err ?? new Error('SOCKS5 代理未返回有效 socket'), undefined as unknown as Duplex);
          return;
        }
        if (this.destroyed) {
          socket.destroy();
          cb(new Error(`SOCKS5 代理 Agent 已销毁（${this.proxy.rawMaskedUrl}）`), undefined as unknown as Duplex);
          return;
        }
        cb(null, socket);
      }
    );
    if (!this.destroyed) {
      this.inFlightAborts.add(abortFn);
    } else {
      abortFn();
    }
    return undefined;
  }
}

/** 为目标 URL 创建对应的零依赖代理 HTTPS Agent；若无代理或命中 NO_PROXY 则返回 undefined。 */
export function createProxyHttpsAgentForUrl(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: https.AgentOptions & { timeoutMs?: number }
): { agent: https.Agent | undefined; info: TtsProxyInfo } {
  const proxy = resolveEffectiveProxy(targetUrl, env);
  if (!proxy) {
    return { agent: undefined, info: toSafeProxyInfo(null) };
  }
  const agent =
    proxy.protocol === 'socks5'
      ? new Socks5HttpsAgent(proxy, options)
      : new HttpConnectHttpsAgent(proxy, options);
  return { agent, info: toSafeProxyInfo(proxy) };
}
