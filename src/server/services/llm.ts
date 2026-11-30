import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppSettings,
  DeepAnalysisResponse,
  SentenceGrammar,
  SentenceItem,
  VocabFilterLevel,
  VocabItem,
} from '../../shared/types.js';
import { getBookmarkedWordSet, getMasteredSet } from '../db.js';
import { extractLocalVocab } from './vocab.js';

interface LLMWordPayload {
  word: string;
  lemma?: string;
  phonetic?: string;
  pos?: string;
  contextMeaning?: string;
  isVerb?: boolean;
  verbTense?: string;
}

interface LLMSentencePayload {
  sentenceId: string;
  translation: string;
  structureSummary?: string;
  structureParts?: Array<{ role: string; text: string; note?: string }>;
  grammarPoints?: Array<{ title: string; explanation: string }>;
  phrases?: Array<{ phrase: string; meaning: string }>;
}

interface LLMRawPayload {
  words?: LLMWordPayload[];
  sentences?: LLMSentencePayload[];
}

/** 根据当前系统设置提取生效的大模型厂商、模型名称、API Key 与端点地址。 */
function getActiveModelConfig(settings: AppSettings) {
  if (settings.llmProvider === 'gemini') {
    return {
      provider: 'gemini' as const,
      apiKey: settings.geminiApiKey.trim(),
      model: settings.geminiModel.trim() || 'gemini-2.5-flash',
      baseUrl: '',
    };
  }
  return {
    provider: 'openai_compat' as const,
    apiKey: settings.openaiApiKey.trim(),
    model: settings.openaiModel.trim() || 'deepseek-chat',
    baseUrl: (settings.openaiBaseUrl.trim() || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
  };
}

/** 构造用于英文语法拆解与语境词汇分析的结构化提示词。 */
function buildPrompt(sentences: SentenceItem[], localWords: VocabItem[]): string {
  const sentJson = JSON.stringify(
    sentences.map((s) => ({ sentenceId: s.id, text: s.text })),
    null,
    2
  );
  const wordHints = localWords.slice(0, 35).map((w) => w.word);

  return `你是一位专业且耐心的英文精读导师，面向英语基础较弱、正在阅读英文文档或备考雅思的中文学习者。
请分析以下英文句子，并严格返回 **合法 JSON**（不要包含任何额外说明文字）。

重点词参考（也可补充句子里其他关键难词或核心动词）：${JSON.stringify(wordHints)}

待分析句子列表：
${sentJson}

请严格按以下 JSON 结构返回：
{
  "words": [
    {
      "word": "原文中的单词拼写",
      "lemma": "小写原型",
      "phonetic": "国际音标，如 /dɪˈlɪbərət/",
      "pos": "词性，如 v. / n. / adj. / adv.",
      "contextMeaning": "该词在当前语境中的精准简明中文释义",
      "isVerb": true,
      "verbTense": "如果是动词，写出当前句中的时态与语态（如：现在完成时 · 主动语态，或 过去分词作后置定语）；非动词留空字符串"
    }
  ],
  "sentences": [
    {
      "sentenceId": "必须原样对应输入中的 sentenceId",
      "translation": "自然地道的整句中文翻译",
      "structureSummary": "用一句中文概括主干与从句结构",
      "structureParts": [
        { "role": "主语 / 谓语 / 宾语 / 定语从句 / 状语从句 / 非谓语 等", "text": "对应英文片段", "note": "简要说明该成分作用" }
      ],
      "grammarPoints": [
        { "title": "核心语法点标题", "explanation": "通俗清晰的中文解释" }
      ],
      "phrases": [
        { "phrase": "固定短语或搭配", "meaning": "中文含义" }
      ]
    }
  ]
}`;
}

/** 从大模型响应文本中清洗代码块围栏并提取合法 JSON 对象。 */
function extractJsonObject(rawText: string): LLMRawPayload {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as LLMRawPayload;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as LLMRawPayload;
    }
    throw new Error('模型返回的 JSON 格式无法解析，请重试或更换支持 JSON 输出的模型。');
  }
}

/** 调用 OpenAI 兼容聊天补全接口（仅允许 http/https 协议地址）。 */
async function callOpenAICompat(
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: string
): Promise<string> {
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error('Base URL 必须以 http:// 或 https:// 开头。');
  }
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: 'You are a precise English grammar and vocabulary tutor. Output valid JSON only.',
        },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`OpenAI 兼容接口请求失败（HTTP ${resp.status}）：${body.slice(0, 220)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error('大模型返回内容为空，请检查模型名称与配额。');
  }
  return content;
}

/** 调用 Google Gemini 原生内容生成接口执行结构化 JSON 响应。 */
async function callGemini(apiKey: string, model: string, prompt: string): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Gemini 接口请求失败（HTTP ${resp.status}）：${body.slice(0, 220)}`);
  }

  const data = (await resp.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error('Gemini 返回内容为空，请检查 Key 与模型名称。');
  }
  return text;
}

/** 测试当前配置的大模型接口连通性与 Key 有效性。 */
export async function testLLMConnection(settings: AppSettings): Promise<{
  ok: boolean;
  provider: string;
  model: string;
  reply: string;
}> {
  const cfg = getActiveModelConfig(settings);
  if (!cfg.apiKey) {
    throw new Error('请先填写对应服务商的 API Key。');
  }

  const prompt = 'Reply with a single JSON object: {"status":"ok"}';
  const raw =
    cfg.provider === 'gemini'
      ? await callGemini(cfg.apiKey, cfg.model, prompt)
      : await callOpenAICompat(cfg.baseUrl, cfg.apiKey, cfg.model, prompt);

  return {
    ok: true,
    provider: cfg.provider,
    model: cfg.model,
    reply: raw.slice(0, 120),
  };
}

/** 将大模型返回的语境释义/动词时态与本地 ECDICT 词汇列表合并去重。 */
function mergeWordsWithAI(
  db: DatabaseSync,
  localWords: VocabItem[],
  aiWords: LLMWordPayload[],
  sentences: SentenceItem[]
): VocabItem[] {
  const masteredSet = getMasteredSet(db);
  const bookmarkedSet = getBookmarkedWordSet(db);

  const aiMap = new Map<string, LLMWordPayload>();
  for (const w of aiWords) {
    if (!w.word) continue;
    aiMap.set(w.word.toLowerCase(), w);
    if (w.lemma) aiMap.set(w.lemma.toLowerCase(), w);
  }

  const merged: VocabItem[] = localWords.map((lw) => {
    const ai = aiMap.get(lw.word.toLowerCase()) ?? aiMap.get(lw.lemma.toLowerCase());
    if (!ai) return lw;
    return {
      ...lw,
      phonetic: lw.phonetic || ai.phonetic || '',
      pos: ai.pos || lw.pos,
      contextMeaning: ai.contextMeaning || undefined,
      isVerb: typeof ai.isVerb === 'boolean' ? ai.isVerb : lw.isVerb,
      verbTense: ai.verbTense?.trim() ? ai.verbTense.trim() : lw.verbTense,
      source: 'merged',
    };
  });

  const existingKeys = new Set(
    merged.flatMap((w) => [w.word.toLowerCase(), w.lemma.toLowerCase()])
  );

  for (const aw of aiWords) {
    const lower = aw.word?.trim().toLowerCase();
    const lemma = (aw.lemma || lower || '').trim().toLowerCase();
    if (!lower || existingKeys.has(lower) || existingKeys.has(lemma)) continue;
    if (masteredSet.has(lemma) || masteredSet.has(lower)) continue;

    const matchedSent =
      sentences.find((s) => new RegExp(`\\b${lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(s.text)) ??
      sentences[0];

    merged.push({
      word: aw.word.trim(),
      lemma,
      phonetic: aw.phonetic?.trim() ?? '',
      pos: aw.pos?.trim() ?? '',
      translation: aw.contextMeaning?.trim() ?? '',
      contextMeaning: aw.contextMeaning?.trim(),
      isVerb: Boolean(aw.isVerb),
      verbTense: aw.verbTense?.trim() || undefined,
      tags: [],
      difficultyLabel: '语境重点',
      count: 1,
      sentenceIds: matchedSent ? [matchedSent.id] : [],
      exampleSentence: matchedSent?.text ?? '',
      exampleSentenceId: matchedSent?.id ?? '',
      isMastered: false,
      isBookmarked: bookmarkedSet.has(lemma) || bookmarkedSet.has(lower),
      source: 'ai',
    });
  }

  return merged;
}

/** 对指定句子范围执行深度语法精析（命中 SQLite 缓存时零 Token 返回）。 */
export async function runDeepAnalysis(
  db: DatabaseSync,
  settings: AppSettings,
  input: {
    documentId: string;
    scope: string;
    sentences: SentenceItem[];
    filterLevel: VocabFilterLevel;
    forceRefresh?: boolean;
  }
): Promise<DeepAnalysisResponse> {
  const cfg = getActiveModelConfig(settings);
  if (!cfg.apiKey) {
    throw new Error(
      '尚未配置大模型 API Key。请先前往顶部「设置」填入 OpenAI 兼容（如 DeepSeek）或 Gemini API Key。'
    );
  }

  const localWords = extractLocalVocab(db, input.sentences, input.filterLevel);

  const cacheKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        documentId: input.documentId,
        scope: input.scope,
        sentences: input.sentences.map((s) => `${s.id}:${s.text}`),
        provider: cfg.provider,
        model: cfg.model,
        engineMode: settings.engineMode,
      })
    )
    .digest('hex');

  let parsedPayload: LLMRawPayload | null = null;
  let cached = false;

  if (!input.forceRefresh) {
    const cachedRow = db
      .prepare('SELECT result_json FROM analysis_cache WHERE cache_key = ?')
      .get(cacheKey) as { result_json: string } | undefined;
    if (cachedRow) {
      try {
        parsedPayload = JSON.parse(cachedRow.result_json) as LLMRawPayload;
        cached = true;
      } catch {
        parsedPayload = null;
      }
    }
  }

  if (!parsedPayload) {
    const prompt = buildPrompt(input.sentences, localWords);
    const rawText =
      cfg.provider === 'gemini'
        ? await callGemini(cfg.apiKey, cfg.model, prompt)
        : await callOpenAICompat(cfg.baseUrl, cfg.apiKey, cfg.model, prompt);
    parsedPayload = extractJsonObject(rawText);

    db.prepare(
      `INSERT INTO analysis_cache (cache_key, document_id, scope, provider, model, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, created_at = excluded.created_at`
    ).run(
      cacheKey,
      input.documentId,
      input.scope,
      cfg.provider,
      cfg.model,
      JSON.stringify(parsedPayload),
      new Date().toISOString()
    );
  }

  const aiWords = Array.isArray(parsedPayload.words) ? parsedPayload.words : [];
  const aiSentences = Array.isArray(parsedPayload.sentences) ? parsedPayload.sentences : [];

  const sentenceMap = new Map(aiSentences.map((s) => [s.sentenceId, s]));
  const normalizedSentences: SentenceGrammar[] = input.sentences.map((s, idx) => {
    const hit = sentenceMap.get(s.id) ?? aiSentences[idx];
    return {
      sentenceId: s.id,
      sentenceText: s.text,
      translation: hit?.translation ?? '（暂无译文）',
      structureSummary: hit?.structureSummary ?? '',
      structureParts: Array.isArray(hit?.structureParts) ? hit.structureParts : [],
      grammarPoints: Array.isArray(hit?.grammarPoints) ? hit.grammarPoints : [],
      phrases: Array.isArray(hit?.phrases) ? hit.phrases : [],
      cached,
      source: 'ai',
    };
  });

  const mergedWords = mergeWordsWithAI(db, localWords, aiWords, input.sentences);

  return {
    words: mergedWords,
    sentences: normalizedSentences,
    cached,
    provider: cfg.provider,
    model: cfg.model,
  };
}
