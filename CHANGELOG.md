# Changelog

All notable changes to **SyntaxDesk** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.6] - 2026-12-03

### Added
- **应用内更新检测与一键下载安装**：启动后每 24 小时后台静默检查 GitHub Releases 新版本（失败不打扰阅读），顶栏展示柔和琥珀色新版提醒胶囊，支持「忽略此版本」与设置页「版本与软件更新」手动即时检测。
- **升级前自动脱敏快照与 SHA-256 完整性校验**：开始下载更新包前自动在 `backups/pre-update/` 生成脱敏数据库快照（滚动保留最新 3 份）；支持按系统与架构自动匹配官方安装包、国内镜像加速开关、流式进度条与取消下载、文件体积与 SHA-256 哈希校验（不匹配立即拦截并清理残留文件）以及已校验包本地复用。
- **桌面端白名单安全拉起安装向导**：新增受控 Electron IPC 通道，仅允许打开更新目录内的合法安装包及官方 GitHub 发布页外链，支持一键拉起安装向导、定位安装包目录与浏览器兜底下载。

## [0.1.5] - 2026-12-03

### Added
- **跨重启与书架网页阅读记忆体系**：纯文本阅读器自动记忆滚动坐标与锚点句；原网页伴读支持文档级子页面续读、内部滚动容器（ReadTheDocs/Sphinx/VitePress 等）捕获与多阶段定位，并自动探测文档站侧边栏目录总页数以估算整站阅读进度。
- **全新暖纸三栏品牌图标**：更新桌面端应用图标（`build/icon.png`）与网页端 `favicon.svg` / `icon-192.png`。
- **数据库存储配置、密钥加密与备份恢复**：支持桌面端切换数据存储目录（迁移/挂载已有库）、系统钥匙串 `safeStorage` 落盘加密与跨机安全降级、`scrypt + AES-256-GCM` 口令加密 `.sdbackup` 导出/跨机导入（零密钥残留 + 导入前回滚快照）与每日 7 份自动轮转备份。
- **零门槛上手与本地大模型支持**：新增 3 步新手向导、Ollama/LM Studio 本机端点免填 Key 自动检测、示范文章离线精析样例及主流模型服务商预设。
- **发布前门禁审计脚本**：新增 `pnpm run audit:release`，自动核查严格 TS 无用代码、字体合规、后端路由清单、全仓函数中文注释覆盖、依赖 License 与生产依赖 CVE。

### Fixed
- 修复 Electron `<webview>` 因 `src` 跟随实时 URL 引发重复加载报错 `ERR_ABORTED (-3)`。
- 修复返回书架后重进网页文档回到入口页顶部的问题。

## [0.1.4] - 2026-12-01

### Added
- **右侧栏空间自适应分配**：免 AI 即时翻译支持限高滚动与「展开/收起」，存在 AI 句法拆解时自动折叠让位、顶部朗读音色折叠，并在命中专业术语时展示防误读纠偏提示。
- **学术论文专业词汇三层防误读闭环**：新增本机 `term_glossary` 术语库表与 20 条高频易误译学术缩写/多词术语初始种子（如 `LLMs` -> 大型语言模型，优先覆盖通用词典误译）、放开科研缩写与驼峰术语识别、支持左栏单点「AI 查专业义」及手动内联纠偏并永久离线复用。

### Changed
- 将项目开源协议由 `MIT` 切换为 `AGPL-3.0-only`，补充商业双授权说明、贡献者双授权条款与 `SyntaxDesk` 名称保留声明。

## [0.1.3] - 2026-11-30

### Fixed
- 修复从空网页伴读欢迎页首次导航到目标网页时，`webview` 事件监听未能重新挂载导致左侧词汇列表与正文提取停留在 0 的问题，并补充就绪兜底内容同步。

## [0.1.2] - 2026-11-30

### Fixed
- **Linux `.deb` Packaging & Release Publication**: Added `author` email / Linux `.deb` `maintainer` metadata using GitHub noreply email and switched GitHub Release workflow to auto-publish on `v*` tags once all three OS builds pass.

## [0.1.1] - 2026-11-30

### Fixed
- **Web Companion Cleanup on Delete**: Removing a document from the bookshelf now resets associated active reader and Web Companion URL states (`WebBrowserReader` shows an empty URL launcher instead of reopening deleted pages).
- **Academic & Technical Vocabulary Extraction**: Added hyphenated compound splitting, US/UK spelling normalization, academic suffix/prefix root derivation (e.g., `Synergizing` → `synergy`, `interpretability` → `interpret`), and fallback listing for unlisted academic terms while filtering proper names/acronyms; expanded ECDICT import filters.
- **Cross-Platform CI & Release Packaging**: Fixed multi-line test PDF layout for Linux/Windows runners and disabled implicit `electron-builder` publishing (`--publish never`) so GitHub Actions builds and uploads macOS/Windows/Linux artifacts cleanly.

## [0.1.0] - 2026-11-30

### Added
- **Cross-Platform Desktop Packaging**: Full support for **macOS** (`.dmg`), **Windows** (`.exe` NSIS installer & portable), and **Linux** (`.AppImage` & `.deb`) via `electron-builder`, bundled with a self-contained single-file Hono backend and static frontend serving.
- **Cross-Platform Scanned PDF OCR**: Added Poppler (`pdftoppm`) rendering support for Cloud VLM OCR on Windows and Linux alongside native macOS Vision offline OCR.
- **Three-Pane Synchronized Workbench**:
  - Local ECDICT-backed vocabulary lookup with exam-level filtering and mastered-word tracking.
  - Dual center reading modes: Clean Reader (URL, Markdown, text, HTML, DOCX, EPUB, PDF) and Electron Live Web Companion (`<webview>`).
  - Right-pane AI syntax breakdown supporting OpenAI-compatible endpoints and Google Gemini across four analysis modes.
- **Study Notes & Global Shortcuts**:
  - Resizable bottom Markdown note drawer with excerpt capture, AI syntax saving, and custom global toggle shortcut (`⌘J` / `Ctrl+J` by default).
  - Full-page Notes Library with search, tag filtering, source jumping, and Markdown export.
- **SM-2 Spaced Repetition & TTS**: Due-card review center, Anki `.tsv` / Markdown export, and hybrid Edge Neural + Cloud OpenAI TTS with local MP3 caching.
- **Browser Companion Extension**: Chrome / Edge Manifest V3 extension for clipping authenticated or challenge-protected web pages.
- **Open-Source Documentation & Automation**: Added MIT `LICENSE`, bilingual READMEs, `CONTRIBUTING.md`, `SECURITY.md`, issue/PR templates, and cross-platform GitHub Actions CI & Release workflows.
