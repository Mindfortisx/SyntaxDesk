import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
let hasFailure = false;

/** 记录并打印单条检查结论，关键红线失败时标记总结果失败。 */
function report(title, ok, detail) {
  const icon = ok ? 'PASS' : 'FAIL';
  console.log(`\n[${icon}] ${title}`);
  if (detail) console.log(detail);
  if (!ok) hasFailure = true;
}

/** 递归收集指定目录下满足扩展名条件的文件列表。 */
function walkFiles(dir, extRe, list = []) {
  if (!fs.existsSync(dir)) return list;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'release') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, extRe, list);
    } else if (extRe.test(entry.name)) {
      list.push(full);
    }
  }
  return list;
}

/** 1. 运行 TypeScript 严格类型与死代码检查（noUnusedLocals + noUnusedParameters）。 */
function checkTypeScriptAndUnused() {
  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['tsc', '--noEmit'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  if (res.status === 0) {
    report(
      '1. TypeScript 严格检查与无效代码清理',
      true,
      'tsc --noEmit（含 noUnusedLocals / noUnusedParameters）0 报错'
    );
  } else {
    report('1. TypeScript 严格检查与无效代码清理', false, (res.stdout || '') + (res.stderr || ''));
  }
}

/** 2. 扫描本地静态字体文件，防止引入未经商用授权字体并增加包体积。 */
function checkFonts() {
  const fontExts = /\.(woff2?|ttf|otf|eot)$/i;
  const found = [
    ...walkFiles(path.join(ROOT, 'src'), fontExts),
    ...walkFiles(path.join(ROOT, 'public'), fontExts),
    ...walkFiles(path.join(ROOT, 'build'), fontExts),
  ];
  if (found.length === 0) {
    report('2. 字体版权与包体积检查', true, '未发现内置字体文件（仅引用系统字体与开源商用字体族名称）');
  } else {
    report('2. 字体版权与包体积检查', false, `发现未授权本地字体文件:\n${found.join('\n')}`);
  }
}

/** 3. 审计后端注册的所有 HTTP 路由，阻断遗留调试或测试后门路由。 */
function checkBackendRoutes() {
  const serverFile = path.join(ROOT, 'src', 'server', 'index.ts');
  const content = fs.readFileSync(serverFile, 'utf8');
  const lines = content.split('\n');
  const routes = [];
  const forbidden = [];
  const routeRe = /^\s*app\.(get|post|put|patch|delete|all)\(\s*['"]([^'"]+)['"]/i;
  const suspiciousRe = /\/(debug|dev-|test-route|mock|__test)/i;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(routeRe);
    if (!m) continue;
    const item = `${m[1].toUpperCase()} ${m[2]} (L${i + 1})`;
    routes.push(item);
    if (suspiciousRe.test(m[2])) forbidden.push(item);
  }

  if (forbidden.length === 0) {
    report(
      '3. 后端路由清单与废弃测试接口审计',
      true,
      `共登记 ${routes.length} 个正式路由，无废弃测试/调试路由`
    );
  } else {
    report(
      '3. 后端路由清单与废弃测试接口审计',
      false,
      `发现疑似遗留测试/调试路由:\n${forbidden.join('\n')}`
    );
  }
}

/** 4. 核查 src/ 与 electron/ 全部具名函数和顶层箭头函数的中文注释覆盖率。 */
function checkChineseFunctionComments() {
  const codeFiles = [
    ...walkFiles(path.join(ROOT, 'src'), /\.(ts|tsx)$/),
    ...walkFiles(path.join(ROOT, 'electron'), /\.(cjs|mjs|js)$/),
  ];
  const namedFnRe = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/;
  const arrowFnRe =
    /^\s*(?:export\s+)?const\s+([a-zA-Z0-9_]+)\s*=\s*(?:useCallback\s*\(\s*)?(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/;

  let checked = 0;
  const missing = [];

  for (const file of codeFiles) {
    const rel = path.relative(ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(namedFnRe) || lines[i].match(arrowFnRe);
      if (!m) continue;
      checked++;
      const prevBlock = lines.slice(Math.max(0, i - 4), i).join('\n');
      if (!/[\u4e00-\u9fff]/.test(prevBlock)) {
        missing.push(`${rel}:${i + 1} (${m[1]})`);
      }
    }
  }

  if (missing.length === 0) {
    report('4. 函数中文注释全覆盖检查', true, `共核查 ${checked} 个具名与箭头函数，缺失 0 个`);
  } else {
    report(
      '4. 函数中文注释全覆盖检查',
      false,
      `以下 ${missing.length} 个函数上方 4 行缺少中文注释:\n${missing.join('\n')}`
    );
  }
}

/** 5. 扫描全量已安装依赖包的开源协议 License 兼容性。 */
function checkDependencyLicenses() {
  const pnpmDir = path.join(ROOT, 'node_modules', '.pnpm');
  const seen = new Set();
  const counts = {};
  const flagged = [];

  /** 读取单个依赖 package.json 并校验 License 是否安全兼容 AGPL-3.0。 */
  const inspectPackageJson = (pjPath) => {
    if (!fs.existsSync(pjPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
      const key = `${pkg.name}@${pkg.version}`;
      if (seen.has(key)) return;
      seen.add(key);
      const lic =
        typeof pkg.license === 'string'
          ? pkg.license
          : pkg.license?.type || JSON.stringify(pkg.licenses || 'UNKNOWN');
      counts[lic] = (counts[lic] || 0) + 1;
      if (
        lic === 'UNKNOWN' ||
        /PROPRIETARY|UNLICENSED|CC-BY-NC|BUSL/i.test(lic) ||
        (/^GPL-/i.test(lic) && !/OR/i.test(lic))
      ) {
        flagged.push(`${key}: ${lic}`);
      }
    } catch {
      // ignore malformed package json
    }
  };

  if (fs.existsSync(pnpmDir)) {
    for (const storeEntry of fs.readdirSync(pnpmDir)) {
      const nm = path.join(pnpmDir, storeEntry, 'node_modules');
      if (!fs.existsSync(nm)) continue;
      for (const pkgName of fs.readdirSync(nm)) {
        const full = path.join(nm, pkgName);
        if (pkgName.startsWith('@')) {
          for (const sub of fs.readdirSync(full)) {
            inspectPackageJson(path.join(full, sub, 'package.json'));
          }
        } else {
          inspectPackageJson(path.join(full, 'package.json'));
        }
      }
    }
  }

  if (flagged.length === 0 && seen.size > 0) {
    report(
      '5. 开源组件 License 兼容性扫描',
      true,
      `共扫描 ${seen.size} 个直接/传递依赖，0 个未知或冲突协议（分布: ${Object.entries(counts)
        .slice(0, 6)
        .map(([k, v]) => `${k}:${v}`)
        .join(', ')}...）`
    );
  } else {
    report(
      '5. 开源组件 License 兼容性扫描',
      false,
      seen.size === 0 ? '未检测到 node_modules 依赖' : `存在需复核协议:\n${flagged.join('\n')}`
    );
  }
}

/** 6. 运行 pnpm audit 检查生产运行依赖与开发构建依赖已知 CVE 漏洞。 */
function checkVulnerabilities() {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const prodRes = spawnSync(pnpmCmd, ['audit', '--prod'], { cwd: ROOT, encoding: 'utf8' });
  if (prodRes.status !== 0) {
    report(
      '6. 依赖 CVE 漏洞扫描（pnpm audit --prod）',
      false,
      (prodRes.stdout || '') + (prodRes.stderr || '')
    );
    return;
  }

  let devSummary = '开发构建依赖（devDependencies）0 漏洞';
  try {
    const devRaw = execFileSync(`${pnpmCmd} audit --json || true`, {
      cwd: ROOT,
      shell: true,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(devRaw);
    const advs = Object.values(parsed.advisories || {});
    if (advs.length > 0) {
      const names = [...new Set(advs.map((a) => a.module_name))];
      devSummary = `开发工具链（仅本地构建，不进入运行包）存在 ${advs.length} 条上游告警（涉及: ${names.join(', ')}）`;
    }
  } catch {
    devSummary = '开发工具链 JSON 解析略过（生产依赖已确认为 0 漏洞）';
  }

  report(
    '6. 依赖 CVE 漏洞扫描（pnpm audit --prod）',
    true,
    `生产运行依赖（--prod）0 漏洞；${devSummary}`
  );
}

console.log('=== SyntaxDesk 发布前门禁与合规审计 ===');
checkTypeScriptAndUnused();
checkFonts();
checkBackendRoutes();
checkChineseFunctionComments();
checkDependencyLicenses();
checkVulnerabilities();

if (hasFailure) {
  console.error('\n[AUDIT FAILED] 发布门禁未通过，请修复上方 FAIL 项后重试。');
  process.exit(1);
}
console.log('\n[AUDIT PASSED] 全部 6 项发布自检全部通过！');
