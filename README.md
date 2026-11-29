<div align="center">

# Mize-Notion

**Notion-style local-first notes — where your files stay plain Markdown on your disk.**

**English** | [Tiếng Việt](./README.vi.md)

[![CI](https://github.com/htthong/mize-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/htthong/mize-notion/actions/workflows/ci.yml)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-Workspace-000000?logo=rust&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![SQLite FTS5](https://img.shields.io/badge/Search-SQLite%20FTS5-003B57?logo=sqlite&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)

<br />

![Mize-Notion Workspace Preview](./docs/assets/mize-notion-hero.png)

</div>

---

## Why Mize-Notion?

Write with the comfort of a modern block editor — headings, checklists, toggles, tables, code blocks, images, and nested pages — while everything underneath stays clean, human-readable **Markdown folders** on your computer. Open them in VS Code, track them with Git, back them up anywhere. No cloud lock-in, no mandatory account, and no proprietary database holding your notes hostage.

---

## Key Features

- **Notion-Style Block Editor**
  Powered by BlockNote with a `/` slash menu for headings, checklists, toggles, tables, code blocks, and images. Type `/page` to spawn a real nested sub-page card, navigate long notes with the Table of Contents popover, and switch between Light, Dark, and System themes synced with the native window titlebar.
- **Plain Markdown Folders & Zero Lock-In**
  Each page lives in its own folder (`pages/<slug>_<shortId>/main.md` + `assets/`) with stable IDs so renaming or moving pages never breaks `[[page:id|title]]` links. A built-in file watcher keeps the app synced when you edit files externally.
- **Safe Trash & Orphan Protection**
  Deleted pages move into `.trash/` for one-click restoration. Unlinking a sub-page card from its parent turns it into a top-level page instead of deleting your content.
- **Instant Full-Text Search**
  Indexed with **SQLite FTS5** with Vietnamese diacritic-insensitive folding (~5.5 ms query latency across 1,000 pages) and a fast `Ctrl+K` / `Cmd+K` Command Palette.
- **Floating AI Co-Writer (BYOK)**
  Bring your own API key (OpenAI, OpenRouter, or any OpenAI-compatible gateway). Streams natively from Rust with 9 workspace tools, line-by-line diff previews, explicit confirmation before destructive actions (trash, move, folder rename), multi-session SQLite chat history, and file attachments (PDF, DOCX, XLSX, PPTX, code, and images).
- **GitHub Sync & Pre-Sync Secret Shield**
  Sync directly to your own GitHub repository via the Git Data API (3-SHA state machine) with OAuth Device Flow or Personal Access Token login, a visual conflict diff resolver, per-page `noSync` flags, OS Keychain secret storage, and an automatic **Pre-Sync Secret Scanner** that blocks accidental pushes containing API keys or tokens.

---

## Architecture & Local-First Data Model

![Mize-Notion Local-First Architecture](./docs/assets/mize-notion-architecture.png)

```mermaid
flowchart LR
    UI["React 18 + Vite + BlockNote + Zustand<br/>(MizeClient)"] --> IPC["Tauri v2 IPC<br/>&amp; mize-media://"]
    IPC --> APP["mize-app<br/>(Application Coordinator)"]
    APP --> DOMAIN["mize-domain<br/>(Models, Ports, Markdown Rules)"]
    APP --> STORAGE["mize-storage<br/>(Markdown FS + SQLite FTS5 + Watcher)"]
    APP --> AI["mize-ai<br/>(Streaming, 9 Tools, Doc Extract)"]
    APP --> SYNC["mize-sync-github<br/>(3-SHA Sync, OAuth, Secret Scanner)"]
    STORAGE --> DISK[("Local Disk<br/>pages/ · .trash/ · .mize/cache.db")]
    SYNC --> GH[("GitHub API<br/>Git Data &amp; OAuth")]
```

### On-Disk Layout

```text
pages/
├── ke-hoach-q4_a1b2/
│   └── main.md               # Page "Kế hoạch Q4"
└── tuyen-dung_t5r6/
    ├── main.md               # Sub-page "Tuyển dụng"
    └── assets/               # Images & attachments owned by this page
        └── demo-banner.png
.trash/                       # Soft-deleted pages (one-click restore)
.mize/
├── index.json                # Fast workspace index (auto-rebuildable)
└── cache.db                  # Local SQLite FTS5 search & chat session cache (gitignored)
```

Clean, readable with any text editor, and completely functional even without the app.

---

## Getting Started

### Prerequisites

- **Node.js** 20+ (Node 22 recommended)
- **Rust** stable toolchain (`rustc` & `cargo`)
- **Tauri v2 system dependencies** for your OS ([Tauri Prerequisites](https://v2.tauri.app/start/prerequisites/))

### Run in Development

```bash
npm install
npm run tauri:dev
```

Sample seed notes are included out of the box so you can try `/page`, soft-delete & restore, image pasting, and Command Palette (`Ctrl+K` / `Cmd+K`) right away.

To enable **AI Assistant** or **GitHub Sync**, click **Settings** in the bottom-left corner of the sidebar — API keys and GitHub tokens are stored securely in your OS Keychain (with gitignored local fallback only when needed) and never committed to your workspace.

### Build Desktop Installers

```bash
# Windows (.exe NSIS / .msi) or macOS (.dmg / .app)
npm run tauri:build

# Linux AppImage helper (handles WSL / native builds into dist-linux/)
./scripts/build-linux-appimage.sh
```

---

## Testing & CI/CD

### Run Checks Locally

```bash
# TypeScript typecheck
npm run typecheck

# Frontend unit tests (Vitest)
npm test

# Rust workspace tests (domain, storage, app, ai, sync-github)
cargo test --workspace

# Verify sample seed data consistency
node scripts/verify-seed.mjs
```

### GitHub Actions Workflows

- **[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)** — Runs on pushes to `main` and pull requests into `main` / `production` (`npm run typecheck`, `npm test`, `npm run vite:build`, `cargo test --workspace`).
- **[`.github/workflows/release.yml`](./.github/workflows/release.yml)** — Runs on pushes to `production` (or manual dispatch): executes the full `verify` suite first, then cross-builds Windows, Linux, and macOS installers via `tauri-apps/tauri-action` into a **Draft Release**.

---

## Documentation & Deep Dives

- [Architecture Overview](./docs/architecture/README.md)
- [01 — Architecture Report & ADRs](./docs/architecture/01-architecture-report.md)
- [02 — Rust Core & Tauri IPC Specification](./docs/architecture/02-core-and-ipc-spec.md)
- [03 — GitHub Sync Protocol & Migration Plan](./docs/architecture/03-github-sync-and-migration-plan.md)
- [Product Ideas & Design Decisions](./docs/superpowers/specs/2026-10-04-mize-notion-ideas.md)
- [UI Specification](./docs/superpowers/specs/2026-10-04-ui-spec.md)

---

## License

Released under the [MIT License](./LICENSE).
