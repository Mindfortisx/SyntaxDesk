import { useCallback, useEffect, useRef, type MouseEvent, type RefObject } from 'react';

interface UseMarkdownSplitSyncOptions {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  previewRef: RefObject<HTMLDivElement | null>;
  content: string;
  enabled: boolean;
  onNavigateWebUrl?: (url: string) => void;
}

/** 计算文本编辑器指定字符偏移量对应的 1-based 源码行号。 */
function offsetToLineNumber(text: string, offset: number): number {
  const safe = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  for (let i = 0; i < safe; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** 根据目标 1-based 行号计算该行首字符在文本中的偏移量。 */
function lineNumberToOffset(text: string, targetLine: number): number {
  if (targetLine <= 1) return 0;
  let line = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      if (line >= targetLine) return i + 1;
    }
  }
  return text.length;
}

/** 计算子元素相对于指定滚动容器顶部的累计偏移。 */
function getOffsetTopWithinContainer(el: HTMLElement, container: HTMLElement): number {
  const elRect = el.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return elRect.top - containerRect.top + container.scrollTop;
}

/** 在分栏模式下实现左侧 Markdown 编辑光标与右侧预览块的双向行级同步与高亮提示。 */
export function useMarkdownSplitSync({
  textareaRef,
  previewRef,
  content,
  enabled,
  onNavigateWebUrl,
}: UseMarkdownSplitSyncOptions) {
  const rafRef = useRef<number | null>(null);
  const lastHighlightedElRef = useRef<HTMLElement | null>(null);

  /** 清除右侧预览容器中上一块的编辑位置高亮状态。 */
  const clearHighlight = useCallback(() => {
    if (lastHighlightedElRef.current) {
      lastHighlightedElRef.current.classList.remove('note-preview-active-line');
      lastHighlightedElRef.current = null;
    }
  }, []);

  /** 按指定 1-based 源码行号查找最匹配的预览块并平滑对齐到舒适视野区。 */
  const syncPreviewToLine = useCallback(
    (lineNumber: number, allowScroll = true) => {
      const container = previewRef.current;
      if (!enabled || !container) return;

      const blocks = Array.from(
        container.querySelectorAll<HTMLElement>('[data-line-start][data-line-end]')
      );
      if (blocks.length === 0) {
        clearHighlight();
        return;
      }

      let bestMatch: HTMLElement | null = null;
      let bestSpan = Number.POSITIVE_INFINITY;

      for (const block of blocks) {
        const start = Number(block.getAttribute('data-line-start'));
        const end = Number(block.getAttribute('data-line-end'));
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        if (lineNumber >= start && lineNumber <= end) {
          const span = end - start;
          if (span <= bestSpan) {
            bestSpan = span;
            bestMatch = block;
          }
        }
      }

      // 若光标停留在块间空行，则回退匹配最近的上一段落块（或首块）
      if (!bestMatch) {
        let nearestAbove: HTMLElement | null = null;
        for (const block of blocks) {
          const start = Number(block.getAttribute('data-line-start'));
          if (Number.isFinite(start) && start <= lineNumber) {
            nearestAbove = block;
          }
        }
        bestMatch = nearestAbove ?? blocks[0];
      }

      if (lastHighlightedElRef.current && lastHighlightedElRef.current !== bestMatch) {
        lastHighlightedElRef.current.classList.remove('note-preview-active-line');
      }
      bestMatch.classList.add('note-preview-active-line');
      lastHighlightedElRef.current = bestMatch;

      if (allowScroll) {
        const relTop = getOffsetTopWithinContainer(bestMatch, container);
        const visibleTop = container.scrollTop;
        const viewHeight = container.clientHeight;
        const itemHeight = bestMatch.offsetHeight;
        const margin = Math.min(56, viewHeight * 0.22);

        if (relTop < visibleTop + margin || relTop + itemHeight > visibleTop + viewHeight - margin) {
          const targetTop = Math.max(0, relTop - viewHeight * 0.28);
          container.scrollTo({
            top: targetTop,
            behavior: 'smooth',
          });
        }
      }
    },
    [clearHighlight, enabled, previewRef]
  );

  /** 读取当前编辑框光标行号并调度一次预览同步对齐。 */
  const syncFromEditorCursor = useCallback(
    (allowScroll = true) => {
      if (!enabled) return;
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const ta = textareaRef.current;
        if (!ta) return;
        const pos = ta.selectionStart ?? ta.value.length;
        const line = offsetToLineNumber(ta.value, pos);
        syncPreviewToLine(line, allowScroll);
      });
    },
    [enabled, syncPreviewToLine, textareaRef]
  );

  // 内容重新渲染或分栏模式重新开启时刷新一次高亮对应位置
  useEffect(() => {
    if (!enabled) {
      clearHighlight();
      return;
    }
    syncFromEditorCursor(false);
  }, [clearHighlight, content, enabled, syncFromEditorCursor]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  /** 处理预览区点击：优先处理网页标记点应用内跳转，否则点击任意块反跳定位左侧编辑光标。 */
  const handlePreviewClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const markerLink = target.closest('a[data-web-marker-url]') as HTMLAnchorElement | null;
      if (markerLink && onNavigateWebUrl) {
        const markerUrl = markerLink.getAttribute('data-web-marker-url') || markerLink.href;
        if (markerUrl) {
          e.preventDefault();
          onNavigateWebUrl(markerUrl);
          return;
        }
      }

      const regularLink = target.closest('a[href]') as HTMLAnchorElement | null;
      if (regularLink && onNavigateWebUrl && /^https?:\/\//i.test(regularLink.href)) {
        const block = regularLink.closest('blockquote.note-page-marker');
        if (block) {
          e.preventDefault();
          onNavigateWebUrl(regularLink.href);
          return;
        }
      }

      if (!enabled) return;
      if (target.closest('a, button, input')) return;
      const sel = window.getSelection()?.toString().trim();
      if (sel) return;

      const block = target.closest<HTMLElement>('[data-line-start]');
      const ta = textareaRef.current;
      if (!block || !ta) return;

      const startLine = Number(block.getAttribute('data-line-start'));
      if (!Number.isFinite(startLine) || startLine < 1) return;

      const offset = lineNumberToOffset(ta.value, startLine);
      ta.focus();
      ta.setSelectionRange(offset, offset);

      const totalLines = Math.max(1, offsetToLineNumber(ta.value, ta.value.length));
      const approxScrollTop = Math.max(
        0,
        ((startLine - 1) / totalLines) * ta.scrollHeight - ta.clientHeight * 0.25
      );
      ta.scrollTo({ top: approxScrollTop, behavior: 'smooth' });
      syncPreviewToLine(startLine, false);
    },
    [enabled, onNavigateWebUrl, syncPreviewToLine, textareaRef]
  );

  return {
    syncFromEditorCursor,
    handlePreviewClick,
  };
}
