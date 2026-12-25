import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { AppSettings, DocumentBlock, DocumentChapter } from '../../shared/types.js';
import { getDataDir, getResourcesDir } from '../paths.js';
import {
  extractBlocksFromHtmlFragment,
  parsePlainTextToBlocks,
  segmentSentences,
} from './ingest.js';

const execFileAsync = promisify(execFile);

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const bundledPdfWorker = path.join(moduleDir, 'pdf.worker.mjs');
if (fsSync.existsSync(bundledPdfWorker)) {
  // 生产单文件打包时显式指向同目录下的 pdf.worker.mjs，避免跨平台路径解析失败
  pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(bundledPdfWorker).href;
}

/** 文档格式解析器统一返回结构。 */
interface ParsedDocumentResult {
  title: string;
  blocks: DocumentBlock[];
  chapters: DocumentChapter[];
  notice?: string;
}

/** 重新连续编号所有文档块及句子 ID，确保全局唯一。 */
function reindexBlocks(blocks: DocumentBlock[]): DocumentBlock[] {
  return blocks.map((b, idx) => {
    const id = `b${idx + 1}`;
    return {
      ...b,
      id,
      sentences:
        b.type === 'code'
          ? []
          : b.sentences.length > 0
            ? b.sentences.map((s, sIdx) => ({
                id: `${id}-s${sIdx + 1}`,
                blockId: id,
                text: s.text,
              }))
            : segmentSentences(b.text, id),
    };
  });
}

// ---------- DOCX ----------

/** 解析 Word (.docx) 二进制 Buffer 并提取结构化段落块。 */
export async function parseDocxBuffer(
  buffer: Buffer,
  titleFallback: string
): Promise<ParsedDocumentResult> {
  const htmlResult = await mammoth.convertToHtml({ buffer });
  let blocks = extractBlocksFromHtmlFragment(htmlResult.value || '');

  if (blocks.length === 0) {
    const rawResult = await mammoth.extractRawText({ buffer });
    blocks = parsePlainTextToBlocks(rawResult.value || '');
  }

  if (blocks.length === 0) {
    throw new Error('未能从该 Word (.docx) 文档中提取到有效正文。');
  }

  const reindexed = reindexBlocks(blocks);
  const h1 = reindexed.find((b) => b.type === 'h1' || b.type === 'h2')?.text;
  return {
    title: h1 || titleFallback,
    blocks: reindexed,
    chapters: [],
  };
}

// ---------- EPUB ----------

/** 解析 XML 标签属性字符串为键值对字典。 */
function parseXmlAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? '';
  }
  return attrs;
}

/** 从 XML 文本中提取指定标签的属性与内部文本。 */
function findXmlTags(xml: string, tagName: string): Array<{ attrs: Record<string, string>; inner: string }> {
  const results: Array<{ attrs: Record<string, string>; inner: string }> = [];
  const selfOrOpenRe = new RegExp(`<${tagName}\\b([^>]*?)(/?)>([\\s\\S]*?)</${tagName}>|<${tagName}\\b([^>]*?)/>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = selfOrOpenRe.exec(xml)) !== null) {
    if (m[4] !== undefined) {
      results.push({ attrs: parseXmlAttributes(m[4]), inner: '' });
    } else {
      results.push({ attrs: parseXmlAttributes(m[1] ?? ''), inner: m[3] ?? '' });
    }
  }
  return results;
}

/** 还原基础 XML 实体转义字符。 */
function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

/** 解析 EPUB 电子书压缩包，按目录顺序抽取所有章节与正文段落。 */
export async function parseEpubBuffer(
  buffer: Buffer,
  titleFallback: string
): Promise<ParsedDocumentResult> {
  const zip = await JSZip.loadAsync(buffer);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new Error('无效的 EPUB 文件：缺少 META-INF/container.xml。');
  }

  const containerXml = await containerFile.async('string');
  const rootfiles = findXmlTags(containerXml, 'rootfile');
  const opfPath = rootfiles.find((r) => r.attrs['full-path'])?.attrs['full-path'];
  if (!opfPath) {
    throw new Error('无效的 EPUB 文件：未找到 OPF 目录定义。');
  }

  const opfFile = zip.file(opfPath);
  if (!opfFile) {
    throw new Error(`无效的 EPUB 文件：找不到 ${opfPath}。`);
  }

  const opfXml = await opfFile.async('string');
  const opfDir = path.posix.dirname(opfPath);
  /** 将相对于 OPF 文件的资源路径解析为归档内规范路径。 */
  const resolveOpfHref = (href: string) => {
    const cleanHref = decodeURIComponent(href.split('#')[0]);
    if (!opfDir || opfDir === '.') return cleanHref;
    return path.posix.normalize(path.posix.join(opfDir, cleanHref));
  };

  // Extract book title
  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  const bookTitle = titleMatch ? decodeXmlEntities(titleMatch[1]) : titleFallback;

  // Build manifest map: id -> { href, mediaType, properties }
  const manifest = new Map<
    string,
    { href: string; fullPath: string; mediaType: string; properties: string }
  >();
  for (const item of findXmlTags(opfXml, 'item')) {
    const id = item.attrs.id;
    const href = item.attrs.href;
    if (!id || !href) continue;
    manifest.set(id, {
      href,
      fullPath: resolveOpfHref(href),
      mediaType: item.attrs['media-type'] ?? '',
      properties: item.attrs.properties ?? '',
    });
  }

  // Parse chapter titles from EPUB2 toc.ncx or EPUB3 nav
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
        if (label && src) {
          const targetPath = path.posix.normalize(
            ncxDir === '.' ? decodeURIComponent(src.split('#')[0]) : path.posix.join(ncxDir, decodeURIComponent(src.split('#')[0]))
          );
          if (!navTitleByPath.has(targetPath)) {
            navTitleByPath.set(targetPath, decodeXmlEntities(label));
          }
        }
      }
    }
  }

  const navItem = Array.from(manifest.values()).find((m) => m.properties.includes('nav'));
  if (navItem) {
    const navFile = zip.file(navItem.fullPath);
    if (navFile) {
      const navHtml = await navFile.async('string');
      const navDir = path.posix.dirname(navItem.fullPath);
      for (const a of findXmlTags(navHtml, 'a')) {
        const href = a.attrs.href;
        const text = a.inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (href && text) {
          const targetPath = path.posix.normalize(
            navDir === '.' ? decodeURIComponent(href.split('#')[0]) : path.posix.join(navDir, decodeURIComponent(href.split('#')[0]))
          );
          if (!navTitleByPath.has(targetPath)) {
            navTitleByPath.set(targetPath, decodeXmlEntities(text));
          }
        }
      }
    }
  }

  // Extract spine chapters
  const spineRefs = findXmlTags(opfXml, 'itemref')
    .map((r) => r.attrs.idref)
    .filter(Boolean);

  const allBlocks: DocumentBlock[] = [];
  const chapters: DocumentChapter[] = [];

  for (const idref of spineRefs) {
    const item = manifest.get(idref);
    if (!item) continue;
    if (item.properties.includes('nav')) continue;
    const entry = zip.file(item.fullPath);
    if (!entry) continue;

    const xhtml = await entry.async('string');
    const chapterBlocks = extractBlocksFromHtmlFragment(xhtml);
    if (chapterBlocks.length === 0) continue;

    const startBlockIndex = allBlocks.length;
    allBlocks.push(...chapterBlocks);
    const endBlockIndex = allBlocks.length - 1;

    const headingText = chapterBlocks.find((b) =>
      ['h1', 'h2', 'h3'].includes(b.type)
    )?.text;
    const chapTitle =
      navTitleByPath.get(item.fullPath) ||
      headingText ||
      `第 ${chapters.length + 1} 章`;

    chapters.push({
      id: `ch-${chapters.length + 1}`,
      title: chapTitle,
      startBlockIndex,
      endBlockIndex,
    });
  }

  if (allBlocks.length === 0) {
    throw new Error('未能从该 EPUB 电子书中解析出有效正文内容。');
  }

  const reindexed = reindexBlocks(allBlocks);
  return {
    title: bookTitle || titleFallback,
    blocks: reindexed,
    chapters,
    notice:
      chapters.length > 1
        ? `已解析 EPUB 电子书，共 ${chapters.length} 章`
        : undefined,
  };
}

// ---------- PDF & OCR ----------

interface PdfTextLine {
  y: number;
  height: number;
  text: string;
}

/** 按垂直行距合并 PDF 文本行并处理行末连字符断词。 */
function reconstructLinesToText(lines: PdfTextLine[]): string {
  if (lines.length === 0) return '';
  const paragraphs: string[] = [];
  let current = '';
  let prevLine: PdfTextLine | null = null;

  for (const line of lines) {
    const t = line.text.trim();
    if (!t) continue;

    if (!prevLine) {
      current = t;
      prevLine = line;
      continue;
    }

    const gap = prevLine.y - line.y;
    const expectedLineGap = Math.max(prevLine.height, line.height, 10) * 1.65;
    const startsNewParagraph = gap > expectedLineGap;

    if (startsNewParagraph) {
      paragraphs.push(current.trim());
      current = t;
    } else if (/[a-zA-Z]-$/.test(current) && /^[a-z]/.test(t)) {
      current = current.slice(0, -1) + t;
    } else {
      current = `${current} ${t}`;
    }
    prevLine = line;
  }

  if (current.trim()) paragraphs.push(current.trim());
  return paragraphs.join('\n\n');
}

/** 通过 pdfjs-dist 逐页提取可复制文本层 PDF 的文字内容。 */
async function extractPdfTextLayer(buffer: Buffer): Promise<{
  pageCount: number;
  pagesText: string[];
}> {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;
  const pagesText: string[] = [];

  try {
    for (let p = 1; p <= pdf.numPages; p += 1) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      const rawItems: Array<{ str: string; x: number; y: number; h: number }> = [];

      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const transform = item.transform as number[];
        rawItems.push({
          str: item.str,
          x: transform?.[4] ?? 0,
          y: transform?.[5] ?? 0,
          h: Math.abs(item.height || transform?.[3] || 11),
        });
      }

      rawItems.sort((a, b) => {
        if (Math.abs(a.y - b.y) > 4) return b.y - a.y;
        return a.x - b.x;
      });

      const lines: PdfTextLine[] = [];
      for (const item of rawItems) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(last.y - item.y) <= Math.max(4, last.height * 0.45)) {
          last.text = `${last.text} ${item.str}`;
        } else {
          lines.push({ y: item.y, height: item.h, text: item.str });
        }
      }

      pagesText.push(reconstructLinesToText(lines));
    }
  } finally {
    await loadingTask.destroy();
  }

  return { pageCount: pdf.numPages, pagesText };
}

/** 确保 macOS 原生 Swift Vision OCR 可执行文件已按最新源码编译就绪。 */
export async function ensureMacOcrBinary(): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('原生 Vision 离线 OCR 仅支持 macOS；当前系统请在设置中切换为「云端多模态 OCR」。');
  }

  const swiftCandidates = [
    path.join(getResourcesDir(), 'scripts', 'mac-pdf-ocr.swift'),
    path.resolve(process.cwd(), 'scripts', 'mac-pdf-ocr.swift'),
  ];
  const swiftSrc = swiftCandidates.find((candidate) => fsSync.existsSync(candidate));
  if (!swiftSrc) {
    throw new Error('未找到 macOS Vision OCR 脚本 scripts/mac-pdf-ocr.swift，请改用「云端多模态 OCR」。');
  }

  const binPath = path.join(getDataDir(), 'bin', 'mac-pdf-ocr');
  await fs.mkdir(path.dirname(binPath), { recursive: true });

  let needsCompile = true;
  try {
    const [srcStat, binStat] = await Promise.all([fs.stat(swiftSrc), fs.stat(binPath)]);
    if (binStat.mtimeMs >= srcStat.mtimeMs) {
      needsCompile = false;
    }
  } catch {
    needsCompile = true;
  }

  if (needsCompile) {
    await execFileAsync('swiftc', ['-O', swiftSrc, '-o', binPath], {
      timeout: 60000,
    });
  }

  return binPath;
}

/** 从文件名中提取尾部数字序号，用于对 pdftoppm 输出的多页 PNG 进行自然排序。 */
function extractPageOrder(filename: string): number {
  const match = filename.match(/(\d+)\.png$/i);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/** 跨平台将扫描版 PDF 渲染为分页 PNG 图片：macOS 走原生脚本，Windows/Linux 调用 Poppler pdftoppm。 */
export async function renderPdfPagesForCloudOcr(
  tmpPdfPath: string,
  imgOutDir: string,
  totalPages: number,
  maxPages = 15,
  platform: NodeJS.Platform = process.platform,
  runner: typeof execFileAsync = execFileAsync
): Promise<{ totalPages: number; processedPages: number; imagePaths: string[] }> {
  await fs.mkdir(imgOutDir, { recursive: true });

  if (platform === 'darwin') {
    const binPath = await ensureMacOcrBinary();
    const { stdout } = await runner(binPath, ['render', tmpPdfPath, imgOutDir, String(maxPages)], {
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return JSON.parse(stdout) as {
      totalPages: number;
      processedPages: number;
      imagePaths: string[];
    };
  }

  const limit = Math.max(1, Math.min(totalPages, maxPages));
  const outPrefix = path.join(imgOutDir, 'page');
  try {
    await runner(
      'pdftoppm',
      ['-png', '-r', '180', '-f', '1', '-l', String(limit), tmpPdfPath, outPrefix],
      {
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
      }
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      throw new Error(
        'Windows / Linux 解析扫描版 PDF（云端多模态 OCR）需要系统安装 Poppler (pdftoppm)：\n' +
          '• Windows: winget install oschwartz10612.Poppler（安装后重启终端/应用）\n' +
          '• Ubuntu / Debian: sudo apt install poppler-utils\n' +
          '• Fedora: sudo dnf install poppler-utils · Arch: sudo pacman -S poppler\n' +
          '注：文本型 PDF、DOCX、EPUB、Markdown 与原网页伴读无需安装，均直接可用。'
      );
    }
    throw err;
  }

  const files = (await fs.readdir(imgOutDir))
    .filter((name) => name.toLowerCase().endsWith('.png'))
    .sort((a, b) => extractPageOrder(a) - extractPageOrder(b) || a.localeCompare(b));

  const imagePaths = files.map((name) => path.join(imgOutDir, name));
  if (imagePaths.length === 0) {
    throw new Error('pdftoppm 未能将扫描版 PDF 渲染为图片页，请确认 PDF 文件未加密且内容完整。');
  }

  return {
    totalPages,
    processedPages: imagePaths.length,
    imagePaths,
  };
}

/** 调用云端多模态大模型对单页扫描图执行 OCR 转录。 */
async function runCloudVlmOcrOnPage(
  imagePath: string,
  settings: AppSettings
): Promise<string> {
  const imgBuf = await fs.readFile(imagePath);
  const base64 = imgBuf.toString('base64');
  const prompt =
    'Transcribe all readable English prose and headings from this scanned page accurately in reading order. Merge hyphenated line breaks and separate paragraphs with blank lines. Output plain text only, without commentary.';

  if (settings.llmProvider === 'gemini') {
    const apiKey = settings.geminiApiKey.trim();
    if (!apiKey) {
      throw new Error('云端多模态 OCR 需要先在设置中填写 Gemini API Key（或切换为 macOS 原生离线 OCR）。');
    }
    const model = settings.geminiModel.trim() || 'gemini-2.5-flash';
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType: 'image/png', data: base64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0.1 },
        }),
      }
    );
    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Gemini OCR 请求失败（HTTP ${resp.status}）：${body.slice(0, 180)}`);
    }
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
  }

  const apiKey = settings.openaiApiKey.trim();
  if (!apiKey) {
    throw new Error('云端多模态 OCR 需要先在设置中填写 API Key（或切换为 macOS 原生离线 OCR）。');
  }
  const baseUrl = (settings.openaiBaseUrl.trim() || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
  const model = settings.openaiModel.trim() || 'gpt-4o-mini';
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
          ],
        },
      ],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`云端多模态 OCR 请求失败（HTTP ${resp.status}）：${body.slice(0, 180)}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() ?? '';
}

/** 将长篇 PDF 按每 5 页一节自动生成阅读目录章节。 */
function buildPageChaptersIfLong(
  pageTexts: string[],
  pageBlockSlices: Array<{ page: number; count: number }>
): DocumentChapter[] {
  if (pageTexts.length <= 6) return [];
  const chapters: DocumentChapter[] = [];
  let cursor = 0;
  const PAGES_PER_SECTION = 5;

  for (let i = 0; i < pageBlockSlices.length; i += PAGES_PER_SECTION) {
    const slice = pageBlockSlices.slice(i, i + PAGES_PER_SECTION);
    const totalCount = slice.reduce((acc, s) => acc + s.count, 0);
    if (totalCount === 0) continue;
    const firstPage = slice[0].page;
    const lastPage = slice[slice.length - 1].page;
    chapters.push({
      id: `pdf-sec-${chapters.length + 1}`,
      title: firstPage === lastPage ? `第 ${firstPage} 页` : `第 ${firstPage}-${lastPage} 页`,
      startBlockIndex: cursor,
      endBlockIndex: cursor + totalCount - 1,
    });
    cursor += totalCount;
  }

  return chapters.length > 1 ? chapters : [];
}

/** 解析 PDF 文档（文本型直接提取文字，扫描件自动转交 macOS Vision 或云端 VLM OCR）。 */
export async function parsePdfBuffer(
  buffer: Buffer,
  titleFallback: string,
  settings: AppSettings
): Promise<ParsedDocumentResult> {
  const { pageCount, pagesText } = await extractPdfTextLayer(buffer);
  const totalLetters = pagesText
    .join(' ')
    .replace(/[^a-zA-Z]/g, '').length;
  const avgLettersPerPage = totalLetters / Math.max(1, pageCount);

  const isScannedPdf = totalLetters < 80 || avgLettersPerPage < 35;

  if (!isScannedPdf) {
    const allBlocks: DocumentBlock[] = [];
    const slices: Array<{ page: number; count: number }> = [];

    pagesText.forEach((txt, idx) => {
      const pageBlocks = parsePlainTextToBlocks(txt);
      allBlocks.push(...pageBlocks);
      slices.push({ page: idx + 1, count: pageBlocks.length });
    });

    if (allBlocks.length === 0) {
      throw new Error('未能从该 PDF 提取到有效文本。');
    }

    const reindexed = reindexBlocks(allBlocks);
    const chapters = buildPageChaptersIfLong(pagesText, slices);
    return {
      title: titleFallback,
      blocks: reindexed,
      chapters,
      notice: `已解析文本型 PDF（共 ${pageCount} 页${chapters.length > 1 ? `，已分 ${chapters.length} 节` : ''}）`,
    };
  }

  // Scanned / Image-based PDF -> OCR
  const tmpDir = path.join(getDataDir(), 'tmp-ocr', crypto.randomUUID());
  await fs.mkdir(tmpDir, { recursive: true });
  const tmpPdfPath = path.join(tmpDir, 'input.pdf');
  await fs.writeFile(tmpPdfPath, buffer);

  try {
    if (settings.ocrMode === 'cloud_vlm') {
      const imgOutDir = path.join(tmpDir, 'pages');
      const rendered = await renderPdfPagesForCloudOcr(tmpPdfPath, imgOutDir, pageCount, 15);

      const ocrPages: string[] = [];
      const slices: Array<{ page: number; count: number }> = [];
      const allBlocks: DocumentBlock[] = [];

      for (let i = 0; i < rendered.imagePaths.length; i += 1) {
        const text = await runCloudVlmOcrOnPage(rendered.imagePaths[i], settings);
        ocrPages.push(text);
        const pBlocks = parsePlainTextToBlocks(text);
        allBlocks.push(...pBlocks);
        slices.push({ page: i + 1, count: pBlocks.length });
      }

      if (allBlocks.length === 0) {
        throw new Error('云端多模态 OCR 未识别出有效英文正文。');
      }

      return {
        title: titleFallback,
        blocks: reindexBlocks(allBlocks),
        chapters: buildPageChaptersIfLong(ocrPages, slices),
        notice: `扫描版 PDF 已通过云端多模态模型 OCR 识别 ${rendered.processedPages}/${rendered.totalPages} 页`,
      };
    }

    // Default: macOS native Vision offline OCR
    const binPath = await ensureMacOcrBinary();
    const { stdout } = await execFileAsync(binPath, ['ocr', tmpPdfPath, '30'], {
      timeout: 120000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const ocrResult = JSON.parse(stdout) as {
      totalPages: number;
      processedPages: number;
      pages: Array<{ page: number; text: string }>;
    };

    const ocrTexts: string[] = [];
    const slices: Array<{ page: number; count: number }> = [];
    const allBlocks: DocumentBlock[] = [];

    for (const p of ocrResult.pages) {
      const normalized = p.text.replace(/\n+/g, '\n\n');
      ocrTexts.push(normalized);
      const pBlocks = parsePlainTextToBlocks(normalized);
      allBlocks.push(...pBlocks);
      slices.push({ page: p.page, count: pBlocks.length });
    }

    if (allBlocks.length === 0) {
      throw new Error('macOS Vision OCR 未识别出有效英文内容，请确认扫描件清晰度或尝试切换云端多模态 OCR。');
    }

    return {
      title: titleFallback,
      blocks: reindexBlocks(allBlocks),
      chapters: buildPageChaptersIfLong(ocrTexts, slices),
      notice: `扫描版 PDF 已通过 macOS 原生 Vision 离线 OCR 识别 ${ocrResult.processedPages}/${ocrResult.totalPages} 页`,
    };
  } catch (ocrErr) {
    // 扫描版 PDF 在 OCR 暂不可用或失败时仍允许保留原版 PDF 直接阅读，用户可框选识图
    const reason = ocrErr instanceof Error ? ocrErr.message : 'OCR 不可用';
    const placeholder = parsePlainTextToBlocks(
      `This document appears to be a scanned or image-based PDF (${pageCount} pages). The original PDF is preserved and ready to read in Original View.\n\nUse the OCR selection tool in the toolbar to extract text, tables, logs, or diagrams from any page region.`
    );
    return {
      title: titleFallback,
      blocks: reindexBlocks(placeholder),
      chapters: [],
      notice: `已保留原版扫描 PDF（共 ${pageCount} 页）可直接阅读；自动 OCR 跳过（${reason.slice(0, 120)}），可在原文档视图点「识图」框选提取。`,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
