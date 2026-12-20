<p align="center">
  <img src="src-tauri/app-icon.png" width="112" alt="Breadcrumbs app icon" />
</p>

<h1 align="center">Breadcrumbs</h1>

<p align="center">
  A local-first engineering diary for macOS and Windows.<br />
  It combines AI coding sessions with Git history to show what shipped, what is still in progress, and what needs attention.
</p>

<p align="center">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" />
  <img alt="Preact" src="https://img.shields.io/badge/Preact-10-673AB8?logo=preact&logoColor=white" />
  <img alt="Rust" src="https://img.shields.io/badge/Rust-stable-000000?logo=rust&logoColor=white" />
  <img alt="SQLite" src="https://img.shields.io/badge/SQLite-local-003B57?logo=sqlite&logoColor=white" />
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-555555" />
</p>

## Overview

Breadcrumbs is a desktop companion for developers who work with more than one coding agent. It watches the local session stores of OpenCode, Claude Code, Pi, and AGY, correlates them with Git activity, and turns the result into a daily engineering record.

The app is designed to answer a few practical questions without manual bookkeeping:

- What did I actually ship today?
- Which AI-assisted changes are still uncommitted?
- Which repositories are active, stalled, or dormant?
- What should go into today's standup or weekly report?

Everything is stored locally. Session capture is read-only, and AI report polishing only runs when explicitly requested.

<!-- Screenshots will be added here once the UI is finalized. -->

## Highlights

### Journal
- 52-week activity heatmap with day and weekly (Mon–Sun) selection, keyboard/button navigation (`Today`, `Yesterday`, `This Week`, `Last Week`), and zero-shift hover readout.
- Compact expandable timeline rows with progressive disclosure (`Expand all` / `Collapse all`) for AI sessions, notes, and standalone Git commits.
- Search across session titles, projects, models, notes, and commit messages.
- Filters by project and by coding agent: OpenCode, Claude Code, Pi, or AGY.
- Responsive inline checklist that automatically collapses on narrower windows (with a quick toggle in the timeline header) so session titles stay legible.
- Per-session metrics: model, agent, tokens, messages, duration, multi-day span, changed files, and line deltas.

### Tasks & AI Triage
- Focused task list (`Pending`, `Done`, `All`) with per-project filtering, priority flags, and one-click rollover of unfinished tasks.
- Optional **AI Triage Inbox** surfacing recent code-editing sessions that have no linked Git commit, auto-filtering 0-file chat-only sessions (with a toggle to inspect them).
- Promote any session into a tracked task, mark it `Shipped`, or `Ignore` noise so it stays out of triage and standup reports.

### Projects
- Structured repository directory with quick search, status badges (`Active`, `WIP`, `Dormant`), live Git branch and uncommitted (`DIRTY`) file counts, cross-harness activity breakdown, session/commit counts, and last active date.
- Hover quick actions (`DIR` / `CODE`) to open any repository in your file manager or VS Code without leaving the app.
- Hide/archive irrelevant projects (with inline confirmation) and restore them or add new workspace folders from the `+ Add Project` drawer. Hidden projects are filtered out across Journal, Heatmap, Triage, and Reports.
- Repositories discovered automatically from configurable workspace roots, up to two levels deep.

### OpenBot
- Dedicated automation ledger for OpenBot routines, displaying KPI cards, selectable timeline metrics (`All Tokens`, `In + Out`, `Runs`) with live hover readouts, per-agent breakdowns, and routine progress bars.

### Reports Studio
- Deterministic Markdown reports for `Today`, `Yesterday`, `This Week`, `Last Week`, `Last 7 Days`, or `This Month`.
- Three report formats:
  - **Standup**: concise Done, In Progress, Blockers, and Next sections.
  - **Detailed**: structured per-project and per-session breakdown.
  - **Full Detailed (AI + Git Diffs)**: inspects actual Git commit patches (`git show --stat --patch`) across the selected period so AI can write a direct narrative of what changed in each project.
- Live Preview / Edit mode with `Language` (`English` / `Português (BR)`), `Tone` (`Direct`, `Executive`, `Technical`), and free-form extra context.
- Report drafts and options persist automatically across navigation until explicitly reset.
- **History drawer**: save snapshots, revisit past reports, or delete old entries locally.
- **Inspect AI Payload**: preview the exact evidence and Git diffs before sending anything to an AI provider.
- **Export & Share**: copy Markdown to the clipboard (or from the tray menu), export `.md` files to Downloads, or generate a theme-matched **Shareable Report Card** (PNG).

### Desktop experience
- Native macOS menu bar and Windows system tray integration; closing the window keeps background sync running in the tray.
- **Command Palette (`Ctrl+K` / `Cmd+K`)**: jump between views, focus diary search, trigger sync, back up the database, or filter straight into any project.
- **Single-instance protection**: launching the app while it is already running focuses the existing window instead of spawning duplicates.
- **Launch Breadcrumbs at login**: optional OS autostart toggle in Settings for Windows and macOS (launches minimized to the tray/menu bar).
- **Local database backup**: create consistent SQLite snapshots directly from Settings or the Command Palette.
- Five pixel-craft themes (starting with `Graphite & Chalk`) plus an automatic light/dark option.
- Self-hosted fonts and strict Content Security Policy (CSP), so the interface renders consistently offline.
- Read-only harness detection, configurable Git workspace roots (with optional `--all` branch scanning), and local SQLite storage with no external database service.

## How capture works

Breadcrumbs reads existing local session data. It does not require plugins or hooks, and it never writes back to the source stores.

| Harness | Source | What is imported |
| --- | --- | --- |
| OpenCode | `~/.local/share/opencode/opencode.db`, with fallbacks under the platform local data directory | Sessions, models, tokens, costs, titles, file changes, and timestamps |
| Claude Code | `~/.claude/projects` plus `history.jsonl` | Transcripts, user prompts, models, token usage, touched files, and session timing |
| Pi Coding Agent | `~/.pi/agent/sessions`, or `PI_CODING_AGENT_SESSION_DIR` / `PI_CODING_AGENT_DIR` | JSONL transcripts, model switches, costs, tool edits, and session timing |
| AGY (Antigravity) | `~/.gemini/antigravity` and `~/.gemini/antigravity-cli` | Conversation summaries, transcripts, tokens, workspace paths, and touched files |
| OpenBot | `%APPDATA%\OpenBot\openbot.db` or `~/Library/Application Support/OpenBot/openbot.db` | Automation routines, agent runs, token usage, and schedules (read-only) |
| Git | Repositories under the configured workspace roots | Commit history, authors, timestamps, diffs, and messages |

Git commits are matched to session windows by project and time. Standalone commits are kept in the timeline so the diary still reflects work done without an AI session.

## Local data

The diary database is a single SQLite file:

- macOS: `~/Library/Application Support/com.andredias.breadcrumbs/diary.db`
- Windows: `%APPDATA%\com.andredias.breadcrumbs\diary.db`

Back up that folder to preserve the diary. The source session stores are never modified.

## AI report polishing

AI refinement is optional and disabled by default. Supported providers:

- OpenCode Go (`https://opencode.ai/inference/go`)
- OpenCode Console / Zen (`https://opencode.ai/inference`)
- A custom OpenAI-compatible gateway, authenticated with an API key or a rotating token file
- Local Ollama (`http://localhost:11434`)

When you refine a report, Breadcrumbs sends the selected deterministic report plus a structured evidence block with exact session, token, file, goal, and commit details. The optional AI context field lets you specify the audience, tone, points to emphasize, and target length.

For OpenCode providers, Breadcrumbs discovers models and routes each request through the protocol advertised by the model: Chat Completions, Responses, Anthropic Messages, or Gemini Generate Content. API keys can be entered manually, read from `OPENCODE_API_KEY`, or detected from the local OpenCode `auth.json`.

No session data is sent anywhere unless you trigger AI refinement or test a provider connection.

## Getting started

Requirements:

- Rust toolchain via `rustup`
- Bun
- Git
- At least one supported coding agent installed locally
- macOS: Xcode Command Line Tools
- Windows: Microsoft C++ Build Tools with Desktop development with C++ and WebView2 (included in Windows 10 and 11)

Install dependencies and start the app:

```bash
bun install
bun run tauri dev
```

Build a production bundle:

```bash
bun run tauri build
```

The Windows build produces an installer under `src-tauri/target/release/bundle`; the macOS build produces an app and disk image.

## Tests and checks

Run the backend test suite from the repository root:

```bash
cd src-tauri
cargo test
```

Run the frontend type check and production build:

```bash
bun run build
```

Run Rust lint checks:

```bash
cd src-tauri
cargo clippy --all-targets -- -D warnings
```

## Project structure

```text
.
├── src/                  Preact + TypeScript interface
│   ├── App.tsx           Application shell, state orchestration, and navigation
│   ├── App.css           Themes, layout, and component styles
│   ├── types.ts          Shared TypeScript contracts
│   ├── pixelArt.tsx      Pixel-art logo, sprites, and palette definitions
│   ├── lib/              Formatting, harness, and date helpers
│   ├── components/       Command Palette, heatmap, timeline, checklist, session card, share card
│   ├── views/            Tasks/Triage, Projects, OpenBot, Reports Studio, Settings
│   └── assets/fonts/     Self-hosted Latin font subsets and licenses
├── src-tauri/            Rust backend and Tauri shell
│   ├── src/              HarnessImporter trait, importers, Git sync, reports, AI client, commands
│   ├── tests/            Backend integration tests
│   └── tauri.conf.json   Window, tray, bundle, and security configuration
├── .github/workflows/    CI (typecheck, Vite build, cargo test, clippy)
├── docs/                 Screenshots and other documentation assets
└── README.md
```

## Privacy

- Session capture is local and read-only.
- The diary lives on your machine in SQLite.
- No analytics, telemetry, or cloud sync is built in.
- AI providers receive only the report content needed for a refinement you explicitly request.
- Provider credentials are stored in the local diary settings; token files are read from the paths you configure.
- API keys saved through Settings are stored as plain text in the local SQLite database. Use the rotating token-file option if you prefer not to keep a key in the diary file.

## Roadmap

- Additional session sources behind the unified `HarnessImporter` interface (e.g., Codex CLI, Cursor, Windsurf).
- Native OS keychain storage (`keyring`) for provider API keys.
- Native save/folder picker dialogs (`tauri-plugin-dialog`).
- Optional encrypted backup of the diary database.
