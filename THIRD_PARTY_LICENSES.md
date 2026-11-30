# SyntaxDesk 开源组件与合规说明（Third-Party Licenses）

> 扫描范围：`node_modules` 全量直接与传递依赖（共 **402** 个唯一版本包）、前端字体栈与外部数据源。
> **结论**：所引入的第三方依赖均采用宽松协议，不存在纯独占 GPL/AGPL/SSPL 传染性或未知来源许可证风险（支持本项目自身以 `AGPL-3.0` + 商业双授权发布），且无内置商业版权字库分发文件。

---

## 1. 直接生产依赖（`dependencies`）

| 包名 | 安装版本 | 开源协议 | 用途说明 |
| :--- | :--- | :--- | :--- |
| `@hono/node-server` | `2.1.11` | `MIT` | Hono 的 Node.js HTTP 服务端适配器（已升级修复 `GHSA-rmxm-3fg6-px4f`） |
| `@mozilla/readability` | `0.6.0` | `Apache-2.0` | 网页正文智能提取 |
| `hono` | `4.13.23` | `MIT` | 轻量级本地 REST API 路由与中间件框架 |
| `jszip` | `3.10.2` | `(MIT OR GPL-3.0-or-later)` | EPUB 电子书 ZIP 解压（双许可，本项目按 **MIT** 选用） |
| `linkedom` | `0.18.15` | `ISC` | 服务端 HTML 解析与 DOM 清洗 |
| `lucide-react` | `0.511.0` | `ISC` | 前端线性矢量图标库 |
| `mammoth` | `1.13.0` | `BSD-2-Clause` | Word（`.docx`）文档结构化提取 |
| `marked` | `15.0.12` | `MIT` | Markdown 文本解析（用于文章导入与安全清洗后的笔记预览） |
| `msedge-tts` | `2.1.1` | `MIT` | 微软 Edge 免费神经语音合成客户端 |
| `pdfjs-dist` | `6.5.438` | `Apache-2.0` | PDF 文本层提取与页码解析 |
| `react` | `19.3.1` | `MIT` | 前端 UI 核心框架 |
| `react-dom` | `19.3.1` | `MIT` | 前端 DOM 渲染层 |

---

## 2. 直接开发依赖（`devDependencies`）

| 包名 | 安装版本 | 开源协议 | 用途说明 |
| :--- | :--- | :--- | :--- |
| `@tailwindcss/vite` | `4.3.5` | `MIT` | Tailwind CSS v4 Vite 插件（仅构建期） |
| `@types/node` | `22.20.7` / `24.19.4` | `MIT` | Node.js TypeScript 类型定义 |
| `@types/react` | `19.3.3` | `MIT` | React TypeScript 类型定义 |
| `@types/react-dom` | `19.3.0` | `MIT` | React DOM TypeScript 类型定义 |
| `@vitejs/plugin-react` | `4.7.0` | `MIT` | Vite React 编译插件 |
| `concurrently` | `9.2.5` | `MIT` | 开发态多进程并发启动器 |
| `electron` | `45.5.0` | `MIT` | 桌面端壳与内置 `<webview>` 容器 |
| `electron-builder` | `26.18.0` | `MIT` | 跨平台桌面端安装包打包工具（仅打包构建期） |
| `tailwindcss` | `4.3.5` | `MIT` | 原子化 CSS 编译引擎（仅构建期） |
| `tsx` | `4.23.15` | `MIT` | TypeScript 服务端运行与测试执行器 |
| `typescript` | `5.9.3` | `Apache-2.0` | 静态类型编译器 |
| `vite` | `6.4.6` | `MIT` | 前端构建与热更新工具 |

---

## 3. 全量传递依赖 License 分布（402 个包）

- `MIT`: 296
- `ISC`: 40
- `BSD-2-Clause`: 20
- `Apache-2.0`: 13
- `BSD-3-Clause`: 12
- `BlueOak-1.0.0`: 9（宽松许可，类似 MIT/BSD）
- `MPL-2.0`: 2（`lightningcss`、`lightningcss-darwin-arm64`，仅作为 Vite/Tailwind **构建期 devDependency**，不打入运行时产物）
- `0BSD`: 1
- `BSD`: 1
- `Python-2.0`: 1（构建期依赖）
- `CC-BY-4.0`: 1（`caniuse-lite`，仅构建期浏览器兼容性数据）
- `WTFPL`: 1 / `WTFPL OR ISC`: 1 / `(WTFPL OR MIT)`: 1 / `(MIT OR CC0-1.0)`: 1
- `(MIT AND Zlib)`: 1（`pako`）
- `(MIT OR GPL-3.0-or-later)`: 1（`jszip`，双许可选用 MIT，无传染性）

---

## 4. 字体、数据与外部服务合规提醒（非 npm 依赖）

1. **字体栈**：仓库 **零捆绑字体文件**（无 `.ttf/.otf/.woff/.woff2`），无任何外部 CDN 字体请求。[src/client/index.css](src/client/index.css) 仅声明通用系统默认栈（`system-ui`, `ui-serif`, `ui-monospace`）以及 **SIL Open Font License 1.1** 免费可商用开源字体名（`Source Han Sans SC` / `Noto Sans SC` / `Source Serif 4` / `Source Han Serif SC` / `Noto Serif SC`）。
2. **ECDICT 本地词库**：[src/server/services/dictImport.ts](src/server/services/dictImport.ts) 从 `skywind3000/ECDICT`（MIT）按需流式下载核心词表到本地 `syntaxdesk.db`，不随源码仓库静态打包；若后续计划对外商业分发，建议提前复核 ECDICT 内部分词条释义来源。
3. **公共在线接口**：`msedge-tts`（Edge 神经语音）与 MyMemory / Google 免费翻译端点仅面向本地个人学习场景免配置使用；商业化或大规模分发部署应替换为具备正式商业协议的云端语音与大模型 API。
4. **Windows / Linux 可选外部工具**：扫描版 PDF 云端多模态 OCR 在 Windows / Linux 调用系统外部的 `pdftoppm`（Poppler 工具，GPL 独立命令行工具，不捆绑或静态链接进 SyntaxDesk 安装包）。
