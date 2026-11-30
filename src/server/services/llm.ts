import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppSettings,
  DeepAnalysisResponse,
  SentenceGrammar,
  SentenceItem,
  TermGlossaryItem,
  VocabFilterLevel,
  VocabItem,
} from '../../shared/types.js';
import {
  getBookmarkedWordSet,
  getMasteredSet,
  getTermGlossaryMap,
  normalizeTermKey,
  upsertTermGlossary,
} from '../db.js';
import { extractLocalVocab } from './vocab.js';

interface LLMWordPayload {
  word: string;
  lemma?: string;
  phonetic?: string;
  pos?: string;
  fullName?: string;
  domain?: string;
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

/** 构造用于技术文档与学术论文精读的结构化语法拆解及防误读术语提示词。 */
function buildPrompt(sentences: SentenceItem[], localWords: VocabItem[]): string {
  const sentJson = JSON.stringify(
    sentences.map((s) => ({ sentenceId: s.id, text: s.text })),
    null,
    2
  );
  const wordHints = localWords.slice(0, 35).map((w) => w.word);

  return `你是一位精通英文语法与计算机/科研学术文献的双语精读导师，面向正在精读英文技术文档与顶会论文的中文读者。
请分析以下英文句子，并严格返回 **合法 JSON**（不要包含任何额外说明文字）。

为了防止专业文献误读，在生成 "words" 数组时请特别注意以下 3 类高价值词汇（即使未出现在参考词表中也必须补充）：
1. **学术缩写与模型/方法专名**（如 LLMs、RLHF、CoT、MCTS、RAG、ReAct、LoRA）：务必结合语境写出正确的学科中文释义，绝不能按日常/法律等无关义直译（例如 LLMs 在深度学习论文中指“大型语言模型”，而非“法学硕士”），并在 fullName 给出英文全称；
2. **多词专业术语**（如 ablation study、inductive bias、zero-shot、reward shaping）：作为整体词条输出；
3. **熟词僻义 / 学科特指义**（如 grounding、hallucination、head、token、temperature）：给出当前文献语境下的精确学科义，并填写 domain（如 "AI / NLP"）。

重点词参考：${JSON.stringify(wordHints)}

待分析句子列表：
${sentJson}

请严格按以下 JSON 结构返回：
{
  "words": [
    {
      "word": "原文中的单词、缩写或专业术语短语",
      "lemma": "小写原型或术语归并形式",
      "phonetic": "国际音标（缩写或长短语可留空字符串）",
      "pos": "词性，如 n. / v. / adj. / adv. / 术语",
      "fullName": "如果是缩写或专有名词，给出英文全称（如 Large Language Model）；否则留空字符串",
      "domain": "所属学科或技术领域标签（如 AI / NLP、机器学习），通用词汇留空字符串",
      "contextMeaning": "该词或术语在当前文献语境中的精准简明中文释义",
      "isVerb": true,
      "verbTense": "如果是动词，写出当前句中的时态与语态（如：现在完成时 · 主动语态，或 过去分词作后置定语）；非动词留空字符串"
    }
  ],
  "sentences": [
    {
      "sentenceId": "必须原样对应输入中的 sentenceId",
      "translation": "结合学科背景的自然地道中文翻译（准确翻译专业术语，不可误译）",
      "structureSummary": "用一句中文概括主干与从句结构",
      "structureParts": [
        { "role": "主语 / 谓语 / 宾语 / 定语从句 / 状语从句 / 非谓语 等", "text": "对应英文片段", "note": "简要说明该成分作用" }
      ],
      "grammarPoints": [
        { "title": "核心语法点标题", "explanation": "通俗清晰的中文解释" }
      ],
      "phrases": [
        { "phrase": "固定短语或专业搭配", "meaning": "当前语境中文含义" }
      ]
    }
  ]
}`;
}

/** 从大模型响应文本中清洗代码块围栏并提取合法 JSON 对象。 */
function extractJsonObject<T = LLMRawPayload>(rawText: string): T {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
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

/** 判断大模型解析出的词汇是否属于值得自动沉淀进本机术语库的专业术语或熟词僻义。 */
function shouldPersistToGlossary(aw: LLMWordPayload, matchedLocal?: VocabItem): boolean {
  const raw = aw.word?.trim() ?? '';
  if (!raw || !aw.contextMeaning?.trim()) return false;
  if (raw.includes(' ') || raw.includes('-')) return true;
  if (aw.fullName?.trim() || aw.domain?.trim()) return true;
  if (/^[A-Z]{2,8}s?$/.test(raw)) return true;
  if (/^[A-Za-z0-9]+[A-Z][a-zA-Z0-9]*$/.test(raw)) return true;
  if (!matchedLocal) return true;
  return matchedLocal.difficultyLabel === '未收录' || matchedLocal.difficultyLabel === '专业术语';
}

/** 将大模型返回的语境释义/专业术语与本地词库词汇列表合并去重，并沉淀新发现的专业术语。 */
function mergeWordsWithAI(
  db: DatabaseSync,
  localWords: VocabItem[],
  aiWords: LLMWordPayload[],
  sentences: SentenceItem[]
): VocabItem[] {
  const masteredSet = getMasteredSet(db);
  const bookmarkedSet = getBookmarkedWordSet(db);
  const glossaryMap = getTermGlossaryMap(db);

  const aiMap = new Map<string, LLMWordPayload>();
  for (const w of aiWords) {
    if (!w.word) continue;
    const rawKey = w.word.trim().toLowerCase();
    const normKey = normalizeTermKey(w.word);
    aiMap.set(rawKey, w);
    aiMap.set(normKey, w);
    if (w.lemma) aiMap.set(w.lemma.trim().toLowerCase(), w);
  }

  const merged: VocabItem[] = localWords.map((lw) => {
    const normWord = normalizeTermKey(lw.word);
    const existingGlossary = glossaryMap.get(normWord) ?? glossaryMap.get(lw.lemma.toLowerCase());
    if (lw.source === 'glossary' && existingGlossary?.source === 'user') {
      return lw;
    }

    const ai =
      aiMap.get(lw.word.toLowerCase()) ??
      aiMap.get(normWord) ??
      aiMap.get(lw.lemma.toLowerCase());
    if (!ai) return lw;

    if (shouldPersistToGlossary(ai, lw)) {
      try {
        upsertTermGlossary(
          db,
          {
            displayTerm: ai.word.trim(),
            lemma: (ai.lemma || normWord).trim().toLowerCase(),
            fullName: ai.fullName?.trim() || lw.fullName || '',
            pos: ai.pos?.trim() || lw.pos || '',
            meaning: ai.contextMeaning?.trim() || lw.contextMeaning || '',
            domain: ai.domain?.trim() || lw.domain || '',
            source: 'ai',
          },
          { preserveUserOverride: true }
        );
      } catch {
        // 术语沉淀失败不阻断主分析响应
      }
    }

    return {
      ...lw,
      phonetic: lw.phonetic || ai.phonetic || '',
      pos: ai.pos || lw.pos,
      fullName: ai.fullName?.trim() || lw.fullName,
      domain: ai.domain?.trim() || lw.domain,
      contextMeaning: ai.contextMeaning?.trim() || lw.contextMeaning,
      isVerb: typeof ai.isVerb === 'boolean' ? ai.isVerb : lw.isVerb,
      verbTense: ai.verbTense?.trim() ? ai.verbTense.trim() : lw.verbTense,
      source: lw.source === 'glossary' ? 'glossary' : 'merged',
    };
  });

  const existingKeys = new Set(
    merged.flatMap((w) => [
      w.word.toLowerCase(),
      normalizeTermKey(w.word),
      w.lemma.toLowerCase(),
    ])
  );

  for (const aw of aiWords) {
    const rawWord = aw.word?.trim();
    if (!rawWord) continue;
    const lower = rawWord.toLowerCase();
    const normKey = normalizeTermKey(rawWord);
    const lemma = (aw.lemma || normKey || lower).trim().toLowerCase();
    if (existingKeys.has(lower) || existingKeys.has(normKey) || existingKeys.has(lemma)) continue;
    if (masteredSet.has(lemma) || masteredSet.has(lower) || masteredSet.has(normKey)) continue;

    if (shouldPersistToGlossary(aw)) {
      try {
        upsertTermGlossary(
          db,
          {
            displayTerm: rawWord,
            lemma,
            fullName: aw.fullName?.trim() ?? '',
            pos: aw.pos?.trim() ?? '',
            meaning: aw.contextMeaning?.trim() ?? '',
            domain: aw.domain?.trim() ?? '',
            source: 'ai',
          },
          { preserveUserOverride: true }
        );
      } catch {
        // ignore glossary persistence failure
      }
    }

    const escaped = rawWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matchedSent =
      sentences.find((s) => new RegExp(`\\b${escaped}\\b`, 'i').test(s.text)) ?? sentences[0];

    merged.push({
      word: rawWord,
      lemma,
      phonetic: aw.phonetic?.trim() ?? '',
      pos: aw.pos?.trim() ?? '',
      fullName: aw.fullName?.trim() || undefined,
      domain: aw.domain?.trim() || undefined,
      translation: aw.contextMeaning?.trim() ?? '',
      contextMeaning: aw.contextMeaning?.trim(),
      isVerb: Boolean(aw.isVerb),
      verbTense: aw.verbTense?.trim() || undefined,
      tags: [],
      difficultyLabel: aw.domain?.trim() ? `术语 · ${aw.domain.trim()}` : '语境重点',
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
    parsedPayload = extractJsonObject<LLMRawPayload>(rawText);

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

/** 单点结合上下文原句调用 AI 查询某个生词/缩写/专业术语的准确学科释义并写入本机术语库。 */
export async function lookupAcademicTermWithAI(
  db: DatabaseSync,
  settings: AppSettings,
  input: {
    word: string;
    sentenceText: string;
    forceRefresh?: boolean;
  }
): Promise<{ term: TermGlossaryItem; cached: boolean }> {
  const rawWord = input.word.replace(/\s+/g, ' ').trim();
  if (!rawWord) {
    throw new Error('缺少待解析的专业词汇');
  }
  const key = normalizeTermKey(rawWord);

  if (!input.forceRefresh) {
    const glossaryMap = getTermGlossaryMap(db);
    const existing = glossaryMap.get(key) ?? glossaryMap.get(rawWord.toLowerCase());
    if (existing) {
      return { term: existing, cached: true };
    }
  }

  const cfg = getActiveModelConfig(settings);
  if (!cfg.apiKey) {
    throw new Error(
      '尚未配置大模型 API Key。请先前往顶部「设置」填入 API Key，或点击「编辑释义」手动录入术语。'
    );
  }

  const prompt = `请结合下面英文原句的学科背景，精准解释指定词汇/缩写在该语境中的专业含义，并严格返回合法 JSON（不要附加解释）：
目标词汇/缩写: ${JSON.stringify(rawWord)}
所在英文原句: ${JSON.stringify(input.sentenceText.slice(0, 600))}

JSON 结构：
{
  "displayTerm": "规范显示形式（如缩写用单数原形 LLM 或原型术语）",
  "lemma": "小写原型",
  "fullName": "如果是缩写给出英文全称（如 Large Language Model），否则留空字符串",
  "pos": "词性（如 n. / v. / 术语）",
  "meaning": "结合原句学科语境的精准简明中文释义（避免无关常见义误译）",
  "domain": "所属领域标签（如 AI / NLP、机器学习、系统架构等）"
}`;

  const rawText =
    cfg.provider === 'gemini'
      ? await callGemini(cfg.apiKey, cfg.model, prompt)
      : await callOpenAICompat(cfg.baseUrl, cfg.apiKey, cfg.model, prompt);

  const parsed = extractJsonObject<{
    displayTerm?: string;
    lemma?: string;
    fullName?: string;
    pos?: string;
    meaning?: string;
    domain?: string;
  }>(rawText);

  const meaning = parsed.meaning?.trim();
  if (!meaning) {
    throw new Error('大模型未返回有效的术语释义，请重试或手动编辑。');
  }

  const saved = upsertTermGlossary(
    db,
    {
      termKey: key,
      displayTerm: parsed.displayTerm?.trim() || rawWord,
      lemma: (parsed.lemma?.trim() || key).toLowerCase(),
      fullName: parsed.fullName?.trim() ?? '',
      pos: parsed.pos?.trim() || '术语',
      meaning,
      domain: parsed.domain?.trim() || '学科术语',
      source: 'ai',
    },
    { preserveUserOverride: !input.forceRefresh }
  );

  return { term: saved, cached: false };
}
