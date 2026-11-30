# SyntaxDesk

简体中文 | [English](./README.en.md)

[![CI](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/ci.yml/badge.svg)](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/ci.yml)
[![Release](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/release.yml/badge.svg)](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/release.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-amber.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-stone.svg)](https://github.com/MindfortisX/SyntaxDesk/releases)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.13.0-green.svg)](https://nodejs.org/)

**SyntaxDesk** 是一款面向 **技术文档与学术文献** 的**本地优先（Local-First）三栏沉浸英文精读工作台**，专为需要“边看原汁原味技术资料/论文，边攻克长难句语法、专业词汇与体系化笔记沉淀”的开发者和科研学习者设计。

> 架构理念：**先读懂句子结构，再记住词汇语境，最后沉淀成自己的技术笔记与长期记忆。** 所有文章、词库、笔记、学习记录和 API Key 全部保存在你本机的 SQLite 数据库中，无云端账号、无遥测追踪。

---

## 核心特性

- **三栏联动精读界面**：
  - **左栏（核心词汇）**：按本地 ECDICT 词表与难度分级自动过滤超基础词，秒出音标、词性与中文释义；支持单点击查、发音和标记“已掌握”。
  - **中栏（双模阅读区）**：
    - **原网页伴读（桌面端）**：内置真实 Chromium `<webview>` 直接渲染原网页（保留代码高亮、数学公式、表格、侧边栏目录及需要登录/通过人机验证的文档页），支持点击页面任意英文句自动同步左右栏并逐句高亮定位。
    - **纯净阅读**：支持 Markdown、纯文本、HTML 片段、在线文章、Word（`.docx`）、EPUB（`.epub`）及 PDF（文本型 / 扫描版）导入，自动按句切分并保护代码块不误拆。
  - **右栏（句法与语境解析）**：支持 **按需触发**、**随滚随析**、**整页全量预分析**、**纯划选/点击** 四种节奏；逐句拆解主谓宾骨干、从句结构、虚拟/倒装等高阶句法并附带地道翻译。
- **底部阅读笔记抽屉 & 全局笔记库**：
  - 支持在阅读正文与原网页伴读底部随时展开/拖拽高度的 Markdown 笔记抽屉，划选句子一键摘录、AI 语法解析一键转存。
  - 自定义全局快捷键显示/隐藏笔记栏（默认 `⌘J` / `Ctrl+J`，支持任意组合键录制且即时持久化）。
  - 独立「笔记库」双栏管理页，支持关键词与标签检索、关联文档一键跳转回原句、单篇或批量导出标准 Markdown（含 YAML Frontmatter，兼容 Obsidian / Notion）。
- **SM-2 间隔重复复习中心**：收藏重点词汇与语法卡片，按 SM-2 算法每日到期推送复习，支持一键导出 Markdown 与 Anki `.tsv` 牌组。
- **双引擎省流 & 离线/在线朗读**：
  - **混合省流模式**：本地词典 + 微软 Edge 神经语音免费朗读（带本地 MP3 缓存）+ 按需大模型解析。
  - **全云端高质量模式**：支持 OpenAI 兼容接口（DeepSeek / OpenAI / 硅基流动 / 本地 Ollama 等）及 Google Gemini。
- **Chrome / Edge 一键剪藏扩展**：内置位于 `extension/` 目录的 Manifest V3 浏览器伴侣扩展，在浏览器中遇到已登录页或开启 Anubis / Cloudflare 验证的站点（如 `docs.ros.org`），可点一下将正文直接发送到本地 SyntaxDesk。

---

## 安装与使用

### 方式一：下载桌面安装包（推荐，免装 Node.js）

前往 [**GitHub Releases**](https://github.com/MindfortisX/SyntaxDesk/releases) 下载对应系统的构建产物：

| 系统 | 产物文件 | 使用说明 |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon / Intel) | `SyntaxDesk-*-arm64.dmg` / `x64.dmg` | 打开 `.dmg` 将 `SyntaxDesk.app` 拖入「应用程序」文件夹 |
| **Windows** (x64) | `SyntaxDesk-Setup-*.exe`（安装版）<br>`SyntaxDesk-*-win-x64.exe`（免安装便携版） | 安装版按向导安装；便携版双击即可直接运行 |
| **Linux** (x64) | `SyntaxDesk-*.AppImage` / `syntaxdesk_*.deb` | AppImage 赋予执行权限后运行；Ubuntu/Debian 可用 `sudo apt install ./syntaxdesk_*.deb` |

#### 未签名安装包首次运行提示（重要）

由于当前开源发布版本未购买商业代码签名证书，系统首次运行时可能会出现安全拦截提示，属于正常现象：

- **macOS**：如提示“已损坏”或“无法验证开发者”，在终端执行以下命令移除隔离属性后再打开（或在「系统设置 → 隐私与安全性」点击“仍要打开”）：
  ```bash
  xattr -cr /Applications/SyntaxDesk.app
  ```
- **Windows**：若 Microsoft Defender SmartScreen 弹出保护提示，点击 **「更多信息」→「仍要运行」**。
- **Linux (AppImage)**：首次运行需授权可执行权限：
  ```bash
  chmod +x SyntaxDesk-*.AppImage
  ./SyntaxDesk-*.AppImage
  ```

> **提示**：桌面版内置后端会自动将您的阅读库、笔记和设置保存至操作系统标准用户数据目录（如 macOS `~/Library/Application Support/SyntaxDesk/data/syntaxdesk.db`、Windows `%APPDATA%\SyntaxDesk\data\syntaxdesk.db`、Linux `~/.config/SyntaxDesk/data/syntaxdesk.db`）。首次从旧版升级时会自动无损迁移旧数据库。

---

### 方式二：从源码运行（三端通用）

**环境要求**：
- **Node.js `>= 22.13.0`**（原生使用内置 `node:sqlite`，无需额外编译 C++ 原生模块）
- **pnpm `>= 9`**（项目使用 `pnpm` 管理依赖）

```bash
# 1. 克隆仓库
git clone https://github.com/MindfortisX/SyntaxDesk.git
cd SyntaxDesk

# 2. 安装依赖
pnpm install

# 3. 启动桌面端开发模式（同时启动后端 API + 前端 Vite + Electron 桌面窗口）
pnpm desktop

# 或者仅启动本地 Web 模式（后端 127.0.0.1:3001 + 前端 127.0.0.1:5173）
pnpm dev

# 4. 可选：导入完整 ECDICT 本地词库（约 77 万词条，未导入时也会内置核心高频词）
pnpm dict:init
```

**生产构建与本地打包**：

```bash
pnpm build       # 构建前端静态资源、后端单文件与类型检查
pnpm start       # 以生产单服务模式运行（默认监听 http://127.0.0.1:3001）

# 按本机平台打独立安装包（产物输出至 release/）
pnpm dist:mac    # macOS (.dmg)
pnpm dist:win    # Windows (.exe NSIS + Portable)
pnpm dist:linux  # Linux (.AppImage + .deb)
```

---

## 跨平台能力矩阵

| 功能模块 | macOS | Windows | Linux | 说明 |
| :--- | :---: | :---: | :---: | :--- |
| 三栏精读 / 词典查词 / 语法解析 | ✅ | ✅ | ✅ | 开箱即用 |
| 原网页伴读（Chromium `<webview>`） | ✅ | ✅ | ✅ | 桌面端专用 |
| 文本型 PDF / DOCX / EPUB / MD / HTML | ✅ | ✅ | ✅ | 纯 JS/TS 解析，无系统依赖 |
| 笔记抽屉 / 全局笔记库 / 快捷键自定义 | ✅ | ✅ | ✅ | 快捷键自动适配 `⌘` / `Ctrl` |
| SM-2 复习中心 / Anki & Markdown 导出 | ✅ | ✅ | ✅ | 开箱即用 |
| Edge 神经语音 & 云端 TTS 朗读 | ✅ | ✅ | ✅ | 需联网调用语音服务 |
| 扫描版 PDF 离线 OCR (`mac_vision`) | ✅ | — | — | 调用 macOS 原生 Vision 框架（需 Xcode Command Line Tools 的 `swiftc`） |
| 扫描版 PDF 云端多模态 OCR (`cloud_vlm`) | ✅ | 需 Poppler | 需 Poppler | Windows/Linux 需系统安装 `pdftoppm`（见下方） |

### Windows / Linux 扫描版 PDF 云端 OCR 依赖说明

Windows 和 Linux 用户遇到**纯图片扫描件 PDF**时，请在「设置 → 扫描版 PDF OCR 引擎」选择「云端多模态模型 OCR」，并按系统安装 Poppler（`pdftoppm`）：
- **Windows**：`winget install oschwartz10612.Poppler`（安装后重新打开终端或重启应用）
- **Ubuntu / Debian**：`sudo apt install poppler-utils`
- **Fedora**：`sudo dnf install poppler-utils`
- **Arch Linux**：`sudo pacman -S poppler`

*(说明：带文字层的正常技术文档/学术 PDF、Word、EPUB 与网页导入均不需要安装 Poppler，三端直接可用。)*

---

## 浏览器伴侣扩展（Chrome / Edge）

当目标网页开启了严格的人机验证（如 Anubis / Cloudflare Turnstile）或需要企业内网/账号登录时，推荐使用内置浏览器扩展从已打开页面直接导入正文：

1. 打开 `chrome://extensions/`（或 `edge://extensions/`），开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选中项目下的 `extension/` 文件夹。
3. 在浏览器中打开目标文档页，待正文加载完毕后点击 **SyntaxDesk 一键精读助手** 图标即可导入。
   - 若您使用的是**已打包的桌面客户端**（非 `pnpm dev`），请展开扩展底部「本地服务地址设置」，将“后端 API 地址”和“前端工作台地址”都改为 `http://127.0.0.1:3001`。

---

## 本地优先与安全设计

- **数据完全本地化**：您的生词本、长难句收藏、个人笔记与大模型 API Key 均存储在本地 SQLite 数据库中，绝不上传至任何第三方统计平台。
- **默认回环监听**：后端默认绑定 `127.0.0.1`（及 `vite` 开发服务器仅监听本机回环地址），防止局域网未授权访问您的本地笔记与 API Key。
- **SSRF / XSS 防护**：网页抓取服务内置私网/回环/云元数据 IP 及 DNS 重定向阻断；笔记 Markdown 预览经过严格标签与属性白名单过滤。

更多安全说明请参阅 [SECURITY.md](./SECURITY.md)。

---

## 开源许可与商业授权

- **开源协议**：本项目采用 [GNU Affero General Public License v3.0（AGPL-3.0）](./LICENSE) 开源发布。个人学习与开源社区可免费使用；任何对本项目的修改分发或作为网络服务对外提供时，均须遵循 AGPL-3.0 开源同享条款。
- **商业授权（Dual Licensing）**：如需将本项目用于闭源商业分发、集成至闭源商业产品或豁免 AGPL-3.0 开源义务，请通过 [GitHub Issues](https://github.com/Mindfortisx/SyntaxDesk/issues) 联系作者 `@Mindfortisx` 获取单独的商业授权。
- **名称与标识声明**：`SyntaxDesk` 名称与相关标识归原作者所有，第三方衍生版本不得直接使用相同名称对外分发或产生官方归属误导。
- 所使用的全部第三方开源组件及其许可协议清单请参阅 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
- 欢迎查阅 [CONTRIBUTING.md](./CONTRIBUTING.md) 参与贡献，或查看 [CHANGELOG.md](./CHANGELOG.md) 了解版本演进。
