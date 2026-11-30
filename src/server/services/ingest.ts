import dns from 'node:dns/promises';
import net from 'node:net';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { marked } from 'marked';
import { detectAntiBotChallengeText } from '../../shared/antiBot.js';
import type { BlockType, DocumentBlock, SentenceItem } from '../../shared/types.js';

const ABBR_PLACEHOLDER = '\uE000';
const ABBR_PATTERNS = [
  /\b(e\.g|i\.e|vs|etc|Dr|Mr|Mrs|Ms|Prof|Sr|Jr|St|No|Fig|Eq|Vol|Inc|Ltd|Co|Corp|U\.S|U\.K|et al)\./g,
];

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

/** 使用 Intl.Segmenter 对段落英文进行智能分句（保护缩写、小数点与省略号不误拆）。 */
export function segmentSentences(text: string, blockId: string): SentenceItem[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  let masked = cleaned;
  for (const regex of ABBR_PATTERNS) {
    masked = masked.replace(regex, (match) => match.slice(0, -1) + ABBR_PLACEHOLDER);
  }
  // Protect decimal numbers and ellipsis
  masked = masked.replace(/(\d)\.(\d)/g, `$1${ABBR_PLACEHOLDER}$2`);
  masked = masked.replace(/\.\.\./g, `${ABBR_PLACEHOLDER}${ABBR_PLACEHOLDER}${ABBR_PLACEHOLDER}`);

  const segments: string[] = [];
  for (const part of sentenceSegmenter.segment(masked)) {
    const restored = part.segment.replaceAll(ABBR_PLACEHOLDER, '.').trim();
    if (!restored) continue;
    // Merge tiny trailing punctuation/quote fragments with previous sentence
    if (segments.length > 0 && /^[\W_]{1,4}$/.test(restored)) {
      segments[segments.length - 1] = `${segments[segments.length - 1]}${restored}`;
    } else {
      segments.push(restored);
    }
  }

  return segments.map((seg, idx) => ({
    id: `${blockId}-s${idx + 1}`,
    blockId,
    text: seg,
  }));
}

/** 统计文档块中的英文单词总数（排除代码块）。 */
export function countEnglishWords(blocks: DocumentBlock[]): number {
  let count = 0;
  for (const block of blocks) {
    if (block.type === 'code') continue;
    const matches = block.text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g);
    if (matches) count += matches.length;
  }
  return count;
}

/** 统计文档块中的总句子数。 */
export function countSentences(blocks: DocumentBlock[]): number {
  return blocks.reduce((sum, b) => sum + b.sentences.length, 0);
}

const LEAF_BLOCK_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'p', 'blockquote', 'pre', 'li']);
const CONTAINER_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'nav', 'footer', 'aside']);
const NOISE_SELECTOR =
  'script, style, noscript, svg, nav, footer, aside, button, .headerlink, .copybtn, .toctree-wrapper, .wy-nav-side, .sphinxsidebar, [role="navigation"]';

/** 移除 HTML 文档树中的导航、脚本、按钮及 Sphinx 侧边栏等干扰节点。 */
function stripNoiseNodes(root: Element | null) {
  if (!root) return;
  for (const el of Array.from(root.querySelectorAll(NOISE_SELECTOR))) {
    el.parentNode?.removeChild(el);
  }
}

/** 检测抓取的页面是否处于 Cloudflare / Anubis PoW 等人机验证拦截页。 */
export function detectAntiBotChallenge(rawHtml: string, blocks: DocumentBlock[]): string | null {
  const joinedText = blocks.map((b) => b.text).join('\n');
  const challenge = detectAntiBotChallengeText(joinedText, rawHtml);
  if (challenge) return challenge;

  if (
    blocks.length <= 2 &&
    countEnglishWords(blocks) <= 5 &&
    /^(loading|checking|please wait)/i.test(joinedText.trim())
  ) {
    return '前端动态渲染或人机校验占位页';
  }

  return null;
}

/** 将 HTML 标签名映射为标准阅读块类型。 */
function mapTagToBlockType(tag: string): BlockType {
  switch (tag) {
    case 'h1':
      return 'h1';
    case 'h2':
      return 'h2';
    case 'h3':
    case 'h4':
      return 'h3';
    case 'blockquote':
      return 'blockquote';
    case 'pre':
      return 'code';
    case 'li':
      return 'li';
    default:
      return 'p';
  }
}

/** 从 HTML 片段中清洗噪声并提取结构化段落、标题、列表与代码块。 */
export function extractBlocksFromHtmlFragment(html: string): DocumentBlock[] {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  stripNoiseNodes(document.body);
  const blocks: DocumentBlock[] = [];
  let blockIndex = 0;

  /** 判断当前元素下是否仍包含块级子节点以避免外层容器重复包裹文本。 */
  function hasNestedBlockChild(el: Element): boolean {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toLowerCase();
      if (LEAF_BLOCK_TAGS.has(tag) || hasNestedBlockChild(child)) {
        return true;
      }
    }
    return false;
  }

  /** 清洗单个块文本并执行分句后压入结果列表。 */
  function pushBlock(type: BlockType, rawText: string) {
    let text =
      type === 'code'
        ? rawText.replace(/\r\n/g, '\n').trim()
        : rawText.replace(/\s+/g, ' ').trim();
    if (type === 'h1' || type === 'h2' || type === 'h3') {
      text = text.replace(/\s*¶+$/, '').trim();
    }
    if (!text) return;
    blockIndex += 1;
    const id = `b${blockIndex}`;
    const sentences = type === 'code' ? [] : segmentSentences(text, id);
    blocks.push({ id, type, text, sentences });
  }

  /** 递归遍历 DOM 树提取阅读块。 */
  function walk(node: Element) {
    for (const child of Array.from(node.children)) {
      const tag = child.tagName.toLowerCase();
      if (CONTAINER_SKIP_TAGS.has(tag)) continue;

      if (LEAF_BLOCK_TAGS.has(tag)) {
        if (tag !== 'pre' && tag !== 'blockquote' && hasNestedBlockChild(child)) {
          walk(child);
        } else {
          pushBlock(mapTagToBlockType(tag), child.textContent ?? '');
        }
      } else {
        walk(child);
      }
    }
  }

  if (document.body) {
    walk(document.body);
  }

  if (blocks.length === 0) {
    const fallbackText = (document.body?.textContent ?? '').trim();
    if (fallbackText) {
      return parsePlainTextToBlocks(fallbackText);
    }
  }

  return blocks;
}

/** 将纯文本或轻量 Markdown 按空行拆分为结构化阅读块。 */
export function parsePlainTextToBlocks(text: string): DocumentBlock[] {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const chunks = normalized.split(/\n{2,}/);
  const blocks: DocumentBlock[] = [];

  for (const rawChunk of chunks) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    const id = `b${blocks.length + 1}`;

    let type: BlockType = 'p';
    let cleanText = chunk;
    if (chunk.startsWith('### ')) {
      type = 'h3';
      cleanText = chunk.slice(4).trim();
    } else if (chunk.startsWith('## ')) {
      type = 'h2';
      cleanText = chunk.slice(3).trim();
    } else if (chunk.startsWith('# ')) {
      type = 'h1';
      cleanText = chunk.slice(2).trim();
    } else if (chunk.startsWith('> ')) {
      type = 'blockquote';
      cleanText = chunk.replace(/^>\s?/gm, '').trim();
    }

    cleanText = cleanText.replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    blocks.push({
      id,
      type,
      text: cleanText,
      sentences: segmentSentences(cleanText, id),
    });
  }

  return blocks;
}

/** 结合 Readability 正文算法与主内容区域回退策略解析完整 HTML 文档。 */
export function extractFromHtmlDocument(
  rawHtml: string,
  sourceUrl?: string,
  titleFallback = '导入的网页文档'
): { title: string; blocks: DocumentBlock[] } {
  const { document: rawDoc } = parseHTML(rawHtml);
  const docTitle = rawDoc.title?.trim();
  const mainEl = rawDoc.querySelector('[role="main"], main, article');
  const mainBlocks = mainEl ? extractBlocksFromHtmlFragment(mainEl.innerHTML) : [];

  const { document } = parseHTML(rawHtml);
  if (sourceUrl) {
    try {
      const baseEl = document.createElement('base');
      baseEl.setAttribute('href', sourceUrl);
      document.head?.appendChild(baseEl);
    } catch {
      // ignore invalid base url
    }
  }

  const reader = new Readability(document as unknown as Document);
  const article = reader.parse();

  if (article?.content) {
    const readabilityBlocks = extractBlocksFromHtmlFragment(article.content);
    const readabilityWords = countEnglishWords(readabilityBlocks);
    const mainWords = countEnglishWords(mainBlocks);

    if (mainBlocks.length > 0 && readabilityWords < mainWords * 0.5) {
      return {
        title: article.title?.trim() || docTitle || titleFallback,
        blocks: mainBlocks,
      };
    }

    if (readabilityBlocks.length > 0) {
      return {
        title: article.title?.trim() || docTitle || titleFallback,
        blocks: readabilityBlocks,
      };
    }
  }

  if (mainBlocks.length > 0) {
    return {
      title: docTitle || titleFallback,
      blocks: mainBlocks,
    };
  }

  const bodyHtml = document.body?.innerHTML ?? rawHtml;
  const fallbackBlocks = extractBlocksFromHtmlFragment(bodyHtml);
  return {
    title: docTitle || titleFallback,
    blocks: fallbackBlocks,
  };
}

/** 按指定或自动识别的文本格式（纯文本 / Markdown / HTML）解析为文档块。 */
export function parseTextOrMarkdownContent(
  content: string,
  format: 'auto' | 'text' | 'markdown' | 'html',
  titleHint?: string
): { title: string; blocks: DocumentBlock[] } {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error('导入内容为空，请粘贴英文正文后再试。');
  }

  const looksHtml =
    format === 'html' ||
    (format === 'auto' && /<(html|body|article|p|h1|h2|div)\b[^>]*>/i.test(trimmed));

  if (looksHtml) {
    return extractFromHtmlDocument(trimmed, undefined, titleHint || 'HTML 导入文章');
  }

  const looksMarkdown =
    format === 'markdown' ||
    (format === 'auto' && /(^#{1,3}\s|\*\*[^*]+\*\*|^\s*[-*]\s|```)/m.test(trimmed));

  let blocks: DocumentBlock[];
  if (looksMarkdown) {
    const html = marked.parse(trimmed, { async: false }) as string;
    blocks = extractBlocksFromHtmlFragment(html);
  } else {
    blocks = parsePlainTextToBlocks(trimmed);
  }

  if (blocks.length === 0) {
    throw new Error('未能解析出有效段落，请检查输入内容。');
  }

  const heading = blocks.find((b) => b.type === 'h1' || b.type === 'h2')?.text;
  const fallbackTitle =
    titleHint?.trim() ||
    heading ||
    blocks[0].text.slice(0, 60).trim() + (blocks[0].text.length > 60 ? '...' : '');

  return { title: fallbackTitle, blocks };
}

const MAX_HTML_BYTES = 2 * 1024 * 1024;

/** 判断 IPv4 地址是否属于回环、内网、链路本地或保留网段。 */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // 链路本地及云元数据服务 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 内网地址段
  return false;
}

/** 判断主机名或 IP 地址是否指向本机、局域网或内网保留地址（SSRF 防护）。 */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!normalized) return true;

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  ) {
    return true;
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateIpv4(normalized);
  }
  if (ipVersion === 6) {
    const bare = normalized.split('%')[0];
    if (bare === '::' || bare === '::1') return true;
    // 处理 IPv4 映射的 IPv6 地址（如 ::ffff:127.0.0.1 或十六进制 ::ffff:7f00:1）
    if (bare.startsWith('::ffff:')) {
      const mapped = bare.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateIpv4(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isPrivateIpv4(ipv4);
        }
      }
    }
    // 拦截唯一本地地址 fc00::/7 与链路本地地址 fe80::/10
    if (/^f[cd][0-9a-f]{2}:/i.test(bare) || /^fe[89ab][0-9a-f]:/i.test(bare)) {
      return true;
    }
  }
  return false;
}

/** 校验并返回允许后台抓取的公开 HTTP(S) URL，拦截内网、回环和危险协议。 */
export function assertSafePublicUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('网址格式不正确，请输入完整的 http:// 或 https:// 链接。');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持抓取 http:// 或 https:// 开头的公开网页。');
  }

  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error('出于安全限制，禁止抓取本机或内网地址。');
  }

  return parsed;
}

/** 抓取公开网页并校验 DNS 解析与重定向地址，提取结构化阅读段落。 */
export async function fetchUrlAndExtract(
  rawUrl: string
): Promise<{ title: string; blocks: DocumentBlock[]; normalizedUrl: string }> {
  const parsed = assertSafePublicUrl(rawUrl);

  // 对域名执行 DNS 解析校验，防止通过公网域名解析至 127.0.0.1 或内网段绕过 SSRF 防护
  if (!net.isIP(parsed.hostname.replace(/^\[|\]$/g, ''))) {
    try {
      const records = await dns.lookup(parsed.hostname, { all: true });
      if (records.some((r) => isPrivateOrLocalHost(r.address))) {
        throw new Error('出于安全限制，禁止抓取解析到本机或内网的地址。');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('安全限制')) {
        throw err;
      }
      // DNS 解析临时失败时交由后续 fetch 统一抛出网络错误
    }
  }

  let response: Response;
  try {
    response = await fetch(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.toLowerCase().includes('timeout') || message.toLowerCase().includes('aborted')) {
      throw new Error('网页请求超时（15 秒），请检查网络或改用粘贴正文/另存 HTML 导入。');
    }
    throw new Error(`无法连接到该网页：${message}`);
  }

  if (response.url) {
    assertSafePublicUrl(response.url);
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `该网页需要登录或拒绝访问（HTTP ${response.status}）。建议在浏览器打开后全选复制正文，或按 ⌘+S 另存为 .html 文件拖入导入。`
    );
  }

  if (!response.ok) {
    throw new Error(`网页抓取失败（HTTP ${response.status}）。请确认网址可公开访问。`);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (
    contentType &&
    !contentType.includes('text/') &&
    !contentType.includes('html') &&
    !contentType.includes('xml')
  ) {
    throw new Error(`暂不支持直接抓取该类型内容（${contentType}），请下载后通过文档导入。`);
  }

  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_HTML_BYTES) {
    throw new Error('网页体积超过 2MB 上限，建议在浏览器另存或复制正文片段导入。');
  }

  const html = new TextDecoder('utf-8').decode(buffer);
  const extracted = extractFromHtmlDocument(html, response.url || parsed.toString(), parsed.hostname);

  const challengeReason = detectAntiBotChallenge(html, extracted.blocks);
  if (challengeReason) {
    throw new Error(
      `检测到该网站启用了人机验证或防抓取保护（${challengeReason}），无法直接后台抓取。请在你自己的浏览器中打开该网页完成验证后，直接复制正文到「粘贴正文」，或按 ⌘+S 另存为 .html 文件通过「上传文件」导入。`
    );
  }

  if (extracted.blocks.length === 0 || countEnglishWords(extracted.blocks) < 3) {
    throw new Error(
      '未能从该网页提取到足够的正文内容（可能是前端动态渲染或需要登录的页面）。建议在浏览器全选正文复制粘贴，或 ⌘+S 另存为 HTML 导入。'
    );
  }

  return {
    ...extracted,
    normalizedUrl: response.url || parsed.toString(),
  };
}
