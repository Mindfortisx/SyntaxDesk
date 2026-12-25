import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  NotebookPen,
  RefreshCw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import type { RenderedOriginalResponse, SentenceItem } from '../../shared/types.js';
import type { ArticleWidthMode } from '../../shared/workbenchLayout.js';
import { api } from '../api.js';
import {
  normalizePdfSelectionText,
  splitSelectionIntoSentences,
} from '../utils/textSelection.js';
import type { TextSelectionPayload } from './ArticlePane.js';

interface RichOriginalPaneProps {
  documentId: string;
  highlightedWord: string | null;
  lastSavedSentenceId: string | null;
  initialScrollY?: number;
  initialProgressRatio?: number;
  widthMode?: ArticleWidthMode;
  onRestoredPosition?: (notice: string) => void;
  onTextSelection: (payload: TextSelectionPayload) => void;
  onSpeakSelection: (text: string) => void;
  onDeepAnalyzeSelection: () => void;
  onQuoteSelection?: (text: string, sourceHint?: string) => void;
  onProgressChange: (
    ratio: number,
    sentenceId: string | null,
    scrollY?: number,
    immediate?: boolean
  ) => void;
  onActiveSentencesChange?: (sentences: SentenceItem[], chapterTitle?: string) => void;
}

/** 从记忆锚点（rich-ch:N）中解析上次停留的 EPUB 章节下标。 */
function parseSavedChapterIndex(marker: string | null | undefined): number {
  if (!marker) return 0;
  const m = marker.match(/^rich-ch:(\d+)$/);
  if (!m) return 0;
  const idx = Number(m[1]);
  return Number.isInteger(idx) && idx >= 0 ? idx : 0;
}

/** 还原容器内先前的点词高亮 <mark> 包装节点。 */
function clearWordHighlights(root: HTMLElement): void {
  const marks = root.querySelectorAll('mark.rich-word-hit');
  marks.forEach((mark) => {
    const parent = mark.parentNode;
    if (!parent) return;
    parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
    parent.normalize();
  });
}

/** 在纯文本节点级别安全高亮匹配英文词（不改写 innerHTML、不触碰 pre/code/标签属性）。 */
function highlightWordInDom(root: HTMLElement, rawWord: string | null): void {
  clearWordHighlights(root);
  const target = rawWord?.trim();
  if (!target || target.length < 2) return;

  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRe = new RegExp(`\\b${escaped}\\b`, 'gi');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    const parentTag = current.parentElement?.tagName.toLowerCase() ?? '';
    if (
      parentTag !== 'script' &&
      parentTag !== 'style' &&
      parentTag !== 'code' &&
      parentTag !== 'pre' &&
      current.nodeValue &&
      wordRe.test(current.nodeValue)
    ) {
      wordRe.lastIndex = 0;
      textNodes.push(current as Text);
    }
    current = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const text = textNode.nodeValue || '';
    wordRe.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = wordRe.exec(text)) !== null) {
      if (m.index > lastIdx) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx, m.index)));
      }
      const mark = document.createElement('mark');
      mark.className = 'rich-word-hit';
      mark.textContent = m[0];
      frag.appendChild(mark);
      lastIdx = m.index + m[0].length;
    }
    if (lastIdx < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}

/** DOCX / EPUB / HTML / Markdown 保真原文档阅读组件：保留表格、插图与层级排版并联动三栏。 */
export function RichOriginalPane({
  documentId,
  highlightedWord,
  lastSavedSentenceId,
  initialScrollY = 0,
  initialProgressRatio = 0,
  widthMode = 'wide',
  onRestoredPosition,
  onTextSelection,
  onSpeakSelection,
  onDeepAnalyzeSelection,
  onQuoteSelection,
  onProgressChange,
  onActiveSentencesChange,
}: RichOriginalPaneProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoredKeyRef = useRef('');
  const latestProgressRef = useRef<{
    ratio: number;
    chapterIndex: number;
    scrollY: number;
    dirty: boolean;
  }>({
    ratio: initialProgressRatio,
    chapterIndex: parseSavedChapterIndex(lastSavedSentenceId),
    scrollY: initialScrollY,
    dirty: false,
  });

  const onProgressRef = useRef(onProgressChange);
  onProgressRef.current = onProgressChange;
  const onRestoredRef = useRef(onRestoredPosition);
  onRestoredRef.current = onRestoredPosition;
  const onActiveSentencesRef = useRef(onActiveSentencesChange);
  onActiveSentencesRef.current = onActiveSentencesChange;

  const [data, setData] = useState<RenderedOriginalResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [chapterIndex, setChapterIndex] = useState(() =>
    parseSavedChapterIndex(lastSavedSentenceId)
  );
  const [floatingBar, setFloatingBar] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);

  /** 拉取服务端保真渲染且已做 XSS 消毒的原文档 HTML 内容。 */
  const fetchRendered = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.getRenderedOriginal(documentId);
      setData(res);
      if (res.chapters && res.chapters.length > 0) {
        const savedIdx = parseSavedChapterIndex(lastSavedSentenceId);
        setChapterIndex(Math.min(res.chapters.length - 1, savedIdx));
      } else {
        setChapterIndex(0);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '原文档加载失败');
    } finally {
      setLoading(false);
    }
  }, [documentId, lastSavedSentenceId]);

  useEffect(() => {
    restoredKeyRef.current = '';
    void fetchRendered();
  }, [fetchRendered]);

  const chapters = data?.chapters ?? [];
  const hasChapters = chapters.length > 1;
  const activeChapter = chapters.length > 0 ? chapters[chapterIndex] ?? chapters[0] : null;
  const activeHtml = activeChapter ? activeChapter.html : data?.html ?? '';
  const activeChapterTitle = activeChapter?.title;

  // 提取当前展示 HTML 的纯英文文本并切句，同步给左栏词汇提取与顶栏朗读
  useEffect(() => {
    if (!activeHtml) {
      onActiveSentencesRef.current?.([], activeChapterTitle);
      return;
    }
    const doc = new DOMParser().parseFromString(activeHtml, 'text/html');
    doc.querySelectorAll('pre, code').forEach((el) => el.remove());
    const text = (doc.body.textContent || '').trim();
    const sentences = splitSelectionIntoSentences(text, `rich-${chapterIndex}`);
    onActiveSentencesRef.current?.(sentences, activeChapterTitle);
  }, [activeHtml, chapterIndex, activeChapterTitle]);

  // 注入保真 HTML 后应用左侧点词高亮
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !activeHtml) return;
    el.innerHTML = activeHtml;
    highlightWordInDom(el, highlightedWord);
    return () => {
      clearWordHighlights(el);
    };
  }, [activeHtml]);

  useEffect(() => {
    const el = contentRef.current;
    if (!el || !activeHtml) return;
    highlightWordInDom(el, highlightedWord);
  }, [highlightedWord, activeHtml]);

  // 恢复上次滚动阅读进度
  useEffect(() => {
    if (loading || !activeHtml) return;
    const key = `${documentId}::${chapterIndex}::${Math.round(initialScrollY)}`;
    if (restoredKeyRef.current === key) return;
    restoredKeyRef.current = key;

    const raf = window.requestAnimationFrame(() => {
      const scrollEl = scrollRef.current;
      if (!scrollEl) return;
      if (initialScrollY > 18) {
        const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        scrollEl.scrollTop = Math.min(maxScroll, initialScrollY);
        if (scrollEl.scrollTop > 18) {
          onRestoredRef.current?.('已自动续读至上次阅读位置');
        }
      } else if (initialProgressRatio > 0.02) {
        const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        if (maxScroll > 0) {
          scrollEl.scrollTop = maxScroll * Math.min(1, initialProgressRatio);
          if (scrollEl.scrollTop > 18) {
            onRestoredRef.current?.('已自动续读至上次阅读位置');
          }
        }
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [loading, activeHtml, documentId, chapterIndex, initialScrollY, initialProgressRatio]);

  const progressTimerRef = useRef<number | null>(null);
  /** 防抖上报滚动进度比例与章节锚点。 */
  const handleScroll = () => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const maxScroll = scrollEl.scrollHeight - scrollEl.clientHeight;
    const ratio = maxScroll <= 0 ? 1 : Math.min(1, Math.max(0, scrollEl.scrollTop / maxScroll));
    latestProgressRef.current = {
      ratio,
      chapterIndex,
      scrollY: scrollEl.scrollTop,
      dirty: true,
    };
    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      const snap = latestProgressRef.current;
      snap.dirty = false;
      onProgressRef.current(
        snap.ratio,
        hasChapters ? `rich-ch:${snap.chapterIndex}` : null,
        snap.scrollY,
        false
      );
    }, 350);
  };

  useEffect(() => {
    /** 卸载或关闭页面前抢存最新原文档阅读位置。 */
    const onBeforeUnload = () => {
      const snap = latestProgressRef.current;
      if (snap.dirty) {
        onProgressRef.current(
          snap.ratio,
          hasChapters ? `rich-ch:${snap.chapterIndex}` : null,
          snap.scrollY,
          true
        );
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
      if (latestProgressRef.current.dirty) {
        const snap = latestProgressRef.current;
        snap.dirty = false;
        onProgressRef.current(
          snap.ratio,
          hasChapters ? `rich-ch:${snap.chapterIndex}` : null,
          snap.scrollY,
          true
        );
      }
    };
  }, [documentId, hasChapters]);

  /** 响应鼠标划选富文本内容，弹出操作浮条并同步左栏词汇与右栏语法。 */
  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setFloatingBar(null);
      return;
    }
    const cleaned = normalizePdfSelectionText(sel.toString());
    if (cleaned.length < 2 || !/[A-Za-z]/.test(cleaned)) {
      setFloatingBar(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const scrollEl = scrollRef.current;
    if (!scrollEl || !scrollEl.contains(range.commonAncestorContainer)) return;

    const sentences = splitSelectionIntoSentences(cleaned, `rich-sel-${chapterIndex}`);
    const rect = range.getBoundingClientRect();
    const containerRect = scrollEl.getBoundingClientRect();
    const top = Math.max(12, rect.top - containerRect.top + scrollEl.scrollTop - 44);
    const left = Math.max(
      16,
      Math.min(scrollEl.clientWidth - 330, rect.left - containerRect.left + rect.width / 2 - 155)
    );

    setFloatingBar({ text: cleaned, top, left });
    onTextSelection({
      text: cleaned,
      sentences:
        sentences.length > 0
          ? sentences
          : [{ id: `rich-sel-${chapterIndex}-1`, blockId: `rich-${chapterIndex}`, text: cleaned }],
      rect: { top, left },
    });
  };

  /** 切换 EPUB 章节并回到顶部。 */
  const selectChapter = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(chapters.length - 1, nextIdx));
    setChapterIndex(clamped);
    setFloatingBar(null);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    onProgressRef.current(0, `rich-ch:${clamped}`, 0, false);
  };

  const widthClass = useMemo(
    () =>
      widthMode === 'comfort'
        ? 'max-w-2xl'
        : widthMode === 'full'
          ? 'max-w-none'
          : 'max-w-4xl',
    [widthMode]
  );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#faf7f2]">
      {hasChapters && (
        <div className="flex items-center justify-between gap-2 border-b border-stone-200/80 bg-white/90 px-4 py-1.5 text-xs">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={chapterIndex <= 0}
              onClick={() => selectChapter(chapterIndex - 1)}
              className="rounded border border-stone-300 bg-white p-1 text-stone-700 hover:bg-stone-100 disabled:opacity-40"
              title="上一章"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <select
              value={chapterIndex}
              onChange={(e) => selectChapter(Number(e.target.value))}
              className="max-w-[260px] rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs font-medium text-stone-800 outline-none focus:border-amber-600"
            >
              {chapters.map((ch, idx) => (
                <option key={ch.id} value={idx}>
                  {idx + 1}/{chapters.length} · {ch.title}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={chapterIndex >= chapters.length - 1}
              onClick={() => selectChapter(chapterIndex + 1)}
              className="rounded border border-stone-300 bg-white p-1 text-stone-700 hover:bg-stone-100 disabled:opacity-40"
              title="下一章"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          <span className="text-[11px] text-stone-400">原文档保真排版</span>
        </div>
      )}

      <div
        ref={scrollRef}
        onMouseUp={handleMouseUp}
        onScroll={handleScroll}
        className={`thin-scroll relative flex-1 overflow-y-auto py-8 ${
          widthMode === 'full' ? 'px-6 lg:px-12' : 'px-6 md:px-10'
        }`}
      >
        {floatingBar && (
          <div
            style={{ top: floatingBar.top, left: floatingBar.left }}
            onMouseDown={(e) => e.preventDefault()}
            className="absolute z-20 flex items-center gap-1 rounded-xl border border-stone-700 bg-stone-900 px-2 py-1 text-xs text-white shadow-lg"
          >
            <button
              type="button"
              onClick={() => onSpeakSelection(floatingBar.text)}
              className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
            >
              <Volume2 className="h-3.5 w-3.5 text-amber-400" />
              朗读选中
            </button>
            <span className="h-3.5 w-px bg-stone-700" />
            <button
              type="button"
              onClick={onDeepAnalyzeSelection}
              className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
            >
              <Sparkles className="h-3.5 w-3.5 text-sky-400" />
              AI 精析选中
            </button>
            {onQuoteSelection && (
              <>
                <span className="h-3.5 w-px bg-stone-700" />
                <button
                  type="button"
                  onClick={() => {
                    onQuoteSelection(floatingBar.text, activeChapterTitle);
                    setFloatingBar(null);
                  }}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-stone-800"
                >
                  <NotebookPen className="h-3.5 w-3.5 text-emerald-400" />
                  摘录笔记
                </button>
              </>
            )}
          </div>
        )}

        {loading && (
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-xs text-stone-500">
            <Loader2 className="h-5 w-5 animate-spin text-amber-600" />
            <span>正在保真渲染原文档排版...</span>
          </div>
        )}

        {!loading && errorMsg && (
          <div className="mx-auto mt-10 max-w-md rounded-2xl border border-rose-200 bg-rose-50 p-6 text-center text-xs leading-relaxed text-rose-700">
            <p className="font-semibold">原文档保真渲染失败</p>
            <p className="mt-1">{errorMsg}</p>
            <button
              type="button"
              onClick={() => void fetchRendered()}
              className="mt-3 inline-flex items-center gap-1 rounded-lg border border-rose-300 bg-white px-3 py-1.5 font-medium text-rose-700 hover:bg-rose-100"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重试加载
            </button>
          </div>
        )}

        {!loading && !errorMsg && data && (
          <div className={`mx-auto ${widthClass} pb-24`}>
            <div className="mb-4 rounded-xl border border-stone-200/80 bg-white/80 px-3.5 py-2 text-xs text-stone-500">
              原文档视图：保留表格、插图与原始层级排版。用鼠标划选任意英文片段即可联动朗读、即时翻译、AI 语法与摘录笔记；如需逐句点击精读，可切换顶栏「纯净精读」。
            </div>

            {data.warnings && data.warnings.length > 0 && (
              <div className="mb-4 rounded-xl border border-amber-200/80 bg-amber-50/70 px-3.5 py-2 text-[11px] leading-relaxed text-amber-900">
                渲染提示：{data.warnings.join('；')}
              </div>
            )}

            <article
              ref={contentRef}
              className="rich-original-doc rounded-2xl border border-stone-200/75 bg-white px-6 py-7 shadow-xs md:px-10 md:py-9"
            />
          </div>
        )}
      </div>
    </div>
  );
}
