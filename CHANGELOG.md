# Changelog

All notable changes to **SyntaxDesk** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.10] - 2026-12-25

### Added
- **全格式原文档保真阅读（PDF / DOCX / EPUB / HTML / Markdown）**：上传文件原子留存原始文件并默认进入「原文档」视图，顶栏支持随时切换「纯净精读」与老文档补绑原文件；PDF 采用 `pdfjs-dist` 原版高清渲染、离线内置 CMap 与标准字体、大纲目录跳转与适宽/整页缩放；DOCX/EPUB/HTML/Markdown 服务端安全消毒后保真排版，支持 EPUB 章节导航与滚动记忆；存储目录迁移同步拷贝原文件。
- **PDF 精准交互、双栏点句与区域识图**：移植透明文字层防飞选守护与内链/外链热区（支持站内跳转返回栈及桌面端系统浏览器安全打开外链）；新增双栏感知与段落边界切分的「点句」模式；基于真实 DOM `Range.getClientRects()` 实现双击单词像素级底色定位与左栏词表联动高亮；自动识别扫描/乱码页并提供 Canvas 裁图接入框选识图 OCR。

### Security
- **清理生产依赖上游安全告警**：通过 `pnpm-workspace.yaml` 精准配置 `overrides`，将 `hono`（`4.13.28`）、`axios`（`1.23.0`）、`css-what`（`8.1.0`）、`domutils`（`4.1.2`）升级至补丁安全版本，`pnpm audit --prod` 11 条告警全部清零。

## [0.1.9] - 2026-12-22

### Added
- **清晰神经人声三层兜底引擎（Cloud HQ / Edge Neural / macOS 离线高清）**：Edge 神经语音升级至 96kbps MP3 并扩充至 10 款实测可用清晰英美声线；云端语音支持 OpenAI 兼容 `/audio/speech` 与 Google Gemini 原生 TTS（`gemini-3.8-flash-lite-tts` Interactions API + 自动 WAV 封装）；新增 macOS 离线高清/增强人声守护进程（`scripts/mac-tts.swift`），打包时随桌面端内置分发；提供可选「混合模式下自动回落云端 TTS」开关（默认关闭以防意外扣费）。
- **零依赖系统代理隧道与语音诊断面板**：新增 HTTP CONNECT / SOCKS5 零依赖代理客户端，自动探测环境变量、Electron 系统代理及 macOS `scutil` 配置（支持 `NO_PROXY` 与本机回环绕过），并在设置页新增「语音诊断」面板一键检测代理与各语音引擎连通性。
- **伴读栏引擎联动音色与透明降级提示**：右侧伴读栏语音控制联动当前引擎模式与持久化声线/语速配置；发生自动降级时清晰展示原因并支持「重试首选语音」。

### Fixed
- **修复 Edge 语音连接失败、技术文本报错与反复超时**：全量转义 Edge SSML 中的 `&`、`<`、`>`、引号及控制字符以杜绝代码/公式句触发 WebSocket 1007 断连；引入 Happy Eyeballs 错峰代理/直连竞速、连接池存活校验、握手失败即时销毁与 180 秒服务端熔断器（支持 `forceRetry` 立即复位），避免混合模式句句卡顿超时。
- **修复选段朗读永久卡在「合成中…」与长划选等待过久**：前端预取缓存改为引用计数与同步清理，彻底修复快速切句/重读时的 `AbortSignal` 微任务竞态死锁；服务端全链路透传 `AbortSignal` 至队列与底层请求；多句划选自动拆句实现首句快速起播。
- **修复设置页全云端模式保存不便与云端密钥安全隔离**：语音配置区新增就地保存按钮与底部粘性保存栏；禁止将纯文本 LLM 端点（DeepSeek/Ollama/LM Studio/DashScope 等）误复用为 `/audio/speech`，并严格执行跨 Origin 密钥隔离。

## [0.1.8] - 2026-12-06

### Changed / Security & Privacy
- **选中速览默认改为仅本地离线模式（`local_only`）**：首次阅读或未主动授权联网时，不再静默向第三方免费接口（MyMemory / Google）发送未缓存文本；新手向导「先离线体验」亦显式落盘 `local_only`，并在阅读页、伴读浏览器与设置页提供一键切换联网公共翻译与明确状态标识。
- **密钥加密异常如实预警**：系统钥匙串 `safeStorage` 加密失败时拒绝明文写入数据库，并在存在历史明文密钥时于设置页如实展示红色警告而非误报「已保护」。

### Fixed
- **笔记草稿防丢**：搜索与分类切换前自动冲刷未保存草稿；自动或手动保存失败时保留编辑区未落库标题与正文、拦截丢稿切换，并在工具栏展示错误提示与「重试保存」按钮。
- **数据库备份恢复原子回滚**：将原主库及其 SQLite `-wal` / `-shm` 日志迁出与新库替换纳入同一事务级回滚保护，任一步骤失败均按逆序无损迁回原库，杜绝主库路径缺失。
- **模型 API Key 跨服务商隔离**：不仅预设切换，在设置页与首次向导手动修改 Base URL 跨越服务商 Origin 时也自动清空旧 Key（同服务商仅调整路径时保留），服务端连接测试接口同步拦截旧 Key 外发。
- **正文编辑保留章节并重映射收藏原句**：编辑正文时依据块与标题锚点重算章节边界并保持连续可导航，同时按唯一归一化文本重绑已有收藏的 `sentence_id`（已删或无法唯一匹配时保留原句摘录并提示无法定位）。
- **旧网页笔记按精确域名迁移**：修复 `web-site:<host>` 迁移历史 `web:<url>` 笔记时因前缀匹配导致相邻域名（如 `docs.example.org` 与 `docs.example.org.cn`）归错站点的问题。
- **Anki 导出尖括号转义与长文本完整分段**：Anki `#html:true` TSV 导出先对业务字段中的 `<`、`>`、`&` 进行 HTML 实体转义以保留 `std::vector<T>`、`<node>` 等内容与格式化标签；修复快速翻译分段对超过 420 字符的连续无空格文本静默截断尾部的问题。
- **复习中心报错状态、键盘选句与跨日自动备份**：复习队列加载或提交失败时显示独立报错与「重新加载」而非误报今日已清空；正文支持键盘 `Tab`/`Enter`/`Space` 选句且隐藏侧栏增加 `inert` 防焦点陷入；新增跨日自动快照调度器，支持长期驻留或合盖过夜后唤醒时补齐当日自动备份。

## [0.1.7] - 2026-12-04

### Added
- **双侧栏双向收放与跨分辨率自适应布局**：支持一键隐藏/恢复双侧栏（`Mod+\`）、单独收放左/右侧栏（`Mod+[` / `Mod+]`）及设置页快捷键录制与冲突校验；工作台依据容器实测宽度按比例分配各栏宽度（单侧边栏可调节至 `45%`、保护中栏最小阅读宽度并在极窄视口自动收起最外侧栏），纯文本阅读器支持舒适 / 宽幅 / 满宽三档排版切换。
- **四栏（词汇 / 阅读 / 语法 / 笔记）自由排布与零刷新重排**：新增布局弹出面板（4 套预设、排序微调与一键重置）及栏位标题拖拽换位，统一通过 CSS `order` 零重载保持 `<webview>` 页面状态不刷新；笔记栏支持底部、左侧、右侧自由停靠并在切换前自动抢存。
- **笔记分栏双向光标跟踪与侧栏上下分栏**：Markdown 编辑器光标移动自动滚动并高亮预览区对应块与列表项，点击预览块反向定位编辑光标；笔记停靠左侧/右侧或窄宽笔记库启用分栏时自动切换为可调比例的上下垂直分栏。
- **原网页伴读连续笔记与翻页路标跳转**：站内翻页持续绑定同一书架文档或同域 `web-site:<host>` 笔记（兼容自动迁移历史 `web:<url>` 笔记），翻页时自动追加或原地更新 `> 📍 [Title](url)` 页签标记并支持手动标页，点击路标可在伴读浏览器或笔记库直接跳转到目标原页。
- **原网页伴读框选区域识图**：伴读工具栏新增「识图」按钮与 `Mod+Shift+X` 全局/网页内快捷键（不向原网页图片注入悬浮角标），拖拽框选论文图片、表格或日志区域后默认执行 macOS Vision 离线极速提字，同一截图免重框即可一键切换 AI 表格（还原 Markdown 表格+要点）、AI 日志（等宽代码块+解析）与 AI 图解，结果支持自由局部划选后送入左右伴读或直接插入当前笔记。
- **宽屏书架页多列布局与筛选优化**：书架容器放宽至 `1800px`、固定左侧粘性导入卡，右侧扩展为 `1 -> 2 -> 3` 列等高卡片网格，并新增标题/来源即时搜索与来源类型筛选胶囊。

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
