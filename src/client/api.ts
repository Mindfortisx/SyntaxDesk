import type {
  AppSettings,
  BookmarkItem,
  DeepAnalysisResponse,
  DictStats,
  DocumentDetail,
  DocumentSummary,
  MasteredWordItem,
  NoteCreateInput,
  NoteItem,
  NoteUpdateInput,
  ReviewRating,
  ReviewStats,
  SentenceItem,
  TermGlossaryItem,
  VocabFilterLevel,
  VocabItem,
} from '../shared/types.js';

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

  /** 同步保存当前文档阅读进度与最后停留句 ID。 */
  updateProgress(id: string, progressRatio: number, lastSentenceId: string | null) {
    return requestJson<{ ok: boolean }>(`/api/documents/${encodeURIComponent(id)}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ progressRatio, lastSentenceId }),
    });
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

  /** 读取工作台配置、本地词典统计信息与运行操作系统平台。 */
  getSettings() {
    return requestJson<{ settings: AppSettings; dict: DictStats; platform?: string }>(
      '/api/settings'
    );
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

  /** 获取支持的 Edge 与云端英文语音音色列表。 */
  getTtsVoices() {
    return requestJson<{
      edgeVoices: Array<{ id: string; label: string; accent: string }>;
      cloudVoices: Array<{ id: string; label: string; accent: string }>;
    }>('/api/tts/voices');
  },

  /** 调用服务端神经语音接口合成朗读 MP3 音频流。 */
  async speakNeural(payload: {
    text: string;
    engine?: 'edge' | 'cloud_openai';
    voice?: string;
    settingsOverride?: Partial<AppSettings>;
  }): Promise<{ blob: Blob; engine: string; cached: boolean }> {
    const res = await fetch('/api/tts/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error || `TTS HTTP ${res.status}`);
    }
    return {
      blob: await res.blob(),
      engine: res.headers.get('X-TTS-Engine') || 'edge',
      cached: res.headers.get('X-TTS-Cached') === '1',
    };
  },
};
