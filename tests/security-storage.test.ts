import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server/index.js';
import {
  DEFAULT_SETTINGS,
  createDatabase,
  createNote,
  getDocumentById,
  getReadingSession,
  getSettings,
  insertDocument,
  listDocuments,
  listNotes,
  saveReadingSession,
  saveSettings,
} from '../src/server/db.js';
import { resolveStaticAssetPath, validateDataDirPath } from '../src/server/paths.js';
import {
  createDailyAutoBackupScheduler,
  decryptBackupBuffer,
  ensureDailyAutoBackup,
  exportBackup,
  importBackup,
  listAutoBackups,
  switchStorageDirectory,
} from '../src/server/services/backup.js';
import {
  detectLocalOllamaModels,
  isLocalOpenAIEndpoint,
  runDeepAnalysis,
} from '../src/server/services/llm.js';
import {
  SECRET_PREFIX,
  getSecretStorageStatus,
  registerSecretCipher,
} from '../src/server/services/secretStore.js';
import type { SecretStorageStatus } from '../src/shared/types.js';

/** 为单项测试创建独立临时目录并在测试结束时自动彻底清理。 */
function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    },
  };
}

test('阅读记忆点：lastScrollY、锚点句 ID 与 reading_session 网页滚动映射限制在 50 条', async () => {
  const db = createDatabase(':memory:');
  try {
    const app = createApp(db, { skipAutoBackup: true });
    const doc = insertDocument(db, {
      title: 'Memory Test Paper',
      sourceType: 'text',
      blocks: [
        {
          id: 'b1',
          type: 'p',
          text: 'Sentence one. Sentence two.',
          sentences: [
            { id: 'b1-s1', blockId: 'b1', text: 'Sentence one.' },
            { id: 'b1-s2', blockId: 'b1', text: 'Sentence two.' },
          ],
        },
      ],
    });

    const patchRes = await app.request(`/api/documents/${doc.id}/progress`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        progressRatio: 0.42,
        lastSentenceId: 'b1-s2',
        lastScrollY: 618,
      }),
    });
    assert.equal(patchRes.status, 200);

    const fetched = getDocumentById(db, doc.id);
    assert.ok(fetched);
    assert.equal(fetched.progressRatio, 0.42);
    assert.equal(fetched.lastSentenceId, 'b1-s2');
    assert.equal(fetched.lastScrollY, 618);

    // 写入 55 条网页记录，验证 reading_session 自动截断保留最近 50 条
    for (let i = 1; i <= 55; i++) {
      saveReadingSession(db, {
        tab: 'web',
        webUrl: `https://example.com/p/${i}`,
        webScrollUpdate: {
          url: `https://example.com/p/${i}`,
          scrollY: i * 10,
          scrollRatio: 0.3,
        },
      });
    }
    const sess = getReadingSession(db);
    assert.equal(sess.tab, 'web');
    assert.equal(Object.keys(sess.webScrollMap).length, 50);

    // 验证书架网页文档级子页面 URL、标题、#hash 去重计数与切换不串用旧标题
    const childUrl = 'https://docs.ros.org/en/jazzy/Installation/Ubuntu-Install-Debs.html';
    const childUrl2 = 'https://docs.ros.org/en/jazzy/Tutorials.html';
    const docPutRes = await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tab: 'reader',
        documentId: doc.id,
        docWebUpdate: {
          documentId: doc.id,
          url: childUrl,
          scrollY: 1420,
          scrollRatio: 0.65,
          pageTitle: 'Ubuntu (deb packages)',
        },
      }),
    });
    assert.equal(docPutRes.status, 200);

    // 同页面不同 #hash 锚点不应重复记为一页
    await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docWebUpdate: {
          documentId: doc.id,
          url: `${childUrl}#install`,
          scrollY: 1600,
          scrollRatio: 0.72,
        },
      }),
    });

    // 跳转到新子页且尚未拿到新标题时，不应串用上一页标题
    await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docWebUpdate: {
          documentId: doc.id,
          url: childUrl2,
          scrollY: 0,
          scrollRatio: 0,
        },
      }),
    });
    const midRes = await app.request('/api/reading-session');
    const midJson = (await midRes.json()) as {
      session: {
        docWebMap: Record<
          string,
          { url: string; scrollY: number; scrollRatio: number; pageTitle?: string; visitedUrls?: string[] }
        >;
      };
    };
    assert.equal(midJson.session.docWebMap[doc.id]?.url, childUrl2);
    assert.equal(midJson.session.docWebMap[doc.id]?.pageTitle, undefined);
    assert.deepEqual(midJson.session.docWebMap[doc.id]?.visitedUrls, [childUrl, childUrl2]);

    // 补报新子页标题与目录总页数，验证 totalPages 持久化及取最大值策略
    await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docWebUpdate: {
          documentId: doc.id,
          url: childUrl2,
          scrollY: 320,
          scrollRatio: 0.25,
          pageTitle: 'Tutorials — ROS 2 Documentation',
          totalPages: 42,
        },
      }),
    });
    // 传入较小的 totalPages（如折叠目录后的局部值），应保持较大的已探测值 42
    await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docWebUpdate: {
          documentId: doc.id,
          url: childUrl2,
          scrollY: 360,
          scrollRatio: 0.28,
          totalPages: 30,
        },
      }),
    });
    // 传入更大的 totalPages，应更新为 56
    await app.request('/api/reading-session', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        docWebUpdate: {
          documentId: doc.id,
          url: childUrl2,
          scrollY: 380,
          scrollRatio: 0.3,
          totalPages: 56,
        },
      }),
    });

    const getRes = await app.request('/api/reading-session');
    assert.equal(getRes.status, 200);
    const json = (await getRes.json()) as {
      session: {
        tab: string;
        documentId: string;
        docWebMap: Record<
          string,
          {
            url: string;
            scrollY: number;
            scrollRatio: number;
            pageTitle?: string;
            visitedUrls?: string[];
            totalPages?: number;
          }
        >;
      };
    };
    assert.equal(json.session.tab, 'reader');
    assert.equal(json.session.documentId, doc.id);
    assert.equal(json.session.docWebMap[doc.id]?.url, childUrl2);
    assert.equal(json.session.docWebMap[doc.id]?.scrollY, 380);
    assert.equal(json.session.docWebMap[doc.id]?.scrollRatio, 0.3);
    assert.equal(json.session.docWebMap[doc.id]?.pageTitle, 'Tutorials — ROS 2 Documentation');
    assert.equal(json.session.docWebMap[doc.id]?.visitedUrls?.length, 2);
    assert.equal(json.session.docWebMap[doc.id]?.totalPages, 56);
  } finally {
    db.close();
  }
});

test('零门槛上手与本地大模型：本机端点免填 Key、示范文章离线精析样例、防远程 SSRF 探测', async () => {
  const db = createDatabase(':memory:');
  try {
    assert.equal(isLocalOpenAIEndpoint('http://127.0.0.1:11434/v1'), true);
    assert.equal(isLocalOpenAIEndpoint('http://localhost:1234/v1'), true);
    assert.equal(isLocalOpenAIEndpoint('https://api.deepseek.com/v1'), false);

    // 内置示范文章在零 API Key 下返回内置离线精析预览结果
    const sampleDoc = getDocumentById(db, 'sample-deep-reading');
    assert.ok(sampleDoc);
    const sampleFirstSentence = sampleDoc.blocks.flatMap((b) => b.sentences)[0];
    assert.ok(sampleFirstSentence);

    const preview = await runDeepAnalysis(db, DEFAULT_SETTINGS, {
      documentId: 'sample-deep-reading',
      scope: sampleFirstSentence.id,
      sentences: [sampleFirstSentence],
      filterLevel: 'hide_basic',
    });
    assert.equal(preview.model, 'builtin-sample-preview');
    assert.ok(preview.sentences[0].translation.length > 5);
    assert.ok(preview.sentences[0].structureParts.length >= 2);

    // 探测非本机远程地址应被 SSRF 防护拒绝
    const remoteProbe = await detectLocalOllamaModels('https://evil.example/api');
    assert.equal(remoteProbe.ok, false);
    assert.match(remoteProbe.error || '', /本机/);
  } finally {
    db.close();
  }
});

test('密钥防盗与跨机降级：safeStorage 落盘加密且换机解密失败时安全置空不报错', () => {
  const db = createDatabase(':memory:');
  try {
    registerSecretCipher({
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8').toString('base64'),
      decrypt: (b64) => {
        const s = Buffer.from(b64, 'base64').toString('utf8');
        if (!s.startsWith('enc:')) throw new Error('invalid cipher');
        return s.slice(4);
      },
    });

    saveSettings(db, {
      openaiApiKey: 'sk-super-secret-key',
      geminiApiKey: 'AIza-secret-gemini',
    });

    // 校验 SQLite 原始表内不存在明文 Key
    const row = db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string };
    assert.equal(row.value_json.includes('sk-super-secret-key'), false);
    assert.equal(row.value_json.includes(SECRET_PREFIX), true);
    assert.equal(getSettings(db).openaiApiKey, 'sk-super-secret-key');

    // 模拟另一台电脑无法解密同一钥匙串密文
    registerSecretCipher({
      isAvailable: () => true,
      encrypt: (p) => p,
      decrypt: () => {
        throw new Error('different machine keychain');
      },
    });
    const afterCrossMachine = getSettings(db);
    assert.equal(afterCrossMachine.openaiApiKey, '');
    assert.equal(afterCrossMachine.geminiApiKey, '');
    assert.equal(getSecretStorageStatus().keyDecryptFailed, true);
  } finally {
    registerSecretCipher(null);
    db.close();
  }
});

test('加密备份导出/跨机导入、零密钥残留、每日 7 份自动轮转与切库 migrate/attach', () => {
  const { dir: srcDir, cleanup: cleanSrc } = makeTempDir('sd-src-');
  const { dir: dstDir, cleanup: cleanDst } = makeTempDir('sd-dst-');
  const { dir: newDir, cleanup: cleanNew } = makeTempDir('sd-switch-');
  const { dir: cfgDir, cleanup: cleanCfg } = makeTempDir('sd-cfg-');

  try {
    const srcDbPath = path.join(srcDir, 'syntaxdesk.db');
    const srcDb = createDatabase(srcDbPath);
    saveSettings(srcDb, {
      openaiApiKey: 'sk-never-export-me',
      geminiApiKey: 'AIza-never-export',
      cloudTtsApiKey: 'tts-never-export',
    });
    const customDoc = insertDocument(srcDb, {
      title: 'Attention Reading Note Doc',
      sourceType: 'text',
      blocks: [
        {
          id: 'p1',
          type: 'p',
          text: 'Self-attention connects all positions.',
          sentences: [{ id: 'p1-s1', blockId: 'p1', text: 'Self-attention connects all positions.' }],
        },
      ],
    });
    createNote(srcDb, {
      documentId: customDoc.id,
      documentTitle: customDoc.title,
      content: 'Important syntax insight.',
    });

    // 1. 导出加密 .sdbackup 并校验解密后零密钥泄露
    const exported = exportBackup(srcDb, {
      encrypted: true,
      passphrase: 'Strong-Password-2026',
    });
    assert.match(exported.fileName, /\.sdbackup$/);
    assert.equal(exported.buffer.includes(Buffer.from('sk-never-export-me')), false);

    const decryptedRaw = decryptBackupBuffer(exported.buffer, 'Strong-Password-2026');
    const inspectSnap = path.join(dstDir, 'inspect.db');
    fs.writeFileSync(inspectSnap, decryptedRaw);
    const snapCheck = new DatabaseSync(inspectSnap, { readOnly: true });
    try {
      const snapSettings = getSettings(snapCheck);
      assert.equal(snapSettings.openaiApiKey, '');
      assert.equal(snapSettings.geminiApiKey, '');
      assert.equal(snapSettings.cloudTtsApiKey, '');
    } finally {
      snapCheck.close();
      fs.unlinkSync(inspectSnap);
    }

    // 2. 在独立目标库导入该加密备份并验证回滚文件留存
    const dstDbPath = path.join(dstDir, 'syntaxdesk.db');
    let dstDb: DatabaseSync | null = createDatabase(dstDbPath);
    const importRes = importBackup({
      currentDb: dstDb,
      dbPath: dstDbPath,
      dataDir: dstDir,
      inputBuffer: exported.buffer,
      passphrase: 'Strong-Password-2026',
      onBeforeReplace: () => {
        dstDb?.close();
        dstDb = null;
      },
    });
    assert.equal(importRes.ok, true);
    assert.ok(fs.existsSync(path.join(dstDir, 'backups', 'pre-import', importRes.rollbackFileName)));

    const reopenedDst = createDatabase(dstDbPath);
    try {
      assert.ok(listDocuments(reopenedDst).some((d) => d.title === 'Attention Reading Note Doc'));
      assert.equal(getSettings(reopenedDst).openaiApiKey, '');
    } finally {
      reopenedDst.close();
    }

    // 3. 每日自动轮转：生成 9 天快照后仅留最新 7 份，且不触碰旁文件
    const customUserFile = path.join(srcDir, 'backups', 'auto', 'keep-user-note.txt');
    fs.mkdirSync(path.dirname(customUserFile), { recursive: true });
    fs.writeFileSync(customUserFile, 'user-created');
    for (let dayOffset = 1; dayOffset <= 9; dayOffset++) {
      ensureDailyAutoBackup(srcDb, srcDir, 7, new Date(2026, 10, dayOffset));
    }
    const autoList = listAutoBackups(srcDir);
    assert.equal(autoList.length, 7);
    assert.equal(autoList[0].fileName, 'auto-2026-11-09.db');
    assert.equal(autoList[6].fileName, 'auto-2026-11-03.db');
    assert.equal(fs.existsSync(customUserFile), true);

    // 4. 目录切换 migrate 与 attach
    const storageConfigPath = path.join(cfgDir, 'storage-config.json');
    const migrateRes = switchStorageDirectory(srcDb, {
      currentDataDir: srcDir,
      targetDir: newDir,
      mode: 'migrate',
      storageConfigPath,
    });
    assert.equal(migrateRes.mode, 'migrate');
    assert.equal(fs.existsSync(path.join(newDir, 'syntaxdesk.db')), true);
    assert.equal(fs.existsSync(srcDbPath), true);

    const attachRes = switchStorageDirectory(srcDb, {
      currentDataDir: newDir,
      targetDir: srcDir,
      mode: 'attach',
      storageConfigPath,
    });
    assert.equal(attachRes.mode, 'attach');
    srcDb.close();
  } finally {
    cleanSrc();
    cleanDst();
    cleanNew();
    cleanCfg();
  }
});

test('5 类本地安全攻防校验：路径穿越、恶意备份投毒、权限收敛、CORS 隔离、危险 URL 协议', async () => {
  const { dir: tmpDir, cleanup } = makeTempDir('sd-sec-');
  const dbPath = path.join(tmpDir, 'syntaxdesk.db');
  const db = createDatabase(dbPath);
  try {
    const app = createApp(db, {
      staticDir: null,
      dataDir: tmpDir,
      dbPath,
      skipAutoBackup: true,
    });

    // (1) 路径穿越防御
    assert.equal(resolveStaticAssetPath(tmpDir, '/../../etc/passwd'), null);
    assert.equal(resolveStaticAssetPath(tmpDir, '/index%00.html'), null);
    assert.equal(validateDataDirPath('/').ok, false);
    assert.equal(validateDataDirPath(process.platform === 'win32' ? 'C:\\Windows' : '/etc').ok, false);
    assert.equal(validateDataDirPath('relative/path').ok, false);

    const traverseRestore = await app.request('/api/storage/backup/restore-auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileName: '../syntaxdesk.db' }),
    });
    assert.equal(traverseRestore.status, 400);

    // (2) 恶意备份投毒拒收：篡改密文、错口令、伪造文本、缺表空 SQLite
    const validExport = exportBackup(db, { encrypted: true, passphrase: 'GoodPass999' });
    const tampered = Buffer.from(validExport.buffer);
    tampered[tampered.length - 5] ^= 0xff;

    for (const badPayload of [
      { buf: tampered, pass: 'GoodPass999', label: 'tampered ciphertext' },
      { buf: validExport.buffer, pass: 'WrongPass', label: 'wrong passphrase' },
      { buf: Buffer.from('not-a-sqlite-file-at-all'), pass: undefined, label: 'fake text file' },
    ]) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(badPayload.buf)]), 'malicious.sdbackup');
      if (badPayload.pass) form.append('passphrase', badPayload.pass);
      const res = await app.request('/api/storage/backup/import', { method: 'POST', body: form });
      assert.equal(res.status, 400, `应拒绝恶意备份 (${badPayload.label})`);
    }

    const emptyDbPath = path.join(tmpDir, 'empty-no-tables.db');
    const emptyDb = new DatabaseSync(emptyDbPath);
    emptyDb.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY);');
    emptyDb.close();
    const badTableForm = new FormData();
    badTableForm.append('file', new Blob([fs.readFileSync(emptyDbPath)]), 'empty.db');
    const badTableRes = await app.request('/api/storage/backup/import', {
      method: 'POST',
      body: badTableForm,
    });
    assert.equal(badTableRes.status, 400);

    // 确认被投毒轰炸后原库完整无损
    assert.ok(getDocumentById(db, 'sample-deep-reading'));

    // (3) CORS 与 Electron 上下文隔离校验
    const evilCors = await app.request('/api/health', {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilCors.headers.get('Access-Control-Allow-Origin'), null);

    const electronMainSrc = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.cjs'), 'utf8');
    assert.match(electronMainSrc, /contextIsolation:\s*true/);
    assert.match(electronMainSrc, /nodeIntegration:\s*false/);

    // (4) 文件权限与危险协议校验
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(tmpDir).mode & 0o777;
      const fileMode = fs.statSync(dbPath).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(fileMode, 0o600);
    }

    for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)']) {
      const urlRes = await app.request('/api/documents/import-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: badUrl, bookmarkOnly: true }),
      });
      assert.equal(urlRes.status, 400);
    }
  } finally {
    db.close();
    cleanup();
  }
});

test('备份恢复写盘失败时自动完整回滚，原数据库文件与数据零丢失', () => {
  const { dir: srcDir, cleanup: cleanSrc } = makeTempDir('sd-bak-src-');
  const { dir: dstDir, cleanup: cleanDst } = makeTempDir('sd-bak-dst-');
  let dstDb: DatabaseSync | null = null;
  const srcDb = createDatabase(path.join(srcDir, 'source.db'));

  try {
    const exported = exportBackup(srcDb, { encrypted: false });
    const dstDbPath = path.join(dstDir, 'syntaxdesk.db');
    dstDb = createDatabase(dstDbPath);
    insertDocument(dstDb, {
      title: 'Live Database Crucial Paper',
      sourceType: 'text',
      blocks: [
        {
          id: 'b1',
          type: 'p',
          text: 'Do not lose this live record on failed restore.',
          sentences: [
            { id: 'b1-s1', blockId: 'b1', text: 'Do not lose this live record on failed restore.' },
          ],
        },
      ],
    });

    assert.throws(() => {
      importBackup({
        currentDb: dstDb,
        dbPath: dstDbPath,
        dataDir: dstDir,
        inputBuffer: exported.buffer,
        onBeforeReplace: () => {
          dstDb?.close();
          dstDb = null;
        },
        replaceFile: () => {
          throw new Error('simulated disk write failure');
        },
      });
    }, /simulated disk write failure/);

    assert.equal(fs.existsSync(dstDbPath), true, '恢复失败后原数据库文件必须完整回滚保留');
    const reopened = createDatabase(dstDbPath);
    try {
      assert.ok(
        listDocuments(reopened).some((d) => d.title === 'Live Database Crucial Paper'),
        '原库文档记录必须完整保留'
      );
    } finally {
      reopened.close();
    }

    const leftovers = fs
      .readdirSync(dstDir)
      .filter((name) => name.startsWith('.syntaxdesk-import-') || name.startsWith('.syntaxdesk-live-bak-'));
    assert.equal(leftovers.length, 0, '回滚与暂存清理后不应遗留临时文件');
  } finally {
    srcDb.close();
    dstDb?.close();
    cleanSrc();
    cleanDst();
  }
});

test('WAL 活跃存在时，移动主库/-wal/-shm 或替换阶段任一步骤失败均完整回滚，且正常恢复可顺利生效', () => {
  const { dir: srcDir, cleanup: cleanSrc } = makeTempDir('sd-bak-wal-src-');
  const srcDb = createDatabase(path.join(srcDir, 'source.db'));

  try {
    createNote(srcDb, {
      title: 'Incoming Restored Backup Note',
      content: 'Content from restored backup package',
    });
    const exported = exportBackup(srcDb, { encrypted: false });

    const failureStages = ['main', 'wal', 'shm', 'replace'] as const;
    for (const failStage of failureStages) {
      const { dir: dstDir, cleanup: cleanDst } = makeTempDir(`sd-bak-stage-${failStage}-`);
      const dstDbPath = path.join(dstDir, 'syntaxdesk.db');
      let dstDb: DatabaseSync | null = createDatabase(dstDbPath);
      let secondConn: DatabaseSync | null = null;

      try {
        // 保留第二个连接并开启只读事务以钳住 WAL，写入测试笔记确保 -wal 与 -shm 在恢复前真实存在
        secondConn = new DatabaseSync(dstDbPath);
        secondConn.exec('BEGIN; SELECT count(*) FROM documents;');

        createNote(dstDb, {
          title: 'Committed Live Note In WAL',
          content: `Committed note preserved across ${failStage} failure`,
        });

        assert.equal(fs.existsSync(`${dstDbPath}-wal`), true, `${failStage}: 恢复前应存在 -wal 文件`);
        assert.equal(fs.existsSync(`${dstDbPath}-shm`), true, `${failStage}: 恢复前应存在 -shm 文件`);

        assert.throws(() => {
          importBackup({
            currentDb: dstDb,
            dbPath: dstDbPath,
            dataDir: dstDir,
            inputBuffer: exported.buffer,
            onBeforeReplace: () => {
              // 故意保留 secondConn 处于打开状态，使 -wal / -shm 在恢复期间真实存在
              dstDb?.close();
              dstDb = null;
            },
            moveFile: (src, dest) => {
              if (failStage === 'main' && src === dstDbPath) {
                throw new Error('simulated move main failure');
              }
              if (failStage === 'wal' && src === `${dstDbPath}-wal`) {
                throw new Error('simulated move wal failure');
              }
              if (failStage === 'shm' && src === `${dstDbPath}-shm`) {
                throw new Error('simulated move shm failure');
              }
              fs.renameSync(src, dest);
            },
            replaceFile: (src, dest) => {
              if (failStage === 'replace') {
                // 模拟替换中途已创建不完整目标文件后失败
                fs.writeFileSync(dest, Buffer.from('corrupt-partial'));
                throw new Error('simulated replace failure');
              }
              fs.renameSync(src, dest);
            },
          });
        });

        // 先结束伴随只读连接，再校验正常路径下的主库可打开、完整且数据不丢
        secondConn?.close();
        secondConn = null;
        assert.equal(fs.existsSync(dstDbPath), true, `${failStage}: 失败后正常路径下主库必须存在`);
        const reopened = createDatabase(dstDbPath);
        try {
          const integrity = reopened.prepare('PRAGMA integrity_check').get() as {
            integrity_check: string;
          };
          assert.equal(integrity.integrity_check, 'ok', `${failStage}: 回滚后 SQLite 完整性校验必须通过`);
          const notes = listNotes(reopened);
          assert.ok(
            notes.some((n) => n.title === 'Committed Live Note In WAL'),
            `${failStage}: 回滚后原库已提交测试笔记必须可读`
          );
        } finally {
          reopened.close();
        }

        const leftovers = fs
          .readdirSync(dstDir)
          .filter((name) => name.startsWith('.syntaxdesk-import-') || name.startsWith('.syntaxdesk-live-bak-'));
        assert.equal(leftovers.length, 0, `${failStage}: 不得残留暂存或回滚备份文件`);
      } finally {
        secondConn?.close();
        dstDb?.close();
        cleanDst();
      }
    }

    // 正常恢复路径验收：无故障注入时新库顺利替换生效且完整性通过
    const { dir: okDir, cleanup: cleanOk } = makeTempDir('sd-bak-ok-');
    const okDbPath = path.join(okDir, 'syntaxdesk.db');
    let okDb: DatabaseSync | null = createDatabase(okDbPath);
    try {
      createNote(okDb, { title: 'Old Live Note', content: 'old' });
      const res = importBackup({
        currentDb: okDb,
        dbPath: okDbPath,
        dataDir: okDir,
        inputBuffer: exported.buffer,
        onBeforeReplace: () => {
          okDb?.close();
          okDb = null;
        },
      });
      assert.equal(res.ok, true);
      assert.ok(res.rollbackFileName.startsWith('pre-import-'));
      assert.equal(fs.existsSync(okDbPath), true);

      const reopenedOk = createDatabase(okDbPath);
      try {
        const integrity = reopenedOk.prepare('PRAGMA integrity_check').get() as {
          integrity_check: string;
        };
        assert.equal(integrity.integrity_check, 'ok');
        const notes = listNotes(reopenedOk);
        assert.ok(notes.some((n) => n.title === 'Incoming Restored Backup Note'));
        assert.equal(notes.some((n) => n.title === 'Old Live Note'), false);
      } finally {
        reopenedOk.close();
      }
    } finally {
      okDb?.close();
      cleanOk();
    }
  } finally {
    srcDb.close();
    cleanSrc();
  }
});

test('系统钥匙串加密失败时拒绝明文落盘，并在存在明文时如实通过状态接口预警', async () => {
  const { dir, cleanup } = makeTempDir('sd-secret-fail-');
  const dbPath = path.join(dir, 'syntaxdesk.db');
  const db = createDatabase(dbPath);

  try {
    const app = createApp(db, { dataDir: dir, dbPath, skipAutoBackup: true });

    // 1) 模拟系统钥匙串声明可用但 encrypt 抛错：必须拦截保存且不得写入明文
    registerSecretCipher({
      isAvailable: () => true,
      encrypt: () => {
        throw new Error('keychain locked');
      },
      decrypt: (b64) => Buffer.from(b64, 'base64').toString('utf8'),
    });

    const failSave = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openaiApiKey: 'sk-should-not-write-plaintext' }),
    });
    assert.equal(failSave.status, 400);
    const failJson = (await failSave.json()) as { error: string };
    assert.match(failJson.error, /加密 API Key 失败/);

    const rawRowAfterFail = db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string } | undefined;
    assert.equal(rawRowAfterFail?.value_json.includes('sk-should-not-write-plaintext') ?? false, false);

    const infoAfterFail = (await (await app.request('/api/storage/info')).json()) as {
      secretStorage: SecretStorageStatus;
    };
    assert.equal(infoAfterFail.secretStorage.keyEncryptFailed, true);

    // 2) 模拟库内存在未加密明文且钥匙串加密异常，状态接口必须如实返回 hasPlaintextSecrets: true
    registerSecretCipher(null);
    saveSettings(db, { openaiApiKey: 'sk-legacy-plaintext-key' });
    registerSecretCipher({
      isAvailable: () => true,
      encrypt: () => {
        throw new Error('keychain locked');
      },
      decrypt: (b64) => Buffer.from(b64, 'base64').toString('utf8'),
    });

    const infoWithPlaintext = (await (await app.request('/api/storage/info')).json()) as {
      secretStorage: SecretStorageStatus;
    };
    assert.equal(infoWithPlaintext.secretStorage.available, true);
    assert.equal(infoWithPlaintext.secretStorage.hasPlaintextSecrets, true);
  } finally {
    registerSecretCipher(null);
    db.close();
    cleanup();
  }
});

test('跨天自动快照调度器：长驻进程跨越零点唤醒后自动补齐次日快照', async () => {
  const { dir, cleanup } = makeTempDir('sd-overnight-');
  const db = createDatabase(path.join(dir, 'syntaxdesk.db'));
  let mockNow = new Date(2026, 11, 4, 23, 50, 0);
  const backupCalls: string[] = [];

  const scheduler = createDailyAutoBackupScheduler({
    getNow: () => mockNow,
    runBackup: (now) => {
      const created = ensureDailyAutoBackup(db, dir, 7, now);
      if (created) backupCalls.push(created.fileName);
    },
  });

  try {
    // 第 1 天首次检查生成 2026-12-04 快照，同日重复触发不重复执行 IO
    assert.equal(scheduler.checkNow(), true);
    assert.equal(scheduler.checkNow(), false);
    assert.deepEqual(backupCalls, ['auto-2026-12-04.db']);

    // 模拟 Mac 合盖过夜次日早晨 08:15 唤醒后收到任意请求
    mockNow = new Date(2026, 11, 5, 8, 15, 0);
    scheduler.scheduleCheckOnActivity();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(backupCalls, ['auto-2026-12-04.db', 'auto-2026-12-05.db']);
    const list = listAutoBackups(dir);
    assert.equal(list.length, 2);
    assert.equal(list[0].fileName, 'auto-2026-12-05.db');
    assert.equal(list[1].fileName, 'auto-2026-12-04.db');
  } finally {
    scheduler.stop();
    db.close();
    cleanup();
  }
});
