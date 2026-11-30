import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import type { AppSettings, TtsStatusEngine } from '../../shared/types.js';
import { getDataDir } from '../paths.js';

/** 语音主播选项配置接口。 */
interface TtsVoiceOption {
  id: string;
  label: string;
  accent: string;
}

export const EDGE_VOICES: TtsVoiceOption[] = [
  { id: 'en-US-AriaNeural', label: 'Aria（美音女声 · 自然亲切）', accent: 'en-US' },
  { id: 'en-US-JennyNeural', label: 'Jenny（美音女声 · 清晰教学）', accent: 'en-US' },
  { id: 'en-US-GuyNeural', label: 'Guy（美音男声 · 沉稳播报）', accent: 'en-US' },
  { id: 'en-GB-SoniaNeural', label: 'Sonia（英音女声 · 雅思推荐）', accent: 'en-GB' },
  { id: 'en-GB-RyanNeural', label: 'Ryan（英音男声 · 雅思推荐）', accent: 'en-GB' },
];

export const CLOUD_TTS_VOICES: TtsVoiceOption[] = [
  { id: 'alloy', label: 'Alloy（均衡自然）', accent: 'en' },
  { id: 'nova', label: 'Nova（清亮女声）', accent: 'en' },
  { id: 'shimmer', label: 'Shimmer（柔和女声）', accent: 'en' },
  { id: 'onyx', label: 'Onyx（低沉男声）', accent: 'en' },
  { id: 'echo', label: 'Echo（男声）', accent: 'en' },
  { id: 'fable', label: 'Fable（英式叙事）', accent: 'en-GB' },
];

const MAX_TTS_CHARS = 1500;

/** 返回服务端 MP3 语音缓存目录路径。 */
function getCacheDir(): string {
  return path.join(getDataDir(), 'tts-cache');
}

/** 调用免费的微软 Edge 神经语音服务合成英文 MP3 音频流。 */
async function synthesizeWithEdge(text: string, voice: string): Promise<Buffer> {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 10000,
    synthesisTimeoutMs: 12000,
  });

  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);

    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        audioStream.destroy(new Error('Edge-TTS 合成超时'));
      }, 15000);

      audioStream.on('data', (chunk: Buffer | Uint8Array) => {
        chunks.push(Buffer.from(chunk));
      });
      audioStream.on('end', () => {
        clearTimeout(timer);
        resolve();
      });
      audioStream.on('error', (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const buf = Buffer.concat(chunks);
    if (buf.length < 100) {
      throw new Error('Edge-TTS 返回空音频数据');
    }
    return buf;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore close errors
    }
  }
}

/** 调用 OpenAI 兼容的云端 TTS 接口合成高清英文 MP3 音频。 */
async function synthesizeWithCloudOpenAI(
  text: string,
  settings: AppSettings,
  voiceOverride?: string
): Promise<Buffer> {
  const apiKey = settings.cloudTtsApiKey.trim() || settings.openaiApiKey.trim();
  if (!apiKey) {
    throw new Error('全云端 TTS 需要先在设置中填写 Cloud TTS API Key（或 OpenAI 兼容 Key）。');
  }

  const rawBase =
    settings.cloudTtsBaseUrl.trim() ||
    settings.openaiBaseUrl.trim() ||
    'https://api.openai.com/v1';
  if (!/^https?:\/\//i.test(rawBase)) {
    throw new Error('Cloud TTS Base URL 必须以 http:// 或 https:// 开头。');
  }
  const baseUrl = rawBase.replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/audio/speech') ? baseUrl : `${baseUrl}/audio/speech`;

  const model = settings.cloudTtsModel.trim() || 'tts-1';
  const voice = voiceOverride?.trim() || settings.cloudTtsVoice.trim() || 'alloy';

  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      voice,
      input: text,
      response_format: 'mp3',
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`云端 TTS 接口失败（HTTP ${resp.status}）：${body.slice(0, 180)}`);
  }

  const arr = await resp.arrayBuffer();
  const buf = Buffer.from(arr);
  if (buf.length < 100) {
    throw new Error('云端 TTS 返回空音频');
  }
  return buf;
}

/** 合成英文朗读 MP3 音频（优先命中本地磁盘缓存，按引擎配置分流 Edge 或云端 TTS）。 */
export async function synthesizeSpeech(
  rawText: string,
  settings: AppSettings,
  override?: {
    engine?: 'edge' | 'cloud_openai';
    voice?: string;
  }
): Promise<{
  buffer: Buffer;
  cached: boolean;
  engine: Exclude<TtsStatusEngine, 'browser'>;
}> {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) {
    throw new Error('待朗读文本为空');
  }
  const clipped = text.length > MAX_TTS_CHARS ? text.slice(0, MAX_TTS_CHARS) : text;

  const targetEngine: Exclude<TtsStatusEngine, 'browser'> =
    override?.engine ??
    (settings.engineMode === 'cloud_hq' ? 'cloud_openai' : 'edge');

  const voice =
    override?.voice?.trim() ||
    (targetEngine === 'cloud_openai'
      ? settings.cloudTtsVoice || 'alloy'
      : settings.edgeTtsVoice || 'en-US-AriaNeural');

  const model = targetEngine === 'cloud_openai' ? settings.cloudTtsModel || 'tts-1' : 'edge';

  const cacheKey = crypto
    .createHash('sha256')
    .update(JSON.stringify({ engine: targetEngine, voice, model, text: clipped }))
    .digest('hex');

  const cacheDir = getCacheDir();
  const cacheFile = path.join(cacheDir, `${cacheKey}.mp3`);

  try {
    const existing = await fs.readFile(cacheFile);
    if (existing.length > 100) {
      return { buffer: existing, cached: true, engine: targetEngine };
    }
  } catch {
    // cache miss
  }

  const buffer =
    targetEngine === 'cloud_openai'
      ? await synthesizeWithCloudOpenAI(clipped, settings, voice)
      : await synthesizeWithEdge(clipped, voice);

  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(cacheFile, buffer).catch(() => {});

  return { buffer, cached: false, engine: targetEngine };
}
