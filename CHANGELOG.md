# Changelog

All notable changes to **SyntaxDesk** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
