import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { UpdateAssetInfo } from '../src/shared/types.js';
import { createDatabase, saveSettings } from '../src/server/db.js';
import { ensurePreUpdateBackup, listPreUpdateBackups } from '../src/server/services/backup.js';
import {
  buildReleaseDownloadUrl,
  checkLatestRelease,
  compareSemver,
  resetUpdaterStateForTest,
  selectPlatformReleaseAsset,
  startUpdateDownload,
  validateOfficialReleaseAssetUrl,
  waitForActiveUpdateDownload,
} from '../src/server/services/updater.js';

/** 为更新测试创建独立临时目录并在结束时递归清理。 */
function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略清理异常
      }
    },
  };
}

/** 启动本地临时 HTTP 服务器以模拟 GitHub Release API 与二进制安装包流式响应。 */
async function startMockReleaseServer(
  handler: http.RequestListener
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取本地 mock 服务器端口');
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test('compareSemver 正确比较常规版本号、多位数小版本与预发布标签', () => {
  assert.equal(compareSemver('0.1.6', '0.1.5'), 1);
  assert.equal(compareSemver('0.1.5', '0.1.6'), -1);
  assert.equal(compareSemver('v0.1.10', '0.1.9'), 1);
  assert.equal(compareSemver('v1.0.0', '0.9.99'), 1);
  assert.equal(compareSemver('0.2.0', '0.2.0-beta.1'), 1);
  assert.equal(compareSemver('0.2.0-beta.2', '0.2.0-beta.1'), 1);
  assert.equal(compareSemver('v0.1.5', '0.1.5'), 0);
});

test('selectPlatformReleaseAsset 精准匹配全平台构建产物并过滤辅助元数据文件', () => {
  const baseUrl = 'https://github.com/Mindfortisx/SyntaxDesk/releases/download/v0.1.5';
  const assets: UpdateAssetInfo[] = [
    {
      name: 'SyntaxDesk-0.1.5-arm64.dmg',
      size: 125324618,
      downloadUrl: `${baseUrl}/SyntaxDesk-0.1.5-arm64.dmg`,
      sha256: null,
    },
    {
      name: 'SyntaxDesk-0.1.5-arm64.dmg.blockmap',
      size: 1024,
      downloadUrl: `${baseUrl}/SyntaxDesk-0.1.5-arm64.dmg.blockmap`,
      sha256: null,
    },
    {
      name: 'SyntaxDesk-0.1.5.dmg',
      size: 129532413,
      downloadUrl: `${baseUrl}/SyntaxDesk-0.1.5.dmg`,
      sha256: null,
    },
    {
      name: 'SyntaxDesk.Setup.0.1.5.exe',
      size: 123743717,
      downloadUrl: `${baseUrl}/SyntaxDesk.Setup.0.1.5.exe`,
      sha256: null,
    },
    {
      name: 'SyntaxDesk.0.1.5.exe',
      size: 112696066,
      downloadUrl: `${baseUrl}/SyntaxDesk.0.1.5.exe`,
      sha256: null,
    },
    {
      name: 'SyntaxDesk-0.1.5.AppImage',
      size: 128647359,
      downloadUrl: `${baseUrl}/SyntaxDesk-0.1.5.AppImage`,
      sha256: null,
    },
    {
      name: 'syntaxdesk_0.1.5_amd64.deb',
      size: 104468696,
      downloadUrl: `${baseUrl}/syntaxdesk_0.1.5_amd64.deb`,
      sha256: null,
    },
    {
      name: 'latest-mac.yml',
      size: 500,
      downloadUrl: `${baseUrl}/latest-mac.yml`,
      sha256: null,
    },
  ];

  assert.equal(
    selectPlatformReleaseAsset(assets, 'darwin', 'arm64')?.name,
    'SyntaxDesk-0.1.5-arm64.dmg'
  );
  assert.equal(
    selectPlatformReleaseAsset(assets, 'darwin', 'x64')?.name,
    'SyntaxDesk-0.1.5.dmg'
  );
  assert.equal(
    selectPlatformReleaseAsset(assets, 'win32', 'x64')?.name,
    'SyntaxDesk.Setup.0.1.5.exe'
  );
  assert.equal(
    selectPlatformReleaseAsset(assets, 'linux', 'x64')?.name,
    'SyntaxDesk-0.1.5.AppImage'
  );
});

test('validateOfficialReleaseAssetUrl 与 buildReleaseDownloadUrl 严格校验官方白名单与镜像拼接', () => {
  const officialArm =
    'https://github.com/MindfortisX/SyntaxDesk/releases/download/v0.1.6/SyntaxDesk-0.1.6-arm64.dmg';
  assert.equal(validateOfficialReleaseAssetUrl(officialArm), officialArm);
  assert.equal(buildReleaseDownloadUrl(officialArm, false), officialArm);
  assert.equal(buildReleaseDownloadUrl(officialArm, true), `https://ghfast.top/${officialArm}`);

  assert.throws(() =>
    validateOfficialReleaseAssetUrl(
      'http://github.com/Mindfortisx/SyntaxDesk/releases/download/v0.1.6/SyntaxDesk-0.1.6.dmg'
    )
  );
  assert.throws(() =>
    validateOfficialReleaseAssetUrl(
      'https://evil.example.com/Mindfortisx/SyntaxDesk/releases/download/v0.1.6/SyntaxDesk-0.1.6.dmg'
    )
  );
  assert.throws(() =>
    validateOfficialReleaseAssetUrl(
      'https://github.com/OtherUser/SyntaxDesk/releases/download/v0.1.6/SyntaxDesk-0.1.6.dmg'
    )
  );
  assert.throws(() =>
    validateOfficialReleaseAssetUrl(
      'https://github.com/Mindfortisx/SyntaxDesk/releases/download/v0.1.6/SyntaxDesk-0.1.6.dmg.blockmap'
    )
  );
  assert.throws(() =>
    validateOfficialReleaseAssetUrl(
      'https://github.com/Mindfortisx/SyntaxDesk/releases/download/v0.1.6/..%2Fevil.dmg'
    )
  );
});

test('ensurePreUpdateBackup 生成脱敏升级前快照并严格滚动保留最新 3 份', () => {
  const tmp = makeTempDir('syntaxdesk-preupdate-');
  const dbPath = path.join(tmp.dir, 'syntaxdesk.db');
  const db = createDatabase(dbPath);
  try {
    saveSettings(db, {
      openaiApiKey: 'sk-super-secret-key-should-be-stripped',
      geminiApiKey: 'gemini-secret-12345',
    });

    const baseTime = new Date('2026-12-03T10:00:00Z').getTime();
    for (let i = 0; i < 5; i += 1) {
      const entry = ensurePreUpdateBackup(
        db,
        tmp.dir,
        `0.1.${i}`,
        3,
        new Date(baseTime + i * 2000)
      );
      const snapFull = path.join(tmp.dir, 'backups', 'pre-update', entry.fileName);
      const fakeTime = new Date(baseTime + i * 2000);
      fs.utimesSync(snapFull, fakeTime, fakeTime);
    }

    const backups = listPreUpdateBackups(tmp.dir);
    assert.equal(backups.length, 3);
    assert.ok(backups[0].fileName.startsWith('pre-update-v0.1.4-'));

    const latestSnapPath = path.join(tmp.dir, 'backups', 'pre-update', backups[0].fileName);
    const snapDb = new DatabaseSync(latestSnapPath);
    try {
      const row = snapDb
        .prepare('SELECT value_json FROM settings WHERE key = ?')
        .get('app_settings') as { value_json: string };
      const parsed = JSON.parse(row.value_json) as {
        openaiApiKey?: string;
        geminiApiKey?: string;
      };
      assert.equal(parsed.openaiApiKey, '');
      assert.equal(parsed.geminiApiKey, '');
    } finally {
      snapDb.close();
    }
  } finally {
    db.close();
    tmp.cleanup();
  }
});

test('更新流式下载端到端：SHA-256 校验通过时自动备份并落盘，不匹配时拦截并删除损坏文件', async () => {
  const tmp = makeTempDir('syntaxdesk-updater-e2e-');
  const dbPath = path.join(tmp.dir, 'syntaxdesk.db');
  const db = createDatabase(dbPath);

  const validBytes = Buffer.from('SYNTAXDESK-MOCK-DMG-BINARY-PAYLOAD-V0.1.6'.repeat(256), 'utf8');
  const validSha256 = crypto.createHash('sha256').update(validBytes).digest('hex');
  let serveCorrupted = false;
  let downloadRequestCount = 0;

  const mockServer = await startMockReleaseServer((req, res) => {
    if (req.url === '/releases/latest') {
      const payload = {
        tag_name: 'v0.1.6',
        body: '## 新特性\n- 新增应用内自动检查与一键下载更新',
        published_at: '2026-12-03T12:00:00Z',
        html_url: 'https://github.com/Mindfortisx/SyntaxDesk/releases/tag/v0.1.6',
        assets: [
          {
            name: 'SyntaxDesk-0.1.6-arm64.dmg',
            size: validBytes.length,
            browser_download_url: `${mockServer.origin}/download/SyntaxDesk-0.1.6-arm64.dmg`,
            digest: `sha256:${validSha256}`,
          },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }

    if (req.url === '/download/SyntaxDesk-0.1.6-arm64.dmg') {
      downloadRequestCount += 1;
      let body = validBytes;
      if (serveCorrupted) {
        body = Buffer.from(validBytes);
        body[0] = body[0] ^ 0xff;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  try {
    resetUpdaterStateForTest();

    // 1) 检查最新版本
    const check = await checkLatestRelease({
      currentVersion: '0.1.5',
      platform: 'darwin',
      arch: 'arm64',
      releaseApiUrl: `${mockServer.origin}/releases/latest`,
      allowTestOrigin: mockServer.origin,
    });
    assert.equal(check.hasUpdate, true);
    assert.equal(check.latestVersion, '0.1.6');
    assert.equal(check.matchedAsset?.name, 'SyntaxDesk-0.1.6-arm64.dmg');
    assert.equal(check.matchedAsset?.sha256, validSha256);

    // 2) 正常下载 + 校验通过 + 自动创建升级前快照 + 清理旧包
    const updatesDir = path.join(tmp.dir, 'updates');
    fs.mkdirSync(updatesDir, { recursive: true });
    const staleInstaller = path.join(updatesDir, 'SyntaxDesk-0.1.4-arm64.dmg');
    fs.writeFileSync(staleInstaller, 'old-dmg');

    await startUpdateDownload({
      db,
      dataDir: tmp.dir,
      currentVersion: '0.1.5',
      platform: 'darwin',
      arch: 'arm64',
      assetName: 'SyntaxDesk-0.1.6-arm64.dmg',
      releaseApiUrl: `${mockServer.origin}/releases/latest`,
      allowTestOrigin: mockServer.origin,
    });
    const doneStatus = await waitForActiveUpdateDownload();
    assert.equal(doneStatus.state, 'completed');
    assert.equal(doneStatus.percent, 100);
    assert.ok(doneStatus.backupFileName?.startsWith('pre-update-v0.1.5-'));
    assert.ok(doneStatus.filePath && fs.existsSync(doneStatus.filePath));
    assert.equal(fs.existsSync(staleInstaller), false);
    assert.equal(listPreUpdateBackups(tmp.dir).length, 1);
    assert.equal(downloadRequestCount, 1);

    // 3) 同版本再次触发下载，应直接校验复用已有安装包不再发起网络下载
    await startUpdateDownload({
      db,
      dataDir: tmp.dir,
      currentVersion: '0.1.5',
      platform: 'darwin',
      arch: 'arm64',
      assetName: 'SyntaxDesk-0.1.6-arm64.dmg',
      releaseApiUrl: `${mockServer.origin}/releases/latest`,
      allowTestOrigin: mockServer.origin,
    });
    const reusedStatus = await waitForActiveUpdateDownload();
    assert.equal(reusedStatus.state, 'completed');
    assert.equal(downloadRequestCount, 1);

    // 4) 篡改响应内容导致 SHA-256 不匹配：必须拦截并彻底清理 .part 与最终文件
    fs.unlinkSync(doneStatus.filePath!);
    serveCorrupted = true;
    await startUpdateDownload({
      db,
      dataDir: tmp.dir,
      currentVersion: '0.1.5',
      platform: 'darwin',
      arch: 'arm64',
      assetName: 'SyntaxDesk-0.1.6-arm64.dmg',
      releaseApiUrl: `${mockServer.origin}/releases/latest`,
      allowTestOrigin: mockServer.origin,
    });
    const failedStatus = await waitForActiveUpdateDownload();
    assert.equal(failedStatus.state, 'error');
    assert.match(failedStatus.error ?? '', /SHA-256/);
    assert.equal(fs.existsSync(path.join(updatesDir, 'SyntaxDesk-0.1.6-arm64.dmg')), false);
    assert.equal(fs.existsSync(path.join(updatesDir, 'SyntaxDesk-0.1.6-arm64.dmg.part')), false);
  } finally {
    resetUpdaterStateForTest();
    await mockServer.close();
    db.close();
    tmp.cleanup();
  }
});
