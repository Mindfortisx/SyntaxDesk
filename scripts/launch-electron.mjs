import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
// 通过 electron 包导出直接定位真实可执行文件，避免 Windows 上 spawn electron.cmd 报 EINVAL
const electronBin = require('electron');
const mainEntry = path.join(rootDir, 'electron', 'main.cjs');

/** 异步延时指定毫秒数。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询检测本地后端与 Vite 前端服务是否准备就绪。 */
async function waitForUrl(url, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // still starting
    }
    await sleep(300);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

/** 等待本地前后端启动完成后拉起 Electron 桌面客户端。 */
async function main() {
  console.log('[SyntaxDesk Desktop] 等待本地前后端服务就绪...');
  await Promise.all([
    waitForUrl('http://127.0.0.1:3001/api/health'),
    waitForUrl('http://127.0.0.1:5173/'),
  ]);

  console.log('[SyntaxDesk Desktop] 启动桌面窗口...');
  const child = spawn(electronBin, [mainEntry], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  /** 将宿主进程的退出信号跨平台转发给 Electron 子进程。 */
  const forwardSignal = (sig) => {
    if (!child.killed) {
      if (process.platform === 'win32') {
        child.kill();
      } else {
        child.kill(sig);
      }
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[SyntaxDesk Desktop] 启动失败:', err);
  process.exit(1);
});
