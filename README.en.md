# SyntaxDesk

[简体中文](./README.md) | English

[![CI](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/ci.yml/badge.svg)](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/ci.yml)
[![Release](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/release.yml/badge.svg)](https://github.com/MindfortisX/SyntaxDesk/actions/workflows/release.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-amber.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-stone.svg)](https://github.com/MindfortisX/SyntaxDesk/releases)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.13.0-green.svg)](https://nodejs.org/)

**SyntaxDesk** is a **local-first, three-pane English deep-reading workbench** built for developers, engineers, and researchers who read technical documentation and academic papers while systematically mastering syntax, domain vocabulary, and structured study notes.

> Core workflow: **Understand sentence structure first, acquire vocabulary in context, and synthesize everything into durable Markdown notes and spaced-repetition flashcards.** Your documents, local dictionary, notes, and API keys stay in a local SQLite database on your machine—no cloud account, no telemetry.

---

## Key Features

- **Three-Pane Synchronized Reading Workspace**:
  - **Left Pane (Context Vocabulary)**: Instant offline lookup powered by an embedded/ECDICT SQLite dictionary with difficulty-level filtering, IPA phonetics, definitions, and one-click "Mastered" tracking.
  - **Center Pane (Dual Reading Modes)**:
    - **Live Web Companion (Desktop)**: Renders the original web page inside an Electron `<webview>` (preserving code blocks, math formulas, sidebars, and authenticated/challenge-protected pages) while syncing sentence clicks to both side panes.
    - **Clean Reader**: Imports URLs, Markdown, plain text, HTML snippets, Word (`.docx`), EPUB (`.epub`), and PDF (text-layer & scanned) with sentence-level segmentation that keeps code blocks intact.
  - **Right Pane (Syntax & Grammar Breakdown)**: Supports **On-Demand**, **Scroll-Stream**, **Full Pre-Analyze**, and **Selection-Only** modes to break down clauses, modifiers, conditionals, inversions, and idiomatic translations.
- **Collapsible Note Drawer & Global Notes Library**:
  - Drag-resizable Markdown drawer anchored at the bottom of both Clean Reader and Web Companion views, with one-click excerpt capture and AI syntax-to-note saving.
  - Customizable global shortcut to toggle the notes drawer (`⌘J` on macOS, `Ctrl+J` on Windows/Linux).
  - Dedicated two-pane Notes Library with tag/full-text search, deep links back to the source sentence, and Obsidian/Notion-compatible Markdown export with YAML frontmatter.
- **SM-2 Spaced Repetition Center**: Review saved vocabulary and grammar cards on schedule, track daily streaks, and export to Markdown or Anki `.tsv`.
- **Hybrid Cost-Saving Engine**: Pairs free local dictionary lookup and Edge neural TTS (with local MP3 caching) with OpenAI-compatible APIs (DeepSeek, OpenAI, Ollama, etc.) or Google Gemini.
- **Chrome / Edge Companion Extension**: Located in `extension/`, allowing one-click clipping from authenticated or anti-bot-protected tabs directly into local SyntaxDesk.

---

## Installation & Quick Start

### Option 1: Prebuilt Desktop Packages (No Node.js Required)

Download the package for your OS from [**GitHub Releases**](https://github.com/MindfortisX/SyntaxDesk/releases):

| OS | Artifacts | Notes |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon / Intel) | `SyntaxDesk-*-arm64.dmg` / `x64.dmg` | Open `.dmg` and drag `SyntaxDesk.app` to Applications |
| **Windows** (x64) | `SyntaxDesk-Setup-*.exe` (Installer)<br>`SyntaxDesk-*-win-x64.exe` (Portable) | Run installer or launch portable executable directly |
| **Linux** (x64) | `SyntaxDesk-*.AppImage` / `syntaxdesk_*.deb` | Run AppImage or install `.deb` via `sudo apt install ./syntaxdesk_*.deb` |

#### Unsigned Build First-Launch Instructions

Because open-source community releases are not signed with commercial Apple/Microsoft certificates yet, your OS may show a security prompt on first launch:

- **macOS**: Remove the quarantine attribute if Gatekeeper warns about an unidentified developer:
  ```bash
  xattr -cr /Applications/SyntaxDesk.app
  ```
- **Windows**: In Microsoft Defender SmartScreen, click **More info → Run anyway**.
- **Linux (AppImage)**: Mark executable before launching:
  ```bash
  chmod +x SyntaxDesk-*.AppImage
  ./SyntaxDesk-*.AppImage
  ```

> **Storage Path**: Packaged desktop apps automatically store `syntaxdesk.db`, TTS cache, and temporary OCR files inside your OS user data directory (`~/Library/Application Support/SyntaxDesk/data/` on macOS, `%APPDATA%\SyntaxDesk\data\` on Windows, `~/.config/SyntaxDesk/data/` on Linux). Legacy databases (`docsyntax.db` / `readcraft.db`) are migrated automatically on first launch.

---

### Option 2: Run from Source (macOS / Windows / Linux)

**Prerequisites**:
- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite`, zero native C++ build toolchain needed)
- **pnpm `>= 9`**

```bash
git clone https://github.com/MindfortisX/SyntaxDesk.git
cd SyntaxDesk

pnpm install

# Launch desktop app in dev mode (API + Vite + Electron)
pnpm desktop

# Or launch browser-only dev mode (http://127.0.0.1:5173)
pnpm dev

# Optional: import the full ECDICT vocabulary database (~770k entries)
pnpm dict:init
```

**Production Build & Packaging**:

```bash
pnpm build       # Bundle client, single-file server, and run typecheck
pnpm start       # Serve production app at http://127.0.0.1:3001

pnpm dist:mac    # Package macOS .dmg
pnpm dist:win    # Package Windows .exe (NSIS + Portable)
pnpm dist:linux  # Package Linux .AppImage + .deb
```

---

## Cross-Platform Feature Matrix

| Feature | macOS | Windows | Linux | Notes |
| :--- | :---: | :---: | :---: | :--- |
| Three-pane reading / dictionary / AI syntax | ✅ | ✅ | ✅ | Out of the box |
| Live Web Companion (`<webview>`) | ✅ | ✅ | ✅ | Desktop app |
| Text PDF / DOCX / EPUB / Markdown / HTML | ✅ | ✅ | ✅ | Pure JS/TS parsers |
| Note Drawer / Notes Library / Custom Shortcuts | ✅ | ✅ | ✅ | Auto-adapts `⌘` / `Ctrl` |
| SM-2 Review Center / Anki & Markdown Export | ✅ | ✅ | ✅ | Out of the box |
| Edge Neural TTS & Cloud OpenAI TTS | ✅ | ✅ | ✅ | Network required |
| Scanned PDF Offline OCR (`mac_vision`) | ✅ | — | — | Uses macOS native Vision framework |
| Scanned PDF Cloud VLM OCR (`cloud_vlm`) | ✅ | Poppler | Poppler | Requires `pdftoppm` on Windows/Linux |

### Poppler (`pdftoppm`) Setup for Scanned PDFs on Windows / Linux

Standard text-based PDFs, DOCX, EPUB, and web imports work out of the box everywhere. For **image-only scanned PDFs** using Cloud VLM OCR on Windows or Linux, install Poppler:

- **Windows**: `winget install oschwartz10612.Poppler`
- **Ubuntu / Debian**: `sudo apt install poppler-utils`
- **Fedora**: `sudo dnf install poppler-utils`
- **Arch Linux**: `sudo pacman -S poppler`

---

## Security & Local Privacy

- All documents, study notes, and LLM API keys are stored locally in SQLite.
- HTTP servers bind exclusively to `127.0.0.1` by default to prevent LAN exposure.
- URL ingestion enforces SSRF protections against loopback, private subnets, cloud metadata IPs, and DNS/redirect bypasses; Markdown rendering sanitizes unsafe HTML/URL schemes.

See [SECURITY.md](./SECURITY.md) and [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for details.

## License & Commercial Licensing

- **Open-Source License**: SyntaxDesk is licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE). Personal use and open-source usage are free; any modified redistribution or network service deployment must comply with AGPL-3.0 copyleft requirements.
- **Commercial License (Dual Licensing)**: If you want to distribute closed-source derivatives, embed SyntaxDesk into proprietary commercial products, or obtain terms without AGPL-3.0 copyleft obligations, please contact `@Mindfortisx` via [GitHub Issues](https://github.com/Mindfortisx/SyntaxDesk/issues) for a commercial license.
- **Trademark Notice**: The `SyntaxDesk` name and branding belong to the original author; third-party derivatives must not use the same name in a way that implies official endorsement.
