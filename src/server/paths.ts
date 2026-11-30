import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 返回运行期可写数据目录路径（优先读取环境变量，默认回退工作区 data 目录）。 */
export function getDataDir(): string {
  const envDir = process.env.SYNTAXDESK_DATA_DIR || process.env.DOCSYNTAX_DATA_DIR;
  if (envDir && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  return path.resolve(process.cwd(), 'data');
}

/** 返回默认的本地 SQLite 数据库文件路径。 */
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
