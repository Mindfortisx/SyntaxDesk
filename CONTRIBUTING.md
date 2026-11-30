# Contributing to SyntaxDesk

感谢你对 **SyntaxDesk** 的关注！欢迎提交 Issue、改进文档或发起 Pull Request。

## 开发环境要求

- **Node.js** `>= 22.13.0`（项目依赖内置 `node:sqlite`）
- **pnpm** `>= 9`

## 本地开发常用命令

```bash
# 安装依赖
pnpm install

# 启动完整桌面开发模式（API + Vite + Electron）
pnpm desktop

# 启动纯浏览器开发模式
pnpm dev

# 类型检查（推荐包含未使用变量/参数检查）
npx tsc --noEmit --noUnusedLocals --noUnusedParameters

# 运行单元测试
pnpm test

# 全量生产构建（前端 + 后端单文件 + 类型检查）
pnpm build
```

## 代码规范与约束

1. **保持简洁（Ponytail / YAGNI）**：优先做最小完备改动，避免不必要的抽象层与冗余依赖包；切勿随意新增运行时依赖。
2. **注释规范**：所有新增或修改的具名函数与导出的接口建议附带简明中文注释，重点说明意图与边界条件。
3. **跨平台兼容**：
   - 不要在 `package.json` 脚本中使用仅限 Unix 的语法（如 `ENV=1 cmd`），保持 Windows PowerShell / cmd、macOS、Linux 原生可执行；
   - 文件路径与入口判断统一使用 `node:path` 与 `pathToFileURL`，数据目录统一通过 `src/server/paths.ts` 的 `getDataDir()` 解析。
4. **安全底线**：
   - 本地服务默认绑定 `127.0.0.1`；
   - 网络抓取入口必须经过 `src/server/services/ingest.ts` 的 SSRF 校验；
   - Markdown / HTML 渲染必须经过 XSS 过滤；
   - 提交代码前务必检查 `git status`，绝不提交任何 `data/*.db`、`.env` 或个人 API Key。

## Pull Request 流程

1. Fork 本仓库并从 `main` 创建特性分支（如 `feat/your-feature` 或 `fix/issue-desc`）。
2. 完成修改后，在本地确保 `pnpm test`、`npx tsc --noEmit --noUnusedLocals --noUnusedParameters` 与 `pnpm build` 全部通过。
3. 填写 PR 模板中的变更说明与验证记录并提交审核。

## 贡献者授权声明

向本仓库提交 Pull Request 即表示你对所提交代码拥有合法权利，并同意项目维护者在 [AGPL-3.0](./LICENSE) 及商业双授权模式下共同分发该贡献。
