import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createApp } from '../src/server/index.js';
import {
  computePdfLinkBoxes,
  extractPdfDestTop,
  extractSafePdfExternalUrl,
  normalizePdfNamedAction,
  resolvePdfDestination,
} from '../src/client/utils/pdfLinks.js';
import {
  analyzePdfPageTextQuality,
  buildPdfPageGeometryIndex,
  computeWeightedSliceFractions,
  expandWordBoundsInRuns,
  findPdfSentenceAtPoint,
  findPdfWordAtPoint,
  mergeClientRectsToPageLocal,
  type RawPdfTextItem,
} from '../src/client/utils/pdfTextSelection.js';
import { DEFAULT_SETTINGS, createDatabase, createNote, insertDocument, saveSettings } from '../src/server/db.js';
import { switchStorageDirectory } from '../src/server/services/backup.js';
import { parsePdfBuffer } from '../src/server/services/docParsers.js';
import { parsePlainTextToBlocks } from '../src/server/services/ingest.js';
import {
  copyUploadsDirectory,
  deleteOriginalDocumentFile,
  hasOriginalDocumentFile,
  resolveOriginalFilePath,
  resolvePdfJsAssetFile,
  sanitizeRichDocumentHtml,
  saveOriginalDocumentFile,
} from '../src/server/services/originalFiles.js';
import type { DocumentDetail, RenderedOriginalResponse } from '../src/shared/types.js';

/** 创建独立临时目录并在回调结束后自动清理。 */
async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'syntaxdesk-orig-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** 构造包含可提取文本流的最小合法 PDF 文件字节。 */
function buildMinimalTextPdf(text: string): Buffer {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 12 Tf 50 740 Td (${escaped}) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

/** 构造不含任何文字流的空白扫描页 PDF，用于验证 OCR 不可用时的容错降级。 */
function buildEmptyPagePdf(): Buffer {
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

/** 构造包含标题、正文与表格的最小合法 .docx 压缩包。 */
async function buildMinimalDocxBuffer(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    </Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
    </Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Original DOCX Layout</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Score</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>Precision</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>98.2%</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      </w:body>
    </w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** 构造包含章节目录、PNG 内嵌图片与恶意脚本载荷的最小合法 .epub 压缩包。 */
async function buildMinimalEpubBuffer(): Promise<Buffer> {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0"?>
    <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
      <rootfiles>
        <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
      </rootfiles>
    </container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="utf-8"?>
    <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
      <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
        <dc:title>Original EPUB Book</dc:title>
      </metadata>
      <manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="img1" href="images/dot.png" media-type="image/png"/>
      </manifest>
      <spine toc="ncx">
        <itemref idref="ch1"/>
      </spine>
    </package>`
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="utf-8"?>
    <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
      <navMap>
        <navPoint id="n1" playOrder="1"><navLabel><text>Intro Chapter</text></navLabel><content src="ch1.xhtml"/></navPoint>
      </navMap>
    </ncx>`
  );
  zip.file('OEBPS/images/dot.png', pngBytes);
  zip.file(
    'OEBPS/ch1.xhtml',
    `<html><body>
      <h1>Intro Chapter</h1>
      <p>Rich layout with embedded image.</p>
      <img src="images/dot.png" alt="sample-dot" onerror="alert(1)"/>
      <script>alert('xss')</script>
    </body></html>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('原文件存储安全：路径穿越拦截、原子落盘、检测删除与迁移拷贝', async () => {
  await withTempDir(async (dir) => {
    const destDir = path.join(dir, 'migrated-data');
    assert.equal(resolveOriginalFilePath(dir, '../evil', '.pdf'), null);
    assert.equal(resolveOriginalFilePath(dir, 'doc/123', '.pdf'), null);
    assert.equal(resolveOriginalFilePath(dir, 'doc-1', '.exe'), null);

    const saved = saveOriginalDocumentFile(dir, 'doc-alpha_1', '.pdf', Buffer.from('%PDF-1.4 sample'));
    assert.equal(fs.existsSync(saved), true);
    assert.equal(hasOriginalDocumentFile(dir, 'doc-alpha_1', '.pdf'), true);
    assert.equal(hasOriginalDocumentFile(dir, 'doc-alpha_1', '.docx'), false);

    const copied = copyUploadsDirectory(dir, destDir);
    assert.equal(copied, 1);
    assert.equal(hasOriginalDocumentFile(destDir, 'doc-alpha_1', '.pdf'), true);

    deleteOriginalDocumentFile(dir, 'doc-alpha_1', '.pdf');
    assert.equal(hasOriginalDocumentFile(dir, 'doc-alpha_1', '.pdf'), false);
    assert.equal(hasOriginalDocumentFile(destDir, 'doc-alpha_1', '.pdf'), true);
  });
});

test('富文本 XSS 严格清洗：移除脚本、危险标签、内联事件、style/class 及 SVG Data URI', () => {
  const dirty = `
    <div class="evil" style="color:red" onclick="hack()">
      <h1>Safe Heading</h1>
      <script>window.pwn=1</script>
      <svg onload="alert(1)"><circle/></svg>
      <iframe src="https://evil.test"></iframe>
      <p><a href="javascript:alert(1)">BadLink</a> <a href="https://example.com">GoodLink</a></p>
      <img src="data:image/svg+xml;base64,PHN2Zz4=" alt="bad-svg" onerror="alert(2)"/>
      <img src="data:image/png;base64,iVBORw0KGgo=" alt="good-png"/>
      <table><tr><th colspan="2">Header</th></tr><tr><td>A</td><td>B</td></tr></table>
    </div>`;
  const clean = sanitizeRichDocumentHtml(dirty);
  assert.ok(clean.includes('<h1>Safe Heading</h1>'));
  assert.ok(clean.includes('<table>'));
  assert.ok(clean.includes('colspan="2"'));
  assert.ok(clean.includes('data:image/png;base64,iVBORw0KGgo='));
  assert.ok(clean.includes('href="https://example.com"'));
  assert.ok(!clean.includes('<script'));
  assert.ok(!clean.includes('<svg'));
  assert.ok(!clean.includes('<iframe'));
  assert.ok(!clean.includes('onclick'));
  assert.ok(!clean.includes('onerror'));
  assert.ok(!clean.includes('javascript:'));
  assert.ok(!clean.includes('image/svg+xml'));
  assert.ok(!clean.includes('style='));
  assert.ok(!clean.includes('class='));
});

test('导入 PDF/DOCX/EPUB/MD/HTML 端到端：Range 206、保真渲染、删除清理与老文档补绑', async () => {
  await withTempDir(async (dataDir) => {
    const db = createDatabase(':memory:');
    try {
      const app = createApp(db, { dataDir, skipAutoBackup: true });

      // 1) PDF 上传 + Range 206 + HEAD + 删库同步清理
      const pdfBuf = buildMinimalTextPdf(
        'Original PDF rendering preserves exact two-column layout and figures cleanly.'
      );
      const pdfForm = new FormData();
      pdfForm.append('file', new File([new Uint8Array(pdfBuf)], 'paper.pdf', { type: 'application/pdf' }));
      const pdfImport = await app.request('/api/documents/import-file', { method: 'POST', body: pdfForm });
      assert.equal(pdfImport.status, 201);
      const { document: pdfDoc } = (await pdfImport.json()) as { document: DocumentDetail };
      assert.equal(pdfDoc.hasOriginalFile, true);
      assert.equal(pdfDoc.originalFileExt, '.pdf');

      const headRes = await app.request(`/api/documents/${pdfDoc.id}/raw`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
      assert.equal(headRes.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.equal(Number(headRes.headers.get('Content-Length')), pdfBuf.length);

      const rangeRes = await app.request(`/api/documents/${pdfDoc.id}/raw`, {
        headers: { Range: 'bytes=0-15' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('Content-Range'), `bytes 0-15/${pdfBuf.length}`);
      const slice = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(slice.equals(pdfBuf.subarray(0, 16)), true);

      const badRangeRes = await app.request(`/api/documents/${pdfDoc.id}/raw`, {
        headers: { Range: `bytes=${pdfBuf.length + 10}-${pdfBuf.length + 20}` },
      });
      assert.equal(badRangeRes.status, 416);

      // 2) DOCX 上传 + 保真渲染保留表格
      const docxBuf = await buildMinimalDocxBuffer();
      const docxForm = new FormData();
      docxForm.append(
        'file',
        new File([new Uint8Array(docxBuf)], 'report.docx', {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        })
      );
      const docxImport = await app.request('/api/documents/import-file', { method: 'POST', body: docxForm });
      assert.equal(docxImport.status, 201);
      const { document: docxDoc } = (await docxImport.json()) as { document: DocumentDetail };
      const docxRendered = (await (
        await app.request(`/api/documents/${docxDoc.id}/rendered-original`)
      ).json()) as RenderedOriginalResponse;
      assert.equal(docxRendered.format, 'docx');
      assert.ok(docxRendered.html?.includes('<table>'));
      assert.ok(docxRendered.html?.includes('98.2%'));

      // 3) EPUB 上传 + 章节与内嵌 PNG + 清洗恶意脚本
      const epubBuf = await buildMinimalEpubBuffer();
      const epubForm = new FormData();
      epubForm.append('file', new File([new Uint8Array(epubBuf)], 'book.epub', { type: 'application/epub+zip' }));
      const epubImport = await app.request('/api/documents/import-file', { method: 'POST', body: epubForm });
      assert.equal(epubImport.status, 201);
      const { document: epubDoc } = (await epubImport.json()) as { document: DocumentDetail };
      const epubRendered = (await (
        await app.request(`/api/documents/${epubDoc.id}/rendered-original`)
      ).json()) as RenderedOriginalResponse;
      assert.equal(epubRendered.format, 'epub');
      assert.equal(epubRendered.chapters?.length, 1);
      assert.equal(epubRendered.chapters?.[0].title, 'Intro Chapter');
      assert.ok(epubRendered.chapters?.[0].html.includes('data:image/png;base64,'));
      assert.ok(!epubRendered.chapters?.[0].html.includes('<script'));
      assert.ok(!epubRendered.chapters?.[0].html.includes('onerror'));

      // 4) Markdown / HTML 上传 + 表格保留与 XSS 消毒
      const mdContent = '# Notes Title\n\n| ColA | ColB |\n| --- | --- |\n| 1 | 2 |\n\n<script>bad()</script>';
      const mdForm = new FormData();
      mdForm.append('file', new File([mdContent], 'guide.md', { type: 'text/markdown' }));
      const mdImport = await app.request('/api/documents/import-file', { method: 'POST', body: mdForm });
      assert.equal(mdImport.status, 201);
      const { document: mdDoc } = (await mdImport.json()) as { document: DocumentDetail };
      const mdRendered = (await (
        await app.request(`/api/documents/${mdDoc.id}/rendered-original`)
      ).json()) as RenderedOriginalResponse;
      assert.equal(mdRendered.format, 'markdown');
      assert.ok(mdRendered.html?.includes('<table>'));
      assert.ok(!mdRendered.html?.includes('<script'));

      const htmlContent = '<html><head><title>Web Page</title></head><body><h2>Subhead</h2><p onclick="x()">Safe</p><img src="javascript:alert(1)"/></body></html>';
      const htmlForm = new FormData();
      htmlForm.append('file', new File([htmlContent], 'page.html', { type: 'text/html' }));
      const htmlImport = await app.request('/api/documents/import-file', { method: 'POST', body: htmlForm });
      assert.equal(htmlImport.status, 201);
      const { document: htmlDoc } = (await htmlImport.json()) as { document: DocumentDetail };
      const htmlRendered = (await (
        await app.request(`/api/documents/${htmlDoc.id}/rendered-original`)
      ).json()) as RenderedOriginalResponse;
      assert.equal(htmlRendered.format, 'html');
      assert.ok(htmlRendered.html?.includes('<h2>Subhead</h2>'));
      assert.ok(!htmlRendered.html?.includes('onclick'));
      assert.ok(!htmlRendered.html?.includes('javascript:'));

      // 5) 历史无原文件文档补绑原文件（保留原有 blocks 与关联笔记）
      const legacy = insertDocument(db, {
        title: 'Legacy Paper',
        sourceType: 'file',
        sourceRef: 'legacy.pdf',
        blocks: parsePlainTextToBlocks('Legacy paragraph stays intact.'),
      });
      const note = createNote(db, {
        title: 'My Legacy Note',
        content: 'Keep this note!',
        documentId: legacy.id,
        documentTitle: legacy.title,
      });
      const attachForm = new FormData();
      attachForm.append('file', new File([new Uint8Array(pdfBuf)], 'legacy.pdf', { type: 'application/pdf' }));
      const attachRes = await app.request(`/api/documents/${legacy.id}/attach-original`, {
        method: 'POST',
        body: attachForm,
      });
      assert.equal(attachRes.status, 200);
      const { document: attachedDoc } = (await attachRes.json()) as { document: DocumentDetail };
      assert.equal(attachedDoc.hasOriginalFile, true);
      assert.equal(attachedDoc.blocks[0].text, 'Legacy paragraph stays intact.');
      const notesAfter = (await (await app.request(`/api/notes?documentId=${legacy.id}`)).json()) as {
        notes: Array<{ id: string }>;
      };
      assert.ok(notesAfter.notes.some((n) => n.id === note.id));

      // 6) 删除文档时同步移除磁盘原文件
      const delRes = await app.request(`/api/documents/${pdfDoc.id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal(hasOriginalDocumentFile(dataDir, pdfDoc.id, '.pdf'), false);

      // 7) pdfjs 离线资源路由与路径穿越拦截
      assert.equal(resolvePdfJsAssetFile('cmaps', '../package.json'), null);
      assert.equal(resolvePdfJsAssetFile('standard_fonts', 'LICENSE_LIBERATION') !== null, true);
      const pdfAssetOk = await app.request('/api/pdfjs/standard_fonts/LICENSE_LIBERATION');
      assert.equal(pdfAssetOk.status, 200);
      const pdfAssetBad = await app.request('/api/pdfjs/cmaps/..%2Fpackage.json');
      assert.equal(pdfAssetBad.status, 404);
    } finally {
      db.close();
    }
  });
});

test('扫描版 PDF OCR 失败时容错保留原文档 & switchStorageDirectory 迁移 uploads/', async () => {
  await withTempDir(async (rootDir) => {
    const srcDir = path.join(rootDir, 'src-data');
    const dstDir = path.join(rootDir, 'dst-data');
    const db = createDatabase(':memory:');
    try {
      saveSettings(db, { ocrMode: 'cloud_vlm', openaiApiKey: '', geminiApiKey: '' });
      const blankPdf = buildEmptyPagePdf();
      // 未配置云端 VLM Key 时 OCR 应优雅降级为占位引导块，不抛错阻断导入
      const parsed = await parsePdfBuffer(blankPdf, 'scanned-no-key', {
        ...DEFAULT_SETTINGS,
        ocrMode: 'cloud_vlm',
        openaiApiKey: '',
        geminiApiKey: '',
      });
      assert.ok(parsed.blocks.length > 0);
      assert.ok(parsed.notice?.includes('已保留原版扫描 PDF'));

      saveOriginalDocumentFile(srcDir, 'migrate-doc', '.pdf', blankPdf);
      const res = switchStorageDirectory(db, {
        currentDataDir: srcDir,
        targetDir: dstDir,
        mode: 'migrate',
        storageConfigPath: path.join(rootDir, 'storage.json'),
      });
      assert.equal(res.ok, true);
      assert.equal(hasOriginalDocumentFile(dstDir, 'migrate-doc', '.pdf'), true);
    } finally {
      db.close();
    }
  });
});

/** 构造带内部 /GoTo 链接（指向第 2 页 XYZ 纵坐标）与外部 /URI 链接的双页测试 PDF。 */
function buildTwoPagePdfWithLinks(): Buffer {
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [5 0 R 6 0 R 7 0 R] >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n',
    '5 0 obj\n<< /Type /Annot /Subtype /Link /Rect [50 700 180 720] /Dest [4 0 R /XYZ 0 512 0] >>\nendobj\n',
    '6 0 obj\n<< /Type /Annot /Subtype /Link /Rect [50 660 220 680] /A << /Type /Action /S /URI /URI (https://example.com/ref) >> >>\nendobj\n',
    '7 0 obj\n<< /Type /Annot /Subtype /Link /Rect [50 620 200 640] /A << /Type /Action /S /URI /URI (javascript:alert\\(1\\)) >> >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

test('PDF 链接解析工具：协议白名单、段内坐标、quadPoints 热区与真实双页 PDF 注释解析', async () => {
  // 1) 外链协议安全白名单
  assert.equal(extractSafePdfExternalUrl('https://arxiv.org/abs/1706.03762'), 'https://arxiv.org/abs/1706.03762');
  assert.equal(extractSafePdfExternalUrl('http://example.com/doc'), 'http://example.com/doc');
  assert.equal(extractSafePdfExternalUrl('mailto:test@example.com'), 'mailto:test@example.com');
  assert.equal(extractSafePdfExternalUrl('java\tscript:alert(1)'), null);
  assert.equal(extractSafePdfExternalUrl('file:///etc/passwd'), null);
  assert.equal(extractSafePdfExternalUrl('data:text/html,<script>1</script>'), null);

  // 2) 段内纵坐标提取
  assert.equal(extractPdfDestTop([{}, { name: 'XYZ' }, 0, 512, null]), 512);
  assert.equal(extractPdfDestTop([{}, { name: 'FitH' }, 420]), 420);
  assert.equal(extractPdfDestTop([{}, { name: 'FitBH' }, 310]), 310);
  assert.equal(extractPdfDestTop([{}, { name: 'FitR' }, 0, 100, 300, 640]), 640);
  assert.equal(extractPdfDestTop([{}, { name: 'Fit' }]), null);

  // 3) quadPoints 跨行热区与 rect 回退
  const quadBoxes = computePdfLinkBoxes(
    {
      quadPoints: [10, 100, 110, 100, 10, 120, 110, 120, 10, 70, 80, 70, 10, 90, 80, 90],
    },
    (x, y) => [x, 800 - y]
  );
  assert.equal(quadBoxes.length, 2);
  assert.deepEqual(quadBoxes[0], { left: 10, top: 680, width: 100, height: 20 });
  assert.deepEqual(quadBoxes[1], { left: 10, top: 710, width: 70, height: 20 });

  const rectBoxes = computePdfLinkBoxes({ rect: [50, 700, 180, 720] }, (x, y) => [x, 792 - y]);
  assert.deepEqual(rectBoxes, [{ left: 50, top: 72, width: 130, height: 20 }]);

  // 4) 命名动作识别
  assert.equal(normalizePdfNamedAction('NextPage'), 'NextPage');
  assert.equal(normalizePdfNamedAction('GoBack'), 'GoBack');
  assert.equal(normalizePdfNamedAction('Launch'), null);

  // 5) 真实 pdfjs-dist 解析双页 PDF 中的内部跳转与外部链接注释
  const pdfBuf = buildTwoPagePdfWithLinks();
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(pdfBuf), verbosity: 0 });
  const pdf = await loadingTask.promise;
  try {
    const page1 = await pdf.getPage(1);
    const annotations = (await page1.getAnnotations({ intent: 'display' })) as Array<
      Record<string, unknown>
    >;
    const linkAnns = annotations.filter((a) => a.subtype === 'Link');
    assert.equal(linkAnns.length, 3);

    const internalAnn = linkAnns.find((a) => Array.isArray(a.dest));
    assert.ok(internalAnn);
    const resolved = await resolvePdfDestination(pdf as never, internalAnn.dest);
    assert.deepEqual(resolved, { pageNumber: 2, destTop: 512 });

    const safeUrls = linkAnns
      .map((a) => extractSafePdfExternalUrl(a.url ?? a.unsafeUrl))
      .filter((u): u is string => Boolean(u));
    assert.deepEqual(safeUrls, ['https://example.com/ref']);
  } finally {
    await loadingTask.destroy();
  }
});

test('PDF 双栏几何索引：乱序双栏分栏、碎词无缝合并、跨行连字符与文本质量诊断', () => {
  /** 创建简化的测试文字片段（直接以视口左上角坐标存储于 transform[4]/[5]）。 */
  const makeItem = (str: string, left: number, top: number, width: number, height = 12): RawPdfTextItem => ({
    str,
    width,
    height,
    transform: [1, 0, 0, 1, left, top],
  });
  /** 测试用视口映射函数：直接还原矩形左上角与宽高。 */
  const mapRect = (it: RawPdfTextItem) => ({
    left: it.transform[4],
    top: it.transform[5],
    width: it.width,
    height: it.height,
  });

  // 1) 构造顶部全宽标题 + 左右两栏乱序交叉流（含连字拆碎词 ef+fi+cient 与行末连字符）
  const items: RawPdfTextItem[] = [
    // 顶部跨栏标题
    makeItem('Attention Mechanisms in Practice', 80, 40, 440, 18),
    // 故意先放右栏片段再放左栏片段，验证不会串栏
    makeItem('Right column begins here.', 320, 100, 180),
    makeItem('It continues below.', 320, 120, 140),
    makeItem('More right text follows.', 320, 140, 160),
    makeItem('Fourth right line now.', 320, 160, 150),
    makeItem('Fifth right line ends.', 320, 180, 150),
    // 左栏：碎词 ef + fi + cient、跨行连字符 algo- + rithms
    makeItem('This ', 50, 100, 28),
    makeItem('ef', 78, 100, 12),
    makeItem('fi', 90, 100, 9),
    makeItem('cient ', 99, 100, 32),
    makeItem('algo-', 131, 100, 32),
    makeItem('rithms scale well.', 50, 120, 120),
    makeItem('Left line three here.', 50, 140, 140),
    makeItem('Left line four here.', 50, 160, 140),
    makeItem('Left line five ends.', 50, 180, 140),
  ];

  const geo = buildPdfPageGeometryIndex({
    pageNumber: 1,
    items,
    pageWidth: 600,
    pageHeight: 800,
    mapItemRect: mapRect,
  });

  assert.equal(geo.isTwoColumn, true);
  assert.equal(geo.quality, 'ok');
  // 顺序必须是：全宽标题 → 左栏 → 右栏
  assert.ok(geo.sentences[0].text.includes('Attention Mechanisms'));
  const leftSent = geo.sentences.find((s) => s.text.includes('efficient'));
  assert.ok(leftSent, '拆碎的 ef+fi+cient 应无缝拼接为 efficient');
  assert.ok(leftSent.text.includes('algorithms'), '跨行连字符 algo- + rithms 应合并为 algorithms');
  assert.ok(leftSent.rects.length >= 2, '跨两行的句子应生成多行合并高亮条');
  const rightIdx = geo.sentences.findIndex((s) => s.text.includes('Right column begins here.'));
  const leftIdx = geo.sentences.findIndex((s) => s.text.includes('efficient'));
  assert.ok(leftIdx > 0 && rightIdx > leftIdx, '左栏句子必须严格排在右栏句子之前');

  // 2) 双击命中碎词中心点时返回完整单词 efficient
  const wordHit = findPdfWordAtPoint(geo, 94, 105);
  assert.equal(wordHit?.word, 'efficient');
  assert.equal(wordHit?.normalized, 'efficient');

  // 3) 单击左栏某句坐标时精准命中左栏句而非串行到右栏
  const sentHit = findPdfSentenceAtPoint(geo, 90, 125);
  assert.equal(sentHit?.text, leftSent.text);
  const rightHit = findPdfSentenceAtPoint(geo, 360, 105);
  assert.ok(rightHit?.text.includes('Right column begins here.'));

  // 4) 文本质量诊断：空白页 / 乱码页 / 正常页
  assert.equal(analyzePdfPageTextQuality([]), 'empty');
  assert.equal(analyzePdfPageTextQuality([makeItem('hi', 0, 0, 10)]), 'empty');
  assert.equal(
    analyzePdfPageTextQuality([makeItem('\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD abcdefghijk', 0, 0, 120)]),
    'garbled'
  );
  assert.equal(
    analyzePdfPageTextQuality([makeItem('Normal academic English text sentence.', 0, 0, 200)]),
    'ok'
  );

  // 5) 段落边界隔离：页眉 / 大字号标题 / 列表项 / 正文段落互不粘连
  const structuredItems: RawPdfTextItem[] = [
    makeItem('Exam Guide Header', 40, 20, 180, 10),
    makeItem('Section Title', 40, 100, 220, 20),
    makeItem('• First bullet item here', 40, 140, 190, 12),
    makeItem('• Second bullet item here', 40, 160, 200, 12),
    makeItem('Regular paragraph starts cleanly.', 40, 210, 240, 12),
    makeItem('And continues smoothly.', 40, 228, 180, 12),
  ];
  const structuredGeo = buildPdfPageGeometryIndex({
    pageNumber: 6,
    items: structuredItems,
    pageWidth: 600,
    pageHeight: 800,
    mapItemRect: mapRect,
  });
  const headerSent = structuredGeo.sentences.find((s) => s.text.includes('Exam Guide Header'));
  const bullet1 = structuredGeo.sentences.find((s) => s.text.includes('First bullet'));
  const bullet2 = structuredGeo.sentences.find((s) => s.text.includes('Second bullet'));
  const paraSent = structuredGeo.sentences.find((s) => s.text.includes('Regular paragraph'));
  assert.ok(headerSent && !headerSent.text.includes('Section Title'), '页眉不应与标题粘连');
  assert.ok(bullet1 && !bullet1.text.includes('Second bullet'), '多条列表项应各自独立');
  assert.ok(bullet2 && !bullet2.text.includes('Regular paragraph'), '列表项不应与正文粘连');
  assert.ok(paraSent && paraSent.text.includes('Regular paragraph'), '普通段落应独立成句');

  // 6) mergeClientRectsToPageLocal：将跨碎片 DOMRect 转为页面局部坐标并同行合并
  const merged = mergeClientRectsToPageLocal(
    [
      { left: 120, top: 200, width: 40, height: 14 },
      { left: 162, top: 200, width: 55, height: 14 },
      { left: 120, top: 222, width: 90, height: 14 },
      { left: 100, top: 200, width: 0, height: 14 },
    ],
    { left: 100, top: 150, width: 500, height: 700 }
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0], { left: 20, top: 50, width: 97, height: 14 });
  assert.deepEqual(merged[1], { left: 20, top: 72, width: 90, height: 14 });
});

test('PDF 词框精度工具：比例字宽加权占比与跨紧贴碎片完整词边界扩展', () => {
  // 1) 大量窄字符后的宽字符起始占比应明显小于等宽比例估算
  const sample = 'iiiiilllllMMMM';
  const weighted = computeWeightedSliceFractions(sample, 10, 14);
  const naiveStart = 10 / 14;
  assert.ok(weighted.startFrac < naiveStart - 0.15, `expected ${weighted.startFrac} < ${naiveStart - 0.15}`);
  assert.equal(weighted.endFrac, 1);

  // 2) 跨 3 个紧贴碎片的连字单词 ef + fi + cient 完整扩展，不误吞空格后的词
  const splitRuns = [
    { text: 'very ', gapBefore: 0, fontHeight: 12 },
    { text: 'ef', gapBefore: 0.4, fontHeight: 12 },
    { text: 'fi', gapBefore: 0.2, fontHeight: 12 },
    { text: 'cient', gapBefore: 0.3, fontHeight: 12 },
    { text: 'system', gapBefore: 8, fontHeight: 12 },
  ];
  const expanded = expandWordBoundsInRuns(splitRuns, 2, 1);
  assert.ok(expanded);
  assert.equal(expanded.word, 'efficient');
  assert.deepEqual(expanded.segments, [
    { runIndex: 1, start: 0, end: 2 },
    { runIndex: 2, start: 0, end: 2 },
    { runIndex: 3, start: 0, end: 5 },
  ]);

  // 3) 保留词中撇号与连字符，剥离首尾孤立标点
  const hyphenRun = [{ text: "Amazon's 'hands-on' guide.", gapBefore: 0, fontHeight: 12 }];
  assert.equal(expandWordBoundsInRuns(hyphenRun, 0, 2)?.word, "Amazon's");
  assert.equal(expandWordBoundsInRuns(hyphenRun, 0, 12)?.word, 'hands-on');
  // 4) 点击紧邻词边缘空白/标点时可吸附至完整单词
  assert.equal(expandWordBoundsInRuns(hyphenRun, 0, 25)?.word, 'guide');
});
