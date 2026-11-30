<div align="center">

# Mize-Notion

**A small, local-first notebook I built for taking notes while doing research.**

**English** | [Tiếng Việt](./README.vi.md)

[![CI](https://github.com/htthong/mize-notion/actions/workflows/ci.yml/badge.svg)](https://github.com/htthong/mize-notion/actions/workflows/ci.yml)
![Tauri v2](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-Workspace-000000?logo=rust&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)

<br />

![Mize-Notion workspace](./docs/assets/mize-notion-hero.png)

</div>

---

I built **Mize-Notion** mostly for my own research workflow — reading papers, jotting down experiment logs, pasting charts or screenshots, and breaking big topics into smaller sub-pages as they grow.

I really enjoy Notion's block-based writing feel, I just didn't want my research notes trapped inside a cloud database. So everything here lives as plain Markdown folders right on my disk: easy to open in VS Code, diff in Git, grep from the terminal, or sync to a private GitHub repo when moving between machines.

---

## What I use it for

- **Writing without friction** — A BlockNote editor where `/` brings up headings, checklists, toggles, tables, code blocks, and images. Typing `/page` creates a real nested sub-page card, and a table-of-contents popover helps me jump around long notes.
- **Plain Markdown folders that don't break** — Every page is just `pages/<slug>_<shortId>/main.md` plus its own `assets/` folder. Because links use stable IDs (`[[page:id|title]]`), renaming or moving pages around doesn't leave dead links behind, and a file watcher updates the app whenever I edit a note outside in VS Code.
- **Forgiving delete & unlink** — Deleted pages go to `.trash/` so I can restore them with one click. Removing a sub-page card from its parent just detaches it to the root instead of throwing away the note.
- **Fast offline search** — Indexed locally with **SQLite FTS5** (Vietnamese diacritic-insensitive, around ~5.5 ms across 1,000 pages) and accessible anywhere with `Ctrl+K` / `Cmd+K`.
- **A quiet AI helper when needed (BYOK)** — Uses my own API key (OpenAI, OpenRouter, or any OpenAI-compatible endpoint) streaming straight from Rust. It can read attached papers/files (`PDF`, `DOCX`, `XLSX`, `PPTX`, code, images), draft or edit notes with a line-by-line diff preview, always asks before destructive actions, and keeps chat sessions in local SQLite.
- **Optional GitHub sync with a safety net** — Syncs notes to a chosen GitHub repo via the Git Data API (3-SHA state machine), lets me mark sensitive notes as `noSync`, stores tokens in the OS Keychain, shows diffs on conflicts, and scans for accidental API keys or tokens before anything leaves my machine.

---

## How notes sit on disk

```text
pages/
├── ke-hoach-q4_a1b2/
│   └── main.md               # Note content + YAML frontmatter
└── tuyen-dung_t5r6/
    ├── main.md               # Nested sub-page
    └── assets/               # Images & attachments for this page only
        └── demo-banner.png
.trash/                       # Soft-deleted notes (one-click restore)
.mize/
├── index.json                # Workspace index (rebuilt automatically if needed)
└── cache.db                  # Local SQLite FTS5 search & chat cache (gitignored)
```

![Mize-Notion local-first architecture](./docs/assets/mize-notion-architecture.png)

<details>
<summary>Under the hood (Rust + Tauri v2 crate map)</summary>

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

</details>

---

## Running it locally

You'll need **Node.js 20+** (Node 22 recommended), **Rust** (`stable`), and the [Tauri v2 system prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS.

```bash
# Run in development
npm install
npm run tauri:dev

# Build desktop installers (.exe / .msi on Windows, .dmg on macOS)
npm run tauri:build

# Build Linux AppImage (works on native Linux or WSL -> dist-linux/)
./scripts/build-linux-appimage.sh
```

There's a small set of sample notes included in `pages/` so you can try `/page`, soft-delete/restore, image pasting, and `Ctrl+K` search right away. If you want AI chat or GitHub sync, open **Settings** at the bottom-left of the sidebar — secrets stay in your OS Keychain (never in `settings.json` or Git).

### Checks & CI

```bash
npm run typecheck             # TypeScript check
npm test                      # Frontend unit tests (Vitest)
cargo test --workspace        # Rust crates & integration tests
node scripts/verify-seed.mjs  # Check sample notes consistency
```

- [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs these checks on pushes to `main` and PRs.
- [`.github/workflows/release.yml`](./.github/workflows/release.yml) runs the full check suite and builds Windows, Linux, and macOS installers into a GitHub **Draft Release** whenever changes land on `production`.

---

## TODO / Roadmap

Things I'm planning to build next, roughly ordered by priority:

### High priority
- [ ] **Multi-language support (i18n)** — Add English UI & AI prompts alongside Vietnamese, with a language switcher in Settings.
- [x] **AI image reading, document render/crop & region capture** — Let the AI inspect images embedded in the current note (`./assets/`) and attached documents (`DOCX`/`PPTX`/`PDF`/`XLSX` with local SHA-256 document cache), render and crop document figures straight into notes, plus capture a selected area/block of a note as an image into chat.
- [ ] **Complete automatic GitHub sync triggers** — Sync automatically on window focus (throttled), on `Ctrl+S`, and flush cleanly before closing the app.
- [ ] **Calendar & daily tasks (separate `tasks/` folder)** — Standalone Markdown task files synced to GitHub without touching `pages/`, two-way links with notes (`[[task:...]]` / `/task` + related tasks footer), and Today / Overdue / Inbox / Month & Week views.
- [ ] **AI scheduling assistant** — Dedicated AI tools to create tasks from natural language, extract action items from the current note, review today's schedule, and reschedule unfinished tasks (with confirmation for destructive changes).

### Medium priority
- [ ] **Empty Trash action in UI** — Wire the existing Rust `empty_trash` command to the sidebar with a two-step confirmation dialog.
- [ ] **GitHub sync engine polish** — Parallel blob pulls, up to 2 non-fast-forward retries, and commit messages summarizing edited page titles.
- [ ] **Review-before-apply diff mode for AI edits** — Option to preview diffs and explicitly click Apply before writing `updateContent` changes to disk.
- [ ] **Multiple AI model profiles** — Save several LLM setups (fast, vision, local Ollama) and switch quickly inside the chat popover.
- [ ] **Per-page version history** — Browse GitHub commit history for the current note, view line diffs, and restore older versions in one click.
- [ ] **`@mention` pages in chat & inline AI** — Pull extra pages into chat context with `@`, and run quick AI actions on highlighted text inside the editor.
- [ ] **Pinned favorites & frontmatter `#tags`** — Pin key pages to the top of the tree and filter by tag in `Ctrl+K`.
- [ ] **Tablet layout polish** — `h-dvh`, smoother portrait/landscape transitions, merged topbar header, touch/stylus-sized controls, and better AI popover placement.
- [ ] **Unified notification system** — Shared notification layer with native OS notifications, an in-app inbox, and optional minimize-to-system-tray background mode for reminders.
- [ ] **Multi-provider AI prompt caching** — Explicit prompt caching for Anthropic/Claude and OpenRouter (`cache_control`), `prompt_cache_key` for OpenAI, and cached-token usage tracking across multi-step tool calls.

### Low priority
- [ ] **Image upload progress & inline retry** — Blur placeholder with `%` progress and an in-block retry button if saving fails.
- [ ] **Editor card & header polish** — `…` menu on `pageCard` (Open / Unlink / Delete) and folder slug hint on title hover.
- [ ] **Manual UI acceptance pass** — End-to-end manual checklist across desktop, tablet, and mobile viewports.
- [ ] **Daily notes & global quick capture** — One-click today note (`YYYY-MM-DD`) and a system-wide shortcut for jotting quick notes to Inbox.
- [ ] **Workspace-wide checklist view** — Scan `- [ ]` checkboxes written inside regular notes into a single filterable list.
- [ ] **Page templates** — Mark any note as a reusable template for meeting notes, weekly plans, or experiment logs.
- [ ] **Tabs or split view** — Open two notes side by side for reference while writing.
- [ ] **Import & Export** — Export pages or subtrees to PDF / HTML / Markdown ZIP (with assets), and import from Notion ZIP or Obsidian vaults.
- [ ] **Mermaid diagrams & LaTeX math** — Render `mermaid` blocks and KaTeX formulas right inside the editor while keeping plain Markdown on disk.
- [ ] **In-app auto-updater** — Signed updates via `tauri-plugin-updater` and GitHub Releases (Windows NSIS & Linux AppImage), with a fallback release link for `.deb`.
- [ ] **Mobile touch polish** — `h-dvh` + safe-area insets, merged mobile header, larger touch targets, toast placement above the bottom tab bar, and Sync/Theme controls in the mobile Tree tab.
- [ ] **In-app user guide & onboarding** — Offline quick-start guide, keyboard shortcuts cheatsheet (`?` button, `Ctrl+K`, `F1` / `Ctrl+/`), and a gentle welcome flow for empty workspaces.

### Later / Long-term
- [ ] **Android app** — Reuse the Rust workspace crates via Tauri Mobile or UniFFI.
- [ ] **Local Git CLI sync (`LocalGitSync`)** — Optional sync adapter for desktop power users working directly with a local `.git` repo.
- [ ] **Automatic unused-asset cleanup** — Scheduled cleanup for orphaned images older than N days.
- [ ] **iOS support** *(lowest priority / may never be built)* — Tauri Mobile iOS build and iOS WebKit adjustments.

---

## Design notes & specs

If you're curious about the architecture or want to tweak something:

- [Architecture overview](./docs/architecture/README.md)
- [01 — Architecture report & ADRs](./docs/architecture/01-architecture-report.md)
- [02 — Rust core & Tauri IPC spec](./docs/architecture/02-core-and-ipc-spec.md)
- [03 — GitHub sync protocol & migration plan](./docs/architecture/03-github-sync-and-migration-plan.md)
- [Initial ideas & data design](./docs/superpowers/specs/2026-10-04-mize-notion-ideas.md)
- [UI spec](./docs/superpowers/specs/2026-10-04-ui-spec.md)

---

## License

Released under the [MIT License](./LICENSE).
