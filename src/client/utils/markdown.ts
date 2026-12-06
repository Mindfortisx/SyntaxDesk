import { marked } from 'marked';
import type { NoteItem, NoteUpdateInput, SentenceGrammar } from '../../shared/types.js';

const FORBIDDEN_TAGS =
  'script, style, iframe, object, embed, form, input, button, textarea, select, link, meta, base, svg, math';
const SAFE_URI_RE = /^(?:https?:\/\/|mailto:|#|\/)/i;
export const WEB_MARKER_PREFIX = '> 📍 ';

/** 对从 marked 渲染出的 HTML 做统一 XSS 白名单清洗，可选保留同步行号与页面标记属性。 */
function sanitizeParsedHtml(rawHtml: string): string {
  if (typeof window === 'undefined' || typeof DOMParser === 'undefined') {
    return rawHtml;
  }

  const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
  doc.body.querySelectorAll(FORBIDDEN_TAGS).forEach((el) => el.remove());

  doc.body.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'style') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        name === 'href' ||
        name === 'src' ||
        name === 'xlink:href' ||
        name === 'formaction' ||
        name === 'action'
      ) {
        // 剥离控制字符和空白后校验协议，防止 java\tscript: 类畸形 XSS 绕过
        const val = attr.value.replace(/[\u0000-\u0020]+/g, '').trim();
        if (val && !SAFE_URI_RE.test(val)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
    if (el.tagName === 'BLOCKQUOTE') {
      const txt = (el.textContent || '').trim();
      const firstLink = el.querySelector('a[href]');
      const href = firstLink?.getAttribute('href') || '';
      if (txt.startsWith('📍') && /^https?:\/\//i.test(href)) {
        el.classList.add('note-page-marker');
        firstLink?.setAttribute('data-web-marker-url', href);
      }
    }
  });

  return doc.body.innerHTML;
}

/** 统计字符串中换行符的数量，用于精确计算 Markdown 块的源码起止行号。 */
function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** 为渲染后的单个 HTML 块首标签安全注入行号属性（兼容浏览器与无 DOM 环境）。 */
function annotateRenderedBlockHtml(
  blockHtml: string,
  startLine: number,
  endLine: number,
  listItemRanges?: Array<{ start: number; end: number }>
): string {
  let annotated = blockHtml.replace(
    /^(\s*<([a-zA-Z0-9-]+))(\b[^>]*)>/,
    `$1 data-line-start="${startLine}" data-line-end="${endLine}"$3>`
  );

  if (listItemRanges && listItemRanges.length > 0) {
    let idx = 0;
    annotated = annotated.replace(/<li(\b[^>]*)>/gi, (_match, attrs: string) => {
      const range = listItemRanges[idx];
      idx += 1;
      if (!range) return `<li${attrs}>`;
      return `<li data-line-start="${range.start}" data-line-end="${range.end}"${attrs}>`;
    });
  }

  return annotated;
}

/** 将笔记 Markdown 安全渲染为 HTML，并清洗危险标签、事件属性与恶意协议链接。 */
export function renderSafeMarkdown(md: string): string {
  const source = md?.trim();
  if (!source) return '';

  const rawHtml = marked.parse(source, {
    async: false,
    gfm: true,
    breaks: true,
  }) as string;

  return sanitizeParsedHtml(rawHtml);
}

/** 将笔记 Markdown 渲染为附带源码起止行号与网页路标标识的安全 HTML，用于分栏精准跟随。 */
export function renderSafeMarkdownWithLines(md: string): string {
  if (!md || !md.trim()) return '';

  const tokens = marked.lexer(md, { gfm: true, breaks: true });
  let cursorLine = 1;
  const htmlChunks: string[] = [];

  for (const token of tokens) {
    const raw = token.raw ?? '';
    const rawNewlines = countNewlines(raw);
    if (token.type === 'space') {
      cursorLine += rawNewlines;
      continue;
    }

    const trimmedRaw = raw.replace(/\n+$/, '');
    const innerNewlines = countNewlines(trimmedRaw);
    const startLine = cursorLine;
    const endLine = startLine + innerNewlines;

    let itemRanges: Array<{ start: number; end: number }> | undefined;
    if (token.type === 'list' && 'items' in token && Array.isArray(token.items)) {
      itemRanges = [];
      let itemLine = startLine;
      for (const item of token.items) {
        const itemRaw = item.raw ?? '';
        const itemInner = countNewlines(itemRaw.replace(/\n+$/, ''));
        itemRanges.push({ start: itemLine, end: itemLine + itemInner });
        itemLine += countNewlines(itemRaw);
      }
    }

    const parsedBlock = marked.parser([token], { gfm: true, breaks: true });
    htmlChunks.push(annotateRenderedBlockHtml(parsedBlock, startLine, endLine, itemRanges));
    cursorLine += rawNewlines;
  }

  return sanitizeParsedHtml(htmlChunks.join('\n'));
}

/** 根据网页 URL 提取稳定的站点级连续笔记归属键，使同站跨子页共享一篇笔记。 */
export function extractNoteSiteKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'web-site:unknown';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host ? `web-site:${host}` : `web:${trimmed}`;
  } catch {
    return `web:${trimmed}`;
  }
}

/** 将网页标题与地址格式化为标准 Markdown 页面路标引用行。 */
export function formatWebPageMarker(title: string, url: string): string {
  const cleanTitle = (title || url)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .trim()
    .slice(0, 96);
  const cleanUrl = url.trim();
  return `${WEB_MARKER_PREFIX}[${cleanTitle || cleanUrl}](${cleanUrl})`;
}

const TRAILING_MARKER_RE = /(?:^|\n)(> 📍 \[[^\n]*\]\((https?:\/\/[^\s)]+)\))\s*$/;

/** 在翻页时智能落位或原地更新末尾空白页面路标，防止连续跳页造成笔记刷屏。 */
export function upsertWebPageMarker(
  existingContent: string,
  params: { title: string; url: string }
): { content: string; markerUrl: string; action: 'inserted' | 'updated' | 'skipped' } {
  const targetUrl = params.url.trim();
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return { content: existingContent, markerUrl: targetUrl, action: 'skipped' };
  }

  const nextMarker = formatWebPageMarker(params.title, targetUrl);
  const trimmedEnd = existingContent.replace(/\s+$/, '');
  if (!trimmedEnd) {
    return { content: existingContent, markerUrl: targetUrl, action: 'skipped' };
  }

  const trailingMatch = trimmedEnd.match(TRAILING_MARKER_RE);
  if (trailingMatch) {
    const prevUrl = trailingMatch[2];
    if (prevUrl === targetUrl) {
      return { content: existingContent, markerUrl: targetUrl, action: 'skipped' };
    }
    const prefix = trimmedEnd.slice(0, trimmedEnd.length - trailingMatch[1].length).replace(/\s+$/, '');
    const updated = prefix ? `${prefix}\n\n${nextMarker}\n\n` : `${nextMarker}\n\n`;
    return { content: updated, markerUrl: targetUrl, action: 'updated' };
  }

  return {
    content: `${trimmedEnd}\n\n${nextMarker}\n\n`,
    markerUrl: targetUrl,
    action: 'inserted',
  };
}

/** 在编辑器当前光标位置插入一枚可点击跳转的网页路标锚点并返回新光标位置。 */
export function insertWebPageMarkerAtCursor(
  existingContent: string,
  cursorOffset: number,
  params: { title: string; url: string }
): { content: string; nextCursor: number } {
  const marker = formatWebPageMarker(params.title, params.url);
  const safeOffset = Math.max(0, Math.min(existingContent.length, cursorOffset));
  const before = existingContent.slice(0, safeOffset);
  const after = existingContent.slice(safeOffset);
  const needLeadingBreak = before.length > 0 && !before.endsWith('\n\n')
    ? before.endsWith('\n')
      ? '\n'
      : '\n\n'
    : '';
  const needTrailingBreak = after.length > 0 && !after.startsWith('\n\n')
    ? after.startsWith('\n')
      ? '\n'
      : '\n\n'
    : after.length === 0
      ? '\n\n'
      : '';
  const insertion = `${needLeadingBreak}${marker}${needTrailingBreak}`;
  const nextContent = `${before}${insertion}${after}`;
  return {
    content: nextContent,
    nextCursor: before.length + insertion.length,
  };
}

/** 将文档标题或来源 URL 格式化为 Markdown 来源标注文本。 */
function formatSourceLabel(documentTitle?: string, sourceUrl?: string): string {
  const title = documentTitle?.trim();
  const url = sourceUrl?.trim();
  if (url) {
    return `[${title || url}](${url})`;
  }
  if (title) {
    return `《${title}》`;
  }
  return '';
}

/** 将划选英文文本与可选译文、来源格式化为 Markdown 引用块。 */
export function formatQuoteSnippet(params: {
  text: string;
  translation?: string;
  documentTitle?: string;
  sourceUrl?: string;
}): string {
  const quoted = params.text
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');

  const lines: string[] = [quoted];
  if (params.translation?.trim()) {
    lines.push(`- **译文**：${params.translation.trim()}`);
  }
  const src = formatSourceLabel(params.documentTitle, params.sourceUrl);
  if (src) {
    lines.push(`- **来源**：${src}`);
  }
  return lines.join('\n');
}

/** 将 AI 生成的句子语法精析结果排版为结构化 Markdown 笔记片段。 */
export function formatGrammarNoteSnippet(
  sg: SentenceGrammar,
  source?: { documentTitle?: string; sourceUrl?: string }
): string {
  const lines: string[] = [];
  const quoted = sg.sentenceText
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  lines.push(quoted, '');

  if (sg.translation?.trim()) {
    lines.push(`- **地道译文**：${sg.translation.trim()}`);
  }
  if (sg.structureSummary?.trim()) {
    lines.push(`- **句子主干**：${sg.structureSummary.trim()}`);
  }
  if (sg.structureParts.length > 0) {
    lines.push('- **成分拆解**：');
    for (const part of sg.structureParts) {
      lines.push(
        `  - \`${part.role}\` ${part.text}${part.note ? `（${part.note}）` : ''}`
      );
    }
  }
  if (sg.grammarPoints.length > 0) {
    lines.push('- **核心语法点**：');
    for (const gp of sg.grammarPoints) {
      lines.push(`  - **${gp.title}**：${gp.explanation}`);
    }
  }
  if (sg.phrases.length > 0) {
    lines.push('- **固定搭配**：');
    for (const ph of sg.phrases) {
      lines.push(`  - \`${ph.phrase}\`：${ph.meaning}`);
    }
  }
  const src = formatSourceLabel(source?.documentTitle, source?.sourceUrl);
  if (src) {
    lines.push(`- **来源**：${src}`);
  }
  return lines.join('\n');
}

/** 将新摘录片段平滑追加到现有笔记末尾并保持空行间隔。 */
export function appendMarkdownBlock(existing: string, snippet: string): string {
  const cleanSnippet = snippet.trim();
  if (!cleanSnippet) return existing;
  const trimmedExisting = existing.replace(/\s+$/, '');
  if (!trimmedExisting) return `${cleanSnippet}\n`;
  return `${trimmedExisting}\n\n${cleanSnippet}\n`;
}

/** 提取笔记正文的纯文本摘要，用于左侧列表卡片展示。 */
export function extractMarkdownExcerpt(md: string, maxLen = 90): string {
  const plain = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~>-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return '暂无内容';
  return plain.length > maxLen ? `${plain.slice(0, maxLen)}...` : plain;
}

/** 判断笔记列表刷新或切换时是否应保留当前未保存草稿（任意脏草稿均不可被新列表或失败切换覆盖）。 */
export function shouldPreserveDirtyNoteDraft(
  currentDraft: { id: string; dirty: boolean } | null,
  _nextNoteId?: string | null
): boolean {
  return Boolean(currentDraft && currentDraft.dirty);
}

export type NoteDraftSaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

export interface NoteDraftSnapshot {
  id: string;
  title: string;
  content: string;
  tags: string[];
  dirty: boolean;
}

export interface NoteDraftCoordinatorState {
  notes: NoteItem[];
  loading: boolean;
  selectedId: string | null;
  retainedNote: NoteItem | null;
  selectedNote: NoteItem | null;
  draft: NoteDraftSnapshot | null;
  saveStatus: NoteDraftSaveStatus;
  saveError: string | null;
}

/** 结合当前列表与滞留锚点解析右侧正在编辑的笔记对象，避免保存失败搜索将其隐藏时卸载编辑区。 */
export function resolveSelectedNoteItem(
  notes: NoteItem[],
  selectedId: string | null,
  retainedNote: NoteItem | null
): NoteItem | null {
  if (!selectedId) return null;
  const hit = notes.find((n) => n.id === selectedId);
  if (hit) return hit;
  return retainedNote && retainedNote.id === selectedId ? retainedNote : null;
}

export type NoteDraftScopeFilter = 'all' | 'doc' | 'standalone';

/** 创建笔记库草稿保存与搜索/切换协调器：确保自动或强制保存失败时不覆盖未落库草稿且阻止丢稿切换。 */
export function createNoteDraftCoordinator(deps: {
  listNotes: (params?: { scope?: NoteDraftScopeFilter; q?: string }) => Promise<{ notes: NoteItem[] }>;
  updateNote: (
    id: string,
    input: NoteUpdateInput,
    options?: { keepalive?: boolean }
  ) => Promise<{ note: NoteItem }>;
  initialSelectedId?: string | null;
  isMounted?: () => boolean;
  onStateChange?: (state: NoteDraftCoordinatorState) => void;
}) {
  let notes: NoteItem[] = [];
  let loading = true;
  let selectedId: string | null = deps.initialSelectedId ?? null;
  let retainedNote: NoteItem | null = null;
  let draft: NoteDraftSnapshot | null = null;
  let saveStatus: NoteDraftSaveStatus = 'idle';
  let saveError: string | null = null;
  let fetchSeq = 0;

  /** 读取当前笔记协调器的完整只读状态快照。 */
  const getState = (): NoteDraftCoordinatorState => ({
    notes,
    loading,
    selectedId,
    retainedNote,
    selectedNote: resolveSelectedNoteItem(notes, selectedId, retainedNote),
    draft: draft ? { ...draft, tags: [...draft.tags] } : null,
    saveStatus,
    saveError,
  });

  /** 触发状态变更通知回调。 */
  const emit = () => {
    deps.onStateChange?.(getState());
  };

  /** 检查宿主是否仍处于挂载状态。 */
  const mounted = () => (deps.isMounted ? deps.isMounted() : true);

  /** 将指定笔记加载为当前编辑草稿（清空脏标记与错误状态）。 */
  const loadNote = (note: NoteItem | null) => {
    if (!note) {
      selectedId = null;
      retainedNote = null;
      draft = null;
      saveStatus = 'idle';
      saveError = null;
      return;
    }
    selectedId = note.id;
    retainedNote = note;
    draft = {
      id: note.id,
      title: note.title,
      content: note.content,
      tags: [...note.tags],
      dirty: false,
    };
    saveStatus = 'saved';
    saveError = null;
  };

  /** 将指定草稿快照提交至后端保存，返回是否成功落库。 */
  const persistSnapshot = async (
    snap: NoteDraftSnapshot,
    keepalive = false
  ): Promise<boolean> => {
    if (!snap.dirty) return true;
    /** 校验当前编辑草稿是否仍对应本次待保存笔记。 */
    const isCurrent = () => mounted() && draft?.id === snap.id;

    if (isCurrent()) {
      saveStatus = 'saving';
      saveError = null;
      emit();
    }

    try {
      const res = await deps.updateNote(
        snap.id,
        {
          title: snap.title,
          content: snap.content,
          tags: snap.tags,
        },
        keepalive ? { keepalive: true } : undefined
      );
      const updated = res.note;
      if (mounted()) {
        notes = notes.map((n) => (n.id === updated.id ? updated : n));
        if (retainedNote?.id === updated.id) {
          retainedNote = updated;
        }
      }
      if (isCurrent() && draft) {
        if (
          draft.title === snap.title &&
          draft.content === snap.content &&
          JSON.stringify(draft.tags) === JSON.stringify(snap.tags)
        ) {
          draft.dirty = false;
          saveStatus = 'saved';
          saveError = null;
        } else {
          draft.dirty = true;
          saveStatus = 'dirty';
        }
        emit();
      } else if (mounted()) {
        emit();
      }
      return true;
    } catch (err) {
      if (isCurrent()) {
        saveStatus = 'error';
        saveError = err instanceof Error ? err.message : '保存失败';
        emit();
      }
      return false;
    }
  };

  /** 立即冲刷当前未保存草稿（最多补存一次并发新编辑），全部落库返回 true，失败返回 false。 */
  const flushSave = async (keepalive = false): Promise<boolean> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!draft?.dirty) return true;
      const snap: NoteDraftSnapshot = { ...draft, tags: [...draft.tags] };
      const ok = await persistSnapshot(snap, keepalive);
      if (!ok) return false;
      if (!draft?.dirty) return true;
    }
    return !draft?.dirty;
  };

  /** 局部更新当前编辑草稿并标记为待保存。 */
  const updateDraftFields = (
    partial: Partial<Pick<NoteDraftSnapshot, 'title' | 'content' | 'tags'>>
  ) => {
    if (!draft) return;
    if (partial.title !== undefined) draft.title = partial.title;
    if (partial.content !== undefined) draft.content = partial.content;
    if (partial.tags !== undefined) draft.tags = [...partial.tags];
    draft.dirty = true;
    saveStatus = 'dirty';
    saveError = null;
    emit();
  };

  /** 刷新左侧笔记列表：先保存当前草稿；若保存失败或仍未落库，刷新列表时保持当前草稿不变。 */
  const refreshNotes = async (params?: {
    scope?: NoteDraftScopeFilter;
    query?: string;
    preferredId?: string | null;
  }) => {
    const seq = ++fetchSeq;
    loading = true;
    emit();
    try {
      const savedOk = await flushSave();
      const { notes: fetched } = await deps.listNotes({
        scope: params?.scope,
        q: params?.query || undefined,
      });
      if (!mounted() || fetchSeq !== seq) return;
      notes = fetched;

      // 保存失败或仍有最新未落库草稿时，严禁被搜索/筛选结果覆盖当前编辑草稿
      if (!savedOk || shouldPreserveDirtyNoteDraft(draft)) {
        if (!retainedNote && draft) {
          const hitSelf = fetched.find((n) => n.id === draft?.id) ?? null;
          if (hitSelf) retainedNote = hitSelf;
        }
        return;
      }

      const targetId = params?.preferredId !== undefined ? params.preferredId : selectedId;
      const hit = targetId ? fetched.find((n) => n.id === targetId) : undefined;
      const chosen = hit ?? fetched[0] ?? null;
      loadNote(chosen);
    } finally {
      if (mounted() && fetchSeq === seq) {
        loading = false;
        emit();
      }
    }
  };

  /** 切换当前选中的笔记；若上一篇草稿保存失败则阻止切换并保持失败草稿可见。 */
  const selectNote = async (note: NoteItem): Promise<boolean> => {
    if (note.id === selectedId) return true;
    const savedOk = await flushSave();
    if (!savedOk || shouldPreserveDirtyNoteDraft(draft)) {
      saveStatus = 'error';
      if (!saveError) {
        saveError = '当前草稿保存失败，请点击重试保存后再切换笔记。';
      }
      emit();
      return false;
    }
    loadNote(note);
    emit();
    return true;
  };

  /** 在成功新建笔记后将其加入列表并设为当前编辑目标。 */
  const applyCreatedNote = (note: NoteItem) => {
    notes = [note, ...notes];
    loadNote(note);
    emit();
  };

  /** 删除指定笔记并切向列表中下一篇笔记。 */
  const applyDeletedNote = (id: string) => {
    notes = notes.filter((n) => n.id !== id);
    const next = notes[0] ?? null;
    loadNote(next);
    emit();
  };

  return {
    getState,
    loadNote,
    persistSnapshot,
    flushSave,
    updateDraftFields,
    refreshNotes,
    selectNote,
    applyCreatedNote,
    applyDeletedNote,
  };
}
