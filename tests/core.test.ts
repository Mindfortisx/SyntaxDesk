import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { parseHTML } from 'linkedom';
import { createApp } from '../src/server/index.js';
import {
  DEFAULT_SETTINGS,
  addBookmark,
  addMasteredWord,
  createDatabase,
  createNote,
  deleteBookmark,
  findDocumentNote,
  getDocumentById,
  getNoteById,
  getSettings,
  insertDocument,
  listBookmarks,
  listDocuments,
  migrateLegacyDatabaseIfNeeded,
  removeMasteredWord,
  saveSettings,
  updateBookmarkNote,
  updateDocument,
  updateDocumentProgress,
  upsertTermGlossary,
} from '../src/server/db.js';
import {
  applyGlossaryTermToWords,
  extractGlossaryHintsForText,
} from '../src/client/utils/glossary.js';
import {
  getDataDir,
  getDefaultDbPath,
  resolveStaticAssetPath,
} from '../src/server/paths.js';
import { blocksToEditableMarkdown } from '../src/shared/format.js';
import { parseCsvLine, parseEcdictCsvRow } from '../src/server/services/dictImport.js';
import {
  parseDocxBuffer,
  parseEpubBuffer,
  parsePdfBuffer,
  renderPdfPagesForCloudOcr,
} from '../src/server/services/docParsers.js';
import {
  REGION_OCR_MAX_BYTES,
  decodeAndValidateRegionImage,
  extractPlainTextForWorkbench,
  recognizeRegionImage,
} from '../src/server/services/regionOcr.js';
import { splitIntoChunks } from '../src/server/services/translate.js';
import {
  DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_NOTES,
  DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR,
  DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
  eventToShortcut,
  formatShortcutDisplay,
  matchesShortcut,
  normalizeShortcut,
} from '../src/shared/shortcuts.js';
import {
  WORKBENCH_PRESETS,
  computePanePixelWidths,
  getSidePaneGroups,
  movePaneInOrder,
  normalizeLayoutState,
  resizeAdjacentPanes,
  setNotesDockMode,
} from '../src/shared/workbenchLayout.js';
import {
  createNoteDraftCoordinator,
  extractNoteSiteKey,
  insertWebPageMarkerAtCursor,
  renderSafeMarkdownWithLines,
  shouldPreserveDirtyNoteDraft,
  upsertWebPageMarker,
} from '../src/client/utils/markdown.js';
import type { AppSettings, NoteItem, NoteUpdateInput } from '../src/shared/types.js';
import {
  LLM_PRESETS,
  applyLlmPresetToForm,
  extractEndpointOrigin,
  sanitizeOpenAIKeyBeforeRequest,
  updateOpenAIBaseUrlInForm,
} from '../src/client/constants/llmPresets.js';
import { computeSm2NextState } from '../src/shared/srsMath.js';
import {
  assertSafePublicUrl,
  detectAntiBotChallenge,
  extractFromHtmlDocument,
  isPrivateOrLocalHost,
  parseTextOrMarkdownContent,
  segmentSentences,
} from '../src/server/services/ingest.js';
import {
  extractLocalVocab,
  inferVerbTenseInSentence,
  passesDifficultyFilter,
} from '../src/server/services/vocab.js';

test('parseCsvLine & parseEcdictCsvRow handle quotes, commas, and \\n', () => {
  const raw = `"algorithm","'ælɡərɪðəm","step-by-step procedure","n. 算法, 规则\\nn. [计] 运算法则","n:100",2,0,"cet6 ky toefl ielts",11000,9000,"s:algorithms",,`;
  const cols = parseCsvLine(raw);
  assert.equal(cols[0], 'algorithm');
  assert.equal(cols[3], 'n. 算法, 规则\\nn. [计] 运算法则');

  const row = parseEcdictCsvRow(raw);
  assert.ok(row);
  assert.equal(row.word, 'algorithm');
  assert.equal(row.translation, 'n. 算法, 规则\nn. [计] 运算法则');
  assert.equal(row.collins, 2);
  assert.equal(row.tag, 'cet6 ky toefl ielts');
});

test('segmentSentences protects abbreviations and decimals', () => {
  const sents = segmentSentences(
    'Dr. Smith visited the U.S. in 2024, e.g. Boston, where growth hit 3.14%. Another sentence follows!',
    'b1'
  );
  assert.equal(sents.length, 2);
  assert.equal(
    sents[0].text,
    'Dr. Smith visited the U.S. in 2024, e.g. Boston, where growth hit 3.14%.'
  );
  assert.equal(sents[1].text, 'Another sentence follows!');
});

test('ingest parses markdown and html documents cleanly', () => {
  const md = parseTextOrMarkdownContent(
    '# Coastal Cities\n\nRestored wetlands absorb storm surges effectively.',
    'markdown'
  );
  assert.equal(md.title, 'Coastal Cities');
  assert.equal(md.blocks.length, 2);
  assert.equal(md.blocks[1].sentences.length, 1);

  const html = extractFromHtmlDocument(
    '<html><head><title>Sample Page</title></head><body><nav>Menu</nav><article><h1>Deep Reading</h1><p>Sustained attention reshapes analytical thinking.</p></article></body></html>'
  );
  assert.ok(html.blocks.some((b) => b.text.includes('Sustained attention')));
});

test('vocab filter and verb tense inference work accurately', () => {
  assert.equal(passesDifficultyFilter('the', ['zk'], 1, 1, 'hide_basic'), false);
  assert.equal(passesDifficultyFilter('the', ['zk'], 1, 1, 'all'), true);
  assert.equal(passesDifficultyFilter('cognitive', ['cet6', 'ielts'], 5100, 3900, 'hide_cet4'), true);

  const tense1 = inferVerbTenseInSentence(
    'dominated',
    'dominate',
    'The market was dominated by rapid platforms.',
    '0:dominate/1:dp',
    'd:dominated/p:dominated/i:dominating/3:dominates'
  );
  assert.equal(tense1, '一般过去时 · 被动语态');

  const tense2 = inferVerbTenseInSentence(
    'investigated',
    'investigate',
    'Researchers have investigated cognitive habits for years.',
    '0:investigate/1:dp',
    'd:investigated/p:investigated/i:investigating/3:investigates'
  );
  assert.equal(tense2, '现在完成时');
});

test('SQLite DB CRUD: documents, local vocab extraction, mastered, and bookmarks', () => {
  const db = createDatabase(':memory:');

  // Seed sample article is present
  const docs = listDocuments(db);
  assert.equal(docs.length, 1);
  assert.equal(docs[0].id, 'sample-deep-reading');

  // Insert custom doc & update progress
  const parsed = parseTextOrMarkdownContent(
    'Researchers who have investigated cognitive habits argue that restored wetlands revive ecosystems.',
    'text',
    'Test Passage'
  );
  const inserted = insertDocument(db, {
    title: parsed.title,
    sourceType: 'text',
    blocks: parsed.blocks,
  });
  assert.ok(getDocumentById(db, inserted.id));
  assert.equal(updateDocumentProgress(db, inserted.id, 0.5, 'b1-s1'), true);

  // Extract local vocab with verb tense & lemma
  const words = extractLocalVocab(db, inserted.blocks[0].sentences, 'hide_basic');
  const investigated = words.find((w) => w.word.toLowerCase() === 'investigated');
  assert.ok(investigated);
  assert.equal(investigated.lemma, 'investigate');
  assert.equal(investigated.isVerb, true);
  assert.equal(investigated.verbTense, '现在完成时');

  // Mastered filter hides word
  addMasteredWord(db, 'investigate', 'investigated');
  const filteredWords = extractLocalVocab(db, inserted.blocks[0].sentences, 'hide_basic', false);
  assert.equal(filteredWords.some((w) => w.lemma === 'investigate'), false);
  assert.equal(removeMasteredWord(db, 'investigate'), true);

  // Bookmarks CRUD
  const bm = addBookmark(db, {
    kind: 'word',
    keyText: 'cognitive',
    lemma: 'cognitive',
    phonetic: "/'kɒɡnətɪv/",
    verbInfo: null,
    title: 'cognitive',
    content: 'a. 认知的',
    sentenceText: inserted.blocks[0].sentences[0].text,
    documentId: inserted.id,
    documentTitle: inserted.title,
    sentenceId: 'b1-s1',
  });
  assert.equal(listBookmarks(db, { kind: 'word' }).length, 1);
  assert.equal(updateBookmarkNote(db, bm.id, '雅思高频词'), true);
  assert.equal(listBookmarks(db, { q: '雅思' }).length, 1);
  assert.equal(deleteBookmark(db, bm.id), true);
  assert.equal(listBookmarks(db).length, 0);

  db.close();
});

test('detectAntiBotChallenge identifies Anubis and Cloudflare challenge pages', () => {
  const anubisHtml = `<html><head><script id="anubis_challenge">...</script></head><body><p>Making sure you're not a bot!</p><p>Anubis uses a Proof-of-Work scheme in the vein of Hashcash.</p></body></html>`;
  const anubisParsed = extractFromHtmlDocument(anubisHtml);
  assert.ok(detectAntiBotChallenge(anubisHtml, anubisParsed.blocks)?.includes('Anubis'));

  const cfHtml = `<html><body><div id="cf-browser-verification">Just a moment...</div><p>Enable JavaScript and cookies to continue via Cloudflare.</p></body></html>`;
  const cfParsed = extractFromHtmlDocument(cfHtml);
  assert.ok(detectAntiBotChallenge(cfHtml, cfParsed.blocks)?.includes('Cloudflare'));

  const zhAnubisHtml = `<html><body><p>Anubis 无法载入所需的 JavaScript。服务器可能负载过高。请重新加载页面再试一次。</p><p>您会看到这个画面，是因为网站管理员启用了 Anubis 来保护服务器，避免 AI 公司大量爬取网站内容。它采用了类似 Hashcash 的工作量证明机制（Proof-of-Work）。请注意，像 JShelter 这类插件可能会阻挡这些功能。</p></body></html>`;
  const zhAnubisParsed = extractFromHtmlDocument(zhAnubisHtml);
  assert.ok(detectAntiBotChallenge(zhAnubisHtml, zhAnubisParsed.blocks)?.includes('Anubis'));

  const normalHtml = `<html><body><main><h1>ROS 2 Ubuntu Installation</h1><p>Set up your locale and install Debian packages cleanly.</p></main></body></html>`;
  const normalParsed = extractFromHtmlDocument(normalHtml);
  assert.equal(detectAntiBotChallenge(normalHtml, normalParsed.blocks), null);
});

test('extractFromHtmlDocument cleans Sphinx headerlink pilcrows, TOC nav, and copybtn', () => {
  const sphinxHtml = `
    <html>
      <head><title>Ubuntu (deb packages) — ROS 2 Documentation</title></head>
      <body>
        <nav class="wy-nav-side">Sidebar Nav</nav>
        <div role="main" class="document">
          <nav id="table-of-contents"><p>Table of Contents</p><ul><li><a href="#setup">Setup</a></li></ul></nav>
          <h1>Ubuntu (deb packages)<a class="headerlink" href="#ubuntu">¶</a></h1>
          <p>Debian packages for ROS 2 Jazzy Jalisco are currently available for Ubuntu Noble.</p>
          <div class="highlight"><pre>sudo apt update</pre><button class="copybtn">Copy to clipboard</button></div>
        </div>
      </body>
    </html>
  `;
  const extracted = extractFromHtmlDocument(sphinxHtml);
  assert.equal(extracted.blocks.some((b) => b.text.includes('Table of Contents')), false);
  assert.equal(extracted.blocks.some((b) => b.text.includes('Copy to clipboard')), false);
  assert.equal(extracted.blocks.some((b) => b.text.includes('¶')), false);
  assert.ok(extracted.title.includes('Ubuntu (deb packages)'));
  assert.ok(
    extracted.blocks.some(
      (b) => b.type === 'p' && b.text.includes('Debian packages for ROS 2 Jazzy Jalisco')
    )
  );
  assert.ok(extracted.blocks.some((b) => b.type === 'code' && b.text === 'sudo apt update'));
});

test('blocksToEditableMarkdown round-trips and updateDocument handles title vs content edits', () => {
  const db = createDatabase(':memory:');
  const parsed = parseTextOrMarkdownContent(
    '# Initial Title\n\nFirst paragraph sentence.\n\n> Quoted line.',
    'markdown'
  );
  const doc = insertDocument(db, {
    title: 'Initial Title',
    sourceType: 'text',
    sourceRef: 'old-ref',
    blocks: parsed.blocks,
  });

  const md = blocksToEditableMarkdown(doc.blocks);
  assert.ok(md.includes('# Initial Title'));
  assert.ok(md.includes('> Quoted line.'));

  // Insert cache & bookmark & progress
  updateDocumentProgress(db, doc.id, 0.75, 'b2-s1');
  db.prepare(
    `INSERT INTO analysis_cache (cache_key, document_id, scope, provider, model, result_json, created_at)
     VALUES ('k1', ?, 'b2-s1', 'openai_compat', 'deepseek-chat', '{}', ?)`
  ).run(doc.id, new Date().toISOString());
  addBookmark(db, {
    kind: 'word',
    keyText: 'paragraph',
    lemma: 'paragraph',
    phonetic: null,
    verbInfo: null,
    title: 'paragraph',
    content: 'n. 段落',
    sentenceText: 'First paragraph sentence.',
    documentId: doc.id,
    documentTitle: doc.title,
    sentenceId: 'b2-s1',
  });

  // 1) Title-only update preserves cache & progress and syncs bookmark documentTitle
  const titleUpdated = updateDocument(db, doc.id, {
    title: 'Renamed Title',
    sourceRef: 'new-ref',
  });
  assert.equal(titleUpdated?.title, 'Renamed Title');
  assert.equal(titleUpdated?.sourceRef, 'new-ref');
  assert.equal(titleUpdated?.progressRatio, 0.75);
  assert.equal(listBookmarks(db)[0].documentTitle, 'Renamed Title');
  const cacheStillThere = db
    .prepare('SELECT COUNT(*) AS cnt FROM analysis_cache WHERE document_id = ?')
    .get(doc.id) as { cnt: number };
  assert.equal(cacheStillThere.cnt, 1);

  // 2) Content update recalculates counts, resets progress, and clears analysis_cache
  const newParsed = parseTextOrMarkdownContent('New clean content with more words.', 'text');
  const contentUpdated = updateDocument(db, doc.id, {
    title: 'Renamed Title',
    blocks: newParsed.blocks,
  });
  assert.equal(contentUpdated?.wordCount, 6);
  assert.equal(contentUpdated?.progressRatio, 0);
  assert.equal(contentUpdated?.lastSentenceId, null);
  const cacheCleared = db
    .prepare('SELECT COUNT(*) AS cnt FROM analysis_cache WHERE document_id = ?')
    .get(doc.id) as { cnt: number };
  assert.equal(cacheCleared.cnt, 0);

  db.close();
});

test('updateDocument preserves/remaps chapters and bookmark sentence links on content edits', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  try {
    const initialParsed = parseTextOrMarkdownContent(
      [
        '## Chapter 1: Setup',
        '',
        'First comes calibration.',
        '',
        'Check power supply voltage.',
        '',
        '## Chapter 2: Operation',
        '',
        'The motor stops safely.',
      ].join('\n'),
      'markdown'
    );

    const doc = insertDocument(db, {
      title: 'Controller Manual',
      sourceType: 'text',
      blocks: initialParsed.blocks,
      chapters: [
        { id: 'ch-1', title: 'Chapter 1: Setup', startBlockIndex: 0, endBlockIndex: 2 },
        { id: 'ch-2', title: 'Chapter 2: Operation', startBlockIndex: 3, endBlockIndex: 4 },
      ],
    });
    updateDocumentProgress(db, doc.id, 0.8, 'b5-s1');

    const motorSentence = doc.blocks.flatMap((b) => b.sentences).find((s) => s.text === 'The motor stops safely.');
    assert.ok(motorSentence);
    const savedBookmark = addBookmark(db, {
      kind: 'grammar',
      keyText: `grammar:${motorSentence.id}`,
      phonetic: null,
      verbInfo: null,
      title: 'Motor stop clause',
      content: '主谓状安全停机句型',
      sentenceText: 'The motor stops safely.',
      documentId: doc.id,
      documentTitle: doc.title,
      sentenceId: motorSentence.id,
    });

    // 1) 仅改标题路径：保留章节、收藏 sentenceId 与阅读进度
    const titleOnlyResp = await app.request(`/api/documents/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Controller Manual Rev2' }),
    });
    assert.equal(titleOnlyResp.status, 200);
    const titleOnlyDoc = (await titleOnlyResp.json() as { document: ReturnType<typeof getDocumentById> }).document!;
    assert.equal(titleOnlyDoc.chapters.length, 2);
    assert.equal(titleOnlyDoc.progressRatio, 0.8);
    assert.equal(listBookmarks(db).filter((b) => b.documentId === doc.id)[0].sentenceId, motorSentence.id);
    assert.equal(listBookmarks(db).filter((b) => b.documentId === doc.id)[0].documentTitle, 'Controller Manual Rev2');

    // 2) 在开头插入一段并修改第一章其他段落：两章目录可导航，且原收藏重映射到新句 ID（不会误指向 First comes calibration.）
    const editedResp = await app.request(`/api/documents/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: [
          'Preface warning added at the very beginning.',
          '',
          '## Chapter 1: Setup',
          '',
          'First comes calibration.',
          '',
          'Verify redundant brake circuit carefully.',
          '',
          '## Chapter 2: Operation',
          '',
          'The motor stops safely.',
        ].join('\n'),
        format: 'markdown',
      }),
    });
    assert.equal(editedResp.status, 200);
    const editedDoc = (await editedResp.json() as { document: ReturnType<typeof getDocumentById> }).document!;
    assert.equal(editedDoc.chapters.length, 2, '两章目录必须保留');
    assert.equal(editedDoc.chapters[0].startBlockIndex, 0);
    const ch2Blocks = editedDoc.blocks.slice(
      editedDoc.chapters[1].startBlockIndex,
      editedDoc.chapters[1].endBlockIndex + 1
    );
    assert.ok(ch2Blocks.some((b) => b.text === 'The motor stops safely.'), '第 2 章边界必须准确包含原句');

    const remappedBm = listBookmarks(db).find((b) => b.documentId === doc.id && b.id === savedBookmark.id)!;
    const allNewSentences = editedDoc.blocks.flatMap((b) => b.sentences);
    const resolvedSent = allNewSentences.find((s) => s.id === remappedBm.sentenceId);
    assert.equal(resolvedSent?.text, 'The motor stops safely.');
    assert.notEqual(resolvedSent?.text, 'First comes calibration.');

    // 3) 若编辑导致出现两句完全相同原句（无法唯一匹配），置空 sentenceId 并保留摘录
    const dupResp = await app.request(`/api/documents/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: [
          '## Chapter 1: Setup',
          '',
          'The motor stops safely.',
          '',
          '## Chapter 2: Operation',
          '',
          'The motor stops safely.',
        ].join('\n'),
        format: 'markdown',
      }),
    });
    assert.equal(dupResp.status, 200);
    const dupBm = listBookmarks(db).find((b) => b.documentId === doc.id && b.id === savedBookmark.id)!;
    assert.equal(dupBm.sentenceId, '');
    assert.equal(dupBm.sentenceText, 'The motor stops safely.');

    // 恢复唯一定位后，4) 再测试原句确已删除的场景：置空 sentenceId 并保留原句摘录
    updateDocument(db, doc.id, {
      blocks: parseTextOrMarkdownContent('## Chapter 1: Setup\n\n## Chapter 2: Operation\n\nThe motor stops safely.', 'markdown').blocks,
    });
    assert.ok(listBookmarks(db).filter((b) => b.documentId === doc.id)[0].sentenceId);

    const deletedSentResp = await app.request(`/api/documents/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: '## Chapter 1: Setup\n\nSetup ready.\n\n## Chapter 2: Operation\n\nEmergency shutdown engaged.',
        format: 'markdown',
      }),
    });
    assert.equal(deletedSentResp.status, 200);
    const delBm = listBookmarks(db).find((b) => b.documentId === doc.id && b.id === savedBookmark.id)!;
    assert.equal(delBm.sentenceId, '');
    assert.equal(delBm.sentenceText, 'The motor stops safely.');

    // 5) 核查前端收藏本与复习中心在无法定位时呈现提示并保留摘录
    for (const file of ['BookmarksView.tsx', 'FlashcardReview.tsx']) {
      const src = await fs.readFile(path.join(process.cwd(), 'src', 'client', 'components', file), 'utf8');
      assert.match(src, /无法定位原句/);
    }
  } finally {
    db.close();
  }
});

test('API CORS & POST /api/documents/import-html handle extension requests and anti-bot guard', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  // 1) Extension origin preflight allowed
  const preflightOk = await app.request('/api/documents/import-html', {
    method: 'OPTIONS',
    headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(
    preflightOk.headers.get('Access-Control-Allow-Origin'),
    'chrome-extension://abcdefghijklmnop'
  );

  // 2) Public untrusted origin receives no CORS allow header
  const preflightDenied = await app.request('/api/documents/import-html', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.com' },
  });
  assert.equal(preflightDenied.headers.get('Access-Control-Allow-Origin'), null);

  // 3) Valid Sphinx HTML page from browser extension imports cleanly
  const validResp = await app.request('/api/documents/import-html', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'chrome-extension://abcdefghijklmnop',
    },
    body: JSON.stringify({
      title: 'ROS 2 Ubuntu Debs',
      url: 'https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html',
      html: `
        <html>
          <head><title>Ubuntu (deb packages)</title></head>
          <body>
            <div role="main">
              <h1>Ubuntu (deb packages)<a class="headerlink" href="#top">¶</a></h1>
              <p>Debian packages for ROS 2 Jazzy Jalisco are available for Ubuntu Noble.</p>
              <pre>sudo apt install ros-jazzy-desktop</pre>
            </div>
          </body>
        </html>
      `,
    }),
  });
  assert.equal(validResp.status, 201);
  const validJson = (await validResp.json()) as {
    document: { title: string; sourceRef: string; blocks: Array<{ text: string }> };
  };
  assert.equal(validJson.document.title, 'ROS 2 Ubuntu Debs');
  assert.equal(
    validJson.document.sourceRef,
    'https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html'
  );
  assert.ok(
    validJson.document.blocks.some((b) =>
      b.text.includes('Debian packages for ROS 2 Jazzy Jalisco')
    )
  );
  assert.equal(
    validJson.document.blocks.some((b) => b.text.includes('¶')),
    false
  );

  // 4) Page still stuck on Anubis challenge is rejected cleanly
  const blockedResp = await app.request('/api/documents/import-html', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: 'https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html',
      html: '<html><head><script id="anubis_challenge">1</script></head><body><p>Making sure you are not a bot via Anubis Proof-of-Work.</p></body></html>',
    }),
  });
  assert.equal(blockedResp.status, 400);
  const blockedJson = (await blockedResp.json()) as { error: string };
  assert.ok(blockedJson.error.includes('人机验证'));

  // 5) Desktop bookmarkOnly URL import skips backend fetch
  const bmUrlResp = await app.request('/api/documents/import-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: 'https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html',
      title: 'ROS 2 Desktop Bookmark',
      bookmarkOnly: true,
    }),
  });
  assert.equal(bmUrlResp.status, 201);
  const bmUrlJson = (await bmUrlResp.json()) as {
    document: { title: string; sourceType: string; sourceRef: string; blocks: unknown[] };
  };
  assert.equal(bmUrlJson.document.title, 'ROS 2 Desktop Bookmark');
  assert.equal(bmUrlJson.document.sourceType, 'url');
  assert.equal(bmUrlJson.document.blocks.length, 0);

  db.close();
});

test('parseDocxBuffer extracts headings and paragraphs from a valid .docx archive', async () => {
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
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Academic Vocabulary</w:t></w:r></w:p>
        <w:p><w:r><w:t>Sustained practice strengthens reading comprehension.</w:t></w:r></w:p>
      </w:body>
    </w:document>`
  );

  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const parsed = await parseDocxBuffer(buf, 'fallback-docx');
  assert.ok(parsed.blocks.some((b) => b.text.includes('Academic Vocabulary')));
  assert.ok(
    parsed.blocks.some((b) => b.text.includes('Sustained practice strengthens reading comprehension.'))
  );
});

test('parseEpubBuffer extracts book title, chapters, and blocks cleanly', async () => {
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
        <dc:title>Mastering English Syntax</dc:title>
      </metadata>
      <manifest>
        <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
        <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
      </manifest>
      <spine toc="ncx">
        <itemref idref="ch1"/>
        <itemref idref="ch2"/>
      </spine>
    </package>`
  );
  zip.file(
    'OEBPS/toc.ncx',
    `<?xml version="1.0" encoding="utf-8"?>
    <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
      <navMap>
        <navPoint id="n1" playOrder="1"><navLabel><text>Chapter 1: Clauses</text></navLabel><content src="ch1.xhtml"/></navPoint>
        <navPoint id="n2" playOrder="2"><navLabel><text>Chapter 2: Tenses</text></navLabel><content src="ch2.xhtml"/></navPoint>
      </navMap>
    </ncx>`
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    `<html><body><h1>Subordinate Clauses</h1><p>Subordinate clauses connect complex ideas clearly.</p></body></html>`
  );
  zip.file(
    'OEBPS/ch2.xhtml',
    `<html><body><h1>Verb Tenses</h1><p>Past perfect passive indicates an earlier completed action.</p></body></html>`
  );

  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const parsed = await parseEpubBuffer(buf, 'fallback-epub');
  assert.equal(parsed.title, 'Mastering English Syntax');
  assert.equal(parsed.chapters.length, 2);
  assert.equal(parsed.chapters[0].title, 'Chapter 1: Clauses');
  assert.equal(parsed.chapters[1].title, 'Chapter 2: Tenses');
  assert.ok(parsed.blocks.some((b) => b.text.includes('Subordinate clauses connect complex ideas')));
  assert.ok(parsed.blocks.some((b) => b.text.includes('Past perfect passive indicates')));
});

/** 构造仅包含自动换行文字流与标准 Type1 字体的最小合法 PDF 测试字节流（兼容三端字体度量）。 */
function buildMinimalTextPdf(text: string): Buffer {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if (cur && cur.length + 1 + w.length > 52) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  if (cur) lines.push(cur);

  const ops = lines.map((line, idx) => {
    const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const pos = idx === 0 ? '50 740 Td' : '0 -22 Td';
    return `${pos} (${escaped}) Tj`;
  });
  const stream = `BT /F1 12 Tf ${ops.join(' ')} ET`;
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

test('parsePdfBuffer extracts text-layer PDF and runs macOS Vision OCR on scanned image PDF', async () => {
  const textPdf = buildMinimalTextPdf(
    'Coastal wetlands absorb storm surges effectively while reviving local ecosystems and protecting nearby cities from severe flooding.'
  );
  const textParsed = await parsePdfBuffer(textPdf, 'coastal', DEFAULT_SETTINGS);
  assert.ok(textParsed.blocks.some((b) => b.text.includes('Coastal wetlands absorb storm surges')));

  if (process.platform === 'darwin') {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rc-ocr-test-'));
    const swiftGen = path.join(tmpDir, 'gen.swift');
    const scannedPdf = path.join(tmpDir, 'scanned.pdf');
    await fs.writeFile(
      swiftGen,
      `import AppKit\nimport PDFKit\nlet size = NSSize(width: 900, height: 300)\nlet img = NSImage(size: size)\nimg.lockFocus()\nNSColor.white.setFill()\nNSRect(origin: .zero, size: size).fill()\nlet attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 32), .foregroundColor: NSColor.black]\n("Deep reading builds analytical intuition." as NSString).draw(at: NSPoint(x: 40, y: 140), withAttributes: attrs)\nimg.unlockFocus()\nlet doc = PDFDocument()\nif let page = PDFPage(image: img) { doc.insert(page, at: 0) }\ndoc.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))\n`
    );
    const execAsync = promisify(execFile);
    try {
      await execAsync('swift', [swiftGen, scannedPdf], { timeout: 30000 });
      const buf = await fs.readFile(scannedPdf);
      const ocrParsed = await parsePdfBuffer(buf, 'scanned-sample', {
        ...DEFAULT_SETTINGS,
        ocrMode: 'mac_vision',
      });
      assert.ok(ocrParsed.notice?.includes('Vision'));
      assert.ok(
        ocrParsed.blocks.some((b) =>
          b.text.toLowerCase().includes('analytical intuition')
        )
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

test('SQLite migration adds chapters_json safely and TTS endpoints handle voices & fallback', async () => {
  // 1) Migrate legacy documents table lacking chapters_json
  const tmpDbPath = path.join(os.tmpdir(), `rc-migrate-${Date.now()}.db`);
  const legacy = new DatabaseSync(tmpDbPath);
  legacy.exec(`
    CREATE TABLE documents (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, source_type TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '', blocks_json TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0, sentence_count INTEGER NOT NULL DEFAULT 0,
      progress_ratio REAL NOT NULL DEFAULT 0, last_sentence_id TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO documents VALUES ('legacy-1', 'Legacy Doc', 'text', '', '[]', 0, 0, 0, NULL, '2026-01-01', '2026-01-01');
  `);
  legacy.close();

  const migrated = createDatabase(tmpDbPath);
  const legacyDoc = getDocumentById(migrated, 'legacy-1');
  assert.equal(legacyDoc?.title, 'Legacy Doc');
  assert.deepEqual(legacyDoc?.chapters, []);

  // Save & read Phase 2 settings
  saveSettings(migrated, {
    analysisMode: 'scroll_stream',
    ocrMode: 'cloud_vlm',
    hybridTtsEngine: 'browser',
    edgeTtsVoice: 'en-GB-SoniaNeural',
  });
  const savedSettings = getSettings(migrated);
  assert.equal(savedSettings.analysisMode, 'scroll_stream');
  assert.equal(savedSettings.edgeTtsVoice, 'en-GB-SoniaNeural');

  // 2) TTS voices & unconfigured cloud fallback error
  const app = createApp(migrated);
  const voicesResp = await app.request('/api/tts/voices');
  assert.equal(voicesResp.status, 200);
  const voicesJson = (await voicesResp.json()) as {
    edgeVoices: Array<{ id: string }>;
    cloudVoices: Array<{ id: string }>;
  };
  assert.ok(voicesJson.edgeVoices.some((v) => v.id === 'en-GB-SoniaNeural'));
  assert.ok(voicesJson.cloudVoices.some((v) => v.id === 'alloy'));

  const noKeyResp = await app.request('/api/tts/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'Hello world.',
      engine: 'cloud_openai',
    }),
  });
  assert.equal(noKeyResp.status, 502);
  const noKeyJson = (await noKeyResp.json()) as { fallback: string };
  assert.equal(noKeyJson.fallback, 'browser');

  migrated.close();
  await fs.rm(tmpDbPath, { force: true }).catch(() => {});
});

test('splitIntoChunks and POST /api/translate/quick handle chunking, validation, and cache hits', async () => {
  const longText =
    'First academic sentence about deep reading habits. ' +
    'Second sentence describing how subordinate clauses delay main verbs. ' +
    'Third sentence explaining coastal wetland restoration strategies. ' +
    'Fourth sentence illustrating how iterative practice strengthens intuition across technical documents.';
  const chunks = splitIntoChunks(longText, 120);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 120));

  const db = createDatabase(':memory:');
  const app = createApp(db);

  // Empty text -> 400
  const emptyResp = await app.request('/api/translate/quick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '   ' }),
  });
  assert.equal(emptyResp.status, 400);

  // Seed cache row directly and verify cached hit without network call
  const sampleText = 'Deep reading builds analytical intuition.';
  const cryptoMod = await import('node:crypto');
  const cacheKey = `qt:${cryptoMod.createHash('sha256').update(sampleText).digest('hex')}`;
  db.prepare(
    `INSERT INTO analysis_cache (cache_key, document_id, scope, provider, model, result_json, created_at)
     VALUES (?, 'quick-translate', 'quick_translate', 'MyMemory', 'free', ?, ?)`
  ).run(cacheKey, JSON.stringify({ translation: '深度阅读能培养分析直觉。' }), new Date().toISOString());

  const cachedResp = await app.request('/api/translate/quick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: sampleText }),
  });
  assert.equal(cachedResp.status, 200);
  const cachedJson = (await cachedResp.json()) as {
    translation: string;
    engine: string;
    cached: boolean;
  };
  assert.equal(cachedJson.translation, '深度阅读能培养分析直觉。');
  assert.equal(cachedJson.engine, 'MyMemory');
  assert.equal(cachedJson.cached, true);

  db.close();
});

test('splitIntoChunks preserves every character of overlong contiguous tokens (419/420/421/500) and surrounding words', () => {
  // 1) 使用非相同字符序列验证长度边界与精确顺序还原，避免重复字符掩盖错位或截断
  const buildSequence = (len: number) =>
    Array.from({ length: len }, (_, i) => String.fromCharCode(65 + (i % 26))).join('');

  for (const len of [419, 420]) {
    const input = buildSequence(len);
    const out = splitIntoChunks(input);
    assert.equal(out.length, 1);
    assert.equal(out[0], input);
  }

  const seq421 = buildSequence(421);
  const chunks421 = splitIntoChunks(seq421);
  assert.equal(chunks421.length, 2);
  assert.equal(chunks421[0].length, 420);
  assert.equal(chunks421[1].length, 1);
  assert.ok(chunks421.every((c) => c.length <= 420));
  assert.equal(chunks421.join(''), seq421);

  const seq500 = buildSequence(500);
  const chunks500 = splitIntoChunks(seq500);
  assert.equal(chunks500.length, 2);
  assert.equal(chunks500[0].length, 420);
  assert.equal(chunks500[1].length, 80);
  assert.ok(chunks500.every((c) => c.length <= 420));
  assert.equal(chunks500.join(''), seq500);

  // 2) 前后均有普通英文单词的句子包含超长无空格标识符/URL，整句与长串尾部均完整保留
  const longIdentifier = `https://example.org/docs/${buildSequence(475)}`;
  const mixedSentence = `Before opening ${longIdentifier} verify the checksum carefully.`;
  const mixedChunks = splitIntoChunks(mixedSentence);
  assert.ok(mixedChunks.length >= 2);
  assert.ok(mixedChunks.every((c) => c.length <= 420));
  assert.equal(mixedChunks[0], 'Before opening');
  assert.ok(mixedChunks[mixedChunks.length - 1].endsWith('verify the checksum carefully.'));
  assert.equal(
    mixedChunks.join('').replace(/\s+/g, ''),
    mixedSentence.replace(/\s+/g, ''),
    '超长词及前后所有普通英文单词字符均不得被截断丢弃'
  );
});

test('SM-2 scheduler transitions, ease bounds, and interval progression work accurately', () => {
  const baseNow = new Date('2026-11-30T08:00:00.000Z');

  // 1st review: good -> 1 day, rep=1
  const s1 = computeSm2NextState(
    { srsInterval: 0, srsRepetitions: 0, srsEase: 2.5, srsLapses: 0 },
    'good',
    baseNow
  );
  assert.equal(s1.srsInterval, 1);
  assert.equal(s1.srsRepetitions, 1);
  assert.equal(s1.srsEase, 2.5);

  // 2nd review: good -> 6 days, rep=2
  const s2 = computeSm2NextState(s1, 'good', baseNow);
  assert.equal(s2.srsInterval, 6);
  assert.equal(s2.srsRepetitions, 2);

  // 3rd review: easy -> round(6 * 2.5 * 1.3) = 20 days, ease = 2.65
  const s3 = computeSm2NextState(s2, 'easy', baseNow);
  assert.equal(s3.srsInterval, 20);
  assert.equal(s3.srsEase, 2.65);

  // Lapse: again -> reset rep=0, interval=0, lapses+1, ease floor 1.3
  const sAgain = computeSm2NextState(
    { srsInterval: 20, srsRepetitions: 3, srsEase: 1.35, srsLapses: 1 },
    'again',
    baseNow
  );
  assert.equal(sAgain.srsInterval, 0);
  assert.equal(sAgain.srsRepetitions, 0);
  assert.equal(sAgain.srsLapses, 2);
  assert.equal(sAgain.srsEase, 1.3);

  // Easy cap at 3.0
  const sEasyCap = computeSm2NextState(
    { srsInterval: 10, srsRepetitions: 3, srsEase: 2.95, srsLapses: 0 },
    'easy',
    baseNow
  );
  assert.equal(sEasyCap.srsEase, 3.0);
});

test('Phase 3 bookmarks SRS migration, review queue/stats API, and Markdown/Anki export work end-to-end', async () => {
  // 1) Legacy bookmarks table without srs_* columns migrates cleanly
  const tmpDbPath = path.join(os.tmpdir(), `rc-bm-migrate-${Date.now()}.db`);
  const legacy = new DatabaseSync(tmpDbPath);
  legacy.exec(`
    CREATE TABLE bookmarks (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, key_text TEXT NOT NULL,
      lemma TEXT, phonetic TEXT, verb_info TEXT, title TEXT NOT NULL,
      content TEXT NOT NULL, sentence_text TEXT NOT NULL,
      document_id TEXT NOT NULL, document_title TEXT NOT NULL,
      sentence_id TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    INSERT INTO bookmarks VALUES (
      'old-bm-1', 'word', 'deliberate', 'deliberate', '/dɪˈlɪbərət/', NULL,
      'deliberate', 'a. 深思熟虑的', 'Deep reading is a deliberate discipline.',
      'sample-deep-reading', 'How Deep Reading Reshapes Analytical Thinking', 'b2-s1',
      '重点词', '2026-11-29T10:00:00.000Z'
    );
  `);
  legacy.close();

  const db = createDatabase(tmpDbPath);
  const app = createApp(db);

  // Also add a grammar bookmark
  await app.request('/api/bookmarks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'grammar',
      keyText: 'grammar:b2-s1:relative',
      title: '定语从句修饰',
      content: 'who 引导定语从句修饰 researchers。\n补充说明',
      sentenceText: 'Researchers who have investigated cognitive habits argue...',
      documentId: 'sample-deep-reading',
      documentTitle: 'How Deep Reading Reshapes Analytical Thinking',
      sentenceId: 'b2-s1',
    }),
  });

  // 2) Both bookmarks are due initially
  const dueBefore = await (await app.request('/api/review/due?mode=due')).json() as {
    items: Array<{ id: string }>;
  };
  assert.equal(dueBefore.items.length, 2);

  // 3) Submit 'good' for old-bm-1 -> leaves due queue, stats update
  const submitResp = await app.request('/api/review/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookmarkId: 'old-bm-1', rating: 'good' }),
  });
  assert.equal(submitResp.status, 200);
  const submitJson = (await submitResp.json()) as {
    bookmark: { srsInterval: number; srsRepetitions: number };
    stats: {
      totalBookmarks: number;
      dueTodayCount: number;
      reviewedTodayCount: number;
      streakDays: number;
      dailyHistory: Array<{ count: number }>;
    };
  };
  assert.equal(submitJson.bookmark.srsInterval, 1);
  assert.equal(submitJson.bookmark.srsRepetitions, 1);
  assert.equal(submitJson.stats.totalBookmarks, 2);
  assert.equal(submitJson.stats.dueTodayCount, 1);
  assert.equal(submitJson.stats.reviewedTodayCount, 1);
  assert.equal(submitJson.stats.streakDays, 1);
  assert.equal(submitJson.stats.dailyHistory.length, 14);
  assert.equal(submitJson.stats.dailyHistory[13].count, 1);

  // 4) Export Markdown & Anki TSV
  const mdResp = await app.request('/api/bookmarks/export?format=markdown');
  assert.equal(mdResp.status, 200);
  const mdText = await mdResp.text();
  assert.ok(mdText.includes('## 单词生词'));
  assert.ok(mdText.includes('### deliberate'));
  assert.ok(mdText.includes('## 语法与短语'));
  assert.ok(mdText.includes('### 定语从句修饰'));

  const ankiResp = await app.request('/api/bookmarks/export?format=anki');
  assert.equal(ankiResp.status, 200);
  const tsvText = await ankiResp.text();
  assert.ok(tsvText.startsWith('#separator:tab'));
  assert.ok(tsvText.includes('SyntaxDesk::Word'));
  assert.ok(tsvText.includes('SyntaxDesk::Grammar'));
  assert.ok(tsvText.includes('who 引导定语从句修饰 researchers。<br>补充说明'));

  db.close();
  await fs.rm(tmpDbPath, { force: true }).catch(() => {});
});

test('Anki TSV export escapes angle brackets and ampersands while preserving formatting tags and line breaks', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  try {
    addBookmark(db, {
      kind: 'grammar',
      keyText: 'tech-template',
      phonetic: null,
      verbInfo: 'std::vector<T> & Ptr<U>',
      title: 'std::vector<T> 与 <node>',
      content: '模板参数 vector<T> 表示泛型容器。\n关系约束：A & B < C。',
      sentenceText: 'Use std::vector<T> inside <node> when A & B holds.\nSecond line context.',
      documentId: 'doc-cpp',
      documentTitle: 'C++ & ROS2 <node> Guide',
      sentenceId: 'b1-s1',
      note: '注意 <node> 命名与 A & B 边界\n第二行笔记',
    });

    const ankiResp = await app.request('/api/bookmarks/export?format=anki');
    assert.equal(ankiResp.status, 200);
    const tsv = await ankiResp.text();

    const lines = tsv.split('\n');
    assert.equal(lines[0], '#separator:tab');
    assert.equal(lines[1], '#html:true');
    assert.equal(lines[2], '#tags column:3');
    assert.equal(lines.length, 4);

    const fields = lines[3].split('\t');
    assert.equal(fields.length, 3, '每条 Anki 记录必须严格包含 正面/背面/标签 3 个制表符字段');
    const [frontHtml, backHtml, tags] = fields;
    assert.equal(tags, 'SyntaxDesk SyntaxDesk::Grammar');

    // 验证应用本身生成的外层 HTML 格式标签仍然保留
    assert.match(frontHtml, /^<b>.*<\/b> <br><br><small>.*<\/small>$/);
    assert.match(backHtml, /<br>/);

    // 按 Anki HTML 模式解析正反面，确认所有尖括号、类型参数、& 符号与换行真实保留
    const frontDoc = parseHTML(`<!DOCTYPE html><html><body><div>${frontHtml}</div></body></html>`).document;
    const backDoc = parseHTML(`<!DOCTYPE html><html><body><div>${backHtml}</div></body></html>`).document;
    const frontBold = frontDoc.querySelector('b')?.textContent ?? '';
    const frontSmall = frontDoc.querySelector('small')?.textContent ?? '';
    const frontBrCount = frontDoc.querySelectorAll('br').length;
    const backVisible = backDoc.body.textContent ?? '';
    const backBrCount = backDoc.querySelectorAll('br').length;

    assert.equal(frontBold, 'std::vector<T> 与 <node>');
    assert.equal(frontSmall, 'Use std::vector<T> inside <node> when A & B holds.Second line context.');
    assert.equal(frontBrCount, 3, '正面应包含 2 个分隔 <br> 与例句内部的 1 个换行 <br>');
    assert.ok(frontDoc.querySelector('small')?.innerHTML.includes('holds.<br>Second line context.'));

    assert.ok(backVisible.includes('[std::vector<T> & Ptr<U>]'));
    assert.ok(backVisible.includes('模板参数 vector<T> 表示泛型容器。'));
    assert.ok(backVisible.includes('关系约束：A & B < C。'));
    assert.ok(backVisible.includes('注意 <node> 命名与 A & B 边界'));
    assert.ok(backVisible.includes('第二行笔记'));
    assert.ok(backVisible.includes('来源：《C++ & ROS2 <node> Guide》'));
    assert.equal(backBrCount, 5, '背面 4 行字段 + 内容与笔记各 1 个内换行应共有 5 个 <br>');
  } finally {
    db.close();
  }
});

test('Notes CRUD, document/web association migration, filtering, and Markdown export APIs', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `syntaxdesk-notes-test-${Date.now()}.db`);
  const db = createDatabase(tmpDbPath);
  const app = createApp(db);

  // 1) Create standalone note
  const createStandalone = await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'ROS 2 DDS 架构笔记',
      content: '### 核心概念\n\nQoS policies control reliability.',
      tags: ['ROS2', 'dds', 'ROS2'],
    }),
  });
  assert.equal(createStandalone.status, 201);
  const standaloneJson = (await createStandalone.json()) as {
    note: { id: string; title: string; documentId: string | null; tags: string[] };
  };
  assert.equal(standaloneJson.note.documentId, null);
  assert.deepEqual(standaloneJson.note.tags, ['ROS2', 'dds']);

  // 2) Create web-session note, then reuseExisting prevents duplicate
  const webUrl = 'https://docs.ros.org/en/jazzy/Concepts.html';
  const createWeb = await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'ROS Concepts',
      content: '> Middleware overview\n',
      documentId: `web:${webUrl}`,
      documentTitle: 'ROS Concepts',
      sourceUrl: webUrl,
      reuseExisting: true,
    }),
  });
  assert.equal(createWeb.status, 201);
  const webJson = (await createWeb.json()) as { note: { id: string; documentId: string } };

  const reuseResp = await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: '> Middleware overview\n\n补充说明：DDS discovery.',
      documentId: `web:${webUrl}`,
      documentTitle: 'ROS Concepts',
      sourceUrl: webUrl,
      reuseExisting: true,
    }),
  });
  assert.equal(reuseResp.status, 200);
  const reuseJson = (await reuseResp.json()) as { note: { id: string; content: string } };
  assert.equal(reuseJson.note.id, webJson.note.id);
  assert.ok(reuseJson.note.content.includes('补充说明'));

  // 3) Query for-document with saved documentId + matching sourceUrl migrates web:<url> note automatically
  const forDocResp = await app.request(
    `/api/notes/for-document?documentId=${encodeURIComponent('doc-ros-1')}&sourceUrl=${encodeURIComponent(webUrl)}`
  );
  assert.equal(forDocResp.status, 200);
  const forDocJson = (await forDocResp.json()) as {
    note: { id: string; documentId: string } | null;
  };
  assert.ok(forDocJson.note);
  assert.equal(forDocJson.note.id, webJson.note.id);
  assert.equal(forDocJson.note.documentId, 'doc-ros-1');

  // 4) List filtering by scope / q / tag
  const standaloneList = await (await app.request('/api/notes?scope=standalone')).json() as {
    notes: Array<{ id: string }>;
  };
  assert.equal(standaloneList.notes.length, 1);
  assert.equal(standaloneList.notes[0].id, standaloneJson.note.id);

  const docList = await (await app.request('/api/notes?scope=doc&q=discovery')).json() as {
    notes: Array<{ id: string }>;
  };
  assert.equal(docList.notes.length, 1);
  assert.equal(docList.notes[0].id, webJson.note.id);

  const tagList = await (await app.request('/api/notes?tag=dds')).json() as {
    notes: Array<{ id: string }>;
  };
  assert.equal(tagList.notes.length, 1);
  assert.equal(tagList.notes[0].id, standaloneJson.note.id);

  // 5) Update note
  const putResp = await app.request(`/api/notes/${standaloneJson.note.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'ROS 2 DDS 与 QoS 笔记',
      tags: ['ROS2', 'QoS'],
    }),
  });
  assert.equal(putResp.status, 200);
  const putJson = (await putResp.json()) as { note: { title: string; tags: string[] } };
  assert.equal(putJson.note.title, 'ROS 2 DDS 与 QoS 笔记');
  assert.deepEqual(putJson.note.tags, ['ROS2', 'QoS']);

  // 6) Export single & all notes as Markdown
  const singleExport = await app.request(`/api/notes/export?id=${webJson.note.id}`);
  assert.equal(singleExport.status, 200);
  assert.ok(singleExport.headers.get('content-disposition')?.includes('attachment;'));
  const singleMd = await singleExport.text();
  assert.ok(singleMd.includes('title: "ROS Concepts"'));
  assert.ok(singleMd.includes(`source: ${JSON.stringify(webUrl)}`));
  assert.ok(singleMd.includes('> Middleware overview'));

  const allExport = await app.request('/api/notes/export');
  assert.equal(allExport.status, 200);
  const allMd = await allExport.text();
  assert.ok(allMd.includes('# SyntaxDesk 笔记库导出'));
  assert.ok(allMd.includes('## ROS 2 DDS 与 QoS 笔记'));
  assert.ok(allMd.includes('## ROS Concepts'));

  // 7) Delete note
  const delResp = await app.request(`/api/notes/${standaloneJson.note.id}`, {
    method: 'DELETE',
  });
  assert.equal(delResp.status, 200);
  const afterDel = await (await app.request('/api/notes')).json() as {
    notes: Array<{ id: string }>;
  };
  assert.equal(afterDel.notes.length, 1);

  db.close();
  await fs.rm(tmpDbPath, { force: true }).catch(() => {});
});

test('findDocumentNote enforces exact hostname match when migrating legacy web notes across prefix-similar domains', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  try {
    // 1) 单边负例：仅存在 docs.example.org.cn 的旧格式网页笔记，查 docs.example.org 站点不得命中也不得改写归属
    const cnOnlyNote = createNote(db, {
      title: 'CN Docs Guide',
      content: 'CN domain only content',
      documentId: 'web:https://docs.example.org.cn/guide',
      sourceUrl: 'https://docs.example.org.cn/guide',
    });

    const falseHitWithUrl = await (
      await app.request(
        `/api/notes/for-document?documentId=${encodeURIComponent('web-site:docs.example.org')}&sourceUrl=${encodeURIComponent('https://docs.example.org/intro')}`
      )
    ).json() as { note: NoteItem | null };
    assert.equal(falseHitWithUrl.note, null);

    const falseHitNoUrl = findDocumentNote(db, 'web-site:docs.example.org');
    assert.equal(falseHitNoUrl, null);
    assert.equal(getNoteById(db, cnOnlyNote.id)?.documentId, 'web:https://docs.example.org.cn/guide');

    // 2) 双域名并存验收：各自查询任一站点，只按精确主机名迁移同站不同页面，另一域名保持原归属与内容不变
    const orgNote = createNote(db, {
      title: 'ORG Docs Page1',
      content: 'ORG domain content',
      documentId: 'web:https://docs.example.org/page1',
      sourceUrl: 'https://docs.example.org/page1',
    });

    const orgSiteHit = await (
      await app.request(
        `/api/notes/for-document?documentId=${encodeURIComponent('web-site:docs.example.org')}&sourceUrl=${encodeURIComponent('https://docs.example.org/page2')}`
      )
    ).json() as { note: NoteItem | null };
    assert.equal(orgSiteHit.note?.id, orgNote.id);
    assert.equal(orgSiteHit.note?.documentId, 'web-site:docs.example.org');
    assert.equal(orgSiteHit.note?.content, 'ORG domain content');

    // 确认 docs.example.org.cn 未受影响
    const cnBefore = getNoteById(db, cnOnlyNote.id)!;
    assert.equal(cnBefore.documentId, 'web:https://docs.example.org.cn/guide');
    assert.equal(cnBefore.content, 'CN domain only content');

    // 再查 docs.example.org.cn，其自身不同子页旧笔记按既有设计迁移为 web-site:docs.example.org.cn
    const cnSiteHit = await (
      await app.request(
        `/api/notes/for-document?documentId=${encodeURIComponent('web-site:docs.example.org.cn')}&sourceUrl=${encodeURIComponent('https://docs.example.org.cn/page2')}`
      )
    ).json() as { note: NoteItem | null };
    assert.equal(cnSiteHit.note?.id, cnOnlyNote.id);
    assert.equal(cnSiteHit.note?.documentId, 'web-site:docs.example.org.cn');
    assert.equal(cnSiteHit.note?.content, 'CN domain only content');

    // 再次确认 docs.example.org 内容和归属不变
    assert.equal(getNoteById(db, orgNote.id)?.documentId, 'web-site:docs.example.org');
    assert.equal(getNoteById(db, orgNote.id)?.content, 'ORG domain content');
  } finally {
    db.close();
  }
});

test('Keyboard shortcut helpers, validation, formatting, and Settings API persistence', async () => {
  assert.equal(normalizeShortcut('cmd+shift+j'), 'Meta+Shift+J');
  assert.equal(normalizeShortcut('mod+j'), 'Mod+J');
  assert.equal(normalizeShortcut('j'), '');
  assert.equal(normalizeShortcut('f2'), 'F2');

  assert.equal(formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_NOTES, true), '⌘J');
  assert.equal(formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_NOTES, false), 'Ctrl+J');
  assert.equal(formatShortcutDisplay('Alt+Shift+N', true), '⌥⇧N');
  assert.equal(formatShortcutDisplay('Mod+Shift+K', false), 'Ctrl+Shift+K');

  // Reject bare letter without modifier, accept Option+N even when dead key on macOS
  const bare = eventToShortcut(
    { key: 'j', code: 'KeyJ', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
    true
  );
  assert.equal(bare.shortcut, null);
  assert.ok(bare.reason);

  const macOpt = eventToShortcut(
    { key: 'Dead', code: 'KeyN', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false },
    true
  );
  assert.equal(macOpt.shortcut, 'Alt+N');

  const f2 = eventToShortcut(
    { key: 'F2', code: 'F2', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
    true
  );
  assert.equal(f2.shortcut, 'F2');

  assert.equal(
    matchesShortcut(
      { key: 'j', code: 'KeyJ', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      'Mod+J',
      true
    ),
    true
  );
  assert.equal(
    matchesShortcut(
      { key: 'j', code: 'KeyJ', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false },
      'Mod+J',
      true
    ),
    false
  );
  assert.equal(
    matchesShortcut(
      { key: 'j', code: 'KeyJ', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      '',
      true
    ),
    false
  );

  // Settings persistence round-trip
  const tmpDbPath = path.join(os.tmpdir(), `syntaxdesk-shortcuts-test-${Date.now()}.db`);
  const db = createDatabase(tmpDbPath);
  const app = createApp(db);

  const initial = await (await app.request('/api/settings')).json() as {
    settings: { shortcutToggleNotes: string };
  };
  assert.equal(initial.settings.shortcutToggleNotes, 'Mod+J');

  const putCustom = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shortcutToggleNotes: 'Alt+N' }),
  });
  assert.equal(putCustom.status, 200);
  const customJson = (await putCustom.json()) as { settings: { shortcutToggleNotes: string } };
  assert.equal(customJson.settings.shortcutToggleNotes, 'Alt+N');

  const putDisabled = await app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shortcutToggleNotes: '' }),
  });
  assert.equal(putDisabled.status, 200);
  const disabledJson = (await putDisabled.json()) as { settings: { shortcutToggleNotes: string } };
  assert.equal(disabledJson.settings.shortcutToggleNotes, '');

  db.close();
  await fs.rm(tmpDbPath, { force: true }).catch(() => {});
});

test('Security hardening: SSRF blocking, payload size caps, and removed redundant note route', async () => {
  assert.equal(isPrivateOrLocalHost('localhost'), true);
  assert.equal(isPrivateOrLocalHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLocalHost('169.254.169.254'), true);
  assert.equal(isPrivateOrLocalHost('192.168.1.10'), true);
  assert.equal(isPrivateOrLocalHost('10.0.0.5'), true);
  assert.equal(isPrivateOrLocalHost('172.16.0.1'), true);
  assert.equal(isPrivateOrLocalHost('[::1]'), true);
  assert.equal(isPrivateOrLocalHost('[::ffff:127.0.0.1]'), true);
  assert.equal(isPrivateOrLocalHost('docs.ros.org'), false);

  assert.throws(() => assertSafePublicUrl('http://127.0.0.1:3001/api/settings'), /安全限制/);
  assert.throws(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data/'), /安全限制/);
  assert.throws(() => assertSafePublicUrl('file:///etc/passwd'), /http/);
  assert.equal(assertSafePublicUrl('https://docs.ros.org/en/jazzy/').hostname, 'docs.ros.org');

  const tmpDbPath = path.join(os.tmpdir(), `syntaxdesk-sec-test-${Date.now()}.db`);
  const db = createDatabase(tmpDbPath);
  const app = createApp(db);

  // SSRF URL import must be rejected before fetching
  const ssrfResp = await app.request('/api/documents/import-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:3001/api/settings' }),
  });
  assert.equal(ssrfResp.status, 400);
  const ssrfJson = (await ssrfResp.json()) as { error: string };
  assert.ok(ssrfJson.error.includes('安全限制'));

  // Removed GET /api/notes/:id route returns 404
  const createdNoteResp = await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '测试安全', content: 'hello' }),
  });
  assert.equal(createdNoteResp.status, 201);
  const createdNoteJson = (await createdNoteResp.json()) as { note: { id: string } };
  const removedGetResp = await app.request(`/api/notes/${createdNoteJson.note.id}`);
  assert.equal(removedGetResp.status, 404);

  // Oversized note & text payloads rejected cleanly
  const oversizedNote = await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '超大笔记', content: 'a'.repeat(1024 * 1024 + 32) }),
  });
  assert.equal(oversizedNote.status, 400);

  const oversizedText = await app.request('/api/documents/import-text', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '超大文本', content: 'a'.repeat(2 * 1024 * 1024 + 32) }),
  });
  assert.equal(oversizedText.status, 400);

  db.close();
  await fs.rm(tmpDbPath, { force: true }).catch(() => {});
});

test('Cross-platform data dir, legacy DB migration, static asset serving, and non-macOS OCR fallback', async () => {
  const prevSyntaxDir = process.env.SYNTAXDESK_DATA_DIR;
  const prevDocDir = process.env.DOCSYNTAX_DATA_DIR;
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'syntaxdesk-xplat-'));

  try {
    // 1) Data dir env priority
    process.env.DOCSYNTAX_DATA_DIR = path.join(tmpRoot, 'legacy-env');
    delete process.env.SYNTAXDESK_DATA_DIR;
    assert.equal(getDataDir(), path.resolve(path.join(tmpRoot, 'legacy-env')));

    process.env.SYNTAXDESK_DATA_DIR = path.join(tmpRoot, 'new-env');
    assert.equal(getDataDir(), path.resolve(path.join(tmpRoot, 'new-env')));
    assert.equal(
      getDefaultDbPath(),
      path.join(path.resolve(path.join(tmpRoot, 'new-env')), 'syntaxdesk.db')
    );

    delete process.env.SYNTAXDESK_DATA_DIR;
    delete process.env.DOCSYNTAX_DATA_DIR;
    assert.equal(getDataDir(), path.resolve(process.cwd(), 'data'));

    // 2) Legacy DB lossless migration (docsyntax.db + wal -> syntaxdesk.db)
    const migDir = path.join(tmpRoot, 'mig');
    await fs.mkdir(migDir, { recursive: true });
    const oldDb = path.join(migDir, 'docsyntax.db');
    const oldWal = `${oldDb}-wal`;
    await fs.writeFile(oldDb, 'dummy-db');
    await fs.writeFile(oldWal, 'dummy-wal');
    const newDb = path.join(migDir, 'syntaxdesk.db');
    migrateLegacyDatabaseIfNeeded(newDb, migDir);
    assert.equal(await fs.readFile(newDb, 'utf8'), 'dummy-db');
    assert.equal(await fs.readFile(`${newDb}-wal`, 'utf8'), 'dummy-wal');
    await assert.rejects(() => fs.access(oldDb));

    // 3) Static path traversal guards + createApp static serving
    const staticDir = path.join(tmpRoot, 'static');
    await fs.mkdir(path.join(staticDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>SyntaxDesk</title>');
    await fs.writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("ok");');

    assert.equal(resolveStaticAssetPath(staticDir, '/'), path.join(staticDir, 'index.html'));
    assert.equal(
      resolveStaticAssetPath(staticDir, '/assets/app.js'),
      path.join(staticDir, 'assets', 'app.js')
    );
    assert.equal(resolveStaticAssetPath(staticDir, '/../etc/passwd'), null);
    assert.equal(resolveStaticAssetPath(staticDir, '/%2e%2e/secret'), null);
    assert.equal(resolveStaticAssetPath(staticDir, '/bad\0path'), null);

    const memDb = createDatabase(':memory:');
    const app = createApp(memDb, { staticDir });

    const rootRes = await app.request('/');
    assert.equal(rootRes.status, 200);
    assert.ok((await rootRes.text()).includes('SyntaxDesk'));

    const jsRes = await app.request('/assets/app.js');
    assert.equal(jsRes.status, 200);
    assert.ok(jsRes.headers.get('content-type')?.includes('javascript'));

    const missingAssetRes = await app.request('/assets/missing.js');
    assert.equal(missingAssetRes.status, 404);

    const settingsRes = await app.request('/api/settings');
    assert.equal(settingsRes.status, 200);
    const settingsJson = (await settingsRes.json()) as { platform?: string };
    assert.equal(settingsJson.platform, process.platform);

    const apiMissingRes = await app.request('/api/not-found');
    assert.equal(apiMissingRes.status, 404);
    memDb.close();

    // 4) Non-macOS Poppler cloud OCR rendering & ENOENT error guidance
    const fakePdf = path.join(tmpRoot, 'sample.pdf');
    await fs.writeFile(fakePdf, '%PDF-1.4');
    const missingRunner = (async () => {
      const err = new Error('spawn pdftoppm ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }) as never;

    await assert.rejects(
      () =>
        renderPdfPagesForCloudOcr(
          fakePdf,
          path.join(tmpRoot, 'ocr-missing'),
          3,
          15,
          'win32',
          missingRunner
        ),
      /Poppler/
    );

    const pagesDir = path.join(tmpRoot, 'ocr-ok');
    const okRunner = (async (_cmd: string, args: string[]) => {
      const outPrefix = args[args.length - 1];
      await fs.writeFile(`${outPrefix}-10.png`, 'p10');
      await fs.writeFile(`${outPrefix}-2.png`, 'p2');
      await fs.writeFile(`${outPrefix}-1.png`, 'p1');
      return { stdout: '', stderr: '' };
    }) as never;

    const rendered = await renderPdfPagesForCloudOcr(
      fakePdf,
      pagesDir,
      12,
      15,
      'linux',
      okRunner
    );
    assert.equal(rendered.processedPages, 3);
    assert.deepEqual(
      rendered.imagePaths.map((p) => path.basename(p)),
      ['page-1.png', 'page-2.png', 'page-10.png']
    );
  } finally {
    if (prevSyntaxDir === undefined) delete process.env.SYNTAXDESK_DATA_DIR;
    else process.env.SYNTAXDESK_DATA_DIR = prevSyntaxDir;
    if (prevDocDir === undefined) delete process.env.DOCSYNTAX_DATA_DIR;
    else process.env.DOCSYNTAX_DATA_DIR = prevDocDir;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('Academic vocab matching handles derived roots (Synergizing/interpretability), hyphenated compounds, and unknown academic fallback', async () => {
  const { seedCoreWordsIfEmpty } = await import('../src/server/services/dictImport.js');
  const { extractLocalVocab } = await import('../src/server/services/vocab.js');
  const db = createDatabase(':memory:');
  seedCoreWordsIfEmpty(db);

  // 刻意删除 synergize 以验证仅存在同源词 synergy 时也能识别 Synergizing
  db.prepare('DELETE FROM dictionary WHERE word IN (?, ?)').run('synergize', 'synergizing');
  db.prepare(
    `INSERT OR REPLACE INTO dictionary (word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange)
     VALUES (?, ?, '', ?, ?, 3, 1, 'cet4 ielts', 3000, 3000, '')`
  ).run('specific', 'spəˈsɪfɪk', 'adj. 明确的；具体的', 'a:100');

  const items = extractLocalVocab(
    db,
    [
      {
        id: 's1',
        blockId: 'b1',
        text: 'Synergizing task-specific reasoning improves interpretability for HotpotQA, Shunyu Yao, LLMs, and agenticizing workflows.',
      },
    ],
    'hide_basic'
  );

  const byLower = new Map(items.map((w) => [w.word.toLowerCase(), w]));

  const syn = byLower.get('synergizing');
  assert.ok(syn, 'Synergizing should be matched via derived root synergy');
  assert.ok(syn.translation.includes('协同'));
  assert.ok(syn.translation.includes('synergy'));
  assert.equal(syn.isVerb, true);

  const interp = byLower.get('interpretability');
  assert.ok(interp, 'interpretability should be matched via derived root interpret');
  assert.ok(interp.translation.includes('解释'));

  assert.ok(byLower.has('specific'), 'task-specific should split hyphenated words and match specific');

  const agenticizing = byLower.get('agenticizing');
  assert.ok(agenticizing, 'unlisted academic term agenticizing should be preserved as fallback item');
  assert.equal(agenticizing.difficultyLabel, '未收录');

  const hotpot = byLower.get('hotpotqa');
  assert.ok(hotpot, 'camelCase technical term HotpotQA should be preserved as technical term');
  assert.equal(hotpot.difficultyLabel, '专业术语');

  const llms = byLower.get('llms');
  assert.ok(llms, 'academic acronym LLMs should hit term glossary instead of being dropped');
  assert.equal(llms.source, 'glossary');
  assert.equal(llms.fullName, 'Large Language Model');
  assert.ok(llms.contextMeaning?.includes('大型语言模型'));

  assert.equal(byLower.has('shunyu'), false, 'person name Shunyu should still be filtered');

  db.close();
});

test('Term glossary overrides misleading generic dict meaning (LLMs != 法学硕士), supports multi-word terms & user override protection', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  // 1) 在通用词典里故意写入误导性的“法学硕士”，验证即使处于最严 hide_cet6 过滤，LLMs 仍优先命中专业术语库
  db.prepare(
    `INSERT OR REPLACE INTO dictionary (word, phonetic, definition, translation, pos, collins, oxford, tag, bnc, frq, exchange)
     VALUES (?, '', '', ?, 'n:100', 1, 0, 'zk', 500, 500, '')`
  ).run('llm', 'n. 法学硕士（Master of Laws）');

  const items = extractLocalVocab(
    db,
    [
      {
        id: 's-llm',
        blockId: 'b-llm',
        text: 'Recent LLMs benefit from careful ablation study and inductive bias.',
      },
    ],
    'hide_cet6'
  );
  const byLower = new Map(items.map((w) => [w.word.toLowerCase(), w]));

  const llms = byLower.get('llms');
  assert.ok(llms, 'LLMs should remain visible even under hide_cet6');
  assert.equal(llms.source, 'glossary');
  assert.ok(llms.contextMeaning?.includes('大型语言模型'));
  assert.ok(llms.translation.includes('法学硕士'), 'generic dictionary meaning stays only as secondary reference');

  assert.ok(byLower.has('ablation study'), 'multi-word glossary term ablation study should be detected');
  assert.ok(byLower.has('inductive bias'), 'multi-word glossary term inductive bias should be detected');

  // 验证前端提示提取和状态融合辅助函数
  const hints = extractGlossaryHintsForText(items, 'Recent LLMs benefit from careful ablation study.');
  assert.ok(hints.some((h) => h.term.toLowerCase() === 'llms' && h.meaning.includes('大型语言模型')));

  // 2) 通过 PUT /api/glossary 手动录入用户术语，并在本地分析中离线生效
  const putResp = await app.request('/api/glossary', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      displayTerm: 'KV Cache',
      fullName: 'Key-Value Cache',
      pos: '术语',
      meaning: '大模型自回归推理中的键值注意力缓存机制',
      domain: 'AI 推理',
    }),
  });
  assert.equal(putResp.status, 200);
  const putJson = (await putResp.json()) as {
    term: { termKey: string; source: string; meaning: string; fullName: string; domain: string; lemma: string; displayTerm: string; pos: string; updatedAt: string };
  };
  assert.equal(putJson.term.source, 'user');

  // 测试 AI 自动沉淀不得覆盖用户的 source='user' 纠偏记录
  const preserved = upsertTermGlossary(
    db,
    {
      displayTerm: 'KV Cache',
      meaning: 'AI 猜测的覆盖值',
      source: 'ai',
    },
    { preserveUserOverride: true }
  );
  assert.equal(preserved.meaning, '大模型自回归推理中的键值注意力缓存机制');
  assert.equal(preserved.source, 'user');

  // 离线接口命中新录入多词术语
  const localResp = await app.request('/api/analyze/local-vocab', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sentences: [{ id: 's-kv', blockId: 'b-kv', text: 'Reusing KV Cache accelerates decoding speed.' }],
      filterLevel: 'hide_cet6',
    }),
  });
  assert.equal(localResp.status, 200);
  const localJson = (await localResp.json()) as { words: Array<{ word: string; contextMeaning?: string; source: string }> };
  const kvHit = localJson.words.find((w) => w.word.toLowerCase() === 'kv cache');
  assert.ok(kvHit, 'newly saved multi-word term KV Cache should match offline');
  assert.equal(kvHit.source, 'glossary');

  const updatedClientWords = applyGlossaryTermToWords(items, llms, {
    ...putJson.term,
    termKey: 'llm',
    lemma: 'llm',
    source: 'user',
  });
  assert.equal(updatedClientWords.find((w) => w.word === 'LLMs')?.contextMeaning, '大模型自回归推理中的键值注意力缓存机制');

  // 3) 删除术语
  const delResp = await app.request(`/api/glossary/${encodeURIComponent(putJson.term.termKey)}`, {
    method: 'DELETE',
  });
  assert.equal(delResp.status, 200);
  assert.deepEqual(await delResp.json(), { ok: true });

  db.close();
});

test('workbench shortcuts default normalization, matching, and settings persistence', () => {
  assert.equal(normalizeShortcut(DEFAULT_SHORTCUT_TOGGLE_SIDEBARS), 'Mod+\\');
  assert.equal(normalizeShortcut(DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR), 'Mod+[');
  assert.equal(normalizeShortcut(DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR), 'Mod+]');

  assert.equal(
    matchesShortcut(
      { key: '\\', code: 'Backslash', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
      DEFAULT_SHORTCUT_TOGGLE_SIDEBARS,
      true
    ),
    true
  );
  assert.equal(
    matchesShortcut(
      { key: '[', code: 'BracketLeft', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
      DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR,
      false
    ),
    true
  );
  assert.equal(formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_SIDEBARS, true), '⌘\\');
  assert.equal(formatShortcutDisplay(DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR, false), 'Ctrl+]');

  const db = createDatabase(':memory:');
  const initial = getSettings(db);
  assert.equal(initial.shortcutToggleSidebars, DEFAULT_SHORTCUT_TOGGLE_SIDEBARS);
  assert.equal(initial.shortcutToggleLeftSidebar, DEFAULT_SHORTCUT_TOGGLE_LEFT_SIDEBAR);
  assert.equal(initial.shortcutToggleRightSidebar, DEFAULT_SHORTCUT_TOGGLE_RIGHT_SIDEBAR);

  const saved = saveSettings(db, { shortcutToggleSidebars: 'Mod+Shift+B' });
  assert.equal(saved.shortcutToggleSidebars, 'Mod+Shift+B');
  db.close();
});

test('workbench layout ordering, notes docking, 45% resize cap, and narrow viewport protection', () => {
  const base = normalizeLayoutState(null);
  assert.deepEqual(base.rowOrder, ['vocab', 'reader', 'grammar']);
  assert.equal(base.notesDock, 'bottom');

  // 切换笔记停靠位并自由排布顺序
  const dockedRight = setNotesDockMode(base, 'right');
  assert.equal(dockedRight.notesDock, 'right');
  assert.deepEqual(dockedRight.rowOrder, ['vocab', 'reader', 'notes', 'grammar']);

  const reordered = movePaneInOrder(dockedRight.rowOrder, 'vocab', 'grammar');
  assert.deepEqual(reordered, ['reader', 'notes', 'grammar', 'vocab']);
  const groups = getSidePaneGroups(reordered);
  assert.deepEqual(groups.leftPanes, []);
  assert.deepEqual(groups.rightPanes, ['notes', 'grammar', 'vocab']);

  // 大尺寸屏幕（2560px）允许单侧拉至最高 45%（1152px），相邻同侧辅栏互调此消彼长
  const wideWidths = computePanePixelWidths({
    containerWidth: 2560,
    rowOrder: ['vocab', 'reader', 'grammar', 'notes'],
    ratios: { vocab: 0.45, grammar: 0.20, notes: 0.20 },
    leftCollapsed: false,
    rightCollapsed: false,
    notesOpen: true,
    notesDock: 'right',
  });
  assert.equal(wideWidths.widths.vocab, Math.floor(2560 * 0.45));

  const nextRatios = resizeAdjacentPanes({
    leftId: 'grammar',
    rightId: 'notes',
    deltaX: 100,
    containerWidth: 2560,
    ratios: { vocab: 0.22, grammar: 0.20, notes: 0.20 },
    startWidths: { vocab: 563, grammar: 512, notes: 512 },
    visiblePanes: ['vocab', 'reader', 'grammar', 'notes'],
  });
  assert.ok(nextRatios.grammar > 0.20 && nextRatios.notes < 0.20);
  assert.equal(nextRatios.vocab, 0.22);

  // 极窄 1024px 窗口四栏全开时保底阅读区 >= 320px 且自动收起多余外侧辅栏
  const narrowResult = computePanePixelWidths({
    containerWidth: 1024,
    rowOrder: ['vocab', 'reader', 'grammar', 'notes'],
    ratios: { vocab: 0.35, grammar: 0.35, notes: 0.35 },
    leftCollapsed: false,
    rightCollapsed: false,
    notesOpen: true,
    notesDock: 'right',
  });
  const totalSideWidth =
    narrowResult.widths.vocab + narrowResult.widths.grammar + narrowResult.widths.notes;
  assert.ok(1024 - totalSideWidth >= 320, 'narrow viewport must preserve >=320px reader width');
  assert.ok(WORKBENCH_PRESETS.length >= 4);
});

test('markdown split sync line mapping, web marker annotation, and XSS sanitization', () => {
  const parsed = parseHTML('<!doctype html><html><body></body></html>');
  /** 将 HTML 片段包装为完整文档，以适配 linkedom 在 Node 测试环境中的 DOMParser。 */
  class TestDOMParser {
    /** 解析测试 HTML 字符串并返回文档实例。 */
    parseFromString(str: string) {
      return parseHTML(`<!doctype html><html><body>${str}</body></html>`).document;
    }
  }
  const g = globalThis as Record<string, unknown>;
  const prevWin = g.window;
  const prevDomParser = g.DOMParser;
  g.window = parsed.window;
  g.DOMParser = TestDOMParser;

  try {
    const md = [
      '# 标题一',
      '',
      '第一段笔记 <script>alert(1)</script> [恶意](javascript:alert(2))',
      '',
      '- 列表项 A',
      '- 列表项 B',
      '',
      '> 📍 [React Learn](https://react.dev/learn)',
    ].join('\n');

    const html = renderSafeMarkdownWithLines(md);
    assert.ok(html.includes('data-line-start="1"'), 'heading line number missing');
    assert.ok(html.includes('data-line-start="3"'), 'paragraph line number missing');
    assert.ok(html.includes('data-line-start="5"'), 'first list item line missing');
    assert.ok(html.includes('data-line-start="6"'), 'second list item line missing');
    assert.ok(html.includes('note-page-marker'), 'page marker blockquote class missing');
    assert.ok(html.includes('data-web-marker-url="https://react.dev/learn"'), 'marker url attr missing');
    assert.ok(!html.includes('<script'), 'script tag must be stripped');
    assert.ok(!html.includes('javascript:'), 'javascript: href must be stripped');
  } finally {
    g.window = prevWin;
    g.DOMParser = prevDomParser;
  }
});

test('continuous web-site notes page marker upsert and legacy note migration', async () => {
  assert.equal(extractNoteSiteKey('https://docs.python.org/3/tutorial/controlflow.html'), 'web-site:docs.python.org');

  // 1) 已有内容首次翻页插入路标
  const firstTurn = upsertWebPageMarker('核心理解：ReAct 交织推理与动作。', {
    title: 'ReAct Paper',
    url: 'https://arxiv.org/abs/2210.03629',
  });
  assert.equal(firstTurn.action, 'inserted');
  assert.ok(firstTurn.content.includes('> 📍 [ReAct Paper](https://arxiv.org/abs/2210.03629)'));

  // 2) 未在路标后写新内容即继续翻页：原地替换避免刷屏
  const secondTurn = upsertWebPageMarker(firstTurn.content, {
    title: 'Section 3 Methods',
    url: 'https://arxiv.org/html/2210.03629v3',
  });
  assert.equal(secondTurn.action, 'updated');
  assert.ok(!secondTurn.content.includes('https://arxiv.org/abs/2210.03629'));
  assert.ok(secondTurn.content.includes('https://arxiv.org/html/2210.03629v3'));

  // 3) 写了新内容后再翻页：追加第二条新路标保留足迹
  const thirdTurn = upsertWebPageMarker(`${secondTurn.content}这里补充方法实验结论`, {
    title: 'Experiments',
    url: 'https://arxiv.org/html/2210.03629v3#S4',
  });
  assert.equal(thirdTurn.action, 'inserted');
  assert.ok(thirdTurn.content.includes('https://arxiv.org/html/2210.03629v3'));
  assert.ok(thirdTurn.content.includes('https://arxiv.org/html/2210.03629v3#S4'));

  // 4) 光标精准插标
  const manual = insertWebPageMarkerAtCursor('前段文字后段文字', 4, {
    title: 'Quick Ref',
    url: 'https://react.dev/reference',
  });
  assert.ok(manual.content.includes('> 📍 [Quick Ref](https://react.dev/reference)'));

  // 5) 验证旧版本子页 `web:<url>` 笔记能自动升级并归属到同域 `web-site:<host>`
  const db = createDatabase(':memory:');
  const app = createApp(db);
  await app.request('/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '老子页笔记',
      content: '保留旧笔记正文',
      documentId: 'web:https://react.dev/learn/thinking-in-react',
      documentTitle: 'Thinking in React',
      sourceUrl: 'https://react.dev/learn/thinking-in-react',
    }),
  });

  const lookup = await app.request(
    `/api/notes/for-document?documentId=${encodeURIComponent('web-site:react.dev')}&sourceUrl=${encodeURIComponent('https://react.dev/learn/thinking-in-react')}`
  );
  assert.equal(lookup.status, 200);
  const json = (await lookup.json()) as {
    note: { documentId: string; content: string } | null;
  };
  assert.ok(json.note);
  assert.equal(json.note.documentId, 'web-site:react.dev');
  assert.equal(json.note.content, '保留旧笔记正文');
  db.close();
});

test('decodeAndValidateRegionImage validates PNG/JPEG/WebP signatures and enforces 8MB limit', () => {
  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

  const fromRaw = decodeAndValidateRegionImage(tinyPngB64);
  assert.equal(fromRaw.mimeType, 'image/png');
  assert.equal(fromRaw.ext, 'png');
  assert.ok(fromRaw.buffer.length > 8);

  const fromDataUrl = decodeAndValidateRegionImage(`data:image/png;base64,${tinyPngB64}`);
  assert.equal(fromDataUrl.mimeType, 'image/png');

  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
  assert.equal(decodeAndValidateRegionImage(fakeJpeg).mimeType, 'image/jpeg');

  const fakeWebpHeader = Buffer.alloc(16);
  fakeWebpHeader.write('RIFF', 0, 'ascii');
  fakeWebpHeader.write('WEBP', 8, 'ascii');
  assert.equal(decodeAndValidateRegionImage(fakeWebpHeader.toString('base64')).mimeType, 'image/webp');

  assert.throws(() => decodeAndValidateRegionImage(''), /缺少/);
  assert.throws(() => decodeAndValidateRegionImage('not@valid!base64'), /格式无效/);
  assert.throws(
    () => decodeAndValidateRegionImage(Buffer.from('hello plain text').toString('base64')),
    /仅支持 PNG、JPEG 或 WebP/
  );

  const oversizedPng = Buffer.alloc(REGION_OCR_MAX_BYTES + 128);
  oversizedPng[0] = 0x89;
  oversizedPng[1] = 0x50;
  oversizedPng[2] = 0x4e;
  oversizedPng[3] = 0x47;
  assert.throws(() => decodeAndValidateRegionImage(oversizedPng.toString('base64')), /8MB/);
});

test('recognizeRegionImage dispatches offline Vision vs AI table/log modes and extracts clean workbench text', async () => {
  const tinyPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const settings = {
    ...DEFAULT_SETTINGS,
    llmProvider: 'openai_compat' as const,
    openaiModel: 'qwen2.5vl:7b',
    openaiBaseUrl: 'http://127.0.0.1:11434/v1',
  };

  const fastRes = await recognizeRegionImage(
    settings,
    { imageBase64: tinyPngB64, mode: 'fast-text' },
    {
      platform: 'darwin',
      runVisionOcr: async () => 'Table 1: Transformer perplexity dropped to 14.2.',
    }
  );
  assert.equal(fastRes.engine, 'mac-vision');
  assert.equal(fastRes.text, 'Table 1: Transformer perplexity dropped to 14.2.');

  const winFallbackRes = await recognizeRegionImage(
    settings,
    { imageBase64: tinyPngB64, mode: 'fast-text' },
    {
      platform: 'win32',
      runCloudVlm: async () => 'Fallback extracted line',
    }
  );
  assert.equal(winFallbackRes.engine, 'cloud-vlm');
  assert.equal(winFallbackRes.text, 'Fallback extracted line');
  assert.ok(winFallbackRes.note?.includes('自动使用视觉模型'));

  const tableMarkdown = [
    '| Model | BLEU | Latency |',
    '| --- | --- | --- |',
    '| Baseline | 28.4 | 42ms |',
    '| **Ours** | **31.9** | **18ms** |',
    '',
    '**表格要点：** 吞吐提升明显。',
  ].join('\n');
  const tableRes = await recognizeRegionImage(
    settings,
    { imageBase64: tinyPngB64, mode: 'ai-table' },
    {
      platform: 'darwin',
      runCloudVlm: async () => tableMarkdown,
    }
  );
  assert.equal(tableRes.engine, 'cloud-vlm');
  assert.equal(tableRes.markdown, tableMarkdown);
  assert.ok(tableRes.text.includes('Baseline · 28.4 · 42ms'));
  assert.ok(tableRes.text.includes('Ours · 31.9 · 18ms'));
  assert.ok(!tableRes.text.includes('| --- |'));

  const extractedLog = extractPlainTextForWorkbench(
    '```log\nERROR ConnectionResetError: peer closed socket\n```\n\n**日志解析：** 远端主动断开连接。'
  );
  assert.ok(extractedLog.includes('ERROR ConnectionResetError: peer closed socket'));
  assert.ok(!extractedLog.includes('```'));

  if (process.platform === 'darwin') {
    const createWhitePngBase64 = (w: number, h: number): string => {
      const crcTable = new Uint32Array(256);
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[i] = c >>> 0;
      }
      const makeChunk = (type: string, data: Buffer): Buffer => {
        const typeBuf = Buffer.from(type, 'ascii');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(data.length, 0);
        let crc = 0xffffffff;
        for (const b of Buffer.concat([typeBuf, data])) {
          crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
        }
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
        return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 2; // RGB
      const rawRows = Buffer.alloc((1 + w * 3) * h, 0xff);
      for (let y = 0; y < h; y++) rawRows[y * (1 + w * 3)] = 0;
      const idat = zlib.deflateSync(rawRows);
      return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        makeChunk('IHDR', ihdr),
        makeChunk('IDAT', idat),
        makeChunk('IEND', Buffer.alloc(0)),
      ]).toString('base64');
    };

    const nativeRes = await recognizeRegionImage(settings, {
      imageBase64: createWhitePngBase64(32, 32),
      mode: 'fast-text',
    });
    assert.equal(nativeRes.engine, 'mac-vision');
    assert.equal(typeof nativeRes.text, 'string');
  }
});

test('POST /api/ocr/region validates request payloads and error handling', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  const emptyResp = await app.request('/api/ocr/region', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'fast-text', imageBase64: '' }),
  });
  assert.equal(emptyResp.status, 400);
  const emptyJson = (await emptyResp.json()) as { error: string };
  assert.ok(emptyJson.error.includes('缺少'));

  const badModeResp = await app.request('/api/ocr/region', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'invalid-mode', imageBase64: 'AAAA' }),
  });
  assert.equal(badModeResp.status, 400);
  const badModeJson = (await badModeResp.json()) as { error: string };
  assert.ok(badModeJson.error.includes('不支持'));

  const badImageResp = await app.request('/api/ocr/region', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'fast-text',
      imageBase64: Buffer.from('not-an-image').toString('base64'),
    }),
  });
  assert.equal(badImageResp.status, 400);
  const badImageJson = (await badImageResp.json()) as { error: string };
  assert.ok(badImageJson.error.includes('PNG'));

  db.close();
});

test('shouldPreserveDirtyNoteDraft protects active unsaved edits from search refresh overwrite', () => {
  assert.equal(shouldPreserveDirtyNoteDraft({ id: 'note-1', dirty: true }, 'note-1'), true);
  assert.equal(shouldPreserveDirtyNoteDraft({ id: 'note-1', dirty: false }, 'note-1'), false);
  assert.equal(shouldPreserveDirtyNoteDraft({ id: 'note-1', dirty: true }, 'note-2'), true);
  assert.equal(shouldPreserveDirtyNoteDraft({ id: 'note-1', dirty: true }, null), true);
  assert.equal(shouldPreserveDirtyNoteDraft(null, 'note-1'), false);
});

test('NotesLibrary draft coordinator preserves title/content edits across save failure, search B, manual switch, and retry', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);

  try {
    const createA = await app.request('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Alpha Note Original', content: 'Alpha initial body' }),
    });
    const createB = await app.request('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Beta Target Note', content: 'UniqueKeywordBeta only' }),
    });
    const noteA = ((await createA.json()) as { note: NoteItem }).note;
    const noteB = ((await createB.json()) as { note: NoteItem }).note;

    let failUpdate = false;
    const listFromServer = async (params?: { scope?: string; q?: string }) => {
      const sp = new URLSearchParams();
      if (params?.scope) sp.set('scope', params.scope);
      if (params?.q) sp.set('q', params.q);
      const res = await app.request(`/api/notes${sp.toString() ? `?${sp.toString()}` : ''}`);
      return (await res.json()) as { notes: NoteItem[] };
    };
    const updateOnServer = async (id: string, input: NoteUpdateInput) => {
      if (failUpdate) {
        throw new Error('模拟网络中断导致保存失败');
      }
      const res = await app.request(`/api/notes/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { note: NoteItem };
    };

    const coordinator = createNoteDraftCoordinator({
      initialSelectedId: noteA.id,
      listNotes: listFromServer,
      updateNote: updateOnServer,
    });

    await coordinator.refreshNotes({ preferredId: noteA.id });
    assert.equal(coordinator.getState().selectedId, noteA.id);

    // 1) 保存成功场景：编辑标题与正文后立即搜索仅匹配 B，应自动冲刷落库后再切向 B
    coordinator.updateDraftFields({
      title: 'Alpha Note Step1',
      content: 'Alpha edited body step1',
    });
    await coordinator.refreshNotes({ query: 'UniqueKeywordBeta' });
    assert.equal(coordinator.getState().selectedId, noteB.id);
    assert.equal(coordinator.getState().draft?.title, 'Beta Target Note');

    // 重新打开 A 能读到刚刚保存的全部标题与正文修改
    await coordinator.refreshNotes({ preferredId: noteA.id });
    assert.equal(coordinator.getState().selectedId, noteA.id);
    assert.equal(coordinator.getState().draft?.title, 'Alpha Note Step1');
    assert.equal(coordinator.getState().draft?.content, 'Alpha edited body step1');

    // 2) 保存失败场景：编辑标题与正文 -> 模拟 PUT 失败 -> 立即搜索仅匹配 B
    failUpdate = true;
    coordinator.updateDraftFields({
      title: 'Alpha Unsaved Title',
      content: 'Alpha Unsaved Body Content',
    });
    await coordinator.refreshNotes({ query: 'UniqueKeywordBeta' });

    const afterFailedSearch = coordinator.getState();
    assert.deepEqual(
      afterFailedSearch.notes.map((n) => n.id),
      [noteB.id],
      '左侧列表已更新为仅匹配 B 的搜索结果'
    );
    assert.equal(afterFailedSearch.selectedId, noteA.id, '保存失败时右侧必须停留在笔记 A');
    assert.ok(afterFailedSearch.selectedNote, '通过滞留锚点仍应渲染笔记 A 编辑器');
    assert.equal(afterFailedSearch.draft?.title, 'Alpha Unsaved Title');
    assert.equal(afterFailedSearch.draft?.content, 'Alpha Unsaved Body Content');
    assert.equal(afterFailedSearch.saveStatus, 'error');
    assert.match(afterFailedSearch.saveError ?? '', /保存失败/);

    // 手动点击切换到 B 也必须被拦截，草稿不丢失
    const manualSwitched = await coordinator.selectNote(noteB);
    assert.equal(manualSwitched, false);
    assert.equal(coordinator.getState().selectedId, noteA.id);
    assert.equal(coordinator.getState().draft?.title, 'Alpha Unsaved Title');
    assert.equal(coordinator.getState().draft?.content, 'Alpha Unsaved Body Content');

    // 3) 重试保存恢复成功，并切换列表后重新打开 A 读回全部修改
    failUpdate = false;
    const retriedOk = await coordinator.flushSave();
    assert.equal(retriedOk, true);
    assert.equal(coordinator.getState().saveStatus, 'saved');
    assert.equal(coordinator.getState().draft?.dirty, false);

    assert.equal(await coordinator.selectNote(noteB), true);
    assert.equal(coordinator.getState().selectedId, noteB.id);

    await coordinator.refreshNotes({ preferredId: noteA.id });
    assert.equal(coordinator.getState().selectedId, noteA.id);
    assert.equal(coordinator.getState().draft?.title, 'Alpha Unsaved Title');
    assert.equal(coordinator.getState().draft?.content, 'Alpha Unsaved Body Content');
  } finally {
    db.close();
  }
});

test('applyLlmPresetToForm clears old OpenAI-compatible API key when switching provider presets', () => {
  const deepseekPreset = LLM_PRESETS.find((p) => p.id === 'deepseek')!;
  const openaiPreset = LLM_PRESETS.find((p) => p.id === 'openai')!;
  const ollamaPreset = LLM_PRESETS.find((p) => p.id === 'ollama')!;
  const geminiPreset = LLM_PRESETS.find((p) => p.id === 'gemini')!;

  const baseForm = {
    ...DEFAULT_SETTINGS,
    llmProvider: 'openai_compat' as const,
    openaiBaseUrl: deepseekPreset.baseUrl,
    openaiApiKey: 'sk-deepseek-secret-123',
    geminiApiKey: 'AIza-gemini-key-456',
  };

  // 1) 同服务商重选保留已填密钥
  const sameOrigin = applyLlmPresetToForm(baseForm, deepseekPreset);
  assert.equal(sameOrigin.openaiApiKey, 'sk-deepseek-secret-123');

  // 2) 从 DeepSeek 切到 OpenAI 时必须清空旧密钥防止外发到新地址
  const switchedOpenai = applyLlmPresetToForm(baseForm, openaiPreset);
  assert.equal(switchedOpenai.openaiBaseUrl, openaiPreset.baseUrl);
  assert.equal(switchedOpenai.openaiApiKey, '');

  // 3) 切到免密钥本机 Ollama 时清空旧密钥
  const switchedOllama = applyLlmPresetToForm(baseForm, ollamaPreset);
  assert.equal(switchedOllama.openaiBaseUrl, ollamaPreset.baseUrl);
  assert.equal(switchedOllama.openaiApiKey, '');

  // 4) 切到 Gemini 保留原 Gemini Key，不会把 DeepSeek 密钥污染到 Gemini
  const switchedGemini = applyLlmPresetToForm(baseForm, geminiPreset);
  assert.equal(switchedGemini.llmProvider, 'gemini');
  assert.equal(switchedGemini.geminiApiKey, 'AIza-gemini-key-456');
});

test('Manual Base URL changes clear old provider API key on UI & server and preserve key for same-origin path edits', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; auth: string | null }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({ url, auth: headers.get('Authorization') });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"status":"ok"}' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const providerA = 'https://provider-a.example.test/v1';
    const providerAAltPath = 'https://provider-a.example.test/beta/v2';
    const providerB = 'https://provider-b.example.test/v1';
    const keyA = 'sk-provider-a-fake-111';
    const keyB = 'sk-provider-b-fake-222';

    saveSettings(db, {
      llmProvider: 'openai_compat',
      openaiBaseUrl: providerA,
      openaiModel: 'model-a',
      openaiApiKey: keyA,
    });

    // 1) 前端手动从 A 逐字删改或替换为 B 时必须清除 A 的密钥；若同一服务商仅调路径则保留原密钥
    let form: AppSettings = {
      ...DEFAULT_SETTINGS,
      llmProvider: 'openai_compat',
      openaiBaseUrl: providerA,
      openaiModel: 'model-a',
      openaiApiKey: keyA,
    };
    let boundOrigin = extractEndpointOrigin(form.openaiBaseUrl);

    // 1a) 同服务商仅修改路径，保留 Key A
    const pathEdited = updateOpenAIBaseUrlInForm(form, providerAAltPath, boundOrigin);
    assert.equal(pathEdited.keyCleared, false);
    assert.equal(pathEdited.form.openaiApiKey, keyA);

    // 1b) 从服务 A 清空成半截字符再改为服务 B（模拟手动编辑中途不完整 URL）
    const partialEdit = updateOpenAIBaseUrlInForm(form, 'https://', boundOrigin);
    boundOrigin = partialEdit.nextBoundOrigin;
    const partialSanitize = sanitizeOpenAIKeyBeforeRequest(partialEdit.form, boundOrigin);
    assert.equal(partialSanitize.blocked, true);
    assert.equal(partialSanitize.form.openaiApiKey, '');

    const switchedToB = updateOpenAIBaseUrlInForm(partialEdit.form, providerB, boundOrigin);
    assert.equal(switchedToB.keyCleared, true);
    assert.equal(switchedToB.form.openaiApiKey, '');
    form = switchedToB.form;
    boundOrigin = switchedToB.nextBoundOrigin;

    // 2) 服务端双重拦截：库内为服务 A + Key A，如果请求切到服务 B 但未带新 Key 或误携带 Key A，不得向 B 发任何请求
    for (const badPayload of [
      { llmProvider: 'openai_compat', openaiBaseUrl: providerB, openaiModel: 'model-b' },
      { llmProvider: 'openai_compat', openaiBaseUrl: providerB, openaiModel: 'model-b', openaiApiKey: keyA },
    ]) {
      const blockedResp = await app.request('/api/settings/test-llm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPayload),
      });
      assert.equal(blockedResp.status, 400);
      assert.equal(requests.length, 0, '换新服务商且无新 Key 时，B 不得收到任何请求或 A 的 Key');
    }

    // 3) 同一服务商仅调整接口路径时，测试连接携带原 Key 发往新路径成功
    const sameOriginResp = await app.request('/api/settings/test-llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llmProvider: 'openai_compat',
        openaiBaseUrl: providerAAltPath,
        openaiModel: 'model-a',
      }),
    });
    assert.equal(sameOriginResp.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, `${providerAAltPath}/chat/completions`);
    assert.equal(requests[0].auth, `Bearer ${keyA}`);

    // 4) 填入服务 B 的新 Key 后测试连接发往 B 并携带 B 的 Key 成功
    form = { ...form, openaiApiKey: keyB };
    assert.equal(sanitizeOpenAIKeyBeforeRequest(form, boundOrigin).blocked, false);
    const okBResp = await app.request('/api/settings/test-llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llmProvider: 'openai_compat',
        openaiBaseUrl: providerB,
        openaiModel: 'model-b',
        openaiApiKey: keyB,
      }),
    });
    assert.equal(okBResp.status, 200);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].url, `${providerB}/chat/completions`);
    assert.equal(requests[1].auth, `Bearer ${keyB}`);

    // 5) 核查设置页与首次引导弹窗均已接入手动变更防串号机制
    for (const file of ['SettingsView.tsx', 'OnboardingModal.tsx']) {
      const src = await fs.readFile(path.join(process.cwd(), 'src', 'client', 'components', file), 'utf8');
      assert.match(src, /updateOpenAIBaseUrlInForm/);
      assert.match(src, /sanitizeOpenAIKeyBeforeRequest/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('quickTranslate defaults to local_only without external fetch and only calls network when online_free is enabled', async () => {
  const db = createDatabase(':memory:');
  const app = createApp(db);
  const originalFetch = globalThis.fetch;
  const externalCalls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    externalCalls.push(url);
    return new Response(
      JSON.stringify({
        responseStatus: 200,
        responseData: { translatedText: '已开启联网翻译结果' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    // 1) 默认处于 local_only，禁止向 MyMemory / Google 发送未缓存原文
    assert.equal(getSettings(db).quickTranslateMode, 'local_only');
    const localResp = await app.request('/api/translate/quick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Confidential internal kernel architecture overview.' }),
    });
    assert.equal(localResp.status, 200);
    const localJson = (await localResp.json()) as {
      translation: string;
      engine: string;
      cached: boolean;
    };
    assert.equal(localJson.engine, 'local_dict');
    assert.equal(localJson.cached, false);
    assert.equal(externalCalls.length, 0, 'local_only mode must not call external translation APIs');

    // 2) 用户显式开启 online_free 后才允许访问免费翻译接口并写入本地缓存
    const putResp = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ quickTranslateMode: 'online_free' }),
    });
    assert.equal(putResp.status, 200);

    const onlineResp = await app.request('/api/translate/quick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Confidential internal kernel architecture overview.' }),
    });
    assert.equal(onlineResp.status, 200);
    const onlineJson = (await onlineResp.json()) as {
      translation: string;
      engine: string;
    };
    assert.equal(onlineJson.engine, 'MyMemory');
    assert.equal(onlineJson.translation, '已开启联网翻译结果');
    assert.equal(externalCalls.length, 1);
    assert.match(externalCalls[0], /mymemory\.translated\.net/);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});

test('ArticlePane keyboard selection, WorkbenchStage inert hidden panes, and FlashcardReview load error state', async () => {
  const articleSrc = await fs.readFile(
    path.join(process.cwd(), 'src', 'client', 'components', 'ArticlePane.tsx'),
    'utf8'
  );
  assert.match(articleSrc, /role="button"/);
  assert.match(articleSrc, /tabIndex=\{0\}/);
  assert.match(articleSrc, /onKeyDown=\{/);

  const stageSrc = await fs.readFile(
    path.join(process.cwd(), 'src', 'client', 'components', 'WorkbenchStage.tsx'),
    'utf8'
  );
  assert.match(stageSrc, /inert=\{isHidden\}/);
  assert.match(stageSrc, /aria-hidden=\{isHidden\}/);

  const reviewSrc = await fs.readFile(
    path.join(process.cwd(), 'src', 'client', 'components', 'FlashcardReview.tsx'),
    'utf8'
  );
  assert.match(reviewSrc, /loadError/);
  assert.match(reviewSrc, /复习队列加载失败/);
  assert.match(reviewSrc, /重新加载/);
});
