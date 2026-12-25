import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  getClientDistDir,
  getDataDir,
  getDefaultDataDir,
  getDefaultDbPath,
  getStorageConfigPath,
  readConfiguredDataDir,
  resolveStaticAssetPath,
} from './paths.js';
import type {
  AppSettings,
  DocumentSummary,
  NoteCreateInput,
  NoteUpdateInput,
  RegionOcrMode,
  ReviewRating,
  SentenceItem,
  VocabFilterLevel,
} from '../shared/types.js';
import {
  addBookmark,
  addMasteredWord,
  closeSharedDb,
  createNote,
  deleteBookmark,
  deleteDocument,
  deleteNote,
  deleteTermGlossary,
  findDocumentNote,
  getDb,
  getDictStats,
  getDocumentById,
  getNoteById,
  getReadingSession,
  getSettings,
  hasPlaintextSecretsInDb,
  insertDocument,
  listBookmarks,
  listDocuments,
  listMasteredWords,
  listNotes,
  removeMasteredWord,
  saveReadingSession,
  saveSettings,
  updateBookmarkNote,
  updateDocument,
  updateDocumentOriginalMeta,
  updateDocumentProgress,
  updateNote,
  upsertTermGlossary,
} from './db.js';
import { importEcdictFromRemote, seedCoreWordsIfEmpty } from './services/dictImport.js';
import {
  countEnglishWords,
  detectAntiBotChallenge,
  extractFromHtmlDocument,
  fetchUrlAndExtract,
  parseTextOrMarkdownContent,
} from './services/ingest.js';
import {
  parseDocxBuffer,
  parseEpubBuffer,
  parsePdfBuffer,
} from './services/docParsers.js';
import {
  ALLOWED_ORIGINAL_EXTS,
  deleteOriginalDocumentFile,
  getMimeForOriginalExt,
  hasOriginalDocumentFile,
  renderOriginalDocumentHtml,
  resolveOriginalFilePath,
  resolvePdfJsAssetFile,
  saveOriginalDocumentFile,
} from './services/originalFiles.js';
import { recognizeRegionImage } from './services/regionOcr.js';
import {
  detectLocalOllamaModels,
  lookupAcademicTermWithAI,
  resolveSafeLlmTestSettings,
  runDeepAnalysis,
  testLLMConnection,
} from './services/llm.js';
import {
  createDailyAutoBackupScheduler,
  ensureDailyAutoBackup,
  exportBackup,
  importBackup,
  listAutoBackups,
  restoreFromAutoBackup,
  switchStorageDirectory,
} from './services/backup.js';
import { getSecretStorageStatus, registerSecretCipher } from './services/secretStore.js';

export { closeSharedDb, getStorageConfigPath, readConfiguredDataDir, registerSecretCipher };
import {
  exportBookmarksAsAnkiTsv,
  exportBookmarksAsMarkdown,
  getReviewStats,
  listDueBookmarks,
  submitBookmarkReview,
} from './services/srs.js';
import { quickTranslateEnToZh } from './services/translate.js';
import {
  buildContentDisposition,
  exportNotesAsMarkdown,
  exportSingleNoteAsMarkdown,
  sanitizeNoteFilename,
} from './services/notes.js';
import {
  CLOUD_TTS_VOICES,
  EDGE_VOICES,
  GEMINI_TTS_VOICES,
  TtsError,
  closeMacTtsDaemon,
  diagnoseTts,
  isTtsAbortError,
  listMacEnhancedVoices,
  resetCloudProxyAgentCache,
  resetEdgeConnectionPool,
  resolveSafeTtsSettings,
  synthesizeSpeech,
  type ActiveTtsEngine,
} from './services/tts.js';
import { detectSystemProxyInfo } from './services/netProxy.js';
import {
  cancelUpdateDownload,
  checkLatestRelease,
  getUpdateDownloadStatus,
  resolveAppArch,
  resolveAppVersion,
  startUpdateDownload,
} from './services/updater.js';
import { extractLocalVocab } from './services/vocab.js';

const ALLOWED_CORS_ORIGIN_RE =
  /^(chrome-extension|moz-extension):\/\/|^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const MAX_EXTENSION_HTML_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_NOTE_CONTENT_BYTES = 1024 * 1024;

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** 创建并配置 SyntaxDesk 的 Hono 后端应用实例，可选挂载生产前端静态资源目录。 */
const appCleanupHandlers = new WeakMap<Hono, () => void>();

/** 构建完整的 SyntaxDesk Hono 应用实例（包含业务 API、安全校验及桌面端静态资源托管）。 */
export function createApp(
  customDb?: DatabaseSync,
  options?: {
    staticDir?: string | null;
    dataDir?: string;
    dbPath?: string;
    skipAutoBackup?: boolean;
  }
) {
  const app = new Hono();
  // 通过 Proxy 透明转发共享数据库调用，在热导入替换库文件并重连后仍可无感访问新实例
  const db: DatabaseSync =
    customDb ??
    new Proxy({} as DatabaseSync, {
      get(_target, prop) {
        const instance = getDb();
        const val = Reflect.get(instance, prop, instance);
        return typeof val === 'function' ? val.bind(instance) : val;
      },
    });
  /** 返回当前请求周期生效的本地可写数据目录路径。 */
  const resolveActiveDataDir = () => options?.dataDir ?? getDataDir();
  /** 返回当前请求周期生效的本地 SQLite 数据库文件路径。 */
  const resolveActiveDbPath = () => options?.dbPath ?? getDefaultDbPath();

  seedCoreWordsIfEmpty(db);
  const backupScheduler =
    !customDb && !options?.skipAutoBackup
      ? createDailyAutoBackupScheduler({
          runBackup: (now) => {
            ensureDailyAutoBackup(db, resolveActiveDataDir(), 7, now);
          },
        })
      : null;
  backupScheduler?.start();
  if (backupScheduler) {
    appCleanupHandlers.set(app, () => backupScheduler.stop());
  }

  app.use('/api/*', async (c, next) => {
    backupScheduler?.scheduleCheckOnActivity();
    const origin = c.req.header('Origin');
    const isAllowed = Boolean(origin && ALLOWED_CORS_ORIGIN_RE.test(origin));
    if (isAllowed && origin) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      c.header('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }
    await next();
  });

  app.get('/api/health', (c) => {
    return c.json({ ok: true, dict: getDictStats(db) });
  });

  app.post('/api/dict/init', async (c) => {
    try {
      const result = await importEcdictFromRemote(db);
      return c.json({ ok: true, ...result, dict: getDictStats(db) });
    } catch (err) {
      const message = err instanceof Error ? err.message : '词库导入失败';
      return c.json({ error: message }, 500);
    }
  });

  /** 为文档对象补充原始文件在盘状态标识，便于前端决定默认打开原文档或纯净精读。 */
  const withOriginalFileFlag = <T extends DocumentSummary>(doc: T): T => ({
    ...doc,
    hasOriginalFile: hasOriginalDocumentFile(
      resolveActiveDataDir(),
      doc.id,
      doc.originalFileExt
    ),
  });

  app.get('/api/documents', (c) => {
    return c.json({ documents: listDocuments(db).map(withOriginalFileFlag) });
  });

  app.get('/api/documents/:id', (c) => {
    const doc = getDocumentById(db, c.req.param('id'));
    if (!doc) return c.json({ error: '文档不存在' }, 404);
    return c.json({ document: withOriginalFileFlag(doc) });
  });

  app.patch('/api/documents/:id/progress', async (c) => {
    const body = (await c.req.json()) as {
      progressRatio?: number;
      lastSentenceId?: string | null;
      lastScrollY?: number;
    };
    const ok = updateDocumentProgress(
      db,
      c.req.param('id'),
      Number(body.progressRatio ?? 0),
      body.lastSentenceId ?? null,
      typeof body.lastScrollY === 'number' ? body.lastScrollY : undefined
    );
    if (!ok) return c.json({ error: '文档不存在' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/reading-session', (c) => {
    return c.json({ session: getReadingSession(db) });
  });

  app.put('/api/reading-session', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Parameters<typeof saveReadingSession>[1];
    const session = saveReadingSession(db, body);
    return c.json({ session });
  });

  app.put('/api/documents/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json()) as {
        title?: string;
        sourceRef?: string;
        content?: string;
        format?: 'auto' | 'text' | 'markdown' | 'html';
      };

      if (body.title !== undefined && !body.title.trim()) {
        return c.json({ error: '文章标题不能为空。' }, 400);
      }

      let blocks = undefined;
      if (body.content !== undefined) {
        const parsed = parseTextOrMarkdownContent(
          body.content,
          body.format ?? 'auto',
          body.title
        );
        blocks = parsed.blocks;
      }

      const updated = updateDocument(db, id, {
        title: body.title,
        sourceRef: body.sourceRef,
        blocks,
      });
      if (!updated) return c.json({ error: '文档不存在' }, 404);
      return c.json({ document: withOriginalFileFlag(updated) });
    } catch (err) {
      const message = err instanceof Error ? err.message : '文档更新失败';
      return c.json({ error: message }, 400);
    }
  });

  app.delete('/api/documents/:id', (c) => {
    const id = c.req.param('id');
    const existing = getDocumentById(db, id);
    const ok = deleteDocument(db, id);
    if (!ok) return c.json({ error: '文档不存在' }, 404);
    deleteOriginalDocumentFile(resolveActiveDataDir(), id, existing?.originalFileExt);
    return c.json({ ok: true });
  });

  /** 以安全内联响应返回原始文件字节（支持 HTTP Range 分片读取与 HEAD 预检）。 */
  const serveRawOriginalFile = async (c: {
    req: { param: (k: string) => string; header: (k: string) => string | undefined; method: string };
    json: (data: unknown, status?: 404 | 416) => Response;
  }) => {
    const id = c.req.param('id');
    const doc = getDocumentById(db, id);
    if (!doc || !doc.originalFileExt) {
      return c.json({ error: '该文档尚未关联原始文件。' }, 404);
    }
    const filePath = resolveOriginalFilePath(resolveActiveDataDir(), doc.id, doc.originalFileExt);
    if (!filePath) {
      return c.json({ error: '原始文件路径无效。' }, 404);
    }
    let stat: fs.Stats;
    try {
      stat = await fsp.stat(filePath);
      if (!stat.isFile()) return c.json({ error: '原始文件不存在。' }, 404);
    } catch {
      return c.json({ error: '原始文件不存在或已被移除。' }, 404);
    }

    const totalSize = stat.size;
    const mime = doc.originalFileMime || getMimeForOriginalExt(doc.originalFileExt);
    const baseHeaders: Record<string, string> = {
      'Content-Type': mime,
      'Content-Disposition': buildContentDisposition(
        doc.originalFileName || `${doc.title}${doc.originalFileExt}`
      ).replace(/^attachment;/i, 'inline;'),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };

    const rangeHeader = c.req.header('range');
    if (rangeHeader) {
      const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
      if (!match) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` },
        });
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= totalSize ||
        end < start
      ) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${totalSize}` },
        });
      }
      const chunkLen = end - start + 1;
      const headers = {
        ...baseHeaders,
        'Content-Length': String(chunkLen),
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      };
      if (c.req.method === 'HEAD') {
        return new Response(null, { status: 206, headers });
      }
      const fh = await fsp.open(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(chunkLen);
        await fh.read(buf, 0, chunkLen, start);
        return new Response(new Uint8Array(buf), { status: 206, headers });
      } finally {
        await fh.close();
      }
    }

    const headers = {
      ...baseHeaders,
      'Content-Length': String(totalSize),
    };
    if (c.req.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    const buf = await fsp.readFile(filePath);
    return new Response(new Uint8Array(buf), { status: 200, headers });
  };

  app.get('/api/documents/:id/raw', (c) => serveRawOriginalFile(c));
  app.on('HEAD', '/api/documents/:id/raw', (c) => serveRawOriginalFile(c));

  app.get('/api/documents/:id/rendered-original', async (c) => {
    try {
      const id = c.req.param('id');
      const doc = getDocumentById(db, id);
      if (!doc || !doc.originalFileExt) {
        return c.json({ error: '该文档尚未关联原始文件。' }, 404);
      }
      if (doc.originalFileExt.toLowerCase() === '.pdf') {
        return c.json({ error: 'PDF 文件请通过原版文件流接口 /raw 渲染。' }, 400);
      }
      const filePath = resolveOriginalFilePath(resolveActiveDataDir(), doc.id, doc.originalFileExt);
      if (!filePath || !fs.existsSync(filePath)) {
        return c.json({ error: '原始文件不存在或已被移除。' }, 404);
      }
      const rendered = await renderOriginalDocumentHtml(filePath, doc.originalFileExt, doc.title);
      return c.json(rendered);
    } catch (err) {
      const message = err instanceof Error ? err.message : '原文档保真渲染失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/documents/:id/attach-original', async (c) => {
    try {
      const id = c.req.param('id');
      const doc = getDocumentById(db, id);
      if (!doc) {
        return c.json({ error: '文档不存在' }, 404);
      }
      const formData = await c.req.formData();
      const file = formData.get('file');
      if (!(file instanceof File)) {
        return c.json({ error: '请选择要关联的本地原始文件。' }, 400);
      }
      const ext = path.extname(file.name).toLowerCase();
      if (!(ALLOWED_ORIGINAL_EXTS as readonly string[]).includes(ext)) {
        return c.json(
          { error: `暂不支持 ${ext || '该'} 文件格式，支持 ${ALLOWED_ORIGINAL_EXTS.join(' / ')}。` },
          400
        );
      }
      if (file.size > 25 * 1024 * 1024) {
        return c.json({ error: '文件大小超过 25MB 上限。' }, 400);
      }
      const buffer = Buffer.from(await file.arrayBuffer());
      const dataDir = resolveActiveDataDir();
      if (doc.originalFileExt && doc.originalFileExt !== ext) {
        deleteOriginalDocumentFile(dataDir, id, doc.originalFileExt);
      }
      saveOriginalDocumentFile(dataDir, id, ext, buffer);
      const updated = updateDocumentOriginalMeta(db, id, {
        originalFileName: file.name,
        originalFileExt: ext,
        originalFileMime: getMimeForOriginalExt(ext),
      });
      if (!updated) {
        deleteOriginalDocumentFile(dataDir, id, ext);
        return c.json({ error: '文档不存在' }, 404);
      }
      return c.json({ document: withOriginalFileFlag(updated) });
    } catch (err) {
      const message = err instanceof Error ? err.message : '关联原文件失败';
      return c.json({ error: message }, 400);
    }
  });

  app.get('/api/pdfjs/:kind/:filename', async (c) => {
    const kind = c.req.param('kind');
    const filename = c.req.param('filename');
    if (kind !== 'cmaps' && kind !== 'standard_fonts') {
      return c.json({ error: '不支持的资源类型' }, 404);
    }
    const target = resolvePdfJsAssetFile(kind, filename);
    if (!target) {
      return c.json({ error: '资源不存在' }, 404);
    }
    const buf = await fsp.readFile(target);
    const ext = path.extname(target).toLowerCase();
    const contentType =
      ext === '.ttf'
        ? 'font/ttf'
        : ext === '.bcmap'
          ? 'application/octet-stream'
          : ext === '.pfb'
            ? 'application/octet-stream'
            : 'text/plain; charset=utf-8';
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.post('/api/documents/import-url', async (c) => {
    try {
      const body = (await c.req.json()) as {
        url?: string;
        title?: string;
        bookmarkOnly?: boolean;
      };
      if (!body.url?.trim()) {
        return c.json({ error: '请输入要抓取的公开网页 URL。' }, 400);
      }
      if (body.bookmarkOnly) {
        let parsed: URL;
        try {
          parsed = new URL(body.url.trim());
        } catch {
          return c.json({ error: '网址格式不正确，请输入完整的 http:// 或 https:// 链接。' }, 400);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return c.json({ error: '仅支持 http:// 或 https:// 开头的网页。' }, 400);
        }
        const doc = insertDocument(db, {
          title: body.title?.trim() || parsed.hostname,
          sourceType: 'url',
          sourceRef: parsed.toString(),
          blocks: [],
        });
        return c.json({ document: doc }, 201);
      }

      const extracted = await fetchUrlAndExtract(body.url);
      const doc = insertDocument(db, {
        title: body.title?.trim() || extracted.title,
        sourceType: 'url',
        sourceRef: extracted.normalizedUrl,
        blocks: extracted.blocks,
      });
      return c.json({ document: doc }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : '网页抓取失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/documents/import-html', async (c) => {
    try {
      const body = (await c.req.json()) as {
        html?: string;
        url?: string;
        title?: string;
      };
      const html = body.html ?? '';
      if (!html.trim()) {
        return c.json({ error: '未接收到网页 HTML 内容。' }, 400);
      }
      if (Buffer.byteLength(html, 'utf8') > MAX_EXTENSION_HTML_BYTES) {
        return c.json({ error: '页面体积超过 8MB 上限，请改用选中部分文本发送。' }, 400);
      }

      const sourceUrl = body.url?.trim() || undefined;
      const extracted = extractFromHtmlDocument(
        html,
        sourceUrl,
        body.title?.trim() || '浏览器导入网页'
      );

      const challengeReason = detectAntiBotChallenge(html, extracted.blocks);
      if (challengeReason) {
        return c.json(
          {
            error: `当前页面似乎仍在人机验证加载中（${challengeReason}），请等网页正文完全显示后再点击发送。`,
          },
          400
        );
      }

      if (extracted.blocks.length === 0 || countEnglishWords(extracted.blocks) < 3) {
        return c.json(
          { error: '未能从当前页面提取到足够的正文内容，可尝试用鼠标选中正文后「仅发送选中文本」。' },
          400
        );
      }

      const doc = insertDocument(db, {
        title: body.title?.trim() || extracted.title,
        sourceType: 'url',
        sourceRef: sourceUrl || '浏览器插件导入',
        blocks: extracted.blocks,
      });
      return c.json({ document: doc }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : '浏览器页面导入失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/documents/import-text', async (c) => {
    try {
      const body = (await c.req.json()) as {
        title?: string;
        content?: string;
        sourceRef?: string;
        format?: 'auto' | 'text' | 'markdown' | 'html';
      };
      if (Buffer.byteLength(body.content ?? '', 'utf8') > MAX_TEXT_IMPORT_BYTES) {
        return c.json({ error: '导入文本超过 2MB 上限，请分段或转为文档上传。' }, 400);
      }
      const parsed = parseTextOrMarkdownContent(
        body.content ?? '',
        body.format ?? 'auto',
        body.title
      );
      const doc = insertDocument(db, {
        title: parsed.title,
        sourceType: 'text',
        sourceRef: body.sourceRef?.trim() || '粘贴导入',
        blocks: parsed.blocks,
      });
      return c.json({ document: doc }, 201);
    } catch (err) {
      const message = err instanceof Error ? err.message : '文本导入失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/documents/import-file', async (c) => {
    let savedDocId: string | null = null;
    let savedExt = '';
    const dataDir = resolveActiveDataDir();
    try {
      const formData = await c.req.formData();
      const file = formData.get('file');
      if (!(file instanceof File)) {
        return c.json({ error: '请选择要导入的文件（.md / .txt / .html / .pdf / .docx / .epub）。' }, 400);
      }

      const ext = path.extname(file.name).toLowerCase();
      if (!(ALLOWED_ORIGINAL_EXTS as readonly string[]).includes(ext)) {
        return c.json(
          { error: `暂不支持 ${ext || '该'} 文件格式，目前支持 .md / .txt / .html / .pdf / .docx / .epub。` },
          400
        );
      }

      if (file.size > 25 * 1024 * 1024) {
        return c.json({ error: '文件大小超过 25MB 上限。' }, 400);
      }

      const baseTitle = path.basename(file.name, ext);
      const settings = getSettings(db);
      const buffer = Buffer.from(await file.arrayBuffer());
      const docId = crypto.randomUUID();
      const originalMime = getMimeForOriginalExt(ext);
      saveOriginalDocumentFile(dataDir, docId, ext, buffer);
      savedDocId = docId;
      savedExt = ext;

      if (ext === '.pdf' || ext === '.docx' || ext === '.epub') {
        const parsed =
          ext === '.pdf'
            ? await parsePdfBuffer(buffer, baseTitle, settings)
            : ext === '.docx'
              ? await parseDocxBuffer(buffer, baseTitle)
              : await parseEpubBuffer(buffer, baseTitle);

        const doc = insertDocument(db, {
          id: docId,
          title: parsed.title || baseTitle,
          sourceType: 'file',
          sourceRef: file.name,
          blocks: parsed.blocks,
          chapters: parsed.chapters,
          originalFileName: file.name,
          originalFileExt: ext,
          originalFileMime: originalMime,
        });
        return c.json({ document: withOriginalFileFlag(doc), notice: parsed.notice }, 201);
      }

      const content = buffer.toString('utf8');
      const parsed =
        ext === '.html' || ext === '.htm'
          ? extractFromHtmlDocument(content, undefined, baseTitle)
          : parseTextOrMarkdownContent(
              content,
              ext === '.md' || ext === '.markdown' ? 'markdown' : 'text',
              baseTitle
            );

      const doc = insertDocument(db, {
        id: docId,
        title: parsed.title || baseTitle,
        sourceType: 'file',
        sourceRef: file.name,
        blocks: parsed.blocks,
        originalFileName: file.name,
        originalFileExt: ext,
        originalFileMime: originalMime,
      });
      return c.json({ document: withOriginalFileFlag(doc) }, 201);
    } catch (err) {
      if (savedDocId && savedExt) {
        deleteOriginalDocumentFile(dataDir, savedDocId, savedExt);
      }
      const message = err instanceof Error ? err.message : '文件解析失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/analyze/local-vocab', async (c) => {
    const body = (await c.req.json()) as {
      sentences?: SentenceItem[];
      filterLevel?: VocabFilterLevel;
      includeMastered?: boolean;
    };
    const settings = getSettings(db);
    const filterLevel = body.filterLevel ?? settings.defaultVocabFilter;
    const words = extractLocalVocab(
      db,
      body.sentences ?? [],
      filterLevel,
      Boolean(body.includeMastered)
    );
    return c.json({ words, dict: getDictStats(db) });
  });

  app.post('/api/analyze/deep', async (c) => {
    try {
      const body = (await c.req.json()) as {
        documentId?: string;
        scope?: string;
        sentences?: SentenceItem[];
        filterLevel?: VocabFilterLevel;
        forceRefresh?: boolean;
      };
      if (!body.documentId || !body.sentences?.length) {
        return c.json({ error: '缺少待分析的句子内容。' }, 400);
      }
      const settings = getSettings(db);
      const result = await runDeepAnalysis(db, settings, {
        documentId: body.documentId,
        scope: body.scope ?? 'selection',
        sentences: body.sentences,
        filterLevel: body.filterLevel ?? settings.defaultVocabFilter,
        forceRefresh: Boolean(body.forceRefresh),
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI 分析失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/translate/quick', async (c) => {
    try {
      const body = (await c.req.json()) as { text?: string };
      if (!body.text?.trim()) {
        return c.json({ error: '缺少待翻译文本' }, 400);
      }
      const settings = getSettings(db);
      const result = await quickTranslateEnToZh(db, body.text, {
        allowOnline: settings.quickTranslateMode === 'online_free',
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '免费翻译失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/vocab/lookup-ai', async (c) => {
    try {
      const body = (await c.req.json()) as {
        word?: string;
        sentenceText?: string;
        forceRefresh?: boolean;
      };
      if (!body.word?.trim()) {
        return c.json({ error: '缺少待解析词汇' }, 400);
      }
      const settings = getSettings(db);
      const result = await lookupAcademicTermWithAI(db, settings, {
        word: body.word,
        sentenceText: body.sentenceText ?? '',
        forceRefresh: Boolean(body.forceRefresh),
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'AI 查词失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/ocr/region', async (c) => {
    try {
      const contentLength = Number(c.req.header('content-length') || '0');
      if (Number.isFinite(contentLength) && contentLength > 12 * 1024 * 1024) {
        return c.json({ error: '选区截图请求体积超过 12MB 上限，请缩小框选范围后重试。' }, 413);
      }

      const body = (await c.req.json()) as {
        imageBase64?: string;
        mode?: RegionOcrMode;
      };
      const imageBase64 = body.imageBase64 ?? '';
      const mode: RegionOcrMode = body.mode ?? 'fast-text';
      const settings = getSettings(db);
      const result = await recognizeRegionImage(settings, { imageBase64, mode });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '区域识图失败';
      return c.json({ error: message }, 400);
    }
  });

  app.put('/api/glossary', async (c) => {
    try {
      const body = (await c.req.json()) as {
        termKey?: string;
        displayTerm?: string;
        lemma?: string;
        fullName?: string;
        pos?: string;
        meaning?: string;
        domain?: string;
      };
      if (!body.displayTerm?.trim() || !body.meaning?.trim()) {
        return c.json({ error: '术语名称和专业释义不能为空' }, 400);
      }
      const term = upsertTermGlossary(
        db,
        {
          termKey: body.termKey,
          displayTerm: body.displayTerm,
          lemma: body.lemma,
          fullName: body.fullName,
          pos: body.pos,
          meaning: body.meaning,
          domain: body.domain,
          source: 'user',
        },
        { preserveUserOverride: false }
      );
      return c.json({ term });
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存术语失败';
      return c.json({ error: message }, 400);
    }
  });

  app.delete('/api/glossary/:termKey', (c) => {
    const ok = deleteTermGlossary(db, decodeURIComponent(c.req.param('termKey')));
    return c.json({ ok });
  });

  app.get('/api/mastered', (c) => {
    return c.json({ words: listMasteredWords(db) });
  });

  app.post('/api/mastered', async (c) => {
    const body = (await c.req.json()) as { lemma?: string; wordSample?: string };
    if (!body.lemma?.trim()) {
      return c.json({ error: '缺少单词原型' }, 400);
    }
    addMasteredWord(db, body.lemma, body.wordSample ?? body.lemma);
    return c.json({ ok: true });
  });

  app.delete('/api/mastered/:lemma', (c) => {
    const ok = removeMasteredWord(db, decodeURIComponent(c.req.param('lemma')));
    return c.json({ ok });
  });

  app.get('/api/bookmarks', (c) => {
    const kind = c.req.query('kind') as 'word' | 'grammar' | undefined;
    const status = c.req.query('status') as 'all' | 'due' | 'mastered' | undefined;
    const q = c.req.query('q');
    return c.json({
      bookmarks: listBookmarks(db, {
        kind: kind === 'word' || kind === 'grammar' ? kind : undefined,
        status: status === 'due' || status === 'mastered' ? status : 'all',
        q,
      }),
    });
  });

  app.get('/api/bookmarks/export', (c) => {
    const format = c.req.query('format') === 'anki' ? 'anki' : 'markdown';
    const kind = c.req.query('kind') as 'word' | 'grammar' | undefined;
    const status = c.req.query('status') as 'all' | 'due' | 'mastered' | undefined;
    const q = c.req.query('q');

    const items = listBookmarks(db, {
      kind: kind === 'word' || kind === 'grammar' ? kind : undefined,
      status: status === 'due' || status === 'mastered' ? status : 'all',
      q,
    });

    if (format === 'anki') {
      const tsv = exportBookmarksAsAnkiTsv(items);
      return new Response(tsv, {
        status: 200,
        headers: {
          'Content-Type': 'text/tab-separated-values; charset=utf-8',
          'Content-Disposition': 'attachment; filename="syntaxdesk-anki.tsv"',
        },
      });
    }

    const md = exportBookmarksAsMarkdown(items);
    return new Response(md, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="syntaxdesk-notes.md"',
      },
    });
  });

  app.get('/api/review/due', (c) => {
    const kind = c.req.query('kind') as 'word' | 'grammar' | undefined;
    const mode = c.req.query('mode') === 'all' ? 'all' : 'due';
    const limit = Number(c.req.query('limit') ?? 50);
    const items = listDueBookmarks(db, {
      kind: kind === 'word' || kind === 'grammar' ? kind : undefined,
      mode,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return c.json({ items });
  });

  app.post('/api/review/submit', async (c) => {
    try {
      const body = (await c.req.json()) as {
        bookmarkId?: string;
        rating?: ReviewRating;
      };
      if (
        !body.bookmarkId ||
        !body.rating ||
        !['again', 'hard', 'good', 'easy'].includes(body.rating)
      ) {
        return c.json({ error: '复习评分参数无效' }, 400);
      }
      const res = submitBookmarkReview(db, body.bookmarkId, body.rating);
      return c.json(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : '提交复习失败';
      return c.json({ error: message }, 400);
    }
  });

  app.get('/api/review/stats', (c) => {
    return c.json({ stats: getReviewStats(db) });
  });

  app.post('/api/bookmarks', async (c) => {
    const body = (await c.req.json()) as {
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
    };

    if (!body.kind || !body.keyText || !body.documentId) {
      return c.json({ error: '收藏参数不完整' }, 400);
    }
    const bookmark = addBookmark(db, {
      kind: body.kind,
      keyText: body.keyText,
      lemma: body.lemma ?? null,
      phonetic: body.phonetic ?? null,
      verbInfo: body.verbInfo ?? null,
      title: body.title,
      content: body.content,
      sentenceText: body.sentenceText,
      documentId: body.documentId,
      documentTitle: body.documentTitle,
      sentenceId: body.sentenceId,
      note: body.note ?? '',
    });
    return c.json({ bookmark }, 201);
  });

  app.patch('/api/bookmarks/:id', async (c) => {
    const body = (await c.req.json()) as { note?: string };
    const ok = updateBookmarkNote(db, c.req.param('id'), body.note ?? '');
    if (!ok) return c.json({ error: '收藏条目不存在' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/bookmarks/:id', (c) => {
    const ok = deleteBookmark(db, c.req.param('id'));
    if (!ok) return c.json({ error: '收藏条目不存在' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/notes', (c) => {
    const q = c.req.query('q');
    const documentId = c.req.query('documentId');
    const scopeParam = c.req.query('scope');
    const tag = c.req.query('tag');
    const scope =
      scopeParam === 'doc' || scopeParam === 'standalone' ? scopeParam : 'all';
    return c.json({
      notes: listNotes(db, {
        q,
        documentId: documentId || undefined,
        scope,
        tag: tag || undefined,
      }),
    });
  });

  app.get('/api/notes/for-document', (c) => {
    const documentId = c.req.query('documentId')?.trim();
    if (!documentId) {
      return c.json({ error: '缺少 documentId 参数' }, 400);
    }
    const sourceUrl = c.req.query('sourceUrl')?.trim();
    const note = findDocumentNote(db, documentId, sourceUrl);
    return c.json({ note });
  });

  app.get('/api/notes/export', (c) => {
    const id = c.req.query('id')?.trim();
    if (id) {
      const note = getNoteById(db, id);
      if (!note) return c.json({ error: '笔记不存在' }, 404);
      const md = exportSingleNoteAsMarkdown(note);
      const filename = sanitizeNoteFilename(note.title);
      return new Response(md, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': buildContentDisposition(filename),
        },
      });
    }

    const q = c.req.query('q');
    const scopeParam = c.req.query('scope');
    const tag = c.req.query('tag');
    const scope =
      scopeParam === 'doc' || scopeParam === 'standalone' ? scopeParam : 'all';
    const notes = listNotes(db, {
      q,
      scope,
      tag: tag || undefined,
    });
    const md = exportNotesAsMarkdown(notes);
    return new Response(md, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': buildContentDisposition('syntaxdesk-all-notes.md'),
      },
    });
  });

  app.post('/api/notes', async (c) => {
    const body = (await c.req.json()) as NoteCreateInput & { reuseExisting?: boolean };
    if (Buffer.byteLength(body.content ?? '', 'utf8') > MAX_NOTE_CONTENT_BYTES) {
      return c.json({ error: '单篇笔记正文不能超过 1MB。' }, 400);
    }
    if (body.reuseExisting && body.documentId?.trim()) {
      const existing = findDocumentNote(
        db,
        body.documentId.trim(),
        body.sourceUrl?.trim()
      );
      if (existing) {
        const hasUpdates =
          body.content !== undefined ||
          body.title !== undefined ||
          body.tags !== undefined ||
          body.documentTitle !== undefined ||
          body.sourceUrl !== undefined;
        const note = hasUpdates
          ? updateNote(db, existing.id, {
              title: body.title,
              content: body.content,
              documentTitle: body.documentTitle,
              sourceUrl: body.sourceUrl,
              tags: body.tags,
            }) ?? existing
          : existing;
        return c.json({ note }, 200);
      }
    }
    const note = createNote(db, body);
    return c.json({ note }, 201);
  });

  app.put('/api/notes/:id', async (c) => {
    const body = (await c.req.json()) as NoteUpdateInput;
    if (Buffer.byteLength(body.content ?? '', 'utf8') > MAX_NOTE_CONTENT_BYTES) {
      return c.json({ error: '单篇笔记正文不能超过 1MB。' }, 400);
    }
    const note = updateNote(db, c.req.param('id'), body);
    if (!note) return c.json({ error: '笔记不存在' }, 404);
    return c.json({ note });
  });

  app.delete('/api/notes/:id', (c) => {
    const ok = deleteNote(db, c.req.param('id'));
    if (!ok) return c.json({ error: '笔记不存在' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/settings', (c) => {
    return c.json({
      settings: getSettings(db),
      dict: getDictStats(db),
      platform: process.platform,
      appVersion: resolveAppVersion(),
    });
  });

  app.put('/api/settings', async (c) => {
    try {
      const body = (await c.req.json()) as Partial<AppSettings>;
      const updated = saveSettings(db, body);
      return c.json({ settings: updated });
    } catch (err) {
      const message = err instanceof Error ? err.message : '保存设置失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/settings/test-llm', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as Partial<AppSettings>;
      const merged = resolveSafeLlmTestSettings(getSettings(db), body);
      const res = await testLLMConnection(merged);
      return c.json(res);
    } catch (err) {
      const message = err instanceof Error ? err.message : '连接测试失败';
      return c.json({ ok: false, error: message }, 400);
    }
  });

  app.get('/api/settings/ollama-models', async (c) => {
    const baseUrl = c.req.query('baseUrl');
    const result = await detectLocalOllamaModels(baseUrl);
    return c.json(result);
  });

  app.get('/api/storage/info', (c) => {
    const dataDir = resolveActiveDataDir();
    const defaultDataDir = getDefaultDataDir();
    const dbPath = resolveActiveDbPath();
    let dbSizeBytes = 0;
    try {
      if (dbPath !== ':memory:' && fs.existsSync(dbPath)) {
        dbSizeBytes = fs.statSync(dbPath).size;
      }
    } catch {
      dbSizeBytes = 0;
    }
    return c.json({
      dataDir,
      defaultDataDir,
      dbPath,
      dbSizeBytes,
      isCustomDir: path.resolve(dataDir) !== path.resolve(defaultDataDir),
      canSwitchDir: Boolean(getStorageConfigPath()),
      autoBackupDir: path.join(dataDir, 'backups', 'auto'),
      autoBackups: listAutoBackups(dataDir),
      secretStorage: getSecretStorageStatus(hasPlaintextSecretsInDb(db)),
    });
  });

  app.post('/api/storage/switch-dir', async (c) => {
    try {
      const body = (await c.req.json()) as {
        targetDir?: string;
        mode?: 'migrate' | 'attach';
      };
      if (!body.targetDir?.trim()) {
        return c.json({ error: '请选择目标存储目录。' }, 400);
      }
      const mode = body.mode === 'attach' ? 'attach' : 'migrate';
      const result = switchStorageDirectory(db, {
        currentDataDir: resolveActiveDataDir(),
        targetDir: body.targetDir,
        mode,
        storageConfigPath: getStorageConfigPath(),
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '切换数据库存储目录失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/storage/backup/export', async (c) => {
    try {
      const body = (await c.req.json()) as {
        encrypted?: boolean;
        passphrase?: string;
        targetPath?: string;
      };
      const encrypted = body.encrypted !== false;
      const out = exportBackup(db, {
        encrypted,
        passphrase: body.passphrase,
        targetPath: body.targetPath,
      });
      if (out.filePath) {
        return c.json({
          ok: true,
          filePath: out.filePath,
          fileName: out.fileName,
          encrypted,
          sanitized: true,
          sizeBytes: out.buffer.length,
        });
      }
      return new Response(new Uint8Array(out.buffer), {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': buildContentDisposition(out.fileName),
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : '导出备份失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/storage/backup/import', async (c) => {
    try {
      const contentType = c.req.header('content-type') || '';
      let inputBuffer: Buffer | undefined;
      let sourcePath: string | undefined;
      let passphrase: string | undefined;

      if (contentType.includes('multipart/form-data')) {
        const form = await c.req.parseBody();
        const fileVal = form.file;
        passphrase = typeof form.passphrase === 'string' ? form.passphrase : undefined;
        if (fileVal && typeof fileVal === 'object' && 'arrayBuffer' in fileVal) {
          inputBuffer = Buffer.from(await fileVal.arrayBuffer());
        }
      } else {
        const body = (await c.req.json().catch(() => ({}))) as {
          sourcePath?: string;
          passphrase?: string;
        };
        sourcePath = body.sourcePath;
        passphrase = body.passphrase;
      }

      const dbPath = resolveActiveDbPath();
      if (dbPath === ':memory:') {
        return c.json({ error: '内存模式不支持替换持久化数据库文件。' }, 400);
      }

      const result = importBackup({
        currentDb: db,
        dbPath,
        dataDir: resolveActiveDataDir(),
        inputBuffer,
        inputFilePath: sourcePath,
        passphrase,
        onBeforeReplace: () => {
          if (!customDb) closeSharedDb();
        },
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '导入备份失败';
      return c.json({ error: message }, 400);
    }
  });

  app.post('/api/storage/backup/restore-auto', async (c) => {
    try {
      const body = (await c.req.json()) as { fileName?: string };
      const dbPath = resolveActiveDbPath();
      if (dbPath === ':memory:') {
        return c.json({ error: '内存模式不支持恢复数据库文件。' }, 400);
      }
      const result = restoreFromAutoBackup({
        currentDb: db,
        dbPath,
        dataDir: resolveActiveDataDir(),
        fileName: body.fileName ?? '',
        onBeforeReplace: () => {
          if (!customDb) closeSharedDb();
        },
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '从自动备份恢复失败';
      return c.json({ error: message }, 400);
    }
  });

  app.get('/api/tts/voices', async (c) => {
    const macEnhancedVoices = await listMacEnhancedVoices();
    const proxy = detectSystemProxyInfo('https://speech.platform.bing.com');
    return c.json({
      edgeVoices: EDGE_VOICES,
      cloudVoices: CLOUD_TTS_VOICES,
      cloudOpenAiVoices: CLOUD_TTS_VOICES,
      cloudGeminiVoices: GEMINI_TTS_VOICES,
      macEnhancedVoices,
      proxy,
    });
  });

  app.post('/api/tts/speak', async (c) => {
    try {
      const body = (await c.req.json()) as {
        text?: string;
        engine?: ActiveTtsEngine;
        voice?: string;
        rate?: number;
        forceRetry?: boolean;
        settingsOverride?: Partial<AppSettings>;
      };
      if (!body.text?.trim()) {
        return c.json(
          { error: '待朗读文本为空', errorCode: 'EMPTY_TEXT', fallback: 'browser' },
          400
        );
      }
      const allowedEngines = new Set<string>(['edge', 'cloud_openai', 'cloud_gemini', 'mac_neural']);
      const engine =
        body.engine && allowedEngines.has(body.engine) ? body.engine : undefined;
      const settings = resolveSafeTtsSettings(getSettings(db), body.settingsOverride);
      const result = await synthesizeSpeech(body.text, settings, {
        engine,
        voice: body.voice,
        rate: typeof body.rate === 'number' && Number.isFinite(body.rate) ? body.rate : undefined,
        forceRetry: body.forceRetry === true,
        signal: c.req.raw.signal,
      });

      const headers: Record<string, string> = {
        'Content-Type': result.mimeType,
        'X-TTS-Engine': result.engine,
        'X-TTS-Voice': encodeURIComponent(result.voice),
        'X-TTS-Cached': result.cached ? '1' : '0',
        'Cache-Control': 'no-store',
      };
      if (result.fallbackReason) {
        headers['X-TTS-Fallback-Reason'] = encodeURIComponent(result.fallbackReason);
      }

      return new Response(new Uint8Array(result.buffer), {
        status: 200,
        headers,
      });
    } catch (err) {
      if (isTtsAbortError(err) || c.req.raw.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      const errorCode = err instanceof TtsError ? err.code : 'ALL_ENGINES_FAILED';
      const message = err instanceof Error ? err.message : 'TTS 合成失败';
      return c.json({ error: message, errorCode, fallback: 'browser' }, 502);
    }
  });

  app.post('/api/tts/diagnose', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as Partial<AppSettings>;
      const settings = resolveSafeTtsSettings(getSettings(db), body);
      const result = await diagnoseTts(settings);
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '语音引擎体检失败';
      return c.json({ error: message }, 400);
    }
  });

  app.get('/api/update/check', async (c) => {
    try {
      const manual = c.req.query('manual') === '1';
      const result = await checkLatestRelease({
        currentVersion: resolveAppVersion(),
        platform: process.platform,
        arch: resolveAppArch(),
        timeoutMs: manual ? 10000 : 5000,
      });
      saveSettings(db, { lastUpdateCheckAt: result.checkedAt });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : '检查更新失败';
      return c.json({ error: message }, 502);
    }
  });

  app.post('/api/update/download', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        assetName?: string;
        useMirror?: boolean;
      };
      const status = await startUpdateDownload({
        db,
        dataDir: resolveActiveDataDir(),
        currentVersion: resolveAppVersion(),
        platform: process.platform,
        arch: resolveAppArch(),
        assetName: typeof body.assetName === 'string' ? body.assetName.trim() || undefined : undefined,
        useMirror: Boolean(body.useMirror),
      });
      return c.json(status);
    } catch (err) {
      const message = err instanceof Error ? err.message : '启动更新下载失败';
      return c.json({ error: message }, 400);
    }
  });

  app.get('/api/update/download-status', (c) => {
    return c.json(getUpdateDownloadStatus());
  });

  app.post('/api/update/download-cancel', (c) => {
    return c.json(cancelUpdateDownload());
  });

  const staticDir = options?.staticDir;
  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    app.use('*', async (c, next) => {
      if (c.req.path.startsWith('/api/')) {
        await next();
        return;
      }
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        return c.text('Method Not Allowed', 405);
      }

      const candidate = resolveStaticAssetPath(staticDir, c.req.path);
      if (!candidate) {
        return c.text('Forbidden', 403);
      }

      let targetPath = candidate;
      let stat: fs.Stats | null = null;
      try {
        stat = await fsp.stat(targetPath);
        if (stat.isDirectory()) {
          targetPath = path.join(targetPath, 'index.html');
          stat = await fsp.stat(targetPath);
        }
      } catch {
        stat = null;
      }

      const ext = path.extname(targetPath).toLowerCase();
      if (!stat || !stat.isFile()) {
        // 静态资源路径（/assets/* 或带扩展名文件）未命中时直接返回 404，其余路由回退 SPA 入口
        if (c.req.path.startsWith('/assets/') || Boolean(path.extname(c.req.path))) {
          return c.text('Not Found', 404);
        }
        targetPath = path.join(staticDir, 'index.html');
      }

      const finalExt = path.extname(targetPath).toLowerCase() || ext;
      const contentType = STATIC_MIME_TYPES[finalExt] ?? 'application/octet-stream';
      const cacheControl =
        c.req.path.startsWith('/assets/') && finalExt !== '.html'
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
      const body = await fsp.readFile(targetPath);
      return new Response(c.req.method === 'HEAD' ? null : new Uint8Array(body), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
        },
      });
    });
  }

  return app;
}

/** 按指定端口监听 SyntaxDesk 服务，支持在端口冲突时自动回退系统随机空闲端口。 */
function listenOnce(
  app: Hono,
  hostname: string,
  port: number
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
      if (settled) return;
      settled = true;
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((err) => {
              if (err) closeReject(err);
              else closeResolve();
            });
          }),
      });
    });

    server.once('error', (err) => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // ignore close failure on unstarted server
      }
      reject(err);
    });
  });
}

/** 启动 SyntaxDesk HTTP 服务（打包桌面端会启用静态资源托管与随机端口回退）。 */
export async function startServer(options?: {
  host?: string;
  port?: number;
  fallbackToRandomPort?: boolean;
  staticDir?: string | null;
  db?: DatabaseSync;
}): Promise<{ port: number; host: string; url: string; close: () => Promise<void> }> {
  const host = options?.host || '127.0.0.1';
  const preferredPort = Number.isFinite(options?.port) ? Number(options?.port) : 3001;
  const app = createApp(options?.db, { staticDir: options?.staticDir });

  let bound: { port: number; close: () => Promise<void> };
  try {
    bound = await listenOnce(app, host, preferredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (options?.fallbackToRandomPort && preferredPort !== 0 && code === 'EADDRINUSE') {
      bound = await listenOnce(app, host, 0);
    } else {
      throw err;
    }
  }

  const url = `http://${host}:${bound.port}`;
  console.log(`[SyntaxDesk API] listening on ${url}`);
  return {
    port: bound.port,
    host,
    url,
    close: async () => {
      appCleanupHandlers.get(app)?.();
      resetEdgeConnectionPool();
      resetCloudProxyAgentCache();
      closeMacTtsDaemon();
      await bound.close();
    },
  };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 3001);
  // 默认仅监听本机回环地址，防止局域网其他设备未授权访问本机 API Key 与笔记数据
  const hostname = process.env.HOST || '127.0.0.1';
  const staticDir =
    process.env.SYNTAXDESK_DISABLE_STATIC === '1' ? null : getClientDistDir();
  startServer({ host: hostname, port, staticDir }).catch((err) => {
    console.error('[SyntaxDesk API] 启动失败:', err);
    process.exit(1);
  });
}
