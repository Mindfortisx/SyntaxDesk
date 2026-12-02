import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface StorageConfigFile {
  dataDir: string;
  updatedAt: string;
}

/** 强制收敛目录权限为仅当前用户可读写执行（Windows 平台自动跳过）。 */
export function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod failures on restricted virtual filesystems
    }
  }
}

/** 强制收敛文件权限为仅当前用户可读写（Windows 平台自动跳过）。 */
export function ensureSecureFile(filePath: string): void {
  if (process.platform === 'win32' || !fs.existsSync(filePath)) return;
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures on restricted virtual filesystems
  }
}

/** 返回存储目录持久化配置文件路径（桌面端由主进程指定至 userData，非桌面态可省略）。 */
export function getStorageConfigPath(): string | null {
  const custom = process.env.SYNTAXDESK_STORAGE_CONFIG_PATH;
  if (custom && custom.trim()) {
    return path.resolve(custom.trim());
  }
  return null;
}

/** 校验用户传入的数据存储目录是否合法且远离系统危险根目录。 */
export function validateDataDirPath(targetDir: string): { ok: true; resolved: string } | { ok: false; error: string } {
  const raw = targetDir?.trim() ?? '';
  if (!raw) {
    return { ok: false, error: '存储目录路径不能为空。' };
  }
  if (raw.includes('\0')) {
    return { ok: false, error: '存储目录路径包含非法字符。' };
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, error: '请提供绝对路径（例如 /Users/... 或 D:\\...）。' };
  }

  const resolved = path.resolve(raw);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    return { ok: false, error: '不允许直接使用磁盘根目录作为数据库存储目录。' };
  }

  const normalizedLower = resolved.replace(/\\+/g, '/').toLowerCase();
  const forbiddenExact = new Set(['/var', '/private/var', '/tmp', '/private/tmp', '/home', '/users', 'c:/users']);
  if (forbiddenExact.has(normalizedLower)) {
    return { ok: false, error: `请在该目录下新建或选择具体的子文件夹，勿直接使用顶层目录：${resolved}` };
  }

  const forbiddenPrefixes = [
    '/system',
    '/bin',
    '/sbin',
    '/usr',
    '/etc',
    '/var/db',
    '/var/root',
    '/var/log',
    '/var/vm',
    '/var/run',
    '/var/spool',
    '/private/etc',
    '/private/var/db',
    '/private/var/root',
    '/private/var/vm',
    '/library',
    '/applications',
    '/proc',
    '/sys',
    '/dev',
    'c:/windows',
    'c:/program files',
    'c:/program files (x86)',
    'c:/programdata',
  ];
  for (const prefix of forbiddenPrefixes) {
    if (normalizedLower === prefix || normalizedLower.startsWith(`${prefix}/`)) {
      return { ok: false, error: `不允许选择系统受保护目录：${resolved}` };
    }
  }

  try {
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: '所选路径已存在同名文件，请选择一个文件夹。' };
    }
  } catch {
    return { ok: false, error: '无法访问所选存储目录，请检查权限。' };
  }

  return { ok: true, resolved };
}

/** 读取持久化的自定义数据存储目录，无配置或非法时返回 null。 */
export function readConfiguredDataDir(configPath = getStorageConfigPath()): string | null {
  if (!configPath || !fs.existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Partial<StorageConfigFile>;
    if (!parsed.dataDir || typeof parsed.dataDir !== 'string') return null;
    const checked = validateDataDirPath(parsed.dataDir);
    return checked.ok ? checked.resolved : null;
  } catch {
    return null;
  }
}

/** 将新的自定义数据存储目录写入配置文件，并收敛文件权限。 */
export function writeConfiguredDataDir(targetDir: string, configPath = getStorageConfigPath()): string {
  if (!configPath) {
    throw new Error('当前运行环境未启用存储路径配置持久化，请通过 SYNTAXDESK_DATA_DIR 环境变量指定目录。');
  }
  const checked = validateDataDirPath(targetDir);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  ensureSecureDir(path.dirname(configPath));
  const payload: StorageConfigFile = {
    dataDir: checked.resolved,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(configPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  ensureSecureFile(configPath);
  return checked.resolved;
}

/** 返回默认数据目录（桌面端默认目录优先，其次环境变量，最后工作区 data 目录）。 */
export function getDefaultDataDir(): string {
  const desktopDefault = process.env.SYNTAXDESK_DEFAULT_DATA_DIR;
  if (desktopDefault && desktopDefault.trim()) {
    return path.resolve(desktopDefault.trim());
  }
  const envDir = process.env.SYNTAXDESK_DATA_DIR || process.env.DOCSYNTAX_DATA_DIR;
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  return path.resolve(process.cwd(), 'data');
}

/** 返回当前生效的可写数据目录路径（优先环境变量，其次持久化配置，最后回退工作区 data 目录）。 */
export function getDataDir(): string {
  const envDir = process.env.SYNTAXDESK_DATA_DIR || process.env.DOCSYNTAX_DATA_DIR;
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  const configured = readConfiguredDataDir();
  if (configured) {
    return configured;
  }
  return path.resolve(process.cwd(), 'data');
}

/** 返回当前生效的本地 SQLite 数据库文件路径。 */
export function getDefaultDbPath(): string {
  return path.join(getDataDir(), 'syntaxdesk.db');
}

/** 返回只读资源根目录路径（打包态指向 Electron resourcesPath，开发态指向工作区根目录）。 */
export function getResourcesDir(): string {
  const envDir = process.env.SYNTAXDESK_RESOURCES_DIR;
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  return path.resolve(process.cwd());
}

/** 探测前端构建产物目录（需包含 index.html），未构建时返回 null。 */
export function getClientDistDir(): string | null {
  const candidates = [
    process.env.SYNTAXDESK_CLIENT_DIR,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client'),
    path.resolve(getResourcesDir(), 'dist', 'client'),
    path.resolve(process.cwd(), 'dist', 'client'),
  ].filter((item): item is string => Boolean(item && item.trim()));

  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (fs.existsSync(path.join(resolved, 'index.html'))) {
      return resolved;
    }
  }
  return null;
}

/** 将请求 URL 路径安全映射为静态根目录下的文件路径，阻断目录穿越与空字节注入。 */
export function resolveStaticAssetPath(rootDir: string, urlPathname: string): string | null {
  let decoded = '';
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return null;
  }

  if (decoded.includes('\0')) {
    return null;
  }

  const relPath = decoded.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(rootDir);
  if (!relPath) {
    return path.join(resolvedRoot, 'index.html');
  }

  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }

  return resolvedTarget;
}
