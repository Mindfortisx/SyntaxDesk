import { useEffect, useRef, useState } from 'react';
import { NotebookPen, Sparkles, Volume2 } from 'lucide-react';
import type { DocumentBlock, SentenceItem } from '../../shared/types.js';
import type { ArticleWidthMode } from '../../shared/workbenchLayout.js';

export interface TextSelectionPayload {
  text: string;
  sentences: SentenceItem[];
  rect: { top: number; left: number };
}

interface ArticlePaneProps {
  documentId: string;
  blocks: DocumentBlock[];
  activeSentenceId: string | null;
  speakingSentenceId: string | null;
  highlightedWord: string | null;
  lastSavedSentenceId: string | null;
  initialScrollY?: number;
  initialProgressRatio?: number;
  onRestoredPosition?: (notice: string) => void;
  onSelectSentence: (sentence: SentenceItem) => void;
  onTextSelection: (payload: TextSelectionPayload) => void;
  onSpeakSelection: (text: string) => void;
  onDeepAnalyzeSelection: () => void;
  onQuoteSelection?: (text: string) => void;
  onProgressChange: (
    ratio: number,
    sentenceId: string | null,
    scrollY?: number,
    immediate?: boolean
  ) => void;
  onVisibleBlockIdsChange?: (blockIds: string[]) => void;
  widthMode?: ArticleWidthMode;
}

/** 在句中高亮用户选中的左栏词汇。 */
function renderHighlightedSentence(text: string, highlightedWord: string | null) {
  if (!highlightedWord) return text;
  const escaped = highlightedWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(\\b${escaped}\\b)`, 'gi');
  const parts = text.split(regex);
  if (parts.length === 1) return text;
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="rounded bg-amber-200/80 px-0.5 text-stone-900">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

/** 纯净阅读中栏正文渲染组件：支持点句精析、划选悬浮条、朗读自动滚动与精准进度记忆恢复。 */
export function ArticlePane({
  documentId,
  blocks,
  activeSentenceId,
  speakingSentenceId,
  highlightedWord,
  lastSavedSentenceId,
  initialScrollY = 0,
  initialProgressRatio = 0,
  onRestoredPosition,
  onSelectSentence,
  onTextSelection,
  onSpeakSelection,
  onDeepAnalyzeSelection,
  onQuoteSelection,
  onProgressChange,
  onVisibleBlockIdsChange,
  widthMode = 'wide',
}: ArticlePaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [floatingBar, setFloatingBar] = useState<{
    text: string;
    top: number;
    left: number;
  } | null>(null);

  const sentenceLookup = useRef(new Map<string, SentenceItem>());
  const latestProgressRef = useRef<{
    ratio: number;
    sentenceId: string | null;
    scrollY: number;
    dirty: boolean;
  }>({ ratio: initialProgressRatio, sentenceId: lastSavedSentenceId, scrollY: initialScrollY, dirty: false });
  const restoredKeyRef = useRef<string>('');
  const onProgressChangeRef = useRef(onProgressChange);
  onProgressChangeRef.current = onProgressChange;
  const onRestoredRef = useRef(onRestoredPosition);
  onRestoredRef.current = onRestoredPosition;

  useEffect(() => {
    const map = new Map<string, SentenceItem>();
    for (const b of blocks) {
      for (const s of b.sentences) {
        map.set(s.id, s);
      }
    }
    sentenceLookup.current = map;
  }, [blocks]);

  /** 扫描当前滚动视口顶部最先可见的句子 ID 作为自动阅读记忆锚点。 */
  const findTopVisibleSentenceId = (el: HTMLElement): string | null => {
    const cRect = el.getBoundingClientRect();
    const nodes = el.querySelectorAll<HTMLElement>('[data-sentence-id]');
    for (const node of nodes) {
      const r = node.getBoundingClientRect();
      if (r.bottom > cRect.top + 8 && r.top < cRect.bottom) {
        return node.dataset.sentenceId ?? null;
      }
    }
    return null;
  };

  /** 计算当前容器阅读进度与锚点句子并更新最新待持久化快照。 */
  const captureCurrentPosition = (overrideSentenceId?: string | null) => {
    const el = containerRef.current;
    if (!el) return null;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const ratio = maxScroll <= 0 ? 1 : Math.min(1, Math.max(0, el.scrollTop / maxScroll));
    const anchorId =
      overrideSentenceId !== undefined
        ? overrideSentenceId
        : activeSentenceId || findTopVisibleSentenceId(el);
    latestProgressRef.current = {
      ratio,
      sentenceId: anchorId,
      scrollY: el.scrollTop,
      dirty: true,
    };
    return latestProgressRef.current;
  };

  // Smooth scroll when TTS speaks
  useEffect(() => {
    const targetId = speakingSentenceId || activeSentenceId;
    if (!targetId || !containerRef.current) return;
    const el = containerRef.current.querySelector<HTMLElement>(
      `[data-sentence-id="${CSS.escape(targetId)}"]`
    );
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [speakingSentenceId]);

  // 首次进入文档、切章或外部显式从书签跳转时，仅恢复一次上次阅读记忆点
  const chapterHeadId = blocks[0]?.id ?? '';
  useEffect(() => {
    const container = containerRef.current;
    if (!container || blocks.length === 0) return;
    const restoreKey = `${documentId}::${chapterHeadId}::${lastSavedSentenceId ?? ''}::${Math.round(initialScrollY)}`;
    if (restoredKeyRef.current === restoreKey) return;
    restoredKeyRef.current = restoreKey;

    const raf = window.requestAnimationFrame(() => {
      let restored = false;
      if (lastSavedSentenceId) {
        const el = container.querySelector<HTMLElement>(
          `[data-sentence-id="${CSS.escape(lastSavedSentenceId)}"]`
        );
        if (el) {
          el.scrollIntoView({ behavior: 'auto', block: 'start' });
          restored = container.scrollTop > 12;
        }
      }
      if (!restored && initialScrollY > 12) {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTop = Math.min(maxScroll, initialScrollY);
        restored = container.scrollTop > 12;
      } else if (!restored && initialProgressRatio > 0.02) {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        if (maxScroll > 0) {
          container.scrollTop = maxScroll * Math.min(1, initialProgressRatio);
          restored = container.scrollTop > 12;
        }
      }
      if (restored) {
        onRestoredRef.current?.('已自动续读至上次阅读位置');
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [documentId, chapterHeadId, blocks.length, lastSavedSentenceId, initialScrollY, initialProgressRatio]);

  /** 响应鼠标抬起划选事件，提取所跨句子并定位弹出操作浮条。 */
  const handleMouseUp = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setFloatingBar(null);
      return;
    }

    const text = sel.toString().replace(/\s+/g, ' ').trim();
    if (text.length < 2 || !/[a-zA-Z]/.test(text)) {
      setFloatingBar(null);
      return;
    }

    const range = sel.getRangeAt(0);
    const container = containerRef.current;
    if (!container || !container.contains(range.commonAncestorContainer)) {
      return;
    }

    const matchedSentences: SentenceItem[] = [];
    const sentNodes = container.querySelectorAll<HTMLElement>('[data-sentence-id]');
    sentNodes.forEach((node) => {
      if (range.intersectsNode(node)) {
        const sid = node.dataset.sentenceId;
        const item = sid ? sentenceLookup.current.get(sid) : undefined;
        if (item) matchedSentences.push(item);
      }
    });

    const effectiveSentences: SentenceItem[] =
      matchedSentences.length > 0
        ? matchedSentences.length === 1 && text.length < matchedSentences[0].text.length
          ? [
              {
                id: `${matchedSentences[0].id}-sel`,
                blockId: matchedSentences[0].blockId,
                text,
              },
            ]
          : matchedSentences
        : [{ id: 'custom-selection', blockId: 'custom', text }];

    const rect = range.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const top = Math.max(12, rect.top - containerRect.top + container.scrollTop - 44);
    const left = Math.max(
      16,
      Math.min(container.clientWidth - 330, rect.left - containerRect.left + rect.width / 2 - 155)
    );

    setFloatingBar({ text, top, left });
    onTextSelection({
      text,
      sentences: effectiveSentences,
      rect: { top, left },
    });
  };

  // Track visible blocks via IntersectionObserver for scroll_stream mode
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !onVisibleBlockIdsChange) return;

    const visibleSet = new Set<string>();
    let timer: number | null = null;
    /** 防抖汇报当前视口内可见的段落块 ID 列表（供随滚随析使用）。 */
    const emit = () => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const ordered = blocks
          .map((b) => b.id)
          .filter((id) => visibleSet.has(id));
        onVisibleBlockIdsChange(ordered);
      }, 280);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const bid = (entry.target as HTMLElement).dataset.blockId;
          if (!bid) continue;
          if (entry.isIntersecting) visibleSet.add(bid);
          else visibleSet.delete(bid);
        }
        emit();
      },
      { root: container, threshold: 0.1 }
    );

    const nodes = container.querySelectorAll<HTMLElement>('[data-block-id]');
    nodes.forEach((n) => observer.observe(n));

    return () => {
      if (timer) window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [blocks, onVisibleBlockIdsChange]);

  // Report reading progress on scroll & flush before unmount/unload
  const progressTimer = useRef<number | null>(null);
  /** 防抖上报当前滚动阅读进度比例、顶部可见句锚点与滚动坐标。 */
  const handleScroll = () => {
    captureCurrentPosition();
    if (progressTimer.current) window.clearTimeout(progressTimer.current);
    progressTimer.current = window.setTimeout(() => {
      const snap = captureCurrentPosition();
      if (!snap) return;
      snap.dirty = false;
      onProgressChangeRef.current(snap.ratio, snap.sentenceId, snap.scrollY, false);
    }, 350);
  };

  useEffect(() => {
    /** 窗口关闭或页面卸载前立即通过 keepalive 通道抢存最后阅读记忆点。 */
    const onBeforeUnload = () => {
      const snap = captureCurrentPosition() ?? latestProgressRef.current;
      if (snap.dirty) {
        onProgressChangeRef.current(snap.ratio, snap.sentenceId, snap.scrollY, true);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (progressTimer.current) window.clearTimeout(progressTimer.current);
      if (latestProgressRef.current.dirty) {
        const snap = latestProgressRef.current;
        snap.dirty = false;
        onProgressChangeRef.current(snap.ratio, snap.sentenceId, snap.scrollY, true);
      }
    };
  }, [documentId]);

  /** 选中指定句子并同步触发右侧句法解析与阅读进度锚点更新。 */
  const activateSentence = (s: SentenceItem) => {
    setFloatingBar(null);
    onSelectSentence(s);
    const snap = captureCurrentPosition(s.id);
    if (snap) {
      snap.dirty = false;
      onProgressChangeRef.current(snap.ratio, s.id, snap.scrollY, false);
    }
  };

  /** 将段内句子列表渲染为支持鼠标点击与键盘回车/空格选择的交互行内节点。 */
  const renderSentences = (sentences: SentenceItem[]) =>
    sentences.map((s) => {
      const isSpeaking = speakingSentenceId === s.id;
      const isActive = activeSentenceId === s.id;
      return (
        <span
          key={s.id}
          role="button"
          tabIndex={0}
          aria-pressed={isActive}
          data-sentence-id={s.id}
          onClick={(e) => {
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 1) return;
            e.stopPropagation();
            activateSentence(s);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              activateSentence(s);
            }
          }}
          className={`cursor-pointer rounded px-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 ${
            isSpeaking
              ? 'bg-amber-200/80 text-stone-950 ring-1 ring-amber-400'
              : isActive
                ? 'bg-sky-100/85 text-stone-950 ring-1 ring-sky-300'
                : 'hover:bg-stone-200/55'
          }`}
        >
          {renderHighlightedSentence(s.text, highlightedWord)}{' '}
        </span>
      );
    });

  const widthClass =
    widthMode === 'comfort'
      ? 'max-w-2xl'
      : widthMode === 'full'
        ? 'max-w-none'
        : 'max-w-5xl';

  return (
    <main
      ref={containerRef}
      onMouseUp={handleMouseUp}
      onScroll={handleScroll}
      className={`thin-scroll relative h-full overflow-y-auto bg-[#faf7f2] py-8 ${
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
                  onQuoteSelection(floatingBar.text);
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

      <article className={`font-reading mx-auto ${widthClass} space-y-5 pb-24 text-[#23201c]`}>
        <div className="mb-4 rounded-xl border border-stone-200/80 bg-white/75 px-3.5 py-2 font-sans text-xs text-stone-500">
          提示：点击任意英文句子可联动右侧语法详解；用鼠标划选任意词或段落，左右两栏将实时同步为选中内容分析。
        </div>

        {blocks.map((block) => {
          if (block.type === 'h1') {
            return (
              <h1 key={block.id} data-block-id={block.id} className="text-2xl leading-snug font-bold text-stone-950">
                {renderSentences(block.sentences)}
              </h1>
            );
          }
          if (block.type === 'h2') {
            return (
              <h2 key={block.id} data-block-id={block.id} className="pt-2 text-xl leading-snug font-bold text-stone-900">
                {renderSentences(block.sentences)}
              </h2>
            );
          }
          if (block.type === 'h3') {
            return (
              <h3 key={block.id} data-block-id={block.id} className="pt-1 text-lg leading-snug font-semibold text-stone-900">
                {renderSentences(block.sentences)}
              </h3>
            );
          }
          if (block.type === 'blockquote') {
            return (
              <blockquote
                key={block.id}
                data-block-id={block.id}
                className="border-l-4 border-amber-400 bg-amber-50/45 py-2 pr-3 pl-4 text-[17px] leading-8 italic text-stone-700"
              >
                {renderSentences(block.sentences)}
              </blockquote>
            );
          }
          if (block.type === 'code') {
            return (
              <pre
                key={block.id}
                data-block-id={block.id}
                className="overflow-x-auto rounded-xl bg-stone-900 p-4 font-mono text-xs leading-relaxed text-stone-100"
              >
                <code>{block.text}</code>
              </pre>
            );
          }
          if (block.type === 'li') {
            return (
              <div key={block.id} data-block-id={block.id} className="flex gap-2.5 pl-2 text-[17px] leading-8">
                <span className="mt-3 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-600" />
                <p className="flex-1">{renderSentences(block.sentences)}</p>
              </div>
            );
          }
          return (
            <p key={block.id} data-block-id={block.id} className="text-[18px] leading-[1.85] tracking-[0.005em]">
              {renderSentences(block.sentences)}
            </p>
          );
        })}
      </article>
    </main>
  );
}
