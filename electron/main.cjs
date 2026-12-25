const { app, BrowserWindow, dialog, ipcMain, nativeImage, safeStorage, session, shell, webContents } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

app.setName('SyntaxDesk');

let embeddedServer = null;
let serverModuleExports = null;
let ipcRegistered = false;

/** 解析当前 Electron 持久化存储目录配置文件路径（userData/storage-config.json）。 */
function getDesktopStorageConfigPath() {
  return path.join(app.getPath('userData'), 'storage-config.json');
}

/** 从 storage-config.json 读取有效的自定义数据库目录。 */
function readDesktopConfiguredDataDir() {
  const cfgPath = getDesktopStorageConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (raw && typeof raw.dataDir === 'string' && path.isAbsolute(raw.dataDir.trim())) {
      return path.resolve(raw.dataDir.trim());
    }
  } catch {
    // ignore malformed storage-config.json
  }
  return null;
}

/** 定位打包后后端 ESM 入口路径（优先从 app.asar.unpacked 加载以确保动态导入正常）。 */
function resolvePackagedServerEntry() {
  const rawEntry = path.join(__dirname, '..', 'dist', 'server', 'index.mjs');
  const unpackedEntry = rawEntry.replace('app.asar', 'app.asar.unpacked');
  if (unpackedEntry !== rawEntry && fs.existsSync(unpackedEntry)) {
    return unpackedEntry;
  }
  return rawEntry;
}

/** 解析当前桌面端实际生效的数据目录路径。 */
function resolveActiveDesktopDataDir() {
  const defaultDataDir = path.join(app.getPath('userData'), 'data');
  return (
    process.env.SYNTAXDESK_DATA_DIR ||
    process.env.DOCSYNTAX_DATA_DIR ||
    readDesktopConfiguredDataDir() ||
    defaultDataDir
  );
}

/** 解析 Electron 系统级代理配置（供内嵌后端 Edge TTS 穿透本机代理），不覆盖用户显式设置的环境变量。 */
async function resolveSystemProxyForBackend() {
  const hasExplicitEnv = Boolean(
    process.env.SYNTAXDESK_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
  );
  if (hasExplicitEnv || process.env.SYNTAXDESK_SYSTEM_PROXY) {
    return;
  }
  try {
    const pac = await session.defaultSession.resolveProxy('https://speech.platform.bing.com');
    if (typeof pac !== 'string' || !pac.trim()) return;
    for (const rawEntry of pac.split(';')) {
      const entry = rawEntry.trim();
      if (!entry || /^DIRECT$/i.test(entry)) continue;
      const match = entry.match(/^(PROXY|HTTPS|SOCKS5|SOCKS)\s+([^\s;]+)$/i);
      if (!match) continue;
      const directive = match[1].toUpperCase();
      const endpoint = match[2].trim();
      if (!endpoint) continue;
      if (directive === 'SOCKS5' || directive === 'SOCKS') {
        process.env.SYNTAXDESK_SYSTEM_PROXY = `socks5h://${endpoint}`;
        return;
      }
      if (directive === 'HTTPS') {
        process.env.SYNTAXDESK_SYSTEM_PROXY = `https://${endpoint}`;
        return;
      }
      process.env.SYNTAXDESK_SYSTEM_PROXY = `http://${endpoint}`;
      return;
    }
  } catch {
    // 系统代理解析失败时静默回退给后端自行探测（如 macOS scutil）或直连
  }
}

/** 在桌面独立打包模式下启动内嵌 Hono 后端与静态前端托管服务，并接入系统钥匙串加密。 */
async function startEmbeddedBackend() {
  await resolveSystemProxyForBackend();
  const defaultDataDir = path.join(app.getPath('userData'), 'data');
  process.env.SYNTAXDESK_STORAGE_CONFIG_PATH = getDesktopStorageConfigPath();
  process.env.SYNTAXDESK_DEFAULT_DATA_DIR = defaultDataDir;
  process.env.SYNTAXDESK_APP_VERSION = app.getVersion();
  process.env.SYNTAXDESK_ARCH = process.arch;

  if (!process.env.SYNTAXDESK_DATA_DIR && !process.env.DOCSYNTAX_DATA_DIR) {
    process.env.SYNTAXDESK_DATA_DIR = readDesktopConfiguredDataDir() || defaultDataDir;
  }
  process.env.SYNTAXDESK_RESOURCES_DIR = app.isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');
  process.env.SYNTAXDESK_CLIENT_DIR = path.join(__dirname, '..', 'dist', 'client');

  const serverEntry = resolvePackagedServerEntry();
  const mod = await import(pathToFileURL(serverEntry).href);
  serverModuleExports = mod;

  if (typeof mod.registerSecretCipher === 'function' && safeStorage.isEncryptionAvailable()) {
    mod.registerSecretCipher({
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (cipherB64) => safeStorage.decryptString(Buffer.from(cipherB64, 'base64')),
    });
  }

  embeddedServer = await mod.startServer({
    host: '127.0.0.1',
    port: Number(process.env.PORT ?? 3001),
    fallbackToRandomPort: true,
    staticDir: process.env.SYNTAXDESK_CLIENT_DIR,
  });
  return embeddedServer.url;
}

/** 校验并规整区域截图矩形坐标（长宽限制在 8 到 8000 CSS 像素之间）。 */
function sanitizeCaptureRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Math.round(Number(rect.x));
  const y = Math.round(Number(rect.y));
  const width = Math.round(Number(rect.width));
  const height = Math.round(Number(rect.height));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (x < 0 || y < 0 || width < 8 || height < 8 || width > 8000 || height > 8000) {
    return null;
  }
  return { x, y, width, height };
}

/** 注册桌面端受控文件对话框、目录打开、区域截图与应用重启 IPC 通道。 */
function registerDesktopIpcHandlers() {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.handle('syntaxdesk:select-directory', async (_event, defaultPath) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const res = await dialog.showOpenDialog(win, {
      title: '选择数据库存放文件夹',
      defaultPath: typeof defaultPath === 'string' && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('syntaxdesk:save-backup-file', async (_event, defaultName, encrypted) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const ext = encrypted ? 'sdbackup' : 'db';
    const res = await dialog.showSaveDialog(win, {
      title: encrypted ? '保存加密备份 (.sdbackup)' : '保存脱敏数据库备份 (.db)',
      defaultPath: typeof defaultName === 'string' ? defaultName : `SyntaxDesk-Backup.${ext}`,
      filters: [
        encrypted
          ? { name: 'SyntaxDesk 加密备份', extensions: ['sdbackup'] }
          : { name: 'SQLite 数据库', extensions: ['db'] },
      ],
    });
    if (res.canceled || !res.filePath) return null;
    return res.filePath;
  });

  ipcMain.handle('syntaxdesk:select-backup-file', async () => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const res = await dialog.showOpenDialog(win, {
      title: '选择要导入恢复的备份文件',
      properties: ['openFile'],
      filters: [
        { name: 'SyntaxDesk 备份或数据库', extensions: ['sdbackup', 'db'] },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('syntaxdesk:open-in-folder', async (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    const resolved = path.resolve(targetPath.trim());
    if (!fs.existsSync(resolved)) return false;
    if (fs.statSync(resolved).isDirectory()) {
      await shell.openPath(resolved);
    } else {
      shell.showItemInFolder(resolved);
    }
    return true;
  });

  ipcMain.handle('syntaxdesk:open-installer', async (_event, targetPath) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false };
    const updatesDir = path.resolve(resolveActiveDesktopDataDir(), 'updates');
    const resolved = path.resolve(targetPath.trim());
    const rel = path.relative(updatesDir, resolved);
    if (
      !rel ||
      rel.startsWith('..') ||
      path.isAbsolute(rel) ||
      !/\.(dmg|exe|AppImage|deb)$/i.test(resolved)
    ) {
      return { ok: false };
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return { ok: false };
    }
    if (process.platform === 'linux') {
      shell.showItemInFolder(resolved);
      return { ok: true, action: 'reveal' };
    }
    const errMsg = await shell.openPath(resolved);
    if (errMsg) {
      shell.showItemInFolder(resolved);
      return { ok: true, action: 'reveal' };
    }
    return { ok: true, action: 'open' };
  });

  ipcMain.handle('syntaxdesk:open-external', async (_event, rawUrl) => {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const parsed = new URL(rawUrl.trim());
      if (
        parsed.protocol !== 'https:' ||
        parsed.hostname.toLowerCase() !== 'github.com' ||
        !/^\/mindfortisx\/syntaxdesk(\/|$)/i.test(parsed.pathname)
      ) {
        return false;
      }
      await shell.openExternal(parsed.toString());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('syntaxdesk:relaunch-app', async () => {
    if (embeddedServer) {
      try {
        await embeddedServer.close();
      } catch {
        // ignore close failure
      }
      embeddedServer = null;
    }
    if (serverModuleExports && typeof serverModuleExports.closeSharedDb === 'function') {
      try {
        serverModuleExports.closeSharedDb();
      } catch {
        // ignore
      }
    }
    app.relaunch();
    app.exit(0);
    return true;
  });

  ipcMain.handle('syntaxdesk:capture-region', async (event, payload) => {
    const safeRect = sanitizeCaptureRect(payload && payload.rect);
    if (!safeRect) return null;

    let targetImg = null;
    const guestId = payload && payload.webviewContentsId;
    if (typeof guestId === 'number' && Number.isInteger(guestId)) {
      const guest = webContents.fromId(guestId);
      if (
        guest &&
        !guest.isDestroyed() &&
        guest.hostWebContents &&
        guest.hostWebContents.id === event.sender.id
      ) {
        try {
          targetImg = await guest.capturePage(safeRect);
        } catch {
          targetImg = null;
        }
      }
    }

    if ((!targetImg || targetImg.isEmpty()) && payload && payload.hostRect) {
      const safeHostRect = sanitizeCaptureRect(payload.hostRect);
      if (safeHostRect && event.sender && !event.sender.isDestroyed()) {
        try {
          targetImg = await event.sender.capturePage(safeHostRect);
        } catch {
          targetImg = null;
        }
      }
    }

    if (!targetImg || targetImg.isEmpty()) {
      return null;
    }

    const size = targetImg.getSize();
    return {
      imageBase64: targetImg.toPNG().toString('base64'),
      width: size.width,
      height: size.height,
    };
  });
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

  // 拦截主窗口 target="_blank" 外链：仅放行 http/https/mailto 交由系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(String(url || '').trim());
      if (
        parsed.protocol === 'https:' ||
        parsed.protocol === 'http:' ||
        parsed.protocol === 'mailto:'
      ) {
        shell.openExternal(parsed.toString()).catch(() => {});
      }
    } catch {
      // 忽略无效 URL 或危险协议
    }
    return { action: 'deny' };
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
  registerDesktopIpcHandlers();
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  if (process.platform === 'darwin' && fs.existsSync(iconPath)) {
    try {
      const dockIcon = nativeImage.createFromPath(iconPath);
      if (!dockIcon.isEmpty()) {
        app.dock?.setIcon(dockIcon);
      }
    } catch {
      // ignore dock icon failure
    }
  }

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
  if (serverModuleExports && typeof serverModuleExports.closeSharedDb === 'function') {
    try {
      serverModuleExports.closeSharedDb();
    } catch {
      // ignore db close errors
    }
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
