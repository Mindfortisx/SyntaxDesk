import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  UpdateAssetInfo,
  UpdateCheckResult,
  UpdateDownloadStatus,
} from '../../shared/types.js';
import { ensureSecureDir } from '../paths.js';
import { ensurePreUpdateBackup } from './backup.js';

const GITHUB_RELEASE_API_URL = 'https://api.github.com/repos/Mindfortisx/SyntaxDesk/releases/latest';
const GITHUB_RELEASE_FALLBACK_HTML_URL = 'https://github.com/Mindfortisx/SyntaxDesk/releases/latest';
const OFFICIAL_RELEASE_DOWNLOAD_PATH_RE =
  /^\/mindfortisx\/syntaxdesk\/releases\/download\/[^/]+\/([^/]+)$/i;
const OFFICIAL_REPO_HTML_PATH_RE = /^\/mindfortisx\/syntaxdesk(\/|$)/i;
const ALLOWED_INSTALLER_EXT_RE = /\.(dmg|exe|AppImage|deb)$/i;
const MIRROR_PREFIX = 'https://ghfast.top/';

interface GitHubReleaseAssetRaw {
  name?: unknown;
  size?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

interface GitHubReleaseResponseRaw {
  tag_name?: unknown;
  body?: unknown;
  published_at?: unknown;
  html_url?: unknown;
  assets?: unknown;
}

let cachedReleaseCheck: UpdateCheckResult | null = null;
let activeAbortController: AbortController | null = null;
let activeDownloadPromise: Promise<void> | null = null;
let activePartFilePath: string | null = null;

/** 生成初始空闲态的更新下载状态快照。 */
function createIdleDownloadStatus(): UpdateDownloadStatus {
  return {
    state: 'idle',
    version: null,
    fileName: null,
    filePath: null,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    backupFileName: null,
    usedMirror: false,
    error: null,
  };
}

let downloadStatus: UpdateDownloadStatus = createIdleDownloadStatus();

/** 解析当前运行中的应用版本号，优先读取桌面端注入环境变量，次选项目 package.json。 */
export function resolveAppVersion(): string {
  const fromEnv = process.env.SYNTAXDESK_APP_VERSION?.trim().replace(/^v/i, '');
  if (fromEnv) return fromEnv;

  const candidateDirs: string[] = [];
  if (process.env.SYNTAXDESK_RESOURCES_DIR?.trim()) {
    candidateDirs.push(path.resolve(process.env.SYNTAXDESK_RESOURCES_DIR.trim()));
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    candidateDirs.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  for (const baseDir of candidateDirs) {
    const pkgPath = path.join(baseDir, 'package.json');
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'syntaxdesk' && typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim().replace(/^v/i, '');
      }
    } catch {
      // 忽略损坏或无权限的候选 package.json
    }
  }
  return '0.1.10';
}

/** 解析当前运行架构标识，优先读取桌面端环境变量。 */
export function resolveAppArch(): string {
  return process.env.SYNTAXDESK_ARCH?.trim() || process.arch;
}

/** 拆解语义化版本号的主次修订数字与预发布标签。 */
function parseSemverParts(raw: string): { core: [number, number, number]; prerelease: string[] } {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
  const dashIdx = cleaned.indexOf('-');
  const corePart = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prePart = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
  const nums = corePart.split('.').map((seg) => {
    const n = Number.parseInt(seg, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  });
  const core: [number, number, number] = [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0];
  const prerelease = prePart ? prePart.split('.').filter(Boolean) : [];
  return { core, prerelease };
}

/** 严格比较两个 SemVer 版本号，a > b 返回 1，相等返回 0，a < b 返回 -1。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) {
      return pa.core[i] > pb.core[i] ? 1 : -1;
    }
  }
  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null) {
      return numA > numB ? 1 : -1;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return segA > segB ? 1 : -1;
  }
  return 0;
}

/** 校验文件名是否为安全的单层安装包名称（阻断路径穿越与非法后缀）。 */
function isSafeInstallerName(fileName: string): boolean {
  if (!fileName || fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    return false;
  }
  return ALLOWED_INSTALLER_EXT_RE.test(fileName);
}

/** 校验本地测试来源是否为受限的本机回环地址。 */
function isLocalTestOrigin(origin?: string): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return (
      u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

/** 严格校验安装包下载地址是否属于 SyntaxDesk 官方 GitHub Release 资产白名单。 */
export function validateOfficialReleaseAssetUrl(
  rawUrl: string,
  allowTestOrigin?: string
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('非法的更新安装包地址。');
  }

  if (allowTestOrigin && isLocalTestOrigin(allowTestOrigin) && parsed.origin === allowTestOrigin) {
    const rawName = parsed.pathname.split('/').pop() ?? '';
    let decoded = rawName;
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      throw new Error('安装包文件名编码非法。');
    }
    if (!isSafeInstallerName(decoded)) {
      throw new Error('测试安装包文件名不在允许的扩展名白名单内。');
    }
    return parsed.toString();
  }

  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
    throw new Error('仅允许从 SyntaxDesk 官方 GitHub Release 下载安装包。');
  }
  const match = parsed.pathname.match(OFFICIAL_RELEASE_DOWNLOAD_PATH_RE);
  if (!match) {
    throw new Error('安装包路径不属于 Mindfortisx/SyntaxDesk 官方发布仓库。');
  }
  let decodedName = match[1] ?? '';
  try {
    decodedName = decodeURIComponent(decodedName);
  } catch {
    throw new Error('安装包文件名编码非法。');
  }
  if (!isSafeInstallerName(decodedName)) {
    throw new Error('安装包文件类型不受支持或包含非法路径字符。');
  }
  return parsed.toString();
}

/** 在服务端基于已校验的官方安装包 URL 构造直连或国内镜像下载地址。 */
export function buildReleaseDownloadUrl(
  officialUrl: string,
  useMirror: boolean,
  allowTestOrigin?: string
): string {
  const validated = validateOfficialReleaseAssetUrl(officialUrl, allowTestOrigin);
  if (!useMirror) return validated;
  if (allowTestOrigin && isLocalTestOrigin(allowTestOrigin)) {
    const parsed = new URL(validated);
    if (parsed.origin === allowTestOrigin) return validated;
  }
  return `${MIRROR_PREFIX}${validated}`;
}

/** 清洗 GitHub Release 网页地址，非官方仓库域名一律回退到默认发布页。 */
function sanitizeReleaseHtmlUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return GITHUB_RELEASE_FALLBACK_HTML_URL;
  }
  try {
    const u = new URL(rawUrl.trim());
    if (
      u.protocol === 'https:' &&
      u.hostname.toLowerCase() === 'github.com' &&
      OFFICIAL_REPO_HTML_PATH_RE.test(u.pathname)
    ) {
      return u.toString();
    }
  } catch {
    // 回退官方发布页
  }
  return GITHUB_RELEASE_FALLBACK_HTML_URL;
}

/** 从 GitHub Release 资产 digest 字段提取标准 64 位小写 SHA-256 摘要。 */
function extractSha256Digest(rawDigest: unknown): string | null {
  if (typeof rawDigest !== 'string') return null;
  const trimmed = rawDigest.trim();
  const match = trimmed.match(/^(?:sha256:)?([a-fA-F0-9]{64})$/);
  return match ? match[1].toLowerCase() : null;
}

/** 根据当前操作系统与 CPU 架构精准挑选对应的官方安装包产物。 */
export function selectPlatformReleaseAsset(
  assets: UpdateAssetInfo[],
  platform: string,
  arch: string
): UpdateAssetInfo | null {
  const valid = assets.filter((item) => isSafeInstallerName(item.name));
  if (valid.length === 0) return null;

  const lowerArch = arch.toLowerCase();
  const isArm64 = lowerArch === 'arm64' || lowerArch === 'aarch64';

  if (platform === 'darwin') {
    const dmgs = valid.filter((a) => /\.dmg$/i.test(a.name));
    if (dmgs.length === 0) return null;
    if (isArm64) {
      return (
        dmgs.find((a) => /arm64\.dmg$/i.test(a.name)) ??
        dmgs.find((a) => !/x64|intel/i.test(a.name)) ??
        null
      );
    }
    return (
      dmgs.find((a) => /-(x64|intel)\.dmg$/i.test(a.name)) ??
      dmgs.find((a) => !/arm64|aarch64/i.test(a.name)) ??
      null
    );
  }

  if (platform === 'win32') {
    const exes = valid.filter((a) => /\.exe$/i.test(a.name));
    if (exes.length === 0) return null;
    if (isArm64) {
      const armSetup = exes.find((a) => /arm64.*setup.*\.exe$|setup.*arm64.*\.exe$/i.test(a.name));
      if (armSetup) return armSetup;
      const armExe = exes.find((a) => /arm64/i.test(a.name));
      if (armExe) return armExe;
    }
    return (
      exes.find((a) => /setup.*\.exe$/i.test(a.name) && !/arm64/i.test(a.name)) ??
      exes.find((a) => /setup.*\.exe$/i.test(a.name)) ??
      exes.find((a) => !/arm64/i.test(a.name)) ??
      exes[0] ??
      null
    );
  }

  if (platform === 'linux') {
    const appImages = valid.filter((a) => /\.AppImage$/i.test(a.name));
    const debs = valid.filter((a) => /\.deb$/i.test(a.name));
    if (isArm64) {
      return (
        appImages.find((a) => /arm64|aarch64/i.test(a.name)) ??
        debs.find((a) => /arm64|aarch64/i.test(a.name)) ??
        null
      );
    }
    return (
      appImages.find((a) => !/arm64|aarch64/i.test(a.name)) ??
      debs.find((a) => /amd64|x86_64|x64/i.test(a.name)) ??
      debs.find((a) => !/arm64|aarch64/i.test(a.name)) ??
      null
    );
  }

  return null;
}

/** 向 GitHub Releases API 检查 SyntaxDesk 最新版本并匹配当前平台安装包。 */
export async function checkLatestRelease(options?: {
  currentVersion?: string;
  platform?: string;
  arch?: string;
  timeoutMs?: number;
  releaseApiUrl?: string;
  fetchImpl?: typeof fetch;
  allowTestOrigin?: string;
}): Promise<UpdateCheckResult> {
  const currentVersion = (options?.currentVersion ?? resolveAppVersion()).replace(/^v/i, '');
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? resolveAppArch();
  const timeoutMs = options?.timeoutMs ?? 5000;
  const apiUrl = options?.releaseApiUrl ?? GITHUB_RELEASE_API_URL;
  const fetchFn = options?.fetchImpl ?? fetch;

  const res = await fetchFn(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `SyntaxDesk-Updater/${currentVersion}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    throw new Error(`检查更新失败（GitHub 返回 HTTP ${res.status}）`);
  }

  const raw = (await res.json()) as GitHubReleaseResponseRaw;
  const rawTag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
  if (!rawTag) {
    throw new Error('未在最新版本信息中找到有效版本号。');
  }

  const latestVersion = rawTag.replace(/^v/i, '');
  const rawAssets = Array.isArray(raw.assets) ? (raw.assets as GitHubReleaseAssetRaw[]) : [];
  const parsedAssets: UpdateAssetInfo[] = [];

  for (const item of rawAssets) {
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const rawDownloadUrl =
      typeof item.browser_download_url === 'string' ? item.browser_download_url.trim() : '';
    const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0;
    if (!name || !rawDownloadUrl || !isSafeInstallerName(name)) continue;

    try {
      const validatedUrl = validateOfficialReleaseAssetUrl(rawDownloadUrl, options?.allowTestOrigin);
      parsedAssets.push({
        name,
        size,
        downloadUrl: validatedUrl,
        sha256: extractSha256Digest(item.digest),
      });
    } catch {
      // 忽略不在白名单内的资产
    }
  }

  const matchedAsset = selectPlatformReleaseAsset(parsedAssets, platform, arch);
  const fallbackAssets = parsedAssets.filter((a) => a.name !== matchedAsset?.name);
  const result: UpdateCheckResult = {
    currentVersion,
    latestVersion,
    hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
    releaseNotes: typeof raw.body === 'string' ? raw.body.trim() : '',
    publishedAt: typeof raw.published_at === 'string' ? raw.published_at : '',
    htmlUrl: sanitizeReleaseHtmlUrl(raw.html_url),
    matchedAsset,
    fallbackAssets,
    checkedAt: new Date().toISOString(),
  };

  cachedReleaseCheck = result;
  return result;
}

/** 获取当前更新下载任务的实时状态快照。 */
export function getUpdateDownloadStatus(): UpdateDownloadStatus {
  return { ...downloadStatus };
}

/** 安全删除指定路径文件，忽略不存在或瞬时文件系统错误。 */
function safeUnlink(filePath: string | null): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // 忽略清理失败
  }
}

/** 流式计算本地文件的 SHA-256 十六进制摘要，并确保文件句柄完全关闭后返回。 */
async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    let digest = '';
    let settled = false;
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err);
    });
    stream.on('end', () => {
      digest = hash.digest('hex');
      if (stream.closed && !settled) {
        settled = true;
        resolve(digest);
      }
    });
    stream.on('close', () => {
      if (settled) return;
      if (digest) {
        settled = true;
        resolve(digest);
      }
    });
  });
}

/** 清理更新目录中除当前目标安装包以外的旧版安装包与残留临时分片。 */
function cleanupOldInstallers(updatesDir: string, keepFileName: string): void {
  try {
    if (!fs.existsSync(updatesDir)) return;
    for (const name of fs.readdirSync(updatesDir)) {
      if (name === keepFileName) continue;
      if (ALLOWED_INSTALLER_EXT_RE.test(name) || name.endsWith('.part')) {
        safeUnlink(path.join(updatesDir, name));
      }
    }
  } catch {
    // 清理旧包失败不影响当前已校验完成的安装包
  }
}

/** 将分块字节安全写入本地文件流，遵循背压避免高内存占用。 */
function writeChunkToStream(stream: fs.WriteStream, chunk: Uint8Array): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ok = stream.write(chunk, (err) => {
      if (err) reject(err);
    });
    if (ok) {
      resolve();
    } else {
      stream.once('drain', resolve);
      stream.once('error', reject);
    }
  });
}

/** 优雅关闭本地文件写入流并等待全部缓冲落盘。 */
function closeWriteStream(stream: fs.WriteStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.once('error', reject);
    stream.end(() => resolve());
  });
}

/** 取消正在进行的更新安装包下载并清理临时文件。 */
export function cancelUpdateDownload(): UpdateDownloadStatus {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  safeUnlink(activePartFilePath);
  activePartFilePath = null;
  if (
    downloadStatus.state === 'backing_up' ||
    downloadStatus.state === 'downloading' ||
    downloadStatus.state === 'verifying'
  ) {
    downloadStatus = {
      ...downloadStatus,
      state: 'cancelled',
      error: null,
    };
  }
  return getUpdateDownloadStatus();
}

/** 等待当前后台更新下载任务进入终态（供自动化测试使用）。 */
export async function waitForActiveUpdateDownload(): Promise<UpdateDownloadStatus> {
  if (activeDownloadPromise) {
    await activeDownloadPromise;
  }
  return getUpdateDownloadStatus();
}

/** 重置更新服务内存缓存与下载状态（仅供单元测试隔离使用）。 */
export function resetUpdaterStateForTest(): void {
  cancelUpdateDownload();
  cachedReleaseCheck = null;
  activeDownloadPromise = null;
  downloadStatus = createIdleDownloadStatus();
}

/** 启动受控更新下载：自动创建升级前脱敏快照、流式下载并校验文件体积与 SHA-256。 */
export async function startUpdateDownload(options: {
  db: DatabaseSync;
  dataDir: string;
  currentVersion?: string;
  platform?: string;
  arch?: string;
  assetName?: string;
  useMirror?: boolean;
  releaseApiUrl?: string;
  fetchImpl?: typeof fetch;
  allowTestOrigin?: string;
}): Promise<UpdateDownloadStatus> {
  if (
    downloadStatus.state === 'backing_up' ||
    downloadStatus.state === 'downloading' ||
    downloadStatus.state === 'verifying'
  ) {
    return getUpdateDownloadStatus();
  }

  const currentVersion = (options.currentVersion ?? resolveAppVersion()).replace(/^v/i, '');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? resolveAppArch();
  const useMirror = Boolean(options.useMirror);
  const fetchFn = options.fetchImpl ?? fetch;

  let releaseInfo = cachedReleaseCheck;
  if (
    !releaseInfo ||
    (options.assetName &&
      releaseInfo.matchedAsset?.name !== options.assetName &&
      !releaseInfo.fallbackAssets.some((a) => a.name === options.assetName))
  ) {
    releaseInfo = await checkLatestRelease({
      currentVersion,
      platform,
      arch,
      timeoutMs: 10000,
      releaseApiUrl: options.releaseApiUrl,
      fetchImpl: fetchFn,
      allowTestOrigin: options.allowTestOrigin,
    });
  }

  const allAssets = [
    ...(releaseInfo.matchedAsset ? [releaseInfo.matchedAsset] : []),
    ...releaseInfo.fallbackAssets,
  ];
  const targetAsset = options.assetName
    ? allAssets.find((a) => a.name === options.assetName) ?? null
    : releaseInfo.matchedAsset;

  if (!targetAsset) {
    throw new Error('未找到适用于当前系统的官方安装包，请前往 GitHub Release 页面手动下载。');
  }

  const safeFileName = path.basename(targetAsset.name);
  if (!isSafeInstallerName(safeFileName)) {
    throw new Error('安装包文件名校验未通过。');
  }

  const downloadUrl = buildReleaseDownloadUrl(
    targetAsset.downloadUrl,
    useMirror,
    options.allowTestOrigin
  );
  const updatesDir = path.join(options.dataDir, 'updates');
  const finalPath = path.join(updatesDir, safeFileName);
  const partPath = path.join(updatesDir, `${safeFileName}.part`);

  const controller = new AbortController();
  activeAbortController = controller;
  activePartFilePath = partPath;

  downloadStatus = {
    state: 'backing_up',
    version: releaseInfo.latestVersion,
    fileName: safeFileName,
    filePath: null,
    downloadedBytes: 0,
    totalBytes: targetAsset.size,
    percent: 0,
    backupFileName: null,
    usedMirror: useMirror,
    error: null,
  };

  /** 执行备份、流式下载、哈希校验与原子落盘的后台任务。 */
  const runDownloadPipeline = async () => {
    let writeStream: fs.WriteStream | null = null;
    try {
      const backupEntry = ensurePreUpdateBackup(options.db, options.dataDir, currentVersion, 3);
      if (controller.signal.aborted) return;

      downloadStatus = {
        ...downloadStatus,
        backupFileName: backupEntry.fileName,
      };

      ensureSecureDir(updatesDir);

      // 若本地已存在完整且校验通过的同版本安装包，直接复用以省去重复下载
      if (fs.existsSync(finalPath)) {
        const st = fs.statSync(finalPath);
        const sizeMatches = targetAsset.size <= 0 || st.size === targetAsset.size;
        if (st.isFile() && st.size > 0 && sizeMatches) {
          let hashMatches = true;
          if (targetAsset.sha256) {
            downloadStatus = { ...downloadStatus, state: 'verifying' };
            const existingHash = await computeFileSha256(finalPath);
            hashMatches = existingHash === targetAsset.sha256;
          }
          if (hashMatches) {
            downloadStatus = {
              ...downloadStatus,
              state: 'completed',
              filePath: finalPath,
              downloadedBytes: st.size,
              totalBytes: st.size,
              percent: 100,
              error: null,
            };
            return;
          }
          safeUnlink(finalPath);
        }
      }

      safeUnlink(partPath);
      downloadStatus = {
        ...downloadStatus,
        state: 'downloading',
      };

      const res = await fetchFn(downloadUrl, {
        headers: {
          'User-Agent': `SyntaxDesk-Updater/${currentVersion}`,
        },
        redirect: 'follow',
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`下载安装包失败（HTTP ${res.status}），可尝试切换镜像加速或前往浏览器下载。`);
      }

      const contentLenHeader = Number(res.headers.get('content-length') ?? 0);
      const expectedTotal =
        targetAsset.size > 0 ? targetAsset.size : Number.isFinite(contentLenHeader) ? contentLenHeader : 0;

      downloadStatus = {
        ...downloadStatus,
        totalBytes: expectedTotal,
      };

      const hash = crypto.createHash('sha256');
      writeStream = fs.createWriteStream(partPath, { mode: 0o600 });
      const reader = res.body.getReader();
      let downloaded = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (controller.signal.aborted) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value && value.byteLength > 0) {
          hash.update(value);
          await writeChunkToStream(writeStream, value);
          downloaded += value.byteLength;
          const percent =
            expectedTotal > 0 ? Math.min(99, Math.round((downloaded / expectedTotal) * 100)) : 0;
          downloadStatus = {
            ...downloadStatus,
            downloadedBytes: downloaded,
            totalBytes: expectedTotal,
            percent,
          };
        }
      }

      if (controller.signal.aborted) {
        writeStream.destroy();
        writeStream = null;
        safeUnlink(partPath);
        return;
      }

      await closeWriteStream(writeStream);
      writeStream = null;

      downloadStatus = {
        ...downloadStatus,
        state: 'verifying',
        downloadedBytes: downloaded,
        percent: 99,
      };

      if (targetAsset.size > 0 && downloaded !== targetAsset.size) {
        safeUnlink(partPath);
        throw new Error(
          `安装包体积校验失败（期望 ${targetAsset.size} 字节，实际 ${downloaded} 字节），已清理不完整文件。`
        );
      }

      if (targetAsset.sha256) {
        const actualHash = hash.digest('hex');
        if (actualHash !== targetAsset.sha256) {
          safeUnlink(partPath);
          throw new Error('安装包完整性校验失败（SHA-256 不匹配），已安全清理损坏文件。');
        }
      }

      fs.renameSync(partPath, finalPath);
      if (/\.AppImage$/i.test(safeFileName) && process.platform !== 'win32') {
        try {
          fs.chmodSync(finalPath, 0o755);
        } catch {
          // 忽略非 POSIX 文件系统权限设置失败
        }
      }
      cleanupOldInstallers(updatesDir, safeFileName);

      downloadStatus = {
        ...downloadStatus,
        state: 'completed',
        filePath: finalPath,
        downloadedBytes: downloaded,
        totalBytes: expectedTotal || downloaded,
        percent: 100,
        error: null,
      };
    } catch (err) {
      if (writeStream) {
        try {
          writeStream.destroy();
        } catch {
          // 忽略流销毁异常
        }
      }
      safeUnlink(partPath);
      if (controller.signal.aborted || downloadStatus.state === 'cancelled') {
        downloadStatus = {
          ...downloadStatus,
          state: 'cancelled',
          error: null,
        };
      } else {
        const message = err instanceof Error ? err.message : '更新安装包下载失败，请重试。';
        downloadStatus = {
          ...downloadStatus,
          state: 'error',
          error: message,
        };
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      if (activePartFilePath === partPath) {
        activePartFilePath = null;
      }
    }
  };

  activeDownloadPromise = runDownloadPipeline();
  return getUpdateDownloadStatus();
}
