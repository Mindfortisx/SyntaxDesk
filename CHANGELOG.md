# Changelog

All notable changes to **SyntaxDesk** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
