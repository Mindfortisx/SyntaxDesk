import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';
import mammoth from 'mammoth';
import { marked } from 'marked';
import type { RenderedOriginalChapter, RenderedOriginalResponse } from '../../shared/types.js';
import {
  ensureSecureDir,
  ensureSecureFile,
  getClientDistDir,
  getResourcesDir,
} from '../paths.js';

export const ALLOWED_ORIGINAL_EXTS = [
  '.pdf',
  '.docx',
  '.epub',
  '.html',
  '.htm',
  '.md',
  '.markdown',
  '.txt',
] as const;

const ALLOWED_EXT_SET = new Set<string>(ALLOWED_ORIGINAL_EXTS);
const SAFE_DOC_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_PDFJS_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.epub': 'application/epub+zip',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const EPUB_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
};

const MAX_EPUB_SINGLE_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_EPUB_CHAPTER_IMAGE_BYTES = 12 * 1024 * 1024;

const FORBIDDEN_RICH_TAGS =
  'script, style, iframe, object, embed, form, input, button, textarea, select, link, meta, base, noscript, applet, svg, math, audio, video, source, canvas';

const SAFE_HREF_RE = /^(?:https?:\/\/|mailto:|#)/i;
const SAFE_IMG_HTTP_RE = /^https?:\/\//i;
const SAFE_IMG_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const ALLOWED_RICH_ATTRS = new Set([
  'href',
  'src',
  'alt',
  'title',
  'colspan',
  'rowspan',
  'align',
  'valign',
  'width',
  'height',
  'start',
  'type',
  'id',
]);

/** 返回当前数据目录下的原文档上传存储目录绝对路径。 */
export function getUploadsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'uploads');
}

/** 根据文件扩展名返回标准 MIME 类型。 */
export function getMimeForOriginalExt(ext: string): string {
  return MIME_BY_EXT[ext.trim().toLowerCase()] ?? 'application/octet-stream';
}

/** 安全解析上传原文件在 uploads 目录下的路径，阻断非法 ID、扩展名或目录穿越。 */
export function resolveOriginalFilePath(
  dataDir: string,
  docId: string,
  ext: string
): string | null {
  const cleanId = docId.trim();
  const cleanExt = ext.trim().toLowerCase();
  if (!SAFE_DOC_ID_RE.test(cleanId) || !ALLOWED_EXT_SET.has(cleanExt)) {
    return null;
  }
  const uploadsDir = getUploadsDir(dataDir);
  const candidate = path.resolve(uploadsDir, `${cleanId}${cleanExt}`);
  const rel = path.relative(uploadsDir, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return candidate;
}

/** 将上传的原文档字节原子写入受保护的 uploads 目录并收敛文件权限。 */
export function saveOriginalDocumentFile(
  dataDir: string,
  docId: string,
  ext: string,
  buffer: Buffer
): string {
  const targetPath = resolveOriginalFilePath(dataDir, docId, ext);
  if (!targetPath) {
    throw new Error('非法的文档标识或文件扩展名，无法保存原文件。');
  }
  const uploadsDir = getUploadsDir(dataDir);
  ensureSecureDir(uploadsDir);
  const tmpPath = path.join(
    uploadsDir,
    `.tmp-${docId}-${crypto.randomBytes(6).toString('hex')}`
  );
  try {
    fs.writeFileSync(tmpPath, buffer, { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
    ensureSecureFile(targetPath);
    return targetPath;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

/** 检查指定文档的原始文件是否存在且为常规文件。 */
export function hasOriginalDocumentFile(
  dataDir: string,
  docId: string,
  ext?: string
): boolean {
  if (!ext) return false;
  const targetPath = resolveOriginalFilePath(dataDir, docId, ext);
  if (!targetPath) return false;
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

/** 删除指定文档对应的原始文件；未传扩展名时清理所有允许扩展名下的同名文件。 */
export function deleteOriginalDocumentFile(
  dataDir: string,
  docId: string,
  ext?: string
): void {
  const exts = ext ? [ext] : [...ALLOWED_ORIGINAL_EXTS];
  for (const item of exts) {
    const targetPath = resolveOriginalFilePath(dataDir, docId, item);
    if (!targetPath) continue;
    try {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
    } catch {
      // 忽略文件已被外部移除等非致命异常
    }
  }
}

/** 在切换存储目录迁移模式下，将源目录 uploads 中的所有常规文件安全拷贝至目标目录。 */
export function copyUploadsDirectory(sourceDataDir: string, targetDataDir: string): number {
  const srcDir = getUploadsDir(sourceDataDir);
  if (!fs.existsSync(srcDir)) return 0;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  const destDir = getUploadsDir(targetDataDir);
  let copied = 0;
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.tmp-')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_EXT_SET.has(ext)) continue;
    const srcFile = path.join(srcDir, entry.name);
    const destFile = path.join(destDir, entry.name);
    if (copied === 0) {
      ensureSecureDir(destDir);
    }
    fs.copyFileSync(srcFile, destFile);
    ensureSecureFile(destFile);
    copied += 1;
  }
  return copied;
}

/** 转义普通文本中的 HTML 特殊字符，防止在纯文本保真展示中触发标签注入。 */
function escapeHtmlEntities(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 剥离属性中的控制字符与空白，用于协议白名单安全判定。 */
function stripControlAndSpaces(value: string): string {
  return value.replace(/[\u0000-\u0020]+/g, '').trim();
}

/** 对原文档渲染 HTML 进行服务端严格 XSS 白名单消毒（禁脚本、事件、style/class、SVG Data URI）。 */
export function sanitizeRichDocumentHtml(rawHtml: string): string {
  const { document } = parseHTML(`<!doctype html><html><body>${rawHtml}</body></html>`);
  const body = document.body;
  if (!body) return '';

  for (const el of Array.from(body.querySelectorAll(FORBIDDEN_RICH_TAGS))) {
    el.parentNode?.removeChild(el);
  }

  for (const el of Array.from(body.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || !ALLOWED_RICH_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (name === 'href') {
        const cleaned = stripControlAndSpaces(attr.value);
        if (!cleaned || !SAFE_HREF_RE.test(cleaned)) {
          el.removeAttribute(attr.name);
        } else if (/^https?:\/\//i.test(cleaned)) {
          el.setAttribute('href', cleaned);
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
        } else {
          el.setAttribute('href', cleaned);
        }
        continue;
      }

      if (name === 'src') {
        if (tag !== 'img') {
          el.removeAttribute(attr.name);
          continue;
        }
        const cleaned = stripControlAndSpaces(attr.value);
        const rawTrimmed = attr.value.trim();
        if (SAFE_IMG_HTTP_RE.test(cleaned)) {
          el.setAttribute('src', rawTrimmed);
        } else if (SAFE_IMG_DATA_RE.test(cleaned)) {
          el.setAttribute('src', rawTrimmed);
        } else {
          el.removeAttribute(attr.name);
        }
      }
    }
  }

  return body.innerHTML;
}

/** 解析 XML 标签属性字符串为键值对对象。 */
function parseXmlAttrs(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? '';
  }
  return attrs;
}

/** 从 XML 字符串中匹配指定标签及其属性和内部内容。 */
function matchXmlTags(
  xml: string,
  tagName: string
): Array<{ attrs: Record<string, string>; inner: string }> {
  const results: Array<{ attrs: Record<string, string>; inner: string }> = [];
  const re = new RegExp(
    `<${tagName}\\b([^>]*?)(/?)>([\\s\\S]*?)</${tagName}>|<${tagName}\\b([^>]*?)/>`,
    'gi'
  );
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[4] !== undefined) {
      results.push({ attrs: parseXmlAttrs(m[4]), inner: '' });
    } else {
      results.push({ attrs: parseXmlAttrs(m[1] ?? ''), inner: m[3] ?? '' });
    }
  }
  return results;
}

/** 解码基础 XML 字符实体。 */
function decodeXmlText(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

/** 将 EPUB 章节 XHTML 中的相对路径图片安全内嵌为 base64 位图 Data URI。 */
async function inlineEpubChapterImages(
  zip: JSZip,
  chapterFullPath: string,
  bodyHtml: string,
  warnings: string[]
): Promise<string> {
  const { document } = parseHTML(`<!doctype html><html><body>${bodyHtml}</body></html>`);
  const body = document.body;
  if (!body) return bodyHtml;

  const chapterDir = path.posix.dirname(chapterFullPath);
  let chapterBytes = 0;

  for (const img of Array.from(body.querySelectorAll('img'))) {
    const rawSrc = (img.getAttribute('src') || '').trim();
    if (!rawSrc || /^https?:\/\//i.test(rawSrc) || /^data:/i.test(rawSrc)) {
      continue;
    }

    let decodedSrc = rawSrc.split('#')[0].split('?')[0];
    try {
      decodedSrc = decodeURIComponent(decodedSrc);
    } catch {
      // 保留原始相对路径
    }

    const imgExt = path.extname(decodedSrc).toLowerCase();
    const mime = EPUB_IMAGE_MIME_BY_EXT[imgExt];
    if (!mime) {
      img.removeAttribute('src');
      continue;
    }

    const resolvedZipPath = path.posix.normalize(
      chapterDir === '.' ? decodedSrc : path.posix.join(chapterDir, decodedSrc)
    );
    const entry = zip.file(resolvedZipPath);
    if (!entry) {
      img.removeAttribute('src');
      continue;
    }

    const imgBuf = await entry.async('nodebuffer');
    if (imgBuf.length > MAX_EPUB_SINGLE_IMAGE_BYTES) {
      warnings.push(`已跳过单张过大插图：${path.posix.basename(resolvedZipPath)}`);
      img.removeAttribute('src');
      continue;
    }
    if (chapterBytes + imgBuf.length > MAX_EPUB_CHAPTER_IMAGE_BYTES) {
      warnings.push('部分章内插图因总体积超限已省略。');
      img.removeAttribute('src');
      continue;
    }

    chapterBytes += imgBuf.length;
    img.setAttribute('src', `data:${mime};base64,${imgBuf.toString('base64')}`);
  }

  return body.innerHTML;
}

/** 保真解析 EPUB 原书各章节 HTML 与安全内嵌插图。 */
async function renderEpubOriginal(
  buffer: Buffer,
  fallbackTitle: string
): Promise<RenderedOriginalResponse> {
  const zip = await JSZip.loadAsync(buffer);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new Error('无效的 EPUB 文件：缺少 META-INF/container.xml。');
  }
  const containerXml = await containerFile.async('string');
  const opfPath = matchXmlTags(containerXml, 'rootfile').find((r) => r.attrs['full-path'])?.attrs[
    'full-path'
  ];
  if (!opfPath) {
    throw new Error('无效的 EPUB 文件：未找到 OPF 目录定义。');
  }
  const opfFile = zip.file(opfPath);
  if (!opfFile) {
    throw new Error(`无效的 EPUB 文件：找不到 ${opfPath}。`);
  }

  const opfXml = await opfFile.async('string');
  const opfDir = path.posix.dirname(opfPath);
  /** 解析相对于 OPF 目录的压缩包内规范路径。 */
  const resolveOpfHref = (href: string) => {
    let clean = href.split('#')[0];
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // 保留原始引用
    }
    return opfDir && opfDir !== '.' ? path.posix.normalize(path.posix.join(opfDir, clean)) : clean;
  };

  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  const bookTitle = titleMatch ? decodeXmlText(titleMatch[1]) : fallbackTitle;

  const manifest = new Map<
    string,
    { href: string; fullPath: string; mediaType: string; properties: string }
  >();
  for (const item of matchXmlTags(opfXml, 'item')) {
    const { id, href } = item.attrs;
    if (!id || !href) continue;
    manifest.set(id, {
      href,
      fullPath: resolveOpfHref(href),
      mediaType: item.attrs['media-type'] ?? '',
      properties: item.attrs.properties ?? '',
    });
  }

  const navTitleByPath = new Map<string, string>();
  const ncxItem = Array.from(manifest.values()).find(
    (m) => m.mediaType.includes('ncx') || m.href.toLowerCase().endsWith('.ncx')
  );
  if (ncxItem) {
    const ncxFile = zip.file(ncxItem.fullPath);
    if (ncxFile) {
      const ncxXml = await ncxFile.async('string');
      const ncxDir = path.posix.dirname(ncxItem.fullPath);
      const navPoints = ncxXml.match(/<navPoint\b[\s\S]*?<content\b[^>]*>/gi) ?? [];
      for (const np of navPoints) {
        const label = np.match(/<text\b[^>]*>([\s\S]*?)<\/text>/i)?.[1];
        const src = np.match(/<content\b[^>]*src=["']([^"']+)["']/i)?.[1];
        if (!label || !src) continue;
        let cleanSrc = src.split('#')[0];
        try {
          cleanSrc = decodeURIComponent(cleanSrc);
        } catch {
          // 忽略异常编码
        }
        const target = path.posix.normalize(
          ncxDir === '.' ? cleanSrc : path.posix.join(ncxDir, cleanSrc)
        );
        if (!navTitleByPath.has(target)) {
          navTitleByPath.set(target, decodeXmlText(label));
        }
      }
    }
  }

  const spineRefs = matchXmlTags(opfXml, 'itemref')
    .map((r) => r.attrs.idref)
    .filter(Boolean);
  const chapters: RenderedOriginalChapter[] = [];
  const warnings: string[] = [];

  for (const idref of spineRefs) {
    const item = manifest.get(idref);
    if (!item || item.properties.includes('nav')) continue;
    const entry = zip.file(item.fullPath);
    if (!entry) continue;

    const rawXhtml = await entry.async('string');
    const { document } = parseHTML(rawXhtml);
    const bodyInner = document.body?.innerHTML ?? rawXhtml;
    const withImages = await inlineEpubChapterImages(zip, item.fullPath, bodyInner, warnings);
    const sanitized = sanitizeRichDocumentHtml(withImages);
    if (!sanitized.trim()) continue;

    const heading = document.body?.querySelector('h1, h2, h3')?.textContent?.trim();
    const chapTitle =
      navTitleByPath.get(item.fullPath) || heading || `第 ${chapters.length + 1} 章`;
    chapters.push({
      id: `epub-ch-${chapters.length + 1}`,
      title: chapTitle,
      html: sanitized,
    });
  }

  if (chapters.length === 0) {
    throw new Error('未能从该 EPUB 电子书中渲染出有效章节。');
  }

  return {
    format: 'epub',
    title: bookTitle || fallbackTitle,
    chapters,
    warnings: warnings.length > 0 ? Array.from(new Set(warnings)) : undefined,
  };
}

/** 按原文档扩展名保真渲染 DOCX / EPUB / HTML / Markdown / TXT 为经消毒的 HTML 结构。 */
export async function renderOriginalDocumentHtml(
  filePath: string,
  ext: string,
  fallbackTitle: string
): Promise<RenderedOriginalResponse> {
  const cleanExt = ext.trim().toLowerCase();
  const buffer = await fsp.readFile(filePath);

  if (cleanExt === '.docx') {
    const result = await mammoth.convertToHtml({ buffer });
    const sanitized = sanitizeRichDocumentHtml(result.value || '');
    const warnings = result.messages
      .filter((m) => m.type === 'warning' || m.type === 'error')
      .map((m) => m.message)
      .slice(0, 6);
    return {
      format: 'docx',
      title: fallbackTitle,
      html: sanitized,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  if (cleanExt === '.epub') {
    return renderEpubOriginal(buffer, fallbackTitle);
  }

  const rawText = buffer.toString('utf8');
  if (cleanExt === '.html' || cleanExt === '.htm') {
    const { document } = parseHTML(rawText);
    const title = document.title?.trim() || fallbackTitle;
    const bodyInner = document.body?.innerHTML ?? rawText;
    return {
      format: 'html',
      title,
      html: sanitizeRichDocumentHtml(bodyInner),
    };
  }

  if (cleanExt === '.md' || cleanExt === '.markdown') {
    const parsedHtml = marked.parse(rawText, {
      async: false,
      gfm: true,
      breaks: false,
    }) as string;
    return {
      format: 'markdown',
      title: fallbackTitle,
      html: sanitizeRichDocumentHtml(parsedHtml),
    };
  }

  if (cleanExt === '.txt') {
    const paragraphs = rawText
      .replace(/\r\n/g, '\n')
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeHtmlEntities(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
    return {
      format: 'text',
      title: fallbackTitle,
      html: paragraphs,
    };
  }

  throw new Error(`暂不支持 ${cleanExt} 格式的原文档保真渲染。`);
}

/** 安全定位 pdfjs-dist 离线 cmaps 或 standard_fonts 资源文件路径，严防路径穿越。 */
export function resolvePdfJsAssetFile(
  kind: 'cmaps' | 'standard_fonts',
  fileName: string
): string | null {
  if (kind !== 'cmaps' && kind !== 'standard_fonts') return null;
  if (!SAFE_PDFJS_FILENAME_RE.test(fileName) || fileName.includes('..')) {
    return null;
  }

  const clientDist = getClientDistDir();
  const baseCandidates = [
    clientDist ? path.join(clientDist, 'pdfjs', kind) : null,
    path.join(getResourcesDir(), 'dist', 'client', 'pdfjs', kind),
    path.resolve(process.cwd(), 'dist', 'client', 'pdfjs', kind),
    path.resolve(process.cwd(), 'node_modules', 'pdfjs-dist', kind),
  ].filter((p): p is string => Boolean(p));

  for (const baseDir of baseCandidates) {
    const resolvedBase = path.resolve(baseDir);
    const candidate = path.resolve(resolvedBase, fileName);
    const rel = path.relative(resolvedBase, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 继续尝试下一个候选目录
    }
  }

  return null;
}
