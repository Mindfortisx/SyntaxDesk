const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

app.setName('SyntaxDesk');

let embeddedServer = null;

/** 定位打包后后端 ESM 入口路径（优先从 app.asar.unpacked 加载以确保动态导入正常）。 */
function resolvePackagedServerEntry() {
  const rawEntry = path.join(__dirname, '..', 'dist', 'server', 'index.mjs');
  const unpackedEntry = rawEntry.replace('app.asar', 'app.asar.unpacked');
  if (unpackedEntry !== rawEntry && fs.existsSync(unpackedEntry)) {
    return unpackedEntry;
  }
  return rawEntry;
}

/** 在桌面独立打包模式下启动内嵌 Hono 后端与静态前端托管服务。 */
async function startEmbeddedBackend() {
  if (!process.env.SYNTAXDESK_DATA_DIR && !process.env.DOCSYNTAX_DATA_DIR) {
    process.env.SYNTAXDESK_DATA_DIR = path.join(app.getPath('userData'), 'data');
  }
  process.env.SYNTAXDESK_RESOURCES_DIR = app.isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');
  process.env.SYNTAXDESK_CLIENT_DIR = path.join(__dirname, '..', 'dist', 'client');

  const serverEntry = resolvePackagedServerEntry();
  const { startServer } = await import(pathToFileURL(serverEntry).href);
  embeddedServer = await startServer({
    host: '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
    fallbackToRandomPort: true,
    staticDir: process.env.SYNTAXDESK_CLIENT_DIR,
  });
  return embeddedServer.url;
}

/** 创建并配置 SyntaxDesk 桌面端主窗口（启用 contextIsolation 并挂载 webview 预加载脚本）。 */
function createMainWindow(startUrl) {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  const windowOptions = {
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: 'SyntaxDesk · 技术与学术英文精读工作台',
    backgroundColor: '#faf7f2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  };
  if (process.platform !== 'darwin' && fs.existsSync(iconPath)) {
    windowOptions.icon = iconPath;
  }

  const win = new BrowserWindow(windowOptions);

  win.webContents.on('will-attach-webview', (_event, webPreferences) => {
    webPreferences.preload = path.join(__dirname, 'webview-preload.cjs');
    webPreferences.contextIsolation = true;
    webPreferences.nodeIntegration = false;
  });

  win.loadURL(startUrl);

  const isSmoke =
    process.env.SYNTAXDESK_SMOKE_EXIT === '1' || process.env.DOCSYNTAX_SMOKE_EXIT === '1';
  if (isSmoke) {
    win.webContents.once('did-finish-load', async () => {
      try {
        const res = await fetch(`${startUrl.replace(/\/+$/, '')}/api/health`);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        console.log('[SyntaxDesk Smoke] health OK');
        setTimeout(() => app.quit(), 300);
      } catch (err) {
        console.error('[SyntaxDesk Smoke] health failed:', err);
        app.exit(1);
      }
    });
  }
}

app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        contents.loadURL(url);
      }
      return { action: 'deny' };
    });
  }
});

app.whenReady().then(async () => {
  const isPackagedMode = app.isPackaged || process.env.SYNTAXDESK_PACKAGED === '1';
  let startUrl =
    process.env.SYNTAXDESK_START_URL ||
    process.env.DOCSYNTAX_START_URL ||
    'http://127.0.0.1:5173';

  if (isPackagedMode) {
    try {
      startUrl = await startEmbeddedBackend();
    } catch (err) {
      const detail = err instanceof Error ? err.stack || err.message : String(err);
      console.error('[SyntaxDesk Desktop] 内嵌服务启动失败:', detail);
      dialog.showErrorBox('SyntaxDesk 启动失败', `无法启动本地后端服务：\n\n${detail}`);
      app.exit(1);
      return;
    }
  }

  createMainWindow(startUrl);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(startUrl);
    }
  });
});

app.on('before-quit', async () => {
  if (embeddedServer) {
    try {
      await embeddedServer.close();
    } catch {
      // ignore close errors during shutdown
    }
    embeddedServer = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
