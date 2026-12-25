import type {
  AppSettings,
  BackupExportResult,
  BackupImportResult,
  BookmarkItem,
  DeepAnalysisResponse,
  DictStats,
  DocumentDetail,
  DocumentSummary,
  MasteredWordItem,
  NoteCreateInput,
  NoteItem,
  NoteUpdateInput,
  ReadingSession,
  RegionOcrRequest,
  RegionOcrResult,
  RenderedOriginalResponse,
  ReviewRating,
  ReviewStats,
  SentenceItem,
  StorageInfo,
  StorageSwitchResult,
  TermGlossaryItem,
  TtsDiagnoseResult,
  TtsErrorCode,
  TtsSpeakErrorPayload,
  TtsStatusEngine,
  TtsVoicesResponse,
  UpdateCheckResult,
  UpdateDownloadStatus,
  VocabFilterLevel,
  VocabItem,
} from '../shared/types.js';

/** 语音合成接口错误，携带服务端返回的结构化错误码与 HTTP 状态。 */
export class TtsApiError extends Error {
  errorCode?: TtsErrorCode;
  status?: number;

  /** 创建带有可选错误码与状态码的 TTS 接口错误实例。 */
  constructor(message: string, errorCode?: TtsErrorCode, status?: number) {
    super(message);
    this.name = 'TtsApiError';
    this.errorCode = errorCode;
    this.status = status;
  }
}

/** 安全解码 HTTP 响应头中的 URI 编码文本，异常时回落原值。 */
function safeDecodeHeader(raw: string | null): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 通用 JSON 请求辅助函数，统一解析服务端错误消息。 */
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

export const api = {
  /** 触发后台下载并导入本地 ECDICT 词库。 */
  initDict() {
    return requestJson<{ ok: boolean; scanned: number; inserted: number; dict: DictStats }>(
      '/api/dict/init',
      { method: 'POST' }
    );
  },

  /** 获取书架中的全部文档摘要列表。 */
  listDocuments() {
    return requestJson<{ documents: DocumentSummary[] }>('/api/documents');
  },

  /** 按文档 ID 获取完整阅读内容与章节目录。 */
  getDocument(id: string) {
    return requestJson<{ document: DocumentDetail }>(`/api/documents/${encodeURIComponent(id)}`);
  },

  /** 同步保存当前文档阅读进度、最后停留句 ID 与纵向滚动位置。 */
  updateProgress(
    id: string,
    progressRatio: number,
    lastSentenceId: string | null,
    lastScrollY?: number
  ) {
    return requestJson<{ ok: boolean }>(`/api/documents/${encodeURIComponent(id)}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ progressRatio, lastSentenceId, lastScrollY }),
    });
  },

  /** 在窗口关闭或页面卸载前通过 keepalive 通道抢存最后阅读进度。 */
  updateProgressKeepalive(
    id: string,
    progressRatio: number,
    lastSentenceId: string | null,
    lastScrollY?: number
  ) {
    return fetch(`/api/documents/${encodeURIComponent(id)}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ progressRatio, lastSentenceId, lastScrollY }),
      keepalive: true,
    }).catch(() => {});
  },

  /** 读取上次退出时的阅读会话信息（标签页、文章 ID 及各网页滚动坐标）。 */
  getReadingSession() {
    return requestJson<{ session: ReadingSession }>('/api/reading-session');
  },

  /** 更新最近阅读会话（标签页、当前文章、网页与书架网页文档滚动记忆点）。 */
  saveReadingSession(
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
  ) {
    return requestJson<{ session: ReadingSession }>('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
  },

  /** 页面关闭前通过 keepalive 同步最后阅读会话状态。 */
  saveReadingSessionKeepalive(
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
  ) {
    return fetch('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
      keepalive: true,
    }).catch(() => {});
  },

  /** 更新文档标题、来源引用或重排正文内容。 */
  updateDocument(
    id: string,
    payload: {
      title?: string;
      sourceRef?: string;
      content?: string;
      format?: 'auto' | 'text' | 'markdown' | 'html';
    }
  ) {
    return requestJson<{ document: DocumentDetail }>(`/api/documents/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  /** 删除指定文档及其阅读进度。 */
  deleteDocument(id: string) {
    return requestJson<{ ok: boolean }>(`/api/documents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  /** 从公开 URL 抓取网页入库，或仅创建原网页书签占位。 */
  importUrl(url: string, title?: string, bookmarkOnly?: boolean) {
    return requestJson<{ document: DocumentDetail }>('/api/documents/import-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, title, bookmarkOnly }),
    });
  },

  /** 导入粘贴的纯文本、Markdown 或 HTML 正文。 */
  importText(content: string, format: 'auto' | 'text' | 'markdown' | 'html', title?: string) {
    return requestJson<{ document: DocumentDetail }>('/api/documents/import-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, format, title }),
    });
  },

  /** 上传本地文档文件（MD / TXT / HTML / PDF / DOCX / EPUB）并解析入库。 */
  async importFile(file: File) {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch('/api/documents/import-file', {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      document?: DocumentDetail;
      notice?: string;
    };
    if (!res.ok || !data.document) {
      throw new Error(data.error || `文件导入失败（HTTP ${res.status}）`);
    }
    return { document: data.document, notice: data.notice };
  },

  /** 返回指定文档原始二进制文件流 URL（供 PDF.js Range 加载）。 */
  getDocumentRawUrl(id: string) {
    return `/api/documents/${encodeURIComponent(id)}/raw`;
  },

  /** 获取 DOCX / EPUB / HTML / Markdown / TXT 保真渲染后的安全 HTML 内容。 */
  getRenderedOriginal(id: string) {
    return requestJson<RenderedOriginalResponse>(
      `/api/documents/${encodeURIComponent(id)}/rendered-original`
    );
  },

  /** 为历史文档补绑本地原始文件以启用原文档阅读（保留原有段落与笔记）。 */
  async attachOriginalFile(id: string, file: File) {
    const form = new FormData();
    form.append('file', file);
    const res = await fetch(`/api/documents/${encodeURIComponent(id)}/attach-original`, {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      document?: DocumentDetail;
    };
    if (!res.ok || !data.document) {
      throw new Error(data.error || `关联原文件失败（HTTP ${res.status}）`);
    }
    return { document: data.document };
  },

  /** 调用本地 ECDICT 词典提取指定句子集合的核心生词。 */
  analyzeLocalVocab(
    sentences: SentenceItem[],
    filterLevel: VocabFilterLevel,
    includeMastered = false
  ) {
    return requestJson<{ words: VocabItem[]; dict: DictStats }>('/api/analyze/local-vocab', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sentences, filterLevel, includeMastered }),
    });
  },

  /** 调用大模型进行指定范围句子的语法结构与语境深度精析。 */
  analyzeDeep(payload: {
    documentId: string;
    scope: string;
    sentences: SentenceItem[];
    filterLevel: VocabFilterLevel;
    forceRefresh?: boolean;
  }) {
    return requestJson<DeepAnalysisResponse>('/api/analyze/deep', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  /** 免 AI 即时翻译英文选段（带服务端缓存）。 */
  quickTranslate(text: string) {
    return requestJson<{ translation: string; engine: string; cached: boolean }>(
      '/api/translate/quick',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      }
    );
  },

  /** 单点结合原句调用 AI 查询专业词汇或缩写含义并自动写入本机术语库。 */
  lookupTermAI(payload: { word: string; sentenceText: string; forceRefresh?: boolean }) {
    return requestJson<{ term: TermGlossaryItem; cached: boolean }>('/api/vocab/lookup-ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  /** 手动创建或纠偏本机专业术语词条（标记为用户覆盖，后续不被 AI 自动覆盖）。 */
  saveGlossaryTerm(payload: {
    termKey?: string;
    displayTerm: string;
    lemma?: string;
    fullName?: string;
    pos?: string;
    meaning: string;
    domain?: string;
  }) {
    return requestJson<{ term: TermGlossaryItem }>('/api/glossary', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  /** 删除指定本机专业术语词条。 */
  deleteGlossaryTerm(termKey: string) {
    return requestJson<{ ok: boolean }>(`/api/glossary/${encodeURIComponent(termKey)}`, {
      method: 'DELETE',
    });
  },

  /** 获取用户标记为已掌握的词元列表。 */
  listMastered() {
    return requestJson<{ words: MasteredWordItem[] }>('/api/mastered');
  },

  /** 将单词词元标记为已掌握。 */
  addMastered(lemma: string, wordSample: string) {
    return requestJson<{ ok: boolean }>('/api/mastered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lemma, wordSample }),
    });
  },

  /** 撤销单词的已掌握标记以恢复生词提示。 */
  removeMastered(lemma: string) {
    return requestJson<{ ok: boolean }>(`/api/mastered/${encodeURIComponent(lemma)}`, {
      method: 'DELETE',
    });
  },

  /** 按类型、复习状态和关键词查询生词与语法收藏本。 */
  listBookmarks(params?: {
    kind?: 'word' | 'grammar';
    q?: string;
    status?: 'all' | 'due' | 'mastered';
  }) {
    const sp = new URLSearchParams();
    if (params?.kind) sp.set('kind', params.kind);
    if (params?.status && params.status !== 'all') sp.set('status', params.status);
    if (params?.q) sp.set('q', params.q);
    const qs = sp.toString();
    return requestJson<{ bookmarks: BookmarkItem[] }>(`/api/bookmarks${qs ? `?${qs}` : ''}`);
  },

  /** 导出收藏条目为 Markdown 笔记或 Anki 制表符文件并触发浏览器下载。 */
  async exportBookmarks(params: {
    format: 'markdown' | 'anki';
    kind?: 'word' | 'grammar';
    status?: 'all' | 'due' | 'mastered';
    q?: string;
  }) {
    const sp = new URLSearchParams();
    sp.set('format', params.format);
    if (params.kind) sp.set('kind', params.kind);
    if (params.status && params.status !== 'all') sp.set('status', params.status);
    if (params.q) sp.set('q', params.q);
    const res = await fetch(`/api/bookmarks/export?${sp.toString()}`);
    if (!res.ok) {
      throw new Error(`导出失败（HTTP ${res.status}）`);
    }
    const text = await res.text();
    const blob = new Blob([text], {
      type:
        params.format === 'anki'
          ? 'text/tab-separated-values;charset=utf-8'
          : 'text/markdown;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = params.format === 'anki' ? 'syntaxdesk-anki.tsv' : 'syntaxdesk-notes.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  /** 获取闪卡复习队列（默认返回 SM-2 今日到期卡片）。 */
  getDueReviews(params?: { kind?: 'word' | 'grammar'; mode?: 'due' | 'all'; limit?: number }) {
    const sp = new URLSearchParams();
    if (params?.kind) sp.set('kind', params.kind);
    if (params?.mode) sp.set('mode', params.mode);
    if (params?.limit) sp.set('limit', String(params.limit));
    const qs = sp.toString();
    return requestJson<{ items: BookmarkItem[] }>(`/api/review/due${qs ? `?${qs}` : ''}`);
  },

  /** 提交单张闪卡的记忆评分并更新 SM-2 下次复习时间。 */
  submitReview(bookmarkId: string, rating: ReviewRating) {
    return requestJson<{ bookmark: BookmarkItem; stats: ReviewStats }>('/api/review/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bookmarkId, rating }),
    });
  },

  /** 获取今日待复习计数、连续打卡天数与近 14 天学习统计。 */
  getReviewStats() {
    return requestJson<{ stats: ReviewStats }>('/api/review/stats');
  },

  /** 新增单词或语法点收藏到复习中心。 */
  addBookmark(input: {
    kind: 'word' | 'grammar';
    keyText: string;
    lemma?: string | null;
    phonetic?: string | null;
    verbInfo?: string | null;
    title: string;
    content: string;
    sentenceText: string;
    documentId: string;
    documentTitle: string;
    sentenceId: string;
    note?: string;
  }) {
    return requestJson<{ bookmark: BookmarkItem }>('/api/bookmarks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  /** 更新收藏条目的单行个人记忆备注。 */
  updateBookmarkNote(id: string, note: string) {
    return requestJson<{ ok: boolean }>(`/api/bookmarks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    });
  },

  /** 删除指定收藏条目。 */
  deleteBookmark(id: string) {
    return requestJson<{ ok: boolean }>(`/api/bookmarks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  /** 按范围、关键词、文档或标签检索笔记库。 */
  listNotes(params?: {
    q?: string;
    documentId?: string;
    scope?: 'all' | 'doc' | 'standalone';
    tag?: string;
  }) {
    const sp = new URLSearchParams();
    if (params?.q?.trim()) sp.set('q', params.q.trim());
    if (params?.documentId) sp.set('documentId', params.documentId);
    if (params?.scope && params.scope !== 'all') sp.set('scope', params.scope);
    if (params?.tag?.trim()) sp.set('tag', params.tag.trim());
    const qs = sp.toString();
    return requestJson<{ notes: NoteItem[] }>(`/api/notes${qs ? `?${qs}` : ''}`);
  },

  /** 按文档 ID 与来源 URL 查找对应的专属阅读笔记。 */
  getNoteForDocument(documentId: string, sourceUrl?: string) {
    const sp = new URLSearchParams({ documentId });
    if (sourceUrl?.trim()) sp.set('sourceUrl', sourceUrl.trim());
    return requestJson<{ note: NoteItem | null }>(`/api/notes/for-document?${sp.toString()}`);
  },

  /** 创建新笔记，或在传入 reuseExisting 时复用同文档已有笔记。 */
  createNote(input: NoteCreateInput & { reuseExisting?: boolean }) {
    return requestJson<{ note: NoteItem }>('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  /** 更新指定笔记的标题、Markdown 正文或标签。 */
  updateNote(id: string, input: NoteUpdateInput) {
    return requestJson<{ note: NoteItem }>(`/api/notes/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  /** 删除指定笔记。 */
  deleteNote(id: string) {
    return requestJson<{ ok: boolean }>(`/api/notes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  /** 导出单篇或全部筛选笔记为 .md 文件并触发浏览器下载。 */
  async exportNotes(params?: {
    id?: string;
    filenameHint?: string;
    scope?: 'all' | 'doc' | 'standalone';
    q?: string;
    tag?: string;
  }) {
    const sp = new URLSearchParams();
    if (params?.id) sp.set('id', params.id);
    if (params?.scope && params.scope !== 'all') sp.set('scope', params.scope);
    if (params?.q?.trim()) sp.set('q', params.q.trim());
    if (params?.tag?.trim()) sp.set('tag', params.tag.trim());
    const qs = sp.toString();
    const res = await fetch(`/api/notes/export${qs ? `?${qs}` : ''}`);
    if (!res.ok) {
      throw new Error(`导出失败（HTTP ${res.status}）`);
    }
    const text = await res.text();
    const cleanHint = (params?.filenameHint || '')
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60);
    const filename = params?.id
      ? `${cleanHint || 'syntaxdesk-note'}.md`
      : 'syntaxdesk-all-notes.md';
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  /** 读取工作台配置、本地词典统计信息、运行操作系统平台与当前版本号。 */
  getSettings() {
    return requestJson<{
      settings: AppSettings;
      dict: DictStats;
      platform?: string;
      appVersion?: string;
    }>('/api/settings');
  },

  /** 局部更新并持久化工作台配置。 */
  saveSettings(partial: Partial<AppSettings>) {
    return requestJson<{ settings: AppSettings }>('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
  },

  /** 使用当前或表单内临时配置测试大模型接口连通性。 */
  testLlm(partial?: Partial<AppSettings>) {
    return requestJson<{ ok: boolean; provider?: string; model?: string; reply?: string; error?: string }>(
      '/api/settings/test-llm',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial ?? {}),
      }
    );
  },

  /** 探测本机 Ollama 服务中当前已安装的模型名称列表。 */
  getOllamaModels(baseUrl?: string) {
    const qs = baseUrl?.trim() ? `?baseUrl=${encodeURIComponent(baseUrl.trim())}` : '';
    return requestJson<{ ok: boolean; baseUrl: string; models: string[]; error?: string }>(
      `/api/settings/ollama-models${qs}`
    );
  },

  /** 获取当前数据库存放路径、加密钥匙串状态与最近每日自动快照列表。 */
  getStorageInfo() {
    return requestJson<StorageInfo>('/api/storage/info');
  },

  /** 切换数据库存放目录（迁移当前库或挂接新目录已有库）。 */
  switchStorageDir(targetDir: string, mode: 'migrate' | 'attach') {
    return requestJson<StorageSwitchResult>('/api/storage/switch-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetDir, mode }),
    });
  },

  /** 将脱敏后的加密或明文数据库备份直接保存到本机指定文件路径（桌面端）。 */
  exportBackupToPath(payload: { encrypted: boolean; passphrase?: string; targetPath: string }) {
    return requestJson<BackupExportResult>('/api/storage/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  /** 导出并触发浏览器下载脱敏加密 (.sdbackup) 或明文 (.db) 备份文件。 */
  async downloadBackup(payload: { encrypted: boolean; passphrase?: string }) {
    const res = await fetch('/api/storage/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || `备份导出失败（HTTP ${res.status}）`);
    }
    const blob = await res.blob();
    const fallbackName = payload.encrypted ? 'SyntaxDesk-Backup.sdbackup' : 'SyntaxDesk-Backup.db';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  /** 从本机指定路径导入 .sdbackup 加密备份或 .db 数据库恢复。 */
  importBackupFromPath(sourcePath: string, passphrase?: string) {
    return requestJson<BackupImportResult>('/api/storage/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePath, passphrase }),
    });
  },

  /** 通过表单上传 .sdbackup 或 .db 备份文件并恢复。 */
  async importBackupUpload(file: File, passphrase?: string) {
    const form = new FormData();
    form.append('file', file);
    if (passphrase) form.append('passphrase', passphrase);
    const res = await fetch('/api/storage/backup/import', {
      method: 'POST',
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as BackupImportResult & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `导入恢复失败（HTTP ${res.status}）`);
    }
    return data;
  },

  /** 从指定的本地每日自动快照回滚恢复数据库。 */
  restoreAutoBackup(fileName: string) {
    return requestJson<BackupImportResult>('/api/storage/backup/restore-auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName }),
    });
  },

  /** 获取支持的 Edge、云端 OpenAI/Gemini 与 macOS 高清离线英文语音音色列表。 */
  getTtsVoices() {
    return requestJson<TtsVoicesResponse>('/api/tts/voices');
  },

  /** 调用服务端神经语音接口合成朗读音频流（日常朗读不传含明文 Key 的覆写配置）。 */
  async speakNeural(
    payload: {
      text: string;
      engine?: Exclude<TtsStatusEngine, 'browser'>;
      voice?: string;
      rate?: number;
      forceRetry?: boolean;
      settingsOverride?: Partial<AppSettings>;
    },
    signal?: AbortSignal
  ): Promise<{
    blob: Blob;
    engine: Exclude<TtsStatusEngine, 'browser'>;
    voice: string;
    cached: boolean;
    fallbackReason?: string;
    contentType: string;
  }> {
    const res = await fetch('/api/tts/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as Partial<TtsSpeakErrorPayload>;
      throw new TtsApiError(
        errJson.error || `语音合成失败（HTTP ${res.status}）`,
        errJson.errorCode,
        res.status
      );
    }
    const blob = await res.blob();
    const rawEngine = res.headers.get('X-TTS-Engine') || payload.engine || 'edge';
    const fallbackReason = safeDecodeHeader(res.headers.get('X-TTS-Fallback-Reason'));
    return {
      blob,
      engine: rawEngine as Exclude<TtsStatusEngine, 'browser'>,
      voice: safeDecodeHeader(res.headers.get('X-TTS-Voice')),
      cached: res.headers.get('X-TTS-Cached') === '1',
      fallbackReason: fallbackReason || undefined,
      contentType: res.headers.get('Content-Type') || blob.type || 'audio/mpeg',
    };
  },

  /** 触发服务端语音链路诊断（代理探测、Edge 特殊句实测、云端体检、macOS 离线声线与缓存）。 */
  diagnoseTts(settingsOverride?: Partial<AppSettings>) {
    return requestJson<TtsDiagnoseResult>('/api/tts/diagnose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settingsOverride ?? {}),
    });
  },

  /** 检查 GitHub Releases 是否有更新版本并匹配当前平台安装包。 */
  checkUpdate(manual = false) {
    return requestJson<UpdateCheckResult>(`/api/update/check${manual ? '?manual=1' : ''}`);
  },

  /** 启动受控更新下载任务（自动创建升级前数据库快照并校验 SHA-256）。 */
  startUpdateDownload(payload?: { assetName?: string; useMirror?: boolean }) {
    return requestJson<UpdateDownloadStatus>('/api/update/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload ?? {}),
    });
  },

  /** 轮询当前更新安装包的实时下载与校验进度。 */
  getUpdateDownloadStatus() {
    return requestJson<UpdateDownloadStatus>('/api/update/download-status');
  },

  /** 取消正在进行的更新安装包下载任务。 */
  cancelUpdateDownload() {
    return requestJson<UpdateDownloadStatus>('/api/update/download-cancel', {
      method: 'POST',
    });
  },

  /** 对伴读网页框选区域截图执行离线极速提字或 AI 表格/日志/图解识别。 */
  recognizeRegion(payload: RegionOcrRequest) {
    return requestJson<RegionOcrResult>('/api/ocr/region', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },
};
