import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

/** 通过已安装的 Vite 间接解析内置 esbuild 模块，避免新增独立构建依赖。 */
function loadEsbuild() {
  const rootRequire = createRequire(import.meta.url);
  const viteEntry = rootRequire.resolve('vite');
  const viteRequire = createRequire(viteEntry);
  return viteRequire('esbuild');
}

/** 将后端 TypeScript 源码打包为独立 ESM 单文件，并拷贝 PDF.js Worker 到产物目录。 */
async function buildServer() {
  const esbuild = loadEsbuild();
  const outDir = path.join(rootDir, 'dist', 'server');
  const outFile = path.join(outDir, 'index.mjs');

  await fs.mkdir(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'server', 'index.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['node:*'],
    sourcemap: false,
    logLevel: 'info',
    banner: {
      js: "import { createRequire as __syntaxdeskCreateRequire } from 'node:module'; const require = __syntaxdeskCreateRequire(import.meta.url);",
    },
  });

  const workerSrc = path.join(
    rootDir,
    'node_modules',
    'pdfjs-dist',
    'legacy',
    'build',
    'pdf.worker.mjs'
  );
  const workerDest = path.join(outDir, 'pdf.worker.mjs');
  await fs.copyFile(workerSrc, workerDest);

  // 将 pdfjs-dist 离线 cmaps 与开源 standard_fonts 复制到 dist/client/pdfjs（不触碰 src/public/build）
  const pdfjsRoot = path.join(rootDir, 'node_modules', 'pdfjs-dist');
  const clientPdfjsDir = path.join(rootDir, 'dist', 'client', 'pdfjs');
  for (const assetDir of ['cmaps', 'standard_fonts']) {
    const srcDir = path.join(pdfjsRoot, assetDir);
    const destDir = path.join(clientPdfjsDir, assetDir);
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.cp(srcDir, destDir, { recursive: true });
  }

  console.log('[SyntaxDesk Build] 后端单文件打包完成:', path.relative(rootDir, outFile));
}

buildServer().catch((err) => {
  console.error('[SyntaxDesk Build] 后端打包失败:', err);
  process.exit(1);
});
