import { marked } from 'marked';
import type { SentenceGrammar } from '../../shared/types.js';

const FORBIDDEN_TAGS =
  'script, style, iframe, object, embed, form, input, button, textarea, select, link, meta, base, svg, math';
const SAFE_URI_RE = /^(?:https?:\/\/|mailto:|#|\/)/i;

/** 将笔记 Markdown 安全渲染为 HTML，并清洗危险标签、事件属性与恶意协议链接。 */
export function renderSafeMarkdown(md: string): string {
  const source = md?.trim();
  if (!source) return '';

  const rawHtml = marked.parse(source, {
    async: false,
    gfm: true,
    breaks: true,
  }) as string;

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
  });

  return doc.body.innerHTML;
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
