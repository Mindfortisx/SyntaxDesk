import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import test from 'node:test';
import { createApp } from '../src/server/index.js';
import { DEFAULT_SETTINGS, createDatabase, saveSettings } from '../src/server/db.js';
import {
  HttpConnectHttpsAgent,
  Socks5HttpsAgent,
  parsePacProxyDirective,
  parseProxyUrl,
  parseScutilProxyOutput,
  resetSystemProxyCache,
  resolveEffectiveProxy,
  shouldBypassProxy,
  toSafeProxyInfo,
} from '../src/server/services/netProxy.js';
import {
  EDGE_VOICES,
  TtsError,
  canReuseOpenAILlmForTts,
  closeMacTtsDaemon,
  getConfiguredCloudFallbackEngine,
  getEdgeCircuitStatus,
  isEdgeCircuitOpen,
  isTtsAbortError,
  isValidMp3Buffer,
  isValidWavBuffer,
  listMacEnhancedVoices,
  parsePcmSampleRate,
  raceConnectAttempts,
  resetCloudProxyAgentCache,
  resetEdgeCircuit,
  resetEdgeConnectionPool,
  resolveEffectiveCloudOpenAiConfig,
  resolveSafeTtsSettings,
  sanitizeAndEscapeForEdgeSsml,
  synthesizeSpeech,
  synthesizeWithCloudGemini,
  wrapPcm16ToWav,
  writeAudioCacheAtomic,
} from '../src/server/services/tts.js';
import {
  buildPreviewSettingsOverride,
  createTtsPrefetchCache,
  formatEngineLabel,
  pickPreferredBrowserVoices,
  scoreBrowserVoice,
  splitBrowserUtteranceChunks,
  splitLongSpeechText,
  splitSelectionForFastStart,
} from '../src/client/hooks/useSpeech.js';
import type { AppSettings, TtsDiagnoseResult, TtsVoicesResponse } from '../src/shared/types.js';

/** 构造合法 MP3 测试缓冲（带 MPEG 帧同步头且长度超过校验下限）。 */
function makeFakeMp3(tag = 'test'): Buffer {
  const head = Buffer.from([0xff, 0xf3, 0xa4, 0xc4]);
  const body = Buffer.from(tag.repeat(40), 'utf8');
  return Buffer.concat([head, body]);
}

/** 构造合法 16-bit PCM WAV 测试缓冲。 */
function makeFakeWav(sampleRate = 24000, pcmBytes = 400): Buffer {
  return wrapPcm16ToWav(Buffer.alloc(pcmBytes, 0x11), sampleRate, 1, 16);
}

/** 创建带自动清理的独立临时目录，并将 SYNTAXDESK_DATA_DIR 隔离指向该目录。 */
async function withTempDataDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const prevDir = process.env.SYNTAXDESK_DATA_DIR;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'syntaxdesk-tts-test-'));
  process.env.SYNTAXDESK_DATA_DIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (prevDir === undefined) {
      delete process.env.SYNTAXDESK_DATA_DIR;
    } else {
      process.env.SYNTAXDESK_DATA_DIR = prevDir;
    }
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 启动一个本地临时 HTTP 模拟服务并在回调结束后自动关闭。 */
async function withLocalHttpServer<T>(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Edge SSML 转义：全量转义 XML 特殊字符并剥离非法控制与零宽字符', () => {
  const techSentence = 'std::vector<int> & map -> A & B; "quoted" & \'single\'';
  const escaped = sanitizeAndEscapeForEdgeSsml(techSentence);
  assert.equal(
    escaped,
    'std::vector&lt;int&gt; &amp; map -&gt; A &amp; B; &quot;quoted&quot; &amp; &apos;single&apos;'
  );

  // 非法 XML 1.0 控制字符与零宽字符应被安全清洗，空白压缩
  const dirty = 'R&D\u0000\u0007\u001F\u007F\u200B\uFEFF   team\n\t<fast>';
  assert.equal(sanitizeAndEscapeForEdgeSsml(dirty), 'R&amp;D team &lt;fast&gt;');

  assert.equal(sanitizeAndEscapeForEdgeSsml('  \u200B\u0000  '), '');
});

test('零依赖代理探测：环境变量优先级、脱敏、NO_PROXY 绕过、PAC 与 scutil 解析', () => {
  resetSystemProxyCache();

  // 1) URL 解析与凭据脱敏
  const withAuth = parseProxyUrl('http://alice:secret123@127.0.0.1:7890', 'env');
  assert.ok(withAuth);
  assert.equal(withAuth.protocol, 'http');
  assert.equal(withAuth.host, '127.0.0.1');
  assert.equal(withAuth.port, 7890);
  assert.equal(withAuth.username, 'alice');
  assert.equal(withAuth.password, 'secret123');
  assert.equal(withAuth.rawMaskedUrl, 'http://127.0.0.1:7890');
  const safeInfo = toSafeProxyInfo(withAuth);
  assert.equal(safeInfo.enabled, true);
  assert.equal(safeInfo.maskedUrl, 'http://127.0.0.1:7890');
  assert.ok(!JSON.stringify(safeInfo).includes('secret123'));

  assert.equal(parseProxyUrl('127.0.0.1:1082', 'env')?.rawMaskedUrl, 'http://127.0.0.1:1082');
  assert.equal(parseProxyUrl('socks5h://127.0.0.1:1080', 'env')?.protocol, 'socks5');
  assert.equal(parseProxyUrl('ftp://127.0.0.1:21', 'env'), null);
  assert.equal(parseProxyUrl('http://127.0.0.1:99999', 'env'), null);

  // 2) Electron PAC 风格字符串解析
  const pacHttp = parsePacProxyDirective('DIRECT; PROXY 127.0.0.1:1082; SOCKS5 127.0.0.1:1080');
  assert.equal(pacHttp?.protocol, 'http');
  assert.equal(pacHttp?.port, 1082);
  const pacSocks = parsePacProxyDirective('SOCKS5 127.0.0.1:1086; DIRECT');
  assert.equal(pacSocks?.protocol, 'socks5');
  assert.equal(pacSocks?.port, 1086);
  assert.equal(parsePacProxyDirective('DIRECT'), null);

  // 3) macOS scutil --proxy 解析（优先 HTTPS → HTTP → SOCKS，忽略禁用项）
  const scutilSample = `<dictionary> {
    HTTPEnable : 1
    HTTPPort : 1082
    HTTPProxy : 127.0.0.1
    HTTPSEnable : 1
    HTTPSPort : 1082
    HTTPSProxy : 127.0.0.1
    SOCKSEnable : 0
    SOCKSPort : 1086
    SOCKSProxy : 127.0.0.1
  }`;
  const scutilParsed = parseScutilProxyOutput(scutilSample);
  assert.equal(scutilParsed?.source, 'macos_scutil');
  assert.equal(scutilParsed?.rawMaskedUrl, 'http://127.0.0.1:1082');

  const scutilSocksOnly = parseScutilProxyOutput(`<dictionary> {
    HTTPEnable : 0
    HTTPSEnable : 0
    SOCKSEnable : 1
    SOCKSPort : 1088
    SOCKSProxy : 127.0.0.1
  }`);
  assert.equal(scutilSocksOnly?.protocol, 'socks5');
  assert.equal(scutilSocksOnly?.port, 1088);

  // 4) NO_PROXY 绕过与本机回环默认绕过
  assert.equal(shouldBypassProxy('https://speech.platform.bing.com', '.bing.com'), true);
  assert.equal(shouldBypassProxy('https://speech.platform.bing.com', 'bing.com'), true);
  assert.equal(shouldBypassProxy('https://speech.platform.bing.com', 'example.com:443'), false);
  assert.equal(shouldBypassProxy('https://speech.platform.bing.com', '*'), true);
  assert.equal(shouldBypassProxy('http://127.0.0.1:8880/v1/audio/speech', ''), true);
  assert.equal(shouldBypassProxy('http://localhost:11434/v1', ''), true);
  assert.equal(shouldBypassProxy('http://[::1]:8080/v1', ''), true);

  // 5) 环境变量与 Electron 注入优先级
  const envPriority = resolveEffectiveProxy('https://speech.platform.bing.com', {
    SYNTAXDESK_PROXY: 'http://127.0.0.1:9001',
    HTTPS_PROXY: 'http://127.0.0.1:9002',
    SYNTAXDESK_SYSTEM_PROXY: 'http://127.0.0.1:9003',
  });
  assert.equal(envPriority?.port, 9001);
  assert.equal(envPriority?.source, 'env');

  const electronFallback = resolveEffectiveProxy('https://speech.platform.bing.com', {
    SYNTAXDESK_SYSTEM_PROXY: 'PROXY 127.0.0.1:1082',
  });
  assert.equal(electronFallback?.port, 1082);
  assert.equal(electronFallback?.source, 'electron');

  const bypassed = resolveEffectiveProxy('https://speech.platform.bing.com', {
    HTTPS_PROXY: 'http://127.0.0.1:9002',
    NO_PROXY: '.platform.bing.com',
  });
  assert.equal(bypassed, null);

  const loopbackBypassed = resolveEffectiveProxy('http://127.0.0.1:8880/v1/audio/speech', {
    HTTPS_PROXY: 'http://127.0.0.1:9002',
  });
  assert.equal(loopbackBypassed, null);
});

test('云端 TTS 安全隔离：阻断纯文本端点复用与跨 Origin 密钥泄露', () => {
  // 1) 纯文本或本机 LLM 端点禁止自动复用为 /audio/speech
  assert.equal(canReuseOpenAILlmForTts('https://api.deepseek.com/v1'), false);
  assert.equal(canReuseOpenAILlmForTts('http://127.0.0.1:11434/v1'), false);
  assert.equal(canReuseOpenAILlmForTts('http://localhost:1234/v1'), false);
  assert.equal(canReuseOpenAILlmForTts('https://dashscope.aliyuncs.com/compatible-mode/v1'), false);
  assert.equal(canReuseOpenAILlmForTts('https://api.siliconflow.cn/v1'), false);
  assert.equal(canReuseOpenAILlmForTts('https://generativelanguage.googleapis.com/v1beta'), false);
  assert.equal(canReuseOpenAILlmForTts('https://api.openai.com/v1'), true);

  // 2) DeepSeek 留空 Cloud TTS 地址时必须报 CLOUD_UNSUPPORTED_ENDPOINT
  const deepseekSettings: AppSettings = {
    ...DEFAULT_SETTINGS,
    engineMode: 'cloud_hq',
    openaiBaseUrl: 'https://api.deepseek.com/v1',
    openaiApiKey: 'sk-deepseek-secret',
    cloudTtsBaseUrl: '',
    cloudTtsApiKey: '',
  };
  assert.throws(
    () => resolveEffectiveCloudOpenAiConfig(deepseekSettings),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_UNSUPPORTED_ENDPOINT'
  );

  // 3) 填了异源 cloudTtsBaseUrl 但留空 cloudTtsApiKey，严禁复用下方 DeepSeek/OpenAI Key
  const crossOriginNoKey: AppSettings = {
    ...DEFAULT_SETTINGS,
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiApiKey: 'sk-openai-llm',
    cloudTtsBaseUrl: 'https://tts-proxy.example.com/v1',
    cloudTtsApiKey: '',
  };
  assert.throws(
    () => resolveEffectiveCloudOpenAiConfig(crossOriginNoKey),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_NOT_CONFIGURED'
  );

  // 4) 单独填了 cloudTtsApiKey 但留空 cloudTtsBaseUrl（下方为 DeepSeek），默认走官方 OpenAI 绝不发给 DeepSeek
  const onlyCustomTtsKey: AppSettings = {
    ...DEFAULT_SETTINGS,
    openaiBaseUrl: 'https://api.deepseek.com/v1',
    openaiApiKey: 'sk-deepseek-secret',
    cloudTtsBaseUrl: '',
    cloudTtsApiKey: 'sk-openai-tts-only',
  };
  const resolved = resolveEffectiveCloudOpenAiConfig(onlyCustomTtsKey);
  assert.equal(resolved.endpoint, 'https://api.openai.com/v1/audio/speech');
  assert.equal(resolved.apiKey, 'sk-openai-tts-only');

  // 5) resolveSafeTtsSettings 跨 Origin 变更密钥隔离与协议校验
  const saved: AppSettings = {
    ...DEFAULT_SETTINGS,
    cloudTtsBaseUrl: 'https://tts-a.example.com/v1',
    cloudTtsApiKey: 'sk-old-tts',
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiApiKey: 'sk-old-openai',
  };

  // 改了 Base URL 未传新 Key → 自动清空旧 Key
  const cleared = resolveSafeTtsSettings(saved, {
    cloudTtsBaseUrl: 'https://tts-b.example.com/v1',
  });
  assert.equal(cleared.cloudTtsApiKey, '');

  // 改了 Base URL 仍携带旧 Key → 抛出 CLOUD_KEY_ORIGIN_MISMATCH
  assert.throws(
    () =>
      resolveSafeTtsSettings(saved, {
        cloudTtsBaseUrl: 'https://tts-b.example.com/v1',
        cloudTtsApiKey: 'sk-old-tts',
      }),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_KEY_ORIGIN_MISMATCH'
  );

  // 改了 openaiBaseUrl 仍携带旧 openaiApiKey → 抛出 CLOUD_KEY_ORIGIN_MISMATCH
  assert.throws(
    () =>
      resolveSafeTtsSettings(saved, {
        openaiBaseUrl: 'https://evil.example.com/v1',
        openaiApiKey: 'sk-old-openai',
      }),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_KEY_ORIGIN_MISMATCH'
  );

  // 非法协议被阻断
  assert.throws(
    () => resolveSafeTtsSettings(saved, { cloudTtsBaseUrl: 'file:///etc/passwd' }),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_INVALID_URL'
  );
  assert.throws(
    () => resolveSafeTtsSettings(saved, { cloudTtsBaseUrl: 'javascript:alert(1)' }),
    (err: unknown) => err instanceof TtsError && err.code === 'CLOUD_INVALID_URL'
  );
});

test('Gemini PCM→WAV 封装与 MP3/WAV 二进制头校验', () => {
  assert.equal(parsePcmSampleRate('audio/L16;rate=24000'), 24000);
  assert.equal(parsePcmSampleRate('audio/L16;codec=pcm;rate=16000'), 16000);
  assert.equal(parsePcmSampleRate('audio/L16;rate=999999', 24000), 24000);
  assert.equal(parsePcmSampleRate('audio/pcm', 24000), 24000);

  const pcm = Buffer.alloc(480, 0x22);
  const wav = wrapPcm16ToWav(pcm, 24000, 1, 16);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(isValidWavBuffer(wav), true);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24000);
  assert.equal(wav.readUInt32LE(28), 48000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.subarray(36, 40).toString('ascii'), 'data');
  assert.equal(wav.readUInt32LE(40), pcm.length);

  // 兼容 macOS AVAudioFile 含 JUNK/FLLR chunk 的 WAV
  const appleStyleWav = Buffer.alloc(128, 0);
  appleStyleWav.write('RIFF', 0, 'ascii');
  appleStyleWav.write('WAVE', 8, 'ascii');
  appleStyleWav.write('JUNK', 12, 'ascii');
  assert.equal(isValidWavBuffer(appleStyleWav), true);
  assert.equal(isValidWavBuffer(Buffer.from('<html>not wav</html>')), false);

  // MP3 魔数校验（ID3 与 MPEG 帧同步头）
  const id3Mp3 = Buffer.concat([Buffer.from('ID3\x03\x00'), Buffer.alloc(120, 0x01)]);
  assert.equal(isValidMp3Buffer(id3Mp3), true);
  assert.equal(isValidMp3Buffer(makeFakeMp3()), true);
  assert.equal(isValidMp3Buffer(Buffer.from('<html>error page</html>'.repeat(10))), false);
  assert.equal(isValidMp3Buffer(Buffer.from([0xff, 0xf3, 0x00])), false);
});

test('原子缓存写盘防坏音频污染 + 同 Key in-flight 去重 + 磁盘缓存命中', async () => {
  await withTempDataDir(async (dir) => {
    const badPath = path.join(dir, 'tts-cache', 'bad.mp3');
    const wroteBad = await writeAudioCacheAtomic(badPath, Buffer.from('not-an-mp3'), 'audio/mpeg');
    assert.equal(wroteBad, false);
    const existsBad = await fs
      .access(badPath)
      .then(() => true)
      .catch(() => false);
    assert.equal(existsBad, false);

    const goodPath = path.join(dir, 'tts-cache', 'good.mp3');
    const mp3 = makeFakeMp3('atomic');
    const wroteGood = await writeAudioCacheAtomic(goodPath, mp3, 'audio/mpeg');
    assert.equal(wroteGood, true);
    const files = await fs.readdir(path.join(dir, 'tts-cache'));
    assert.deepEqual(files, ['good.mp3']);

    // 同 Key 并发 3 次调用只触发底层合成 1 次，且后续调用直接命中磁盘缓存
    let edgeCalls = 0;
    const settings: AppSettings = { ...DEFAULT_SETTINGS, engineMode: 'hybrid_saving' };
    const deps = {
      edge: async () => {
        edgeCalls += 1;
        await new Promise((r) => setTimeout(r, 30));
        return makeFakeMp3('dedup');
      },
      listMacVoices: async () => [],
    };

    const [r1, r2, r3] = await Promise.all([
      synthesizeSpeech('Concurrent dedup sentence.', settings, undefined, deps),
      synthesizeSpeech('Concurrent dedup sentence.', settings, undefined, deps),
      synthesizeSpeech('Concurrent dedup sentence.', settings, undefined, deps),
    ]);
    assert.equal(edgeCalls, 1);
    assert.equal(r1.engine, 'edge');
    assert.equal(r2.buffer.equals(r1.buffer), true);
    assert.equal(r3.buffer.equals(r1.buffer), true);

    const rCached = await synthesizeSpeech('Concurrent dedup sentence.', settings, undefined, deps);
    assert.equal(edgeCalls, 1);
    assert.equal(rCached.cached, true);

    // 预置损坏的 MP3 磁盘缓存文件时，应自动跳过坏缓存、重新合成并覆盖修复
    const cacheDir = path.join(dir, 'tts-cache');
    const cachedFiles = (await fs.readdir(cacheDir)).filter((f) => f.endsWith('.mp3') && f !== 'good.mp3');
    assert.equal(cachedFiles.length, 1);
    const corruptedFile = path.join(cacheDir, cachedFiles[0]);
    await fs.writeFile(corruptedFile, Buffer.from('corrupted-half-written-html'.repeat(10)));
    const rRecovered = await synthesizeSpeech('Concurrent dedup sentence.', settings, undefined, deps);
    assert.equal(edgeCalls, 2);
    assert.equal(rRecovered.cached, false);
    assert.equal(isValidMp3Buffer(await fs.readFile(corruptedFile)), true);
  });
});

test('L1 → L2 → L3 清晰人声兜底链：云端回落 Edge、混合默认零意外扣费、显式开启才回落云端', async () => {
  resetEdgeCircuit();
  await withTempDataDir(async () => {
    const fakeMp3 = makeFakeMp3('fallback');
    const fakeWav = makeFakeWav();

    // 1) cloud_hq（OpenAI 配了 DeepSeek）→ 自动回落到 L2 Edge
    const cloudDeepseekSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      engineMode: 'cloud_hq',
      cloudTtsProvider: 'openai',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiApiKey: 'sk-ds',
      cloudTtsBaseUrl: '',
      cloudTtsApiKey: '',
    };
    const rCloudToEdge = await synthesizeSpeech('Cloud fallback to edge.', cloudDeepseekSettings, undefined, {
      edge: async () => fakeMp3,
      listMacVoices: async () => [],
    });
    assert.equal(rCloudToEdge.engine, 'edge');
    assert.ok(rCloudToEdge.fallbackReason?.includes('Edge 神经语音'));

    // 2) cloud_hq 云端与 Edge 均失败 → 自动回落 L3 macOS 高清离线 WAV
    resetEdgeCircuit();
    const rCloudToMac = await synthesizeSpeech('Cloud and edge failed.', cloudDeepseekSettings, undefined, {
      edge: async () => {
        throw new TtsError('EDGE_NETWORK', 'Edge 断网');
      },
      listMacVoices: async () => [
        { id: 'com.apple.nora', label: 'Nora', accent: 'en-US', quality: 'enhanced', provider: 'mac_neural' },
      ],
      macNeural: async () => ({ buffer: fakeWav, mimeType: 'audio/wav', voice: 'com.apple.nora' }),
    });
    assert.equal(rCloudToMac.engine, 'mac_neural');
    assert.equal(rCloudToMac.mimeType, 'audio/wav');
    assert.ok(rCloudToMac.fallbackReason?.includes('macOS 离线高清语音'));

    // 3) hybrid_saving 下 Edge 失败且 ttsFallbackToCloud=false（默认）→ 绝不调用云端（即使用户配了 OpenAI Key），改走 macOS L3
    resetEdgeCircuit();
    let cloudOpenAiCalled = false;
    const hybridNoCloudFallback: AppSettings = {
      ...DEFAULT_SETTINGS,
      engineMode: 'hybrid_saving',
      ttsFallbackToCloud: false,
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiApiKey: 'sk-openai-valid',
    };
    const rHybridToMac = await synthesizeSpeech('Hybrid default no cloud charge.', hybridNoCloudFallback, undefined, {
      edge: async () => {
        throw new TtsError('EDGE_TIMEOUT', 'Edge 超时');
      },
      cloudOpenAi: async () => {
        cloudOpenAiCalled = true;
        return { buffer: fakeMp3, mimeType: 'audio/mpeg', voice: 'alloy' };
      },
      listMacVoices: async () => [
        { id: 'com.apple.nora', label: 'Nora', accent: 'en-US', quality: 'enhanced', provider: 'mac_neural' },
      ],
      macNeural: async () => ({ buffer: fakeWav, mimeType: 'audio/wav', voice: 'com.apple.nora' }),
    });
    assert.equal(cloudOpenAiCalled, false);
    assert.equal(rHybridToMac.engine, 'mac_neural');

    // 4) hybrid_saving 下显式开启 ttsFallbackToCloud=true 且配了 Gemini → Edge 失败后回落 Gemini WAV
    resetEdgeCircuit();
    const hybridCloudGemini: AppSettings = {
      ...DEFAULT_SETTINGS,
      engineMode: 'hybrid_saving',
      ttsFallbackToCloud: true,
      cloudTtsProvider: 'gemini',
      geminiApiKey: 'AIza-test-key',
      geminiTtsVoice: 'Kore',
    };
    const rHybridToGemini = await synthesizeSpeech('Hybrid fallback to gemini.', hybridCloudGemini, undefined, {
      edge: async () => {
        throw new TtsError('EDGE_NETWORK', 'Edge 连接失败');
      },
      cloudGemini: async () => ({ buffer: fakeWav, mimeType: 'audio/wav', voice: 'Kore' }),
      listMacVoices: async () => [],
    });
    assert.equal(rHybridToGemini.engine, 'cloud_gemini');
    assert.equal(rHybridToGemini.mimeType, 'audio/wav');
    assert.ok(rHybridToGemini.fallbackReason?.includes('Gemini 原生 TTS'));

    // 5) 显式指定 override.engine 时精准直呼不静默切换
    resetEdgeCircuit();
    await assert.rejects(
      () =>
        synthesizeSpeech('Strict single engine.', hybridCloudGemini, { engine: 'edge' }, {
          edge: async () => {
            throw new TtsError('EDGE_NETWORK', 'Edge 强制失败');
          },
          cloudGemini: async () => ({ buffer: fakeWav, mimeType: 'audio/wav', voice: 'Kore' }),
        }),
      (err: unknown) => err instanceof TtsError && err.code === 'EDGE_NETWORK'
    );
    resetEdgeCircuit();
  });
});

test('HTTP 路由端到端：/api/tts/voices、/api/tts/speak（含本地 HTTP OpenAI 兼容端点与缓存头）、/api/tts/diagnose', async () => {
  await withTempDataDir(async () => {
    const fakeMp3 = makeFakeMp3('http-openai-tts');
    let serverHitCount = 0;

    await withLocalHttpServer(
      (req, res) => {
        if (req.url === '/v1/audio/speech' && req.method === 'POST') {
          serverHitCount += 1;
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(fakeMp3);
          return;
        }
        res.writeHead(404);
        res.end('not found');
      },
      async (localBaseUrl) => {
        const db = createDatabase(':memory:');
        try {
          saveSettings(db, {
            engineMode: 'cloud_hq',
            cloudTtsProvider: 'openai',
            cloudTtsBaseUrl: `${localBaseUrl}/v1`,
            cloudTtsApiKey: '',
            cloudTtsModel: 'tts-1',
            cloudTtsVoice: 'nova',
          });
          const app = createApp(db, { skipAutoBackup: true });

          // 1) GET /api/tts/voices
          const voicesRes = await app.request('/api/tts/voices');
          assert.equal(voicesRes.status, 200);
          const voicesJson = (await voicesRes.json()) as TtsVoicesResponse;
          assert.equal(voicesJson.edgeVoices.length, EDGE_VOICES.length);
          assert.ok(voicesJson.edgeVoices.length >= 10);
          assert.ok(voicesJson.cloudVoices.length > 0);
          assert.ok(voicesJson.cloudOpenAiVoices.length > 0);
          assert.ok(voicesJson.cloudGeminiVoices.length >= 4);
          assert.ok(Array.isArray(voicesJson.macEnhancedVoices));
          assert.equal(typeof voicesJson.proxy.enabled, 'boolean');

          // 2) POST /api/tts/speak 空文本 → 400 + EMPTY_TEXT
          const emptyRes = await app.request('/api/tts/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: '   ' }),
          });
          assert.equal(emptyRes.status, 400);
          const emptyJson = (await emptyRes.json()) as { errorCode?: string; fallback?: string };
          assert.equal(emptyJson.errorCode, 'EMPTY_TEXT');
          assert.equal(emptyJson.fallback, 'browser');

          // 3) POST /api/tts/speak 本地 HTTP OpenAI 兼容端点 → 200（验证 http:// 不走 https.request 崩溃且带响应头）
          const speak1 = await app.request('/api/tts/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'Hello local HTTP TTS endpoint.' }),
          });
          assert.equal(speak1.status, 200);
          assert.equal(speak1.headers.get('Content-Type'), 'audio/mpeg');
          assert.equal(speak1.headers.get('X-TTS-Engine'), 'cloud_openai');
          assert.equal(decodeURIComponent(speak1.headers.get('X-TTS-Voice') || ''), 'nova');
          assert.equal(speak1.headers.get('X-TTS-Cached'), '0');
          const buf1 = Buffer.from(await speak1.arrayBuffer());
          assert.equal(isValidMp3Buffer(buf1), true);
          assert.equal(serverHitCount, 1);

          // 4) 二次同句请求命中磁盘缓存 → X-TTS-Cached: 1
          const speak2 = await app.request('/api/tts/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: 'Hello local HTTP TTS endpoint.' }),
          });
          assert.equal(speak2.status, 200);
          assert.equal(speak2.headers.get('X-TTS-Cached'), '1');
          assert.equal(serverHitCount, 1);

          // 5) 跨 Origin 密钥覆写拦截 → 502 + CLOUD_KEY_ORIGIN_MISMATCH
          saveSettings(db, {
            cloudTtsBaseUrl: 'https://tts-a.example.com/v1',
            cloudTtsApiKey: 'sk-old-origin-key',
          });
          const mismatchRes = await app.request('/api/tts/speak', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: 'Test mismatch',
              settingsOverride: {
                cloudTtsBaseUrl: 'https://tts-b.example.com/v1',
                cloudTtsApiKey: 'sk-old-origin-key',
              },
            }),
          });
          assert.equal(mismatchRes.status, 502);
          const mismatchJson = (await mismatchRes.json()) as { errorCode?: string; fallback?: string };
          assert.equal(mismatchJson.errorCode, 'CLOUD_KEY_ORIGIN_MISMATCH');
          assert.equal(mismatchJson.fallback, 'browser');

          // 6) POST /api/tts/diagnose 跨 Origin 覆写返回 400
          const badDiag = await app.request('/api/tts/diagnose', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              cloudTtsBaseUrl: 'javascript:alert(1)',
            }),
          });
          assert.equal(badDiag.status, 400);

          // 7) POST /api/tts/diagnose 检测 DeepSeek 纯文本端点配置警告
          const diagRes = await app.request('/api/tts/diagnose', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              engineMode: 'cloud_hq',
              cloudTtsProvider: 'openai',
              cloudTtsBaseUrl: '',
              cloudTtsApiKey: '',
              openaiBaseUrl: 'https://api.deepseek.com/v1',
              openaiApiKey: 'sk-ds',
            }),
          });
          assert.equal(diagRes.status, 200);
          const diagJson = (await diagRes.json()) as TtsDiagnoseResult;
          assert.equal(typeof diagJson.ok, 'boolean');
          assert.ok(diagJson.cloudConfigWarning?.includes('不支持 /audio/speech'));
          assert.ok(diagJson.checks.some((c) => c.engine === 'edge'));
          assert.ok(diagJson.checks.some((c) => c.engine === 'cloud_openai' && c.status === 'warn'));
          assert.ok(diagJson.checks.some((c) => c.engine === 'cloud_gemini'));
          assert.ok(diagJson.checks.some((c) => c.engine === 'mac_neural'));
        } finally {
          db.close();
        }
      }
    );
  });
});

test('前端 useSpeech 纯逻辑防回归：prefetch 失败剔除与 LRU、声线自然度优选、长划选拆句', async () => {
  // 1) prefetchRef 失败必须立刻剔除，不允许 rejected Promise 永久污染后续重试
  const cache = createTtsPrefetchCache<string>(3);
  let attempts = 0;
  await assert.rejects(() =>
    cache.getOrLoad('s1', async () => {
      attempts += 1;
      throw new Error('transient network reset');
    })
  );
  assert.equal(cache.size(), 0);
  const recovered = await cache.getOrLoad('s1', async () => {
    attempts += 1;
    return 'audio-ok';
  });
  assert.equal(recovered, 'audio-ok');
  assert.equal(attempts, 2);

  // 2) LRU 上限淘汰（刷新 s1 后应优先淘汰 s2）
  await cache.getOrLoad('s2', async () => 'b');
  await cache.getOrLoad('s3', async () => 'c');
  assert.ok(cache.get('s1')); // 刷新 s1 热度
  await cache.getOrLoad('s4', async () => 'd');
  assert.equal(cache.size(), 3);
  assert.deepEqual(cache.keys(), ['s3', 's1', 's4']);

  // 3) 浏览器声线优选排序：Premium/Natural/Enhanced 压过 Compact，Eloquence/搞笑声线被过滤
  const ranked = pickPreferredBrowserVoices([
    { name: 'Albert', lang: 'en-US' },
    { name: 'Zarvox', lang: 'en-US' },
    { name: 'Samantha (Compact)', lang: 'en-US' },
    { name: 'Google US English', lang: 'en-US' },
    { name: 'Ava (Premium)', lang: 'en-US' },
    { name: 'Microsoft Aria Online (Natural)', lang: 'en-US' },
    { name: 'Daniel (Enhanced)', lang: 'en-GB' },
  ]);
  assert.equal(ranked.some((v) => v.name === 'Albert' || v.name === 'Zarvox'), false);
  assert.equal(ranked[0].name, 'Microsoft Aria Online (Natural)');
  assert.equal(ranked[1].name, 'Ava (Premium)');
  assert.equal(ranked[ranked.length - 1].name, 'Samantha (Compact)');
  assert.ok(
    scoreBrowserVoice({ name: 'Daniel (Enhanced)', lang: 'en-GB' }) >
      scoreBrowserVoice({ name: 'Samantha (Compact)', lang: 'en-US' })
  );

  // 4) 超长划选文本拆句与浏览器长句防卡死分段
  const longText =
    'Deep reading reshapes analytical thinking across technical domains. '.repeat(10).trim();
  assert.ok(longText.length > 400);
  const sentences = splitLongSpeechText(longText, 400);
  assert.equal(sentences.length, 10);
  assert.equal(sentences.map((s) => s.text).join(' '), longText);

  const noPeriodLong =
    'when engineers analyze distributed consensus protocols, they often evaluate throughput, latency, partition tolerance, leader election stability, and recovery behavior under sustained load';
  const chunks = splitBrowserUtteranceChunks(noPeriodLong, 80);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 80);
  }

  // 5) 引擎展示标签与预览最小覆写字段
  assert.equal(formatEngineLabel('edge'), 'Edge 神经语音');
  assert.equal(formatEngineLabel('cloud_openai'), 'OpenAI 云端 TTS');
  assert.equal(formatEngineLabel('cloud_gemini'), 'Gemini 云端 TTS');
  assert.equal(formatEngineLabel('mac_neural'), 'macOS 高清离线');
  assert.equal(formatEngineLabel('browser'), '浏览器离线语音');

  const previewOverride = buildPreviewSettingsOverride({
    ...DEFAULT_SETTINGS,
    shortcutToggleNotes: 'Mod+J',
  });
  assert.ok(previewOverride);
  assert.equal('shortcutToggleNotes' in previewOverride, false);
  assert.equal(previewOverride.engineMode, DEFAULT_SETTINGS.engineMode);
});

test('Gemini 3.8 Interactions REST 请求契约、多形态音频解包与双云端自动回退', async () => {
  // 1) 双云端回退逻辑 getConfiguredCloudFallbackEngine
  assert.equal(
    getConfiguredCloudFallbackEngine({
      ...DEFAULT_SETTINGS,
      ttsFallbackToCloud: false,
      geminiApiKey: 'AIza-valid',
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiApiKey: 'sk-openai-valid',
    }),
    null
  );

  // 首选 openai 但下方为 DeepSeek（不支持 TTS），自动切换已配的 Gemini 通道
  assert.equal(
    getConfiguredCloudFallbackEngine({
      ...DEFAULT_SETTINGS,
      ttsFallbackToCloud: true,
      cloudTtsProvider: 'openai',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiApiKey: 'sk-ds',
      cloudTtsBaseUrl: '',
      cloudTtsApiKey: '',
      geminiApiKey: 'AIza-valid',
    }),
    'cloud_gemini'
  );

  // 首选 gemini 但未配 Gemini Key，自动切换已合规配置的 OpenAI 通道
  assert.equal(
    getConfiguredCloudFallbackEngine({
      ...DEFAULT_SETTINGS,
      ttsFallbackToCloud: true,
      cloudTtsProvider: 'gemini',
      geminiApiKey: '',
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiApiKey: 'sk-openai-valid',
    }),
    'cloud_openai'
  );

  // 两家均合规配置时严格遵循用户首选
  assert.equal(
    getConfiguredCloudFallbackEngine({
      ...DEFAULT_SETTINGS,
      ttsFallbackToCloud: true,
      cloudTtsProvider: 'gemini',
      geminiApiKey: 'AIza-valid',
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiApiKey: 'sk-openai-valid',
    }),
    'cloud_gemini'
  );

  // 两家均不可用时返回 null
  assert.equal(
    getConfiguredCloudFallbackEngine({
      ...DEFAULT_SETTINGS,
      ttsFallbackToCloud: true,
      cloudTtsProvider: 'openai',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
      openaiApiKey: 'sk-ds',
      geminiApiKey: '',
    }),
    null
  );

  // 2) synthesizeWithCloudGemini：校验 Interactions REST 请求头/体与原生 WAV / 裸 PCM / 旧 candidates 解包
  const prevNoProxy = process.env.NO_PROXY;
  const origFetch = globalThis.fetch;
  process.env.NO_PROXY = '*';

  const capturedRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  let mockResponseBody: unknown = {};

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    capturedRequests.push({ url, headers, body });
    return new Response(JSON.stringify(mockResponseBody), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      geminiApiKey: 'AIza-secret-header-only',
      geminiTtsVoice: 'Aoede',
    };

    // 2a) steps[].content[] 返回多条音频（原生 WAV）→ 应取最后一条并直接透出合法 WAV
    const firstWav = makeFakeWav(24000, 300);
    const finalWav = makeFakeWav(24000, 512);
    mockResponseBody = {
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'ignored' }] },
        {
          type: 'model_output',
          content: [
            { type: 'audio', mime_type: 'audio/wav', data: firstWav.toString('base64') },
            { type: 'audio', mime_type: 'audio/wav', data: finalWav.toString('base64') },
          ],
        },
      ],
    };

    const resWav = await synthesizeWithCloudGemini('Clear human voice check.', settings);
    assert.equal(resWav.mimeType, 'audio/wav');
    assert.equal(resWav.voice, 'Aoede');
    assert.equal(resWav.buffer.equals(finalWav), true);

    assert.equal(capturedRequests.length, 1);
    const req1 = capturedRequests[0];
    assert.equal(req1.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
    assert.equal(req1.url.includes('AIza-secret-header-only'), false);
    assert.equal(req1.headers['x-goog-api-key'], 'AIza-secret-header-only');
    assert.equal(req1.body.model, 'gemini-3.8-flash-lite-tts');
    assert.equal(req1.body.store, false);
    assert.deepEqual(req1.body.response_format, { type: 'audio' });
    assert.deepEqual(req1.body.generation_config, { speech_config: [{ voice: 'Aoede' }] });
    const reqInput = req1.body.input as Array<{
      type: string;
      content: Array<{ type: string; text: string; annotations: Array<{ type: string; style: string }> }>;
    }>;
    assert.equal(reqInput[0].type, 'user_input');
    assert.equal(reqInput[0].content[0].text, 'Clear human voice check.');
    assert.equal(reqInput[0].content[0].annotations[0].type, 'speech_metadata');

    // 2b) steps[].content[] 返回裸 PCM (audio/L16;rate=16000) → 自动封装标准 44B WAV 头
    const rawPcm = Buffer.alloc(640, 0x33);
    mockResponseBody = {
      steps: [
        {
          type: 'model_output',
          content: [
            { type: 'audio', mime_type: 'audio/L16;rate=16000', data: rawPcm.toString('base64') },
          ],
        },
      ],
    };
    const resPcm = await synthesizeWithCloudGemini('PCM wrap test.', settings, 'Puck');
    assert.equal(resPcm.voice, 'Puck');
    assert.equal(isValidWavBuffer(resPcm.buffer), true);
    assert.equal(resPcm.buffer.length, 44 + rawPcm.length);
    assert.equal(resPcm.buffer.readUInt32LE(24), 16000);

    // 2c) 旧版 candidates[].content.parts[].inlineData 兼容解包
    const legacyPcm = Buffer.alloc(400, 0x44);
    mockResponseBody = {
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: legacyPcm.toString('base64') } }],
          },
        },
      ],
    };
    const resLegacy = await synthesizeWithCloudGemini('Legacy payload.', settings);
    assert.equal(isValidWavBuffer(resLegacy.buffer), true);
    assert.equal(resLegacy.buffer.length, 44 + legacyPcm.length);
    assert.equal(resLegacy.buffer.readUInt32LE(24), 24000);
  } finally {
    globalThis.fetch = origFetch;
    if (prevNoProxy === undefined) {
      delete process.env.NO_PROXY;
    } else {
      process.env.NO_PROXY = prevNoProxy;
    }
  }
});

test('服务端 Edge 熔断器防句句超时 + forceRetry 立即复位 + cloud_hq 设置保存闭环', async () => {
  await withTempDataDir(async () => {
    resetEdgeCircuit();
    const fakeMp3 = makeFakeMp3('edge-recovered');
    const fakeWav = makeFakeWav();

    let edgeCalls = 0;
    let shouldFailEdge = true;
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      engineMode: 'hybrid_saving',
      ttsFallbackToCloud: false,
    };
    const deps = {
      edge: async () => {
        edgeCalls += 1;
        if (shouldFailEdge) {
          throw new TtsError('EDGE_TIMEOUT', 'Edge-TTS 合成超时');
        }
        return fakeMp3;
      },
      listMacVoices: async () => [
        { id: 'com.apple.nora', label: 'Nora', accent: 'en-US', quality: 'enhanced' as const, provider: 'mac_neural' as const },
      ],
      macNeural: async () => ({ buffer: fakeWav, mimeType: 'audio/wav' as const, voice: 'com.apple.nora' }),
    };

    try {
      // 第 1 句失败 → 未开熔断，回落 macOS 离线高清
      const r1 = await synthesizeSpeech('Circuit sentence one.', settings, undefined, deps);
      assert.equal(r1.engine, 'mac_neural');
      assert.equal(edgeCalls, 1);
      assert.equal(isEdgeCircuitOpen(), false);
      assert.equal(getEdgeCircuitStatus().consecutiveFailures, 1);

      // 第 2 句失败 → 达到阈值开启 180s 熔断
      const r2 = await synthesizeSpeech('Circuit sentence two.', settings, undefined, deps);
      assert.equal(r2.engine, 'mac_neural');
      assert.equal(edgeCalls, 2);
      assert.equal(isEdgeCircuitOpen(), true);
      assert.ok(getEdgeCircuitStatus().remainingCooldownMs > 0);

      // 第 3 句 → 冷却期内直接毫秒跳过 Edge（edgeCalls 保持 2），直走 L3 并返回熔断原因
      const r3 = await synthesizeSpeech('Circuit sentence three.', settings, undefined, deps);
      assert.equal(r3.engine, 'mac_neural');
      assert.equal(edgeCalls, 2);
      assert.ok(r3.fallbackReason?.includes('熔断冷却'));

      // 第 4 句传入 forceRetry: true 且 Edge 恢复 → 立即重置熔断器并切回 Edge
      shouldFailEdge = false;
      const r4 = await synthesizeSpeech(
        'Circuit sentence four.',
        settings,
        { forceRetry: true },
        deps
      );
      assert.equal(r4.engine, 'edge');
      assert.equal(edgeCalls, 3);
      assert.equal(isEdgeCircuitOpen(), false);
      assert.equal(getEdgeCircuitStatus().consecutiveFailures, 0);
    } finally {
      resetEdgeCircuit();
    }

    // PUT /api/settings 保存 cloud_hq（Gemini / OpenAI）与混合回落设置全量闭环
    const db = createDatabase(':memory:');
    try {
      saveSettings(db, {
        engineMode: 'hybrid_saving',
        llmProvider: 'gemini',
        openaiBaseUrl: 'https://api.openai.com/v1',
        openaiApiKey: 'sk-openai-plain',
        geminiApiKey: 'AIza-gemini-plain',
      });
      const app = createApp(db, { skipAutoBackup: true });

      const putCloudHq = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engineMode: 'cloud_hq',
          cloudTtsProvider: 'gemini',
          geminiTtsVoice: 'Puck',
        }),
      });
      assert.equal(putCloudHq.status, 200);
      const savedCloudHq = (await putCloudHq.json()) as { settings: AppSettings };
      assert.equal(savedCloudHq.settings.engineMode, 'cloud_hq');
      assert.equal(savedCloudHq.settings.cloudTtsProvider, 'gemini');
      assert.equal(savedCloudHq.settings.geminiTtsVoice, 'Puck');

      const getAfter = await app.request('/api/settings');
      assert.equal(getAfter.status, 200);
      const readBack = (await getAfter.json()) as { settings: AppSettings };
      assert.equal(readBack.settings.engineMode, 'cloud_hq');
      assert.equal(readBack.settings.cloudTtsProvider, 'gemini');
      assert.equal(readBack.settings.geminiTtsVoice, 'Puck');

      // 切回混合模式并开启云端回落 + 选择回落通道同样可靠落盘
      const putHybrid = await app.request('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engineMode: 'hybrid_saving',
          ttsFallbackToCloud: true,
          cloudTtsProvider: 'openai',
          cloudTtsVoice: 'nova',
        }),
      });
      assert.equal(putHybrid.status, 200);
      const savedHybrid = (await putHybrid.json()) as { settings: AppSettings };
      assert.equal(savedHybrid.settings.engineMode, 'hybrid_saving');
      assert.equal(savedHybrid.settings.ttsFallbackToCloud, true);
      assert.equal(savedHybrid.settings.cloudTtsProvider, 'openai');
      assert.equal(savedHybrid.settings.cloudTtsVoice, 'nova');
    } finally {
      db.close();
    }
  });
});

test('代理 TLS 握手挂起超时必返回防卡死 + 路由竞速自动中止慢路 + 正常朗读零阻塞查 macVoices', async () => {
  // 1) HTTP CONNECT 返回 200 后模拟远端 TLS 永久挂起，HttpConnectHttpsAgent 必须在 timeoutMs 内超时报错
  const blackholeConnectProxy = http.createServer();
  const heldSockets = new Set<Duplex>();
  blackholeConnectProxy.on('connect', (_req, clientSocket) => {
    heldSockets.add(clientSocket);
    clientSocket.once('close', () => heldSockets.delete(clientSocket));
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // 故意不回复任何 TLS ServerHello 字节，模拟代理节点卡死
  });
  await new Promise<void>((resolve) =>
    blackholeConnectProxy.listen(0, '127.0.0.1', () => resolve())
  );
  const httpProxyAddr = blackholeConnectProxy.address();
  assert.ok(httpProxyAddr && typeof httpProxyAddr === 'object');

  try {
    const agent = new HttpConnectHttpsAgent(
      {
        protocol: 'http',
        host: '127.0.0.1',
        port: httpProxyAddr.port,
        source: 'env',
        rawMaskedUrl: `http://127.0.0.1:${httpProxyAddr.port}`,
      },
      { timeoutMs: 220 }
    );
    const t0 = Date.now();
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const req = https.request(
            {
              hostname: 'example.com',
              port: 443,
              path: '/',
              method: 'GET',
              agent,
            },
            () => resolve()
          );
          req.on('error', reject);
          req.end();
        }),
      /超时|关闭/
    );
    assert.ok(Date.now() - t0 < 2000, 'HTTP 代理 TLS 挂起必须在短超时内立即返回，绝不永久卡死');
  } finally {
    for (const s of heldSockets) s.destroy();
    await new Promise<void>((resolve) => blackholeConnectProxy.close(() => resolve()));
  }

  // 2) SOCKS5 握手成功后模拟远端 TLS 永久挂起，Socks5HttpsAgent 同样必须在 timeoutMs 内超时报错
  const blackholeSocksProxy = net.createServer((socket) => {
    heldSockets.add(socket);
    socket.once('close', () => heldSockets.delete(socket));
    let step = 0;
    socket.on('data', () => {
      if (step === 0) {
        step = 1;
        socket.write(Buffer.from([0x05, 0x00]));
      } else if (step === 1) {
        step = 2;
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        // 随后静默不回 TLS 字节
      }
    });
  });
  await new Promise<void>((resolve) =>
    blackholeSocksProxy.listen(0, '127.0.0.1', () => resolve())
  );
  const socksAddr = blackholeSocksProxy.address();
  assert.ok(socksAddr && typeof socksAddr === 'object');

  try {
    const socksAgent = new Socks5HttpsAgent(
      {
        protocol: 'socks5',
        host: '127.0.0.1',
        port: socksAddr.port,
        source: 'env',
        rawMaskedUrl: `socks5://127.0.0.1:${socksAddr.port}`,
      },
      { timeoutMs: 220 }
    );
    const t0 = Date.now();
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const req = https.request(
            {
              hostname: 'example.com',
              port: 443,
              path: '/',
              method: 'GET',
              agent: socksAgent,
            },
            () => resolve()
          );
          req.on('error', reject);
          req.end();
        }),
      /超时|关闭/
    );
    assert.ok(Date.now() - t0 < 2000, 'SOCKS5 代理 TLS 挂起必须在短超时内立即返回');
  } finally {
    for (const s of heldSockets) s.destroy();
    await new Promise<void>((resolve) => blackholeSocksProxy.close(() => resolve()));
  }

  // 3) raceConnectAttempts：快路立刻胜出、慢路收到 abort 信号并被销毁、且全败才报错
  let slowAborted = false;
  let lateDisposed = false;
  const raced = await raceConnectAttempts<string>([
    {
      label: 'slow-proxy',
      connect: (signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            slowAborted = true;
          });
          setTimeout(() => resolve('late-proxy-conn'), 40);
        }),
      dispose: () => {
        lateDisposed = true;
      },
    },
    {
      label: 'fast-direct',
      connect: async () => 'direct-conn',
    },
  ]);
  assert.equal(raced.label, 'fast-direct');
  assert.equal(raced.value, 'direct-conn');
  assert.equal(slowAborted, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(lateDisposed, true);

  await assert.rejects(
    () =>
      raceConnectAttempts<string>([
        { label: 'a', connect: async () => Promise.reject(new Error('fail-a')) },
        { label: 'b', connect: async () => Promise.reject(new Error('fail-b')) },
      ]),
    /fail-a.*fail-b/
  );

  // 4) synthesizeSpeech 正常走 Edge 时不应无谓调用 listMacVoices 阻塞
  await withTempDataDir(async () => {
    resetEdgeCircuit();
    resetEdgeConnectionPool();
    let macListCalled = 0;
    const res = await synthesizeSpeech(
      'Fast path should skip mac voice enumeration.',
      { ...DEFAULT_SETTINGS, engineMode: 'hybrid_saving' },
      undefined,
      {
        edge: async () => makeFakeMp3('fast-edge'),
        listMacVoices: async () => {
          macListCalled += 1;
          return [];
        },
      }
    );
    assert.equal(res.engine, 'edge');
    assert.equal(macListCalled, 0);
  });

  // 5) 前端划选多句段落（如 200 字内 3 句）应立即拆句以实现首句秒播，短词短句不拆
  assert.equal(splitSelectionForFastStart('pragmatic'), null);
  assert.equal(splitSelectionForFastStart('Deep reading builds analytical intuition.'), null);
  const para =
    'Language learners often struggle with nested academic clauses. Listening while reading helps internalize natural rhythm. Short chunks also make playback start much faster.';
  assert.ok(para.length < 400);
  const fastItems = splitSelectionForFastStart(para);
  assert.ok(fastItems && fastItems.length === 3);
  assert.equal(fastItems.map((s) => s.text).join(' '), para);

  // 6) macOS 实机验证常驻守护进程能列出高清声线并连续合成合法 WAV（结束后干净关闭）
  if (process.platform === 'darwin') {
    const macVoices = await listMacEnhancedVoices();
    if (macVoices.length > 0) {
      await withTempDataDir(async () => {
        const s: AppSettings = { ...DEFAULT_SETTINGS, macTtsVoice: macVoices[0].id };
        const a = await synthesizeSpeech('Daemon warm test one.', s, { engine: 'mac_neural' });
        const b = await synthesizeSpeech('Daemon warm test two.', s, { engine: 'mac_neural' });
        assert.equal(a.engine, 'mac_neural');
        assert.equal(b.engine, 'mac_neural');
        assert.equal(isValidWavBuffer(a.buffer), true);
        assert.equal(isValidWavBuffer(b.buffer), true);
      });
    }
    closeMacTtsDaemon();
  }
});

test('回归防卡死：预取缓存同步取消零死锁 + 代理销毁即时中止握手 + 错峰竞速 + 服务端 AbortSignal 透传', async () => {
  // 1) 前端 createTtsPrefetchCache：同 tick 取消旧会话后立即重读同 Key，绝不返回旧 AbortError 导致永久卡死
  const cache = createTtsPrefetchCache<string>(8);
  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();
  let underlyingAbortCount = 0;
  let loadSeq = 0;

  const makeAbortableLoader = (tag: string) => (entrySignal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      loadSeq += 1;
      const mySeq = loadSeq;
      const timer = setTimeout(() => resolve(`${tag}-${mySeq}`), 80);
      entrySignal.addEventListener(
        'abort',
        () => {
          underlyingAbortCount += 1;
          clearTimeout(timer);
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true }
      );
    });

  const p1 = cache.getOrLoad('same-sentence', makeAbortableLoader('s1'), ctrl1.signal);
  p1.catch(() => {});
  // 模拟用户快速重点同一句：同步 stop() abort 旧会话后立刻在同一调用栈启动新会话
  ctrl1.abort();
  assert.equal(underlyingAbortCount, 1);
  assert.equal(cache.size(), 0);
  const p2 = cache.getOrLoad('same-sentence', makeAbortableLoader('s2'), ctrl2.signal);
  assert.equal(await p2, 's2-2');
  await assert.rejects(() => p1, (err: unknown) => (err as { name?: string })?.name === 'AbortError');

  // 两个调用者共享同一在途预取：取消其中之一绝不误杀底层请求，另一调用者仍正常拿到结果
  const shareA = new AbortController();
  const shareB = new AbortController();
  const sharedP1 = cache.getOrLoad('shared-key', makeAbortableLoader('shared'), shareA.signal);
  const sharedP2 = cache.getOrLoad('shared-key', makeAbortableLoader('shared'), shareB.signal);
  shareA.abort();
  await assert.rejects(() => sharedP1, (err: unknown) => (err as { name?: string })?.name === 'AbortError');
  assert.equal(await sharedP2, 'shared-3');
  assert.equal(underlyingAbortCount, 1);

  // 2) 单句 220 字学术长难句不被强行斩断，而 >320 字超长单句与多句选段按规则拆句
  const singleAcademicSentence =
    'Although contemporary macroeconomic models incorporate behavioral expectations, policymakers frequently underestimate how swiftly supply-chain disruptions propagate across interdependent regional manufacturing networks during crises.';
  assert.ok(singleAcademicSentence.length > 180 && singleAcademicSentence.length < 320);
  assert.equal(splitSelectionForFastStart(singleAcademicSentence), null);

  // 3) HttpConnectHttpsAgent.destroy() 必须毫秒级中止仍在挂起的 TLS 握手（绝不等 8s 超时）
  const blackholeProxy = http.createServer();
  let proxySawEndOrClose = false;
  const sockets = new Set<Duplex>();
  blackholeProxy.on('connect', (_req, clientSock) => {
    sockets.add(clientSock);
    clientSock.resume();
    clientSock.once('end', () => {
      proxySawEndOrClose = true;
    });
    clientSock.once('close', () => {
      proxySawEndOrClose = true;
      sockets.delete(clientSock);
    });
    clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  await new Promise<void>((resolve) => blackholeProxy.listen(0, '127.0.0.1', () => resolve()));
  const proxyAddr = blackholeProxy.address();
  assert.ok(proxyAddr && typeof proxyAddr === 'object');

  try {
    const agent = new HttpConnectHttpsAgent(
      {
        protocol: 'http',
        host: '127.0.0.1',
        port: proxyAddr.port,
        source: 'env',
        rawMaskedUrl: `http://127.0.0.1:${proxyAddr.port}`,
      },
      { timeoutMs: 8000 }
    );
    const t0 = Date.now();
    const reqPromise = new Promise<void>((resolve, reject) => {
      const req = https.request(
        { hostname: 'example.com', port: 443, path: '/', method: 'GET', agent },
        () => resolve()
      );
      req.on('error', reject);
      req.end();
    });
    setTimeout(() => agent.destroy(), 80);
    await assert.rejects(() => reqPromise, /取消|销毁|关闭/);
    assert.ok(Date.now() - t0 < 1000, 'destroy() 必须立即中止在途 CONNECT/TLS 握手');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(proxySawEndOrClose, true, '底层代理套接字应被立刻关闭');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => blackholeProxy.close(() => resolve()));
  }

  // 4) raceConnectAttempts 错峰竞速（Happy Eyeballs）：首选快时不启备用、首选快败时立刻唤醒、首选卡顿时由备用胜出
  let backupStarted = false;
  const fastPrimary = await raceConnectAttempts<string>([
    { label: 'primary', delayMs: 0, connect: async () => 'primary-fast' },
    {
      label: 'backup',
      delayMs: 200,
      connect: async () => {
        backupStarted = true;
        return 'backup';
      },
    },
  ]);
  assert.equal(fastPrimary.value, 'primary-fast');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(backupStarted, false);

  const tFailStart = Date.now();
  const quickFailover = await raceConnectAttempts<string>([
    { label: 'primary', delayMs: 0, connect: async () => Promise.reject(new Error('down')) },
    { label: 'backup', delayMs: 3000, connect: async () => 'backup-immediate' },
  ]);
  assert.equal(quickFailover.value, 'backup-immediate');
  assert.ok(Date.now() - tFailStart < 500, '首选快速失败时必须立即唤醒延迟备用分支');

  let slowPrimaryAborted = false;
  const slowPrimaryRes = await raceConnectAttempts<string>([
    {
      label: 'primary',
      delayMs: 0,
      connect: (sig) =>
        new Promise((resolve) => {
          sig.addEventListener('abort', () => {
            slowPrimaryAborted = true;
          });
          setTimeout(() => resolve('too-slow'), 500);
        }),
    },
    { label: 'backup', delayMs: 60, connect: async () => 'backup-won' },
  ]);
  assert.equal(slowPrimaryRes.value, 'backup-won');
  assert.equal(slowPrimaryAborted, true);

  // 外部 parentSignal 取消时立即中止竞速并返回 AbortError
  const parentCtrl = new AbortController();
  const raceCancelled = raceConnectAttempts<string>(
    [
      {
        label: 'hang',
        connect: () => new Promise(() => {}),
      },
    ],
    parentCtrl.signal
  );
  setTimeout(() => parentCtrl.abort(), 30);
  await assert.rejects(() => raceCancelled, (err: unknown) => isTtsAbortError(err));

  // 5) 服务端 synthesizeSpeech 响应 AbortSignal：取消不记 Edge 熔断、不误回落 L2/L3，且共享 in-flight 引用计数安全
  await withTempDataDir(async () => {
    resetEdgeCircuit();
    resetEdgeConnectionPool();
    resetCloudProxyAgentCache();

    let fallbackCalled = 0;
    let edgeSignalAborted = false;
    const cancelCtrl = new AbortController();
    const cancelledTask = synthesizeSpeech(
      'Cancel this speech request before it finishes.',
      { ...DEFAULT_SETTINGS, engineMode: 'hybrid_saving' },
      { signal: cancelCtrl.signal },
      {
        edge: (_text, _voice, sig) =>
          new Promise<Buffer>((_resolve, reject) => {
            sig?.addEventListener(
              'abort',
              () => {
                edgeSignalAborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              },
              { once: true }
            );
          }),
        listMacVoices: async () => {
          fallbackCalled += 1;
          return [];
        },
      }
    );
    setTimeout(() => cancelCtrl.abort(), 30);
    await assert.rejects(() => cancelledTask, (err: unknown) => isTtsAbortError(err));
    assert.equal(edgeSignalAborted, true);
    assert.equal(fallbackCalled, 0, '主动取消请求绝不能继续触发 L2/L3 回落');
    assert.equal(getEdgeCircuitStatus().consecutiveFailures, 0, '主动取消请求绝不能计入 Edge 熔断失败');

    // 同 cacheKey 共享 in-flight：取消其中一个调用方绝不误杀另一活跃调用方
    const reqA = new AbortController();
    const reqB = new AbortController();
    let sharedUnderlyingCalls = 0;
    const sharedText = 'Shared in-flight sentence for reference counting.';
    const sharedDeps = {
      edge: (_text: string, _voice: string, sig?: AbortSignal) => {
        sharedUnderlyingCalls += 1;
        return new Promise<Buffer>((resolve, reject) => {
          const timer = setTimeout(() => resolve(makeFakeMp3('shared-ok')), 90);
          sig?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            },
            { once: true }
          );
        });
      },
    };
    const resA = synthesizeSpeech(sharedText, { ...DEFAULT_SETTINGS, engineMode: 'hybrid_saving' }, { signal: reqA.signal }, sharedDeps);
    const resB = synthesizeSpeech(sharedText, { ...DEFAULT_SETTINGS, engineMode: 'hybrid_saving' }, { signal: reqB.signal }, sharedDeps);
    reqA.abort();
    await assert.rejects(() => resA, (err: unknown) => isTtsAbortError(err));
    const okB = await resB;
    assert.equal(okB.engine, 'edge');
    assert.equal(sharedUnderlyingCalls, 1);
  });
});
