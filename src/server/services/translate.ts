import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { extractLocalVocab } from './vocab.js';

const MAX_TRANSLATE_CHARS = 2400;
const CHUNK_LIMIT = 420;

/** 按句子和词边界将长段英文切分为符合免费翻译接口长度上限的分片数组；超长无空格文本按上限完整分段而不截断。 */
export function splitIntoChunks(rawText: string, maxLen = CHUNK_LIMIT): string[] {
  const limit = Math.max(1, Math.floor(maxLen));
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  if (normalized.length <= limit) return [normalized];

  const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
  const pieces: string[] = [];
  for (const part of sentenceSegmenter.segment(normalized)) {
    const seg = part.segment.trim();
    if (!seg) continue;
    if (seg.length <= limit) {
      pieces.push(seg);
      continue;
    }
    // Split overlong sentence on word boundaries, and chunk contiguous overlong tokens completely
    const words = seg.split(/\s+/);
    let buf = '';
    for (const w of words) {
      if (w.length > limit) {
        if (buf) {
          pieces.push(buf);
          buf = '';
        }
        for (let offset = 0; offset < w.length; offset += limit) {
          const slice = w.slice(offset, offset + limit);
          if (slice.length === limit) {
            pieces.push(slice);
          } else {
            buf = slice;
          }
        }
      } else if (!buf) {
        buf = w;
      } else if (buf.length + 1 + w.length <= limit) {
        buf = `${buf} ${w}`;
      } else {
        pieces.push(buf);
        buf = w;
      }
    }
    if (buf) pieces.push(buf);
  }

  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (!current) {
      current = piece;
    } else if (current.length + 1 + piece.length <= limit) {
      current = `${current} ${piece}`;
    } else {
      chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 调用公共 MyMemory 免费接口依次翻译分片文本。 */
async function translateViaMyMemory(chunks: string[]): Promise<string> {
  const out: string[] = [];
  for (const chunk of chunks) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(chunk)}&langpair=en|zh-CN`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) {
      throw new Error(`MyMemory HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      responseStatus?: number;
      responseData?: { translatedText?: string };
    };
    const translated = data.responseData?.translatedText?.trim() ?? '';
    if (
      data.responseStatus !== 200 ||
      !translated ||
      translated.toUpperCase().includes('MYMEMORY WARNING')
    ) {
      throw new Error('MyMemory quota or status unavailable');
    }
    out.push(translated);
  }
  return out.join(' ');
}

/** 调用备用 Google gtx 免费翻译接口依次翻译分片文本。 */
async function translateViaGoogleGtx(chunks: string[]): Promise<string> {
  const out: string[] = [];
  for (const chunk of chunks) {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(chunk)}`;
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
      },
    });
    if (!resp.ok) {
      throw new Error(`Google gtx HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as unknown[];
    const segments = Array.isArray(data?.[0]) ? (data[0] as unknown[]) : [];
    const text = segments
      .map((item) => (Array.isArray(item) && typeof item[0] === 'string' ? item[0] : ''))
      .join('')
      .trim();
    if (!text) {
      throw new Error('Google gtx empty translation');
    }
    out.push(text);
  }
  return out.join(' ');
}

/** 当未开启联网或外部免费翻译接口不可用时，使用本地 ECDICT 词典拼装重点词汇速览兜底。 */
function buildLocalDictFallback(db: DatabaseSync, text: string, localOnly = false): string {
  const words = extractLocalVocab(
    db,
    [{ id: 'qt-local', blockId: 'qt', text }],
    'hide_basic',
    true
  );
  if (words.length === 0) {
    return localOnly
      ? '当前处于「仅本地离线」模式，不会向第三方翻译接口发送原文；如需整句中文可点上方「开启联网翻译」或使用 AI 语法精析。'
      : '当前离线或免费翻译接口暂不可用，请点击「AI 语法精析」或稍后重试。';
  }
  const glosses = words.slice(0, 8).map((w) => {
    const firstLine = (w.translation || '').split('\n')[0].trim();
    return `${w.word}: ${firstLine}`;
  });
  return `${localOnly ? '（本地词典速览）' : '（离线词典速览）'}${glosses.join('；')}`;
}

/** 执行选中英译中速览：默认仅查本地缓存与离线词典；仅当显式开启联网模式时才请求第三方公共翻译接口。 */
export async function quickTranslateEnToZh(
  db: DatabaseSync,
  rawText: string,
  options?: { allowOnline?: boolean }
): Promise<{ translation: string; engine: string; cached: boolean }> {
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    throw new Error('待翻译文本为空');
  }
  const clipped =
    normalized.length > MAX_TRANSLATE_CHARS
      ? normalized.slice(0, MAX_TRANSLATE_CHARS)
      : normalized;

  const cacheKey = `qt:${crypto.createHash('sha256').update(clipped).digest('hex')}`;
  const cachedRow = db
    .prepare('SELECT provider, result_json FROM analysis_cache WHERE cache_key = ?')
    .get(cacheKey) as { provider: string; result_json: string } | undefined;

  if (cachedRow) {
    try {
      const parsed = JSON.parse(cachedRow.result_json) as { translation?: string };
      if (parsed.translation) {
        return {
          translation: parsed.translation,
          engine: cachedRow.provider,
          cached: true,
        };
      }
    } catch {
      // ignore invalid cache row
    }
  }

  if (!options?.allowOnline) {
    return {
      translation: buildLocalDictFallback(db, clipped, true),
      engine: 'local_dict',
      cached: false,
    };
  }

  const chunks = splitIntoChunks(clipped);
  let translation = '';
  let engine = '';

  try {
    translation = await translateViaMyMemory(chunks);
    engine = 'MyMemory';
  } catch {
    try {
      translation = await translateViaGoogleGtx(chunks);
      engine = 'Google Translate';
    } catch {
      return {
        translation: buildLocalDictFallback(db, clipped, false),
        engine: 'local_dict',
        cached: false,
      };
    }
  }

  db.prepare(
    `INSERT INTO analysis_cache (cache_key, document_id, scope, provider, model, result_json, created_at)
     VALUES (?, 'quick-translate', 'quick_translate', ?, 'free', ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, provider = excluded.provider, created_at = excluded.created_at`
  ).run(cacheKey, engine, JSON.stringify({ translation }), new Date().toISOString());

  return { translation, engine, cached: false };
}
