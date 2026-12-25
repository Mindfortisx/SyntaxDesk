import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSecureDir, ensureSecureFile, getDataDir, getDefaultDbPath } from './paths.js';
import type {
  AppNavTab,
  AppSettings,
  BookmarkCreateInput,
  BookmarkItem,
  DictStats,
  DocWebPoint,
  DocumentBlock,
  DocumentChapter,
  DocumentDetail,
  DocumentSourceType,
  DocumentSummary,
  MasteredWordItem,
  NoteCreateInput,
  NoteItem,
  NoteUpdateInput,
  ReadingSession,
  TermGlossaryItem,
  WebScrollPoint,
} from '../shared/types.js';
import { countEnglishWords, countSentences, parsePlainTextToBlocks } from './services/ingest.js';
import {
  DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_NOTES,
  DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
} from '../shared/shortcuts.js';
import {
  clearKeyDecryptFailureFlag,
  decryptSettingSecrets,
  encryptSettingSecrets,
  hasRawPlaintextSecrets,
} from './services/secretStore.js';

export const DEFAULT_SETTINGS: AppSettings = {
  analysisMode: 'light_ondemand',
  engineMode: 'hybrid_saving',
  llmProvider: 'openai_compat',
  openaiBaseUrl: 'https://api.deepseek.com/v1',
  openaiApiKey: '',
  openaiModel: 'deepseek-chat',
  geminiApiKey: '',
  geminiModel: 'gemini-2.5-flash',
  defaultVocabFilter: 'hide_basic',
  quickTranslateMode: 'local_only',
  speechRate: 1.0,
  speechVoice: '',
  ocrMode: process.platform === 'darwin' ? 'mac_vision' : 'cloud_vlm',
  hybridTtsEngine: 'edge',
  edgeTtsVoice: 'en-US-AriaNeural',
  cloudTtsProvider: 'openai',
  cloudTtsBaseUrl: '',
  cloudTtsApiKey: '',
  cloudTtsModel: 'tts-1',
  cloudTtsVoice: 'alloy',
  geminiTtsVoice: 'Kore',
  ttsFallbackToCloud: false,
  macTtsVoice: '',
  shortcutToggleNotes: DEFAULT_SHORTCUT_TOGGLE_NOTES,
  shortcutToggleSidebars: DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  shortcutToggleLeftSidebar: DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  shortcutToggleRightSidebar: DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  onboardingCompleted: false,
  readerTipsDismissed: false,
  lastUpdateCheckAt: '',
  skippedUpdateVersion: '',
};

const SAMPLE_ARTICLE_TITLE = 'How Deep Reading Reshapes Analytical Thinking';
const SAMPLE_ARTICLE_TEXT = `# How Deep Reading Reshapes Analytical Thinking

In an era dominated by rapid scrolling, deep reading has become an increasingly deliberate discipline. Researchers who have investigated cognitive habits across universities argue that sustained attention allows readers to evaluate complex arguments rather than merely absorbing isolated headlines.

When students encounter unfamiliar academic prose, they often struggle not because individual words are completely obscure, but because subordinate clauses suspend the main point across several lines. By breaking a dense sentence into its core subject, verb, and modifiers, a learner gradually builds the structural intuition required for fluent comprehension.

Consider how urban planners have redesigned coastal cities over the past two decades. Although concrete seawalls initially seemed like the most straightforward defense against rising tides, engineers later realized that restored wetlands could absorb storm surges far more effectively while simultaneously reviving local ecosystems.`;

/** 初始化 SQLite 数据库连接，建表并执行兼容老库的无损字段迁移。 */
export function createDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    ensureSecureDir(path.dirname(dbPath));
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    ensureSecureFile(dbPath);
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS dictionary (
      word TEXT PRIMARY KEY,
      phonetic TEXT NOT NULL DEFAULT '',
      definition TEXT NOT NULL DEFAULT '',
      translation TEXT NOT NULL DEFAULT '',
      pos TEXT NOT NULL DEFAULT '',
      collins INTEGER NOT NULL DEFAULT 0,
      oxford INTEGER NOT NULL DEFAULT 0,
      tag TEXT NOT NULL DEFAULT '',
      bnc INTEGER NOT NULL DEFAULT 0,
      frq INTEGER NOT NULL DEFAULT 0,
      exchange TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_dictionary_tag ON dictionary(tag);

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      blocks_json TEXT NOT NULL,
      chapters_json TEXT NOT NULL DEFAULT '[]',
      word_count INTEGER NOT NULL DEFAULT 0,
      sentence_count INTEGER NOT NULL DEFAULT 0,
      progress_ratio REAL NOT NULL DEFAULT 0,
      last_sentence_id TEXT,
      last_scroll_y REAL NOT NULL DEFAULT 0,
      original_file_name TEXT NOT NULL DEFAULT '',
      original_file_ext TEXT NOT NULL DEFAULT '',
      original_file_mime TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS analysis_cache (
      cache_key TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mastered_words (
      lemma TEXT PRIMARY KEY,
      word_sample TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      key_text TEXT NOT NULL,
      lemma TEXT,
      phonetic TEXT,
      verb_info TEXT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      sentence_text TEXT NOT NULL,
      document_id TEXT NOT NULL,
      document_title TEXT NOT NULL,
      sentence_id TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      srs_interval INTEGER NOT NULL DEFAULT 0,
      srs_repetitions INTEGER NOT NULL DEFAULT 0,
      srs_ease REAL NOT NULL DEFAULT 2.5,
      srs_next_review_at TEXT NOT NULL DEFAULT '',
      srs_last_reviewed_at TEXT,
      srs_lapses INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_bookmarks_kind ON bookmarks(kind);
    CREATE INDEX IF NOT EXISTS idx_bookmarks_doc ON bookmarks(document_id);

    CREATE TABLE IF NOT EXISTS review_logs (
      id TEXT PRIMARY KEY,
      bookmark_id TEXT NOT NULL,
      rating TEXT NOT NULL,
      interval_before INTEGER NOT NULL DEFAULT 0,
      interval_after INTEGER NOT NULL DEFAULT 0,
      reviewed_day TEXT NOT NULL,
      reviewed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_review_logs_day ON review_logs(reviewed_day);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      document_id TEXT,
      document_title TEXT NOT NULL DEFAULT '',
      source_url TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_notes_doc ON notes(document_id);
    CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at);

    CREATE TABLE IF NOT EXISTS term_glossary (
      term_key TEXT PRIMARY KEY,
      display_term TEXT NOT NULL,
      lemma TEXT NOT NULL DEFAULT '',
      full_name TEXT NOT NULL DEFAULT '',
      pos TEXT NOT NULL DEFAULT '',
      meaning TEXT NOT NULL,
      domain TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'ai',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_term_glossary_lemma ON term_glossary(lemma);
  `);

  const docColumns = db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>;
  if (!docColumns.some((col) => col.name === 'chapters_json')) {
    db.exec(`ALTER TABLE documents ADD COLUMN chapters_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!docColumns.some((col) => col.name === 'last_scroll_y')) {
    db.exec(`ALTER TABLE documents ADD COLUMN last_scroll_y REAL NOT NULL DEFAULT 0`);
  }
  if (!docColumns.some((col) => col.name === 'original_file_name')) {
    db.exec(`ALTER TABLE documents ADD COLUMN original_file_name TEXT NOT NULL DEFAULT ''`);
  }
  if (!docColumns.some((col) => col.name === 'original_file_ext')) {
    db.exec(`ALTER TABLE documents ADD COLUMN original_file_ext TEXT NOT NULL DEFAULT ''`);
  }
  if (!docColumns.some((col) => col.name === 'original_file_mime')) {
    db.exec(`ALTER TABLE documents ADD COLUMN original_file_mime TEXT NOT NULL DEFAULT ''`);
  }

  const bmColumns = db.prepare('PRAGMA table_info(bookmarks)').all() as Array<{ name: string }>;
  const bmColNames = new Set(bmColumns.map((c) => c.name));
  const bmMigrations: Array<[string, string]> = [
    ['srs_interval', 'INTEGER NOT NULL DEFAULT 0'],
    ['srs_repetitions', 'INTEGER NOT NULL DEFAULT 0'],
    ['srs_ease', 'REAL NOT NULL DEFAULT 2.5'],
    ['srs_next_review_at', "TEXT NOT NULL DEFAULT ''"],
    ['srs_last_reviewed_at', 'TEXT'],
    ['srs_lapses', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, def] of bmMigrations) {
    if (!bmColNames.has(col)) {
      db.exec(`ALTER TABLE bookmarks ADD COLUMN ${col} ${def}`);
    }
  }
  db.exec(`UPDATE bookmarks SET srs_next_review_at = created_at WHERE srs_next_review_at = ''`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bookmarks_next_review ON bookmarks(srs_next_review_at)`);

  seedInitialData(db);
  seedDefaultAcademicGlossary(db);
  return db;
}

/** 当数据库为全新空库时写入默认配置与内置英文精读示例文档。 */
function seedInitialData(db: DatabaseSync) {
  const settingsCount = db.prepare('SELECT COUNT(*) AS cnt FROM settings').get() as { cnt: number };
  if (settingsCount.cnt === 0) {
    saveSettings(db, DEFAULT_SETTINGS);
  }

  const docCount = db.prepare('SELECT COUNT(*) AS cnt FROM documents').get() as { cnt: number };
  if (docCount.cnt === 0) {
    const blocks = parsePlainTextToBlocks(SAMPLE_ARTICLE_TEXT);
    insertDocument(db, {
      id: 'sample-deep-reading',
      title: SAMPLE_ARTICLE_TITLE,
      sourceType: 'sample',
      sourceRef: 'Built-in IELTS Practice Passage',
      blocks,
    });
  }
}

/** 读取并合并全局应用设置，解密安全钥匙串密钥，并对未引导过的老库自动标记完成向导。 */
export function getSettings(db: DatabaseSync): AppSettings {
  const row = db
    .prepare('SELECT value_json FROM settings WHERE key = ?')
    .get('app_settings') as { value_json: string } | undefined;
  if (!row) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(row.value_json) as Partial<AppSettings>;
    const merged: AppSettings = { ...DEFAULT_SETTINGS, ...parsed };
    const { settings: decrypted, needsReencrypt } = decryptSettingSecrets(merged);

    if (parsed.onboardingCompleted === undefined) {
      const hasCustomDocs = db
        .prepare("SELECT 1 FROM documents WHERE id != 'sample-deep-reading' LIMIT 1")
        .get();
      if (
        hasCustomDocs ||
        Boolean(decrypted.openaiApiKey || decrypted.geminiApiKey || decrypted.cloudTtsApiKey)
      ) {
        decrypted.onboardingCompleted = true;
      }
    }

    if (needsReencrypt) {
      try {
        const encrypted = encryptSettingSecrets(decrypted);
        db.prepare(
          `INSERT INTO settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
        ).run('app_settings', JSON.stringify(encrypted));
      } catch {
        // 补加密失败时不阻断读取，并保留明文标记由存储安全接口如实上报
      }
    }

    return decrypted;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** 检查数据库中实际存储的设置 JSON 是否包含未经钥匙串加密的明文密钥。 */
export function hasPlaintextSecretsInDb(db: DatabaseSync): boolean {
  const row = db
    .prepare('SELECT value_json FROM settings WHERE key = ?')
    .get('app_settings') as { value_json: string } | undefined;
  if (!row) return false;
  try {
    const parsed = JSON.parse(row.value_json) as Partial<AppSettings>;
    return hasRawPlaintextSecrets(parsed);
  } catch {
    return false;
  }
}

/** 局部合并并加密敏感密钥后持久化应用设置到 SQLite。 */
export function saveSettings(db: DatabaseSync, partial: Partial<AppSettings>): AppSettings {
  const current = getSettings(db);
  const merged: AppSettings = { ...current, ...partial };
  if (
    partial.openaiApiKey !== undefined ||
    partial.geminiApiKey !== undefined ||
    partial.cloudTtsApiKey !== undefined
  ) {
    clearKeyDecryptFailureFlag();
  }
  const encrypted = encryptSettingSecrets(merged);
  db.prepare(
    `INSERT INTO settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
  ).run('app_settings', JSON.stringify(encrypted));
  return merged;
}

/** 新增一篇精读文档到书架数据库并返回完整详情。 */
export function insertDocument(
  db: DatabaseSync,
  input: {
    id?: string;
    title: string;
    sourceType: DocumentSourceType;
    sourceRef?: string;
    blocks: DocumentBlock[];
    chapters?: DocumentChapter[];
    originalFileName?: string;
    originalFileExt?: string;
    originalFileMime?: string;
  }
): DocumentDetail {
  const id = input.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const wordCount = countEnglishWords(input.blocks);
  const sentenceCount = countSentences(input.blocks);
  const sourceRef = input.sourceRef ?? '';
  const chapters = input.chapters ?? [];
  const originalFileName = input.originalFileName ?? '';
  const originalFileExt = input.originalFileExt ?? '';
  const originalFileMime = input.originalFileMime ?? '';

  db.prepare(
    `INSERT INTO documents (
      id, title, source_type, source_ref, blocks_json, chapters_json, word_count, sentence_count,
      progress_ratio, last_sentence_id, last_scroll_y,
      original_file_name, original_file_ext, original_file_mime,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.title,
    input.sourceType,
    sourceRef,
    JSON.stringify(input.blocks),
    JSON.stringify(chapters),
    wordCount,
    sentenceCount,
    originalFileName,
    originalFileExt,
    originalFileMime,
    now,
    now
  );

  return {
    id,
    title: input.title,
    sourceType: input.sourceType,
    sourceRef,
    blocks: input.blocks,
    chapters,
    wordCount,
    sentenceCount,
    progressRatio: 0,
    lastSentenceId: null,
    lastScrollY: 0,
    originalFileName,
    originalFileExt,
    originalFileMime,
    createdAt: now,
    updatedAt: now,
  };
}

/** 按最近更新时间倒序列出书架上的文档摘要。 */
export function listDocuments(db: DatabaseSync): DocumentSummary[] {
  const rows = db
    .prepare(
      `SELECT id, title, source_type, source_ref, word_count, sentence_count,
              progress_ratio, last_sentence_id, last_scroll_y,
              original_file_name, original_file_ext, original_file_mime,
              created_at, updated_at
       FROM documents
       ORDER BY updated_at DESC`
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    title: String(r.title),
    sourceType: r.source_type as DocumentSourceType,
    sourceRef: String(r.source_ref ?? ''),
    wordCount: Number(r.word_count ?? 0),
    sentenceCount: Number(r.sentence_count ?? 0),
    progressRatio: Number(r.progress_ratio ?? 0),
    lastSentenceId: r.last_sentence_id ? String(r.last_sentence_id) : null,
    lastScrollY: Number(r.last_scroll_y ?? 0),
    originalFileName: String(r.original_file_name ?? ''),
    originalFileExt: String(r.original_file_ext ?? ''),
    originalFileMime: String(r.original_file_mime ?? ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

/** 按 ID 查询单篇文档的完整段落与章节结构。 */
export function getDocumentById(db: DatabaseSync, id: string): DocumentDetail | null {
  const r = db
    .prepare(
      `SELECT id, title, source_type, source_ref, blocks_json, chapters_json, word_count, sentence_count,
              progress_ratio, last_sentence_id, last_scroll_y,
              original_file_name, original_file_ext, original_file_mime,
              created_at, updated_at
       FROM documents WHERE id = ?`
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!r) return null;

  let chapters: DocumentChapter[] = [];
  try {
    chapters = JSON.parse(String(r.chapters_json ?? '[]')) as DocumentChapter[];
  } catch {
    chapters = [];
  }

  return {
    id: String(r.id),
    title: String(r.title),
    sourceType: r.source_type as DocumentSourceType,
    sourceRef: String(r.source_ref ?? ''),
    blocks: JSON.parse(String(r.blocks_json)) as DocumentBlock[],
    chapters,
    wordCount: Number(r.word_count ?? 0),
    sentenceCount: Number(r.sentence_count ?? 0),
    progressRatio: Number(r.progress_ratio ?? 0),
    lastSentenceId: r.last_sentence_id ? String(r.last_sentence_id) : null,
    lastScrollY: Number(r.last_scroll_y ?? 0),
    originalFileName: String(r.original_file_name ?? ''),
    originalFileExt: String(r.original_file_ext ?? ''),
    originalFileMime: String(r.original_file_mime ?? ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/** 仅更新文档关联的原始文件元信息（保留既有正文块、章节、笔记与收藏记录）。 */
export function updateDocumentOriginalMeta(
  db: DatabaseSync,
  id: string,
  meta: {
    originalFileName: string;
    originalFileExt: string;
    originalFileMime: string;
  }
): DocumentDetail | null {
  const now = new Date().toISOString();
  const res = db
    .prepare(
      `UPDATE documents
       SET original_file_name = ?, original_file_ext = ?, original_file_mime = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(meta.originalFileName, meta.originalFileExt, meta.originalFileMime, now, id);
  if (res.changes === 0) return null;
  return getDocumentById(db, id);
}

/** 更新文档阅读进度百分比、最后停留句子 ID 与纵向滚动位置。 */
export function updateDocumentProgress(
  db: DatabaseSync,
  id: string,
  progressRatio: number,
  lastSentenceId: string | null,
  lastScrollY?: number
): boolean {
  const now = new Date().toISOString();
  const clamped = Math.max(0, Math.min(1, progressRatio));
  const safeScrollY =
    typeof lastScrollY === 'number' && Number.isFinite(lastScrollY) ? Math.max(0, lastScrollY) : 0;
  const res = db
    .prepare(
      `UPDATE documents
       SET progress_ratio = ?, last_sentence_id = ?, last_scroll_y = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(clamped, lastSentenceId ?? null, safeScrollY, now, id);
  return res.changes > 0;
}

/** 删除指定文档及其关联的 AI 语法解析缓存。 */
export function deleteDocument(db: DatabaseSync, id: string): boolean {
  db.prepare('DELETE FROM analysis_cache WHERE document_id = ?').run(id);
  const res = db.prepare('DELETE FROM documents WHERE id = ?').run(id);
  return res.changes > 0;
}

/** 规范化比对文本中的连续空白，用于文档改写后重对齐章节与收藏原句。 */
function normalizeMatchText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** 在文档正文重排后，依据原章节标题、块内容或存活句锚点重映射各章节边界并保持连续有效索引。 */
function remapDocumentChapters(
  oldBlocks: DocumentBlock[],
  oldChapters: DocumentChapter[],
  newBlocks: DocumentBlock[]
): DocumentChapter[] {
  if (oldChapters.length === 0 || newBlocks.length === 0) {
    return [];
  }

  /** 在新块序列指定下界起查找同时匹配或近似匹配某旧块的索引。 */
  const findAnchoredIndex = (ch: DocumentChapter, minIdx: number): number | null => {
    const oldStart = oldBlocks[ch.startBlockIndex];
    const targetTitle = normalizeMatchText(ch.title);
    const oldStartText = oldStart ? normalizeMatchText(oldStart.text) : '';

    // 优先 1：匹配旧章节首块内容，或同文本的标题块（h1/h2/h3）
    for (let j = minIdx; j < newBlocks.length; j += 1) {
      const nb = newBlocks[j];
      const nText = normalizeMatchText(nb.text);
      if (oldStart && nb.type === oldStart.type && nText === oldStartText) {
        return j;
      }
      if (targetTitle && (nb.type === 'h1' || nb.type === 'h2' || nb.type === 'h3') && nText === targetTitle) {
        return j;
      }
    }

    // 优先 2：若首块已被微调，用本章其余块或句子锚点向前反推该章起点
    const upperOld = Math.min(oldBlocks.length - 1, ch.endBlockIndex);
    for (let bi = ch.startBlockIndex + 1; bi <= upperOld; bi += 1) {
      const ob = oldBlocks[bi];
      const obText = normalizeMatchText(ob.text);
      const firstSentenceText = ob.sentences[0] ? normalizeMatchText(ob.sentences[0].text) : '';
      for (let j = minIdx; j < newBlocks.length; j += 1) {
        const nb = newBlocks[j];
        const exactBlock = nb.type === ob.type && normalizeMatchText(nb.text) === obText;
        const matchedSentence =
          Boolean(firstSentenceText) &&
          nb.sentences.some((s) => normalizeMatchText(s.text) === firstSentenceText);
        if (exactBlock || matchedSentence) {
          if (
            bi === ch.startBlockIndex + 1 &&
            j - 1 >= minIdx &&
            (newBlocks[j - 1].type === 'h1' || newBlocks[j - 1].type === 'h2' || newBlocks[j - 1].type === 'h3')
          ) {
            return j - 1;
          }
          return j;
        }
      }
    }

    return null;
  };

  const remapped: DocumentChapter[] = [];
  let nextMinIdx = 0;

  for (let cIdx = 0; cIdx < oldChapters.length; cIdx += 1) {
    const ch = oldChapters[cIdx];
    if (nextMinIdx >= newBlocks.length) break;

    let startIdx: number;
    if (cIdx === 0) {
      // 在文章开头插入新段落时归入第 1 章，避免首章之前出现章节外的孤立内容
      startIdx = 0;
    } else {
      const anchored = findAnchoredIndex(ch, nextMinIdx);
      if (anchored !== null) {
        startIdx = anchored;
      } else {
        const ratio = ch.startBlockIndex / Math.max(1, oldBlocks.length);
        startIdx = Math.max(nextMinIdx, Math.min(newBlocks.length - 1, Math.round(ratio * newBlocks.length)));
      }
    }

    remapped.push({
      id: ch.id,
      title: ch.title,
      startBlockIndex: startIdx,
      endBlockIndex: startIdx,
    });
    nextMinIdx = startIdx + 1;
  }

  for (let i = 0; i < remapped.length; i += 1) {
    remapped[i].endBlockIndex =
      i < remapped.length - 1 ? remapped[i + 1].startBlockIndex - 1 : newBlocks.length - 1;
  }

  return remapped;
}

/** 正文重分句后按唯一文本匹配重新绑定该文档已有收藏的 sentence_id；已删除或无法唯一匹配时置空并保留原句摘录。 */
function remapDocumentBookmarks(
  db: DatabaseSync,
  documentId: string,
  newBlocks: DocumentBlock[]
): void {
  const rows = db
    .prepare('SELECT id, sentence_id, sentence_text FROM bookmarks WHERE document_id = ?')
    .all(documentId) as Array<{ id: string; sentence_id: string; sentence_text: string }>;
  if (rows.length === 0) return;

  const sentenceIdsByText = new Map<string, string[]>();
  for (const block of newBlocks) {
    for (const s of block.sentences) {
      const key = normalizeMatchText(s.text);
      if (!key) continue;
      const list = sentenceIdsByText.get(key);
      if (list) list.push(s.id);
      else sentenceIdsByText.set(key, [s.id]);
    }
  }

  const updateStmt = db.prepare('UPDATE bookmarks SET sentence_id = ? WHERE id = ?');
  for (const row of rows) {
    const key = normalizeMatchText(row.sentence_text);
    const hits = key ? sentenceIdsByText.get(key) ?? [] : [];
    const nextSentenceId = hits.length === 1 ? hits[0] : '';
    if (nextSentenceId !== row.sentence_id) {
      updateStmt.run(nextSentenceId, row.id);
    }
  }
}

/** 更新文档标题、来源链接或正文块内容（正文变动时重映射章节、重对齐收藏原句并清理旧分析缓存）。 */
export function updateDocument(
  db: DatabaseSync,
  id: string,
  patch: {
    title?: string;
    sourceRef?: string;
    blocks?: DocumentBlock[];
  }
): DocumentDetail | null {
  const existing = getDocumentById(db, id);
  if (!existing) return null;

  const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
  if (!nextTitle) {
    throw new Error('文档标题不能为空。');
  }
  const nextSourceRef =
    patch.sourceRef !== undefined ? patch.sourceRef.trim() : existing.sourceRef;
  const now = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    if (patch.blocks) {
      const wordCount = countEnglishWords(patch.blocks);
      const sentenceCount = countSentences(patch.blocks);
      const nextChapters = remapDocumentChapters(existing.blocks, existing.chapters, patch.blocks);
      db.prepare(
        `UPDATE documents
         SET title = ?, source_ref = ?, blocks_json = ?, chapters_json = ?, word_count = ?, sentence_count = ?,
             progress_ratio = 0, last_sentence_id = NULL, last_scroll_y = 0, updated_at = ?
         WHERE id = ?`
      ).run(
        nextTitle,
        nextSourceRef,
        JSON.stringify(patch.blocks),
        JSON.stringify(nextChapters),
        wordCount,
        sentenceCount,
        now,
        id
      );
      db.prepare('DELETE FROM analysis_cache WHERE document_id = ?').run(id);
      remapDocumentBookmarks(db, id, patch.blocks);
    } else {
      db.prepare(
        `UPDATE documents
         SET title = ?, source_ref = ?, updated_at = ?
         WHERE id = ?`
      ).run(nextTitle, nextSourceRef, now, id);
    }

    if (nextTitle !== existing.title) {
      db.prepare('UPDATE bookmarks SET document_title = ? WHERE document_id = ?').run(nextTitle, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return getDocumentById(db, id);
}

/** 列出所有已标为掌握的单词原型列表。 */
export function listMasteredWords(db: DatabaseSync): MasteredWordItem[] {
  const rows = db
    .prepare('SELECT lemma, word_sample, created_at FROM mastered_words ORDER BY created_at DESC')
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    lemma: String(r.lemma),
    wordSample: String(r.word_sample),
    createdAt: String(r.created_at),
  }));
}

/** 返回所有已掌握单词小写原型集合，供词汇提取时快速过滤。 */
export function getMasteredSet(db: DatabaseSync): Set<string> {
  const rows = db.prepare('SELECT lemma FROM mastered_words').all() as Array<{ lemma: string }>;
  return new Set(rows.map((r) => r.lemma.toLowerCase()));
}

/** 添加或更新单词已掌握状态记录。 */
export function addMasteredWord(db: DatabaseSync, lemma: string, wordSample: string) {
  const normalized = lemma.trim().toLowerCase();
  if (!normalized) return;
  db.prepare(
    `INSERT INTO mastered_words (lemma, word_sample, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT(lemma) DO UPDATE SET word_sample = excluded.word_sample`
  ).run(normalized, wordSample.trim() || normalized, new Date().toISOString());
}

/** 移除单词已掌握记录。 */
export function removeMasteredWord(db: DatabaseSync, lemma: string): boolean {
  const res = db
    .prepare('DELETE FROM mastered_words WHERE lemma = ?')
    .run(lemma.trim().toLowerCase());
  return res.changes > 0;
}

/** 将 SQLite bookmarks 行数据映射为前端 BookmarkItem 对象。 */
function mapBookmarkRow(r: Record<string, unknown>): BookmarkItem {
  return {
    id: String(r.id),
    kind: r.kind as 'word' | 'grammar',
    keyText: String(r.key_text),
    lemma: r.lemma ? String(r.lemma) : null,
    phonetic: r.phonetic ? String(r.phonetic) : null,
    verbInfo: r.verb_info ? String(r.verb_info) : null,
    title: String(r.title),
    content: String(r.content),
    sentenceText: String(r.sentence_text),
    documentId: String(r.document_id),
    documentTitle: String(r.document_title),
    sentenceId: String(r.sentence_id),
    note: String(r.note ?? ''),
    createdAt: String(r.created_at),
    srsInterval: Number(r.srs_interval ?? 0),
    srsRepetitions: Number(r.srs_repetitions ?? 0),
    srsEase: Number(r.srs_ease ?? 2.5),
    srsNextReviewAt: String(r.srs_next_review_at || r.created_at),
    srsLastReviewedAt: r.srs_last_reviewed_at ? String(r.srs_last_reviewed_at) : null,
    srsLapses: Number(r.srs_lapses ?? 0),
  };
}

/** 按类型、关键词和 SM-2 复习状态查询收藏条目列表。 */
export function listBookmarks(
  db: DatabaseSync,
  filters?: { kind?: 'word' | 'grammar'; q?: string; status?: 'all' | 'due' | 'mastered' }
): BookmarkItem[] {
  const clauses: string[] = [];
  const params: string[] = [];

  if (filters?.kind) {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  if (filters?.q?.trim()) {
    const like = `%${filters.q.trim()}%`;
    clauses.push(
      '(key_text LIKE ? OR title LIKE ? OR content LIKE ? OR sentence_text LIKE ? OR note LIKE ?)'
    );
    params.push(like, like, like, like, like);
  }
  if (filters?.status === 'due') {
    clauses.push('srs_next_review_at <= ?');
    params.push(new Date().toISOString());
  } else if (filters?.status === 'mastered') {
    clauses.push('srs_interval >= 21');
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT id, kind, key_text, lemma, phonetic, verb_info, title, content,
              sentence_text, document_id, document_title, sentence_id, note, created_at,
              srs_interval, srs_repetitions, srs_ease, srs_next_review_at,
              srs_last_reviewed_at, srs_lapses
       FROM bookmarks ${where}
       ORDER BY created_at DESC`
    )
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map(mapBookmarkRow);
}

/** 按 ID 查询单条收藏记录。 */
export function getBookmarkById(db: DatabaseSync, id: string): BookmarkItem | null {
  const row = db
    .prepare(
      `SELECT id, kind, key_text, lemma, phonetic, verb_info, title, content,
              sentence_text, document_id, document_title, sentence_id, note, created_at,
              srs_interval, srs_repetitions, srs_ease, srs_next_review_at,
              srs_last_reviewed_at, srs_lapses
       FROM bookmarks WHERE id = ?`
    )
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapBookmarkRow(row) : null;
}

/** 新增或覆盖同句同词的收藏记录。 */
export function addBookmark(
  db: DatabaseSync,
  input: BookmarkCreateInput
): BookmarkItem {
  const existing = db
    .prepare(
      `SELECT id FROM bookmarks
       WHERE kind = ? AND key_text = ? AND document_id = ? AND sentence_id = ?`
    )
    .get(input.kind, input.keyText, input.documentId, input.sentenceId) as
    | { id: string }
    | undefined;

  const id = existing?.id ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const note = input.note ?? '';

  if (existing) {
    db.prepare(
      `UPDATE bookmarks
       SET title = ?, content = ?, phonetic = ?, verb_info = ?, lemma = ?
       WHERE id = ?`
    ).run(
      input.title,
      input.content,
      input.phonetic ?? null,
      input.verbInfo ?? null,
      input.lemma ?? null,
      id
    );
  } else {
    db.prepare(
      `INSERT INTO bookmarks (
        id, kind, key_text, lemma, phonetic, verb_info, title, content,
        sentence_text, document_id, document_title, sentence_id, note, created_at,
        srs_interval, srs_repetitions, srs_ease, srs_next_review_at, srs_last_reviewed_at, srs_lapses
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 2.5, ?, NULL, 0)`
    ).run(
      id,
      input.kind,
      input.keyText,
      input.lemma ?? null,
      input.phonetic ?? null,
      input.verbInfo ?? null,
      input.title,
      input.content,
      input.sentenceText,
      input.documentId,
      input.documentTitle,
      input.sentenceId,
      note,
      now,
      now
    );
  }

  return getBookmarkById(db, id)!;
}

/** 更新收藏条目的备注文本。 */
export function updateBookmarkNote(db: DatabaseSync, id: string, note: string): boolean {
  const res = db.prepare('UPDATE bookmarks SET note = ? WHERE id = ?').run(note, id);
  return res.changes > 0;
}

/** 删除指定 ID 的收藏记录。 */
export function deleteBookmark(db: DatabaseSync, id: string): boolean {
  const res = db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id);
  return res.changes > 0;
}

/** 获取所有已收藏单词及其原型的小写集合。 */
export function getBookmarkedWordSet(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(`SELECT key_text, lemma FROM bookmarks WHERE kind = 'word'`)
    .all() as Array<{ key_text: string; lemma: string | null }>;
  const set = new Set<string>();
  for (const r of rows) {
    set.add(r.key_text.toLowerCase());
    if (r.lemma) set.add(r.lemma.toLowerCase());
  }
  return set;
}

/** 统计本地词典总词条数、考级标签词条数及词库来源类型。 */
export function getDictStats(db: DatabaseSync): DictStats {
  const total = db.prepare('SELECT COUNT(*) AS cnt FROM dictionary').get() as { cnt: number };
  const tagged = db
    .prepare(`SELECT COUNT(*) AS cnt FROM dictionary WHERE tag != ''`)
    .get() as { cnt: number };
  let source: DictStats['source'] = 'empty';
  if (total.cnt > 5000) source = 'ecdict';
  else if (total.cnt > 0) source = 'seed';
  return {
    totalCount: total.cnt,
    taggedCount: tagged.cnt,
    source,
  };
}

/** 清理并大小写去重笔记标签列表。 */
function normalizeNoteTags(tags?: string[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** 将 SQLite notes 行记录映射为前端 NoteItem 对象。 */
function mapNoteRow(r: Record<string, unknown>): NoteItem {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(String(r.tags_json || '[]'));
    if (Array.isArray(parsed)) {
      tags = normalizeNoteTags(parsed.map(String));
    }
  } catch {
    tags = [];
  }
  return {
    id: String(r.id),
    title: String(r.title),
    content: String(r.content ?? ''),
    documentId: r.document_id ? String(r.document_id) : null,
    documentTitle: String(r.document_title ?? ''),
    sourceUrl: String(r.source_url ?? ''),
    tags,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

/** 按关键词、范围、文档 ID 和标签检索笔记列表并按更新时间倒序返回。 */
export function listNotes(
  db: DatabaseSync,
  params?: {
    q?: string;
    documentId?: string;
    scope?: 'all' | 'doc' | 'standalone';
    tag?: string;
  }
): NoteItem[] {
  const conds: string[] = [];
  const args: Array<string> = [];

  if (params?.scope === 'doc') {
    conds.push(`(document_id IS NOT NULL AND document_id != '')`);
  } else if (params?.scope === 'standalone') {
    conds.push(`(document_id IS NULL OR document_id = '')`);
  }

  if (params?.documentId) {
    conds.push('document_id = ?');
    args.push(params.documentId);
  }

  if (params?.q?.trim()) {
    const like = `%${params.q.trim().toLowerCase()}%`;
    conds.push(
      '(LOWER(title) LIKE ? OR LOWER(content) LIKE ? OR LOWER(document_title) LIKE ? OR LOWER(tags_json) LIKE ?)'
    );
    args.push(like, like, like, like);
  }

  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM notes ${where} ORDER BY updated_at DESC`)
    .all(...args) as Array<Record<string, unknown>>;

  let items = rows.map(mapNoteRow);
  if (params?.tag?.trim()) {
    const targetTag = params.tag.trim().toLowerCase();
    items = items.filter((item) => item.tags.some((t) => t.toLowerCase() === targetTag));
  }
  return items;
}

/** 按笔记 ID 查询单篇笔记。 */
export function getNoteById(db: DatabaseSync, id: string): NoteItem | null {
  const row = db.prepare('SELECT * FROM notes WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapNoteRow(row) : null;
}

/** 查找文档或原网页对应的专属笔记（网页存入书架时自动将 web:<url> 笔记升级绑定到新文档 ID）。 */
export function findDocumentNote(
  db: DatabaseSync,
  documentId: string,
  sourceUrl?: string
): NoteItem | null {
  const exact = db
    .prepare('SELECT * FROM notes WHERE document_id = ? ORDER BY updated_at DESC LIMIT 1')
    .get(documentId) as Record<string, unknown> | undefined;
  if (exact) return mapNoteRow(exact);

  const cleanUrl = sourceUrl?.trim() ?? '';
  const targetSiteHost = documentId.startsWith('web-site:')
    ? documentId.slice('web-site:'.length).trim().toLowerCase()
    : '';
  if (!cleanUrl && !targetSiteHost) return null;

  if (!documentId.startsWith('web:')) {
    let urlHost = '';
    if (cleanUrl) {
      const legacyKeys = [`web:${cleanUrl}`];
      try {
        urlHost = new URL(cleanUrl).hostname.toLowerCase();
        if (urlHost && documentId !== `web-site:${urlHost}`) {
          legacyKeys.push(`web-site:${urlHost}`);
        }
      } catch {
        // 忽略非法 URL
      }

      for (const key of legacyKeys) {
        const webRow = db
          .prepare('SELECT * FROM notes WHERE document_id = ? ORDER BY updated_at DESC LIMIT 1')
          .get(key) as Record<string, unknown> | undefined;
        if (webRow) {
          const id = String(webRow.id);
          db.prepare('UPDATE notes SET document_id = ? WHERE id = ?').run(documentId, id);
          return getNoteById(db, id);
        }
      }
    }

    const resolvedSiteHost = targetSiteHost || (documentId.startsWith('web-site:') ? urlHost : '');
    if (documentId.startsWith('web-site:') && resolvedSiteHost) {
      const escapedHost = resolvedSiteHost.replace(/[\\%_]/g, '\\$&');
      const candidates = db
        .prepare(
          `SELECT * FROM notes
           WHERE (document_id LIKE ? ESCAPE '\\' OR document_id LIKE ? ESCAPE '\\')
           ORDER BY updated_at DESC`
        )
        .all(`web:https://${escapedHost}%`, `web:http://${escapedHost}%`) as Array<
        Record<string, unknown>
      >;
      // 严格解析 URL hostname 并全等比较，防止 docs.example.org 前缀误匹配 docs.example.org.cn
      const legacyHostRow = candidates.find((row) => {
        const rawDocId = String(row.document_id ?? '');
        if (!rawDocId.startsWith('web:')) return false;
        try {
          return new URL(rawDocId.slice(4)).hostname.toLowerCase() === resolvedSiteHost;
        } catch {
          return false;
        }
      });
      if (legacyHostRow) {
        const id = String(legacyHostRow.id);
        db.prepare('UPDATE notes SET document_id = ? WHERE id = ?').run(documentId, id);
        return getNoteById(db, id);
      }
    }
  } else {
    const matchedByUrl = db
      .prepare(
        `SELECT * FROM notes WHERE source_url = ? AND document_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1`
      )
      .get(cleanUrl) as Record<string, unknown> | undefined;
    if (matchedByUrl) return mapNoteRow(matchedByUrl);
  }

  return null;
}

/** 新建一篇文档关联笔记或自由笔记。 */
export function createNote(db: DatabaseSync, input: NoteCreateInput): NoteItem {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const documentTitle = input.documentTitle?.trim() ?? '';
  const defaultTitle = documentTitle ? `${documentTitle} - 阅读笔记` : '未命名笔记';
  const title = input.title?.trim() || defaultTitle;
  const content = input.content ?? '';
  const documentId = input.documentId?.trim() ? input.documentId.trim() : null;
  const sourceUrl = input.sourceUrl?.trim() ?? '';
  const tags = normalizeNoteTags(input.tags);

  db.prepare(
    `INSERT INTO notes (
      id, title, content, document_id, document_title, source_url, tags_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    title,
    content,
    documentId,
    documentTitle,
    sourceUrl,
    JSON.stringify(tags),
    now,
    now
  );

  return getNoteById(db, id)!;
}

/** 更新笔记标题、正文、来源信息或标签并刷新更新时间。 */
export function updateNote(db: DatabaseSync, id: string, input: NoteUpdateInput): NoteItem | null {
  const existing = getNoteById(db, id);
  if (!existing) return null;

  const title =
    input.title !== undefined ? input.title.trim() || '未命名笔记' : existing.title;
  const content = input.content !== undefined ? input.content : existing.content;
  const documentTitle =
    input.documentTitle !== undefined ? input.documentTitle.trim() : existing.documentTitle;
  const sourceUrl =
    input.sourceUrl !== undefined ? input.sourceUrl.trim() : existing.sourceUrl;
  const tags = input.tags !== undefined ? normalizeNoteTags(input.tags) : existing.tags;
  const updatedAt = new Date().toISOString();

  db.prepare(
    `UPDATE notes
     SET title = ?, content = ?, document_title = ?, source_url = ?, tags_json = ?, updated_at = ?
     WHERE id = ?`
  ).run(title, content, documentTitle, sourceUrl, JSON.stringify(tags), updatedAt, id);

  return getNoteById(db, id);
}

/** 按 ID 删除笔记记录。 */
export function deleteNote(db: DatabaseSync, id: string): boolean {
  const res = db.prepare('DELETE FROM notes WHERE id = ?').run(id);
  return res.changes > 0;
}

const DEFAULT_GLOSSARY_SEEDS: Array<{
  displayTerm: string;
  lemma: string;
  fullName: string;
  pos: string;
  meaning: string;
  domain: string;
}> = [
  { displayTerm: 'LLM', lemma: 'llm', fullName: 'Large Language Model', pos: 'n.', meaning: '大型语言模型（基于深度学习的大规模自然语言处理模型）', domain: 'AI / NLP' },
  { displayTerm: 'VLM', lemma: 'vlm', fullName: 'Vision-Language Model', pos: 'n.', meaning: '视觉-语言多模态模型', domain: 'AI / 多模态' },
  { displayTerm: 'NLP', lemma: 'nlp', fullName: 'Natural Language Processing', pos: 'n.', meaning: '自然语言处理', domain: 'AI / NLP' },
  { displayTerm: 'CoT', lemma: 'cot', fullName: 'Chain-of-Thought', pos: 'n.', meaning: '思维链（引导模型分步输出推理过程的提示方法）', domain: 'AI / 推理' },
  { displayTerm: 'RLHF', lemma: 'rlhf', fullName: 'Reinforcement Learning from Human Feedback', pos: 'n.', meaning: '基于人类反馈的强化学习（大模型对齐微调方法）', domain: 'AI / 对齐' },
  { displayTerm: 'RAG', lemma: 'rag', fullName: 'Retrieval-Augmented Generation', pos: 'n.', meaning: '检索增强生成（结合外部知识检索提高生成准确性）', domain: 'AI / NLP' },
  { displayTerm: 'SFT', lemma: 'sft', fullName: 'Supervised Fine-Tuning', pos: 'n.', meaning: '有监督微调', domain: 'AI / 训练' },
  { displayTerm: 'DPO', lemma: 'dpo', fullName: 'Direct Preference Optimization', pos: 'n.', meaning: '直接偏好优化（无需奖励模型的偏好对齐训练方法）', domain: 'AI / 对齐' },
  { displayTerm: 'MoE', lemma: 'moe', fullName: 'Mixture of Experts', pos: 'n.', meaning: '混合专家模型架构（按输入动态路由激活部分参数）', domain: 'AI / 架构' },
  { displayTerm: 'LoRA', lemma: 'lora', fullName: 'Low-Rank Adaptation', pos: 'n.', meaning: '低秩自适应微调（参数高效微调技术）', domain: 'AI / 微调' },
  { displayTerm: 'MCTS', lemma: 'mcts', fullName: 'Monte Carlo Tree Search', pos: 'n.', meaning: '蒙特卡洛树搜索（启发式决策树搜索算法）', domain: '算法 / 搜索' },
  { displayTerm: 'ReAct', lemma: 'react', fullName: 'Reasoning and Acting', pos: 'n.', meaning: '推理与行动协同框架（交替生成推理轨迹与环境动作）', domain: 'AI Agent' },
  { displayTerm: 'RoPE', lemma: 'rope', fullName: 'Rotary Position Embedding', pos: 'n.', meaning: '旋转位置编码（Transformer 相对位置编码机制）', domain: 'AI / 架构' },
  { displayTerm: 'SGD', lemma: 'sgd', fullName: 'Stochastic Gradient Descent', pos: 'n.', meaning: '随机梯度下降（神经网络常用优化算法）', domain: '机器学习' },
  { displayTerm: 'GAN', lemma: 'gan', fullName: 'Generative Adversarial Network', pos: 'n.', meaning: '生成对抗网络', domain: '深度学习' },
  { displayTerm: 'VAE', lemma: 'vae', fullName: 'Variational Autoencoder', pos: 'n.', meaning: '变分自编码器', domain: '深度学习' },
  { displayTerm: 'BLEU', lemma: 'bleu', fullName: 'Bilingual Evaluation Understudy', pos: 'n.', meaning: '机器翻译与文本生成 n-gram 匹配评测指标', domain: 'NLP 评测' },
  { displayTerm: 'ROUGE', lemma: 'rouge', fullName: 'Recall-Oriented Understudy for Gisting Evaluation', pos: 'n.', meaning: '面向召回率的自动文摘评测指标', domain: 'NLP 评测' },
  { displayTerm: 'ablation study', lemma: 'ablation study', fullName: 'Ablation Study', pos: 'n.', meaning: '消融实验（通过移除或替换某模块验证其贡献的对照实验）', domain: '科研方法' },
  { displayTerm: 'inductive bias', lemma: 'inductive bias', fullName: 'Inductive Bias', pos: 'n.', meaning: '归纳偏置（模型结构中对假设空间的先验偏好）', domain: '机器学习' },
];

/** 归一化术语查询键：去首尾空白、折叠多余空格并转为小写；全大写缩写复数按单数归并。 */
export function normalizeTermKey(term: string): string {
  const collapsed = term.replace(/\s+/g, ' ').trim();
  if (/^[A-Z]{2,8}s$/.test(collapsed)) {
    return collapsed.slice(0, -1).toLowerCase();
  }
  return collapsed.toLowerCase();
}

/** 将数据库行转换为标准术语词条对象。 */
function rowToTermGlossaryItem(row: Record<string, unknown>): TermGlossaryItem {
  const src = String(row.source ?? 'ai');
  return {
    termKey: String(row.term_key),
    displayTerm: String(row.display_term),
    lemma: String(row.lemma ?? ''),
    fullName: String(row.full_name ?? ''),
    pos: String(row.pos ?? ''),
    meaning: String(row.meaning),
    domain: String(row.domain ?? ''),
    source: src === 'user' || src === 'seed' ? src : 'ai',
    updatedAt: String(row.updated_at),
  };
}

/** 仅在尚未初始化过种子标记时写入高频学术/技术缩写初始术语，避免用户删除后复原。 */
function seedDefaultAcademicGlossary(db: DatabaseSync) {
  const seeded = db.prepare(`SELECT value_json FROM settings WHERE key = 'glossary_seeded'`).get();
  if (seeded) return;

  const now = new Date().toISOString();
  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO term_glossary (
      term_key, display_term, lemma, full_name, pos, meaning, domain, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'seed', ?, ?)`
  );
  for (const item of DEFAULT_GLOSSARY_SEEDS) {
    const key = normalizeTermKey(item.displayTerm);
    insertStmt.run(
      key,
      item.displayTerm,
      item.lemma,
      item.fullName,
      item.pos,
      item.meaning,
      item.domain,
      now,
      now
    );
  }
  db.prepare(`INSERT OR REPLACE INTO settings (key, value_json) VALUES ('glossary_seeded', '"1"')`).run();
}

/** 获取全部本机术语库索引表（同时以 termKey 和小写 lemma 建索引）。 */
export function getTermGlossaryMap(db: DatabaseSync): Map<string, TermGlossaryItem> {
  const rows = db.prepare(`SELECT * FROM term_glossary`).all() as Array<Record<string, unknown>>;
  const map = new Map<string, TermGlossaryItem>();
  for (const row of rows) {
    const item = rowToTermGlossaryItem(row);
    map.set(item.termKey, item);
    if (item.lemma) {
      const lemmaKey = item.lemma.toLowerCase();
      if (!map.has(lemmaKey)) {
        map.set(lemmaKey, item);
      }
    }
  }
  return map;
}

/** 写入或更新本机专业术语词条；当 preserveUserOverride 为 true 时不覆盖用户手动纠偏记录。 */
export function upsertTermGlossary(
  db: DatabaseSync,
  input: {
    termKey?: string;
    displayTerm: string;
    lemma?: string;
    fullName?: string;
    pos?: string;
    meaning: string;
    domain?: string;
    source?: 'ai' | 'user' | 'seed';
  },
  options?: { preserveUserOverride?: boolean }
): TermGlossaryItem {
  const displayTerm = input.displayTerm.replace(/\s+/g, ' ').trim();
  const termKey = normalizeTermKey(input.termKey || input.lemma || displayTerm);
  if (!termKey || !input.meaning.trim()) {
    throw new Error('术语名称与释义不能为空');
  }

  const existingRow = db
    .prepare('SELECT * FROM term_glossary WHERE term_key = ?')
    .get(termKey) as Record<string, unknown> | undefined;

  if (existingRow && options?.preserveUserOverride && String(existingRow.source) === 'user') {
    return rowToTermGlossaryItem(existingRow);
  }

  const now = new Date().toISOString();
  const lemma = (input.lemma?.trim() || termKey).toLowerCase();
  const fullName = input.fullName?.trim() ?? '';
  const pos = input.pos?.trim() ?? '';
  const meaning = input.meaning.trim();
  const domain = input.domain?.trim() ?? '';
  const source = input.source ?? 'ai';
  const createdAt = existingRow ? String(existingRow.created_at) : now;

  db.prepare(
    `INSERT INTO term_glossary (
      term_key, display_term, lemma, full_name, pos, meaning, domain, source, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(term_key) DO UPDATE SET
      display_term = excluded.display_term,
      lemma = excluded.lemma,
      full_name = CASE WHEN excluded.full_name != '' THEN excluded.full_name ELSE term_glossary.full_name END,
      pos = CASE WHEN excluded.pos != '' THEN excluded.pos ELSE term_glossary.pos END,
      meaning = excluded.meaning,
      domain = CASE WHEN excluded.domain != '' THEN excluded.domain ELSE term_glossary.domain END,
      source = excluded.source,
      updated_at = excluded.updated_at`
  ).run(termKey, displayTerm, lemma, fullName, pos, meaning, domain, source, createdAt, now);

  const saved = db.prepare('SELECT * FROM term_glossary WHERE term_key = ?').get(termKey) as Record<
    string,
    unknown
  >;
  return rowToTermGlossaryItem(saved);
}

/** 从本机术语库中删除指定词条。 */
export function deleteTermGlossary(db: DatabaseSync, termKey: string): boolean {
  const normalized = normalizeTermKey(termKey);
  const res = db.prepare('DELETE FROM term_glossary WHERE term_key = ? OR lemma = ?').run(normalized, normalized);
  return res.changes > 0;
}

let sharedDb: DatabaseSync | null = null;

/** 在目标数据库尚不存在时，无损迁移旧版 docsyntax.db 或 readcraft.db（含 WAL/SHM 附属文件）。 */
export function migrateLegacyDatabaseIfNeeded(
  defaultPath: string,
  dataDir = path.dirname(defaultPath)
): string {
  if (fs.existsSync(defaultPath)) {
    return defaultPath;
  }
  const legacyCandidates = [
    path.join(dataDir, 'docsyntax.db'),
    path.join(dataDir, 'readcraft.db'),
  ];
  for (const legacyPath of legacyCandidates) {
    if (fs.existsSync(legacyPath)) {
      fs.mkdirSync(path.dirname(defaultPath), { recursive: true });
      fs.renameSync(legacyPath, defaultPath);
      for (const suffix of ['-wal', '-shm']) {
        if (fs.existsSync(legacyPath + suffix)) {
          fs.renameSync(legacyPath + suffix, defaultPath + suffix);
        }
      }
      break;
    }
  }
  return defaultPath;
}

/** 去除网页 URL 末尾的 #hash 锚点片段，用于统一统计去重后的已读子页集合。 */
function normalizeWebUrlForVisit(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    const idx = url.indexOf('#');
    return idx >= 0 ? url.slice(0, idx) : url;
  }
}

/** 读取最近一次离开应用时的阅读会话（标签页、文档 ID 与网页滚动位置映射）。 */
export function getReadingSession(db: DatabaseSync): ReadingSession {
  const fallback: ReadingSession = {
    tab: 'library',
    documentId: null,
    webUrl: '',
    webScrollMap: {},
    docWebMap: {},
    updatedAt: '',
  };
  const row = db
    .prepare('SELECT value_json FROM settings WHERE key = ?')
    .get('reading_session') as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    const parsed = JSON.parse(row.value_json) as Partial<ReadingSession>;
    const validTabs = new Set<AppNavTab>(['library', 'reader', 'web', 'notes', 'bookmarks', 'settings']);
    const tab = parsed.tab && validTabs.has(parsed.tab) ? parsed.tab : 'library';
    const rawMap = parsed.webScrollMap && typeof parsed.webScrollMap === 'object' ? parsed.webScrollMap : {};
    const cleanMap: Record<string, WebScrollPoint> = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (k && v && typeof v.scrollY === 'number') {
        cleanMap[k] = {
          scrollY: Math.max(0, Number(v.scrollY) || 0),
          scrollRatio: Math.max(0, Math.min(1, Number(v.scrollRatio) || 0)),
          updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
        };
      }
    }
    const rawDocMap = parsed.docWebMap && typeof parsed.docWebMap === 'object' ? parsed.docWebMap : {};
    const cleanDocMap: Record<string, DocWebPoint> = {};
    for (const [docId, v] of Object.entries(rawDocMap)) {
      if (
        docId &&
        v &&
        typeof v.url === 'string' &&
        /^https?:\/\//i.test(v.url) &&
        typeof v.scrollY === 'number'
      ) {
        const visitedSet = new Set<string>();
        if (Array.isArray(v.visitedUrls)) {
          for (const rawVisited of v.visitedUrls) {
            if (typeof rawVisited === 'string' && /^https?:\/\//i.test(rawVisited)) {
              visitedSet.add(normalizeWebUrlForVisit(rawVisited));
            }
          }
        }
        if (visitedSet.size === 0) {
          visitedSet.add(normalizeWebUrlForVisit(v.url));
        }
        const cleanTitle = typeof v.pageTitle === 'string' ? v.pageTitle.trim().slice(0, 200) : '';
        const cleanTotalPages =
          typeof v.totalPages === 'number' && Number.isFinite(v.totalPages) && v.totalPages >= 2
            ? Math.min(5000, Math.round(v.totalPages))
            : undefined;
        cleanDocMap[docId] = {
          url: v.url,
          scrollY: Math.max(0, Number(v.scrollY) || 0),
          scrollRatio: Math.max(0, Math.min(1, Number(v.scrollRatio) || 0)),
          ...(cleanTitle ? { pageTitle: cleanTitle } : {}),
          visitedUrls: Array.from(visitedSet).slice(-200),
          ...(cleanTotalPages ? { totalPages: cleanTotalPages } : {}),
          updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
        };
      }
    }
    return {
      tab,
      documentId: typeof parsed.documentId === 'string' && parsed.documentId ? parsed.documentId : null,
      webUrl: typeof parsed.webUrl === 'string' ? parsed.webUrl : '',
      webScrollMap: cleanMap,
      docWebMap: cleanDocMap,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return fallback;
  }
}

/** 局部更新并持久化最近阅读会话与各网页滚动记忆点（最多保留最近 50 条 URL 与 100 篇文档记忆）。 */
export function saveReadingSession(
  db: DatabaseSync,
  partial: Partial<Omit<ReadingSession, 'webScrollMap' | 'docWebMap'>> & {
    webScrollUpdate?: { url: string; scrollY: number; scrollRatio: number };
    docWebUpdate?: {
      documentId: string;
      url: string;
      scrollY: number;
      scrollRatio: number;
      pageTitle?: string;
      totalPages?: number;
    };
  }
): ReadingSession {
  const current = getReadingSession(db);
  const now = new Date().toISOString();
  const nextMap: Record<string, WebScrollPoint> = { ...current.webScrollMap };

  if (partial.webScrollUpdate?.url && /^https?:\/\//i.test(partial.webScrollUpdate.url)) {
    nextMap[partial.webScrollUpdate.url] = {
      scrollY: Math.max(0, partial.webScrollUpdate.scrollY || 0),
      scrollRatio: Math.max(0, Math.min(1, partial.webScrollUpdate.scrollRatio || 0)),
      updatedAt: now,
    };
  }

  // 超过 50 个网页记忆点时按最近更新时间裁掉最旧条目，避免 settings 行无限膨胀
  const entries = Object.entries(nextMap);
  if (entries.length > 50) {
    entries.sort((a, b) => (b[1].updatedAt || '').localeCompare(a[1].updatedAt || ''));
    for (const [oldKey] of entries.slice(50)) {
      delete nextMap[oldKey];
    }
  }

  const nextDocMap: Record<string, DocWebPoint> = { ...current.docWebMap };
  if (
    partial.docWebUpdate?.documentId &&
    partial.docWebUpdate?.url &&
    /^https?:\/\//i.test(partial.docWebUpdate.url)
  ) {
    const prevDoc = nextDocMap[partial.docWebUpdate.documentId];
    const normalizedUrl = normalizeWebUrlForVisit(partial.docWebUpdate.url);
    const visitedSet = new Set<string>(
      prevDoc?.visitedUrls && prevDoc.visitedUrls.length > 0
        ? prevDoc.visitedUrls
        : prevDoc?.url
          ? [normalizeWebUrlForVisit(prevDoc.url)]
          : []
    );
    visitedSet.add(normalizedUrl);
    const nextVisited = Array.from(visitedSet).slice(-200);

    const incomingTitle =
      typeof partial.docWebUpdate.pageTitle === 'string'
        ? partial.docWebUpdate.pageTitle.trim().slice(0, 200)
        : '';
    const samePageAsPrev = prevDoc ? normalizeWebUrlForVisit(prevDoc.url) === normalizedUrl : false;
    const nextTitle = incomingTitle || (samePageAsPrev ? prevDoc?.pageTitle || '' : '');

    const incomingTotal =
      typeof partial.docWebUpdate.totalPages === 'number' &&
      Number.isFinite(partial.docWebUpdate.totalPages) &&
      partial.docWebUpdate.totalPages >= 2
        ? Math.min(5000, Math.round(partial.docWebUpdate.totalPages))
        : 0;
    const nextTotalPages = Math.max(prevDoc?.totalPages ?? 0, incomingTotal);

    nextDocMap[partial.docWebUpdate.documentId] = {
      url: partial.docWebUpdate.url,
      scrollY: Math.max(0, partial.docWebUpdate.scrollY || 0),
      scrollRatio: Math.max(0, Math.min(1, partial.docWebUpdate.scrollRatio || 0)),
      ...(nextTitle ? { pageTitle: nextTitle } : {}),
      visitedUrls: nextVisited,
      ...(nextTotalPages >= 2 ? { totalPages: nextTotalPages } : {}),
      updatedAt: now,
    };
  }

  // 超过 100 篇书架网页文档记忆时裁掉最旧条目，避免 settings 行无限膨胀
  const docEntries = Object.entries(nextDocMap);
  if (docEntries.length > 100) {
    docEntries.sort((a, b) => (b[1].updatedAt || '').localeCompare(a[1].updatedAt || ''));
    for (const [oldDocId] of docEntries.slice(100)) {
      delete nextDocMap[oldDocId];
    }
  }

  const validTabs = new Set<AppNavTab>(['library', 'reader', 'web', 'notes', 'bookmarks', 'settings']);
  const next: ReadingSession = {
    tab: partial.tab && validTabs.has(partial.tab) ? partial.tab : current.tab,
    documentId: partial.documentId !== undefined ? partial.documentId : current.documentId,
    webUrl: partial.webUrl !== undefined ? partial.webUrl : current.webUrl,
    webScrollMap: nextMap,
    docWebMap: nextDocMap,
    updatedAt: now,
  };

  db.prepare(
    `INSERT INTO settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
  ).run('reading_session', JSON.stringify(next));
  return next;
}

/** 获取进程级共享 SQLite 数据库实例（首次启动自动将旧版数据库无损迁移为 syntaxdesk.db）。 */
export function getDb(): DatabaseSync {
  if (!sharedDb) {
    const customDbPath =
      process.env.SYNTAXDESK_DB_PATH || process.env.DOCSYNTAX_DB_PATH;
    if (customDbPath && customDbPath.trim()) {
      sharedDb = createDatabase(customDbPath.trim());
    } else {
      const defaultPath = getDefaultDbPath();
      migrateLegacyDatabaseIfNeeded(defaultPath, getDataDir());
      sharedDb = createDatabase(defaultPath);
    }
  }
  return sharedDb;
}

/** 主动关闭进程级共享数据库连接（供优雅重启或测试清理使用）。 */
export function closeSharedDb(): void {
  if (sharedDb) {
    try {
      sharedDb.close();
    } catch {
      // ignore close errors
    }
    sharedDb = null;
  }
}
