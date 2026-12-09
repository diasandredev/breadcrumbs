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

### Dev Diary
- 52-week activity heatmap with day selection and navigation.
- Day-grouped timeline of AI sessions, notes, and standalone commits.
- Search across session titles, projects, models, notes, and commit messages.
- Filters by project and by harness: OpenCode, Claude Code, Pi, or AGY.
- Per-session metrics: model, agent, tokens, messages, duration, multi-day span, changed files, and line deltas.

### Done vs Pending
- Plan daily goals and carry unfinished tasks forward in one click.
- Mark sessions as `Shipped`, `WIP`, or `Blocked`.
- Surface recent AI sessions that have no linked Git commit.
- Promote a session into a follow-up task.
- Track a 14-day delivery balance across completed work and active work.

### Projects and Repositories
- Cross-harness telemetry for all four supported agents.
- Active, WIP, and dormant repository radar.
- Per-project session counts, commit counts, token usage, and last activity.
- Repositories discovered from configurable workspace roots, up to two levels deep.

### Standup and Reports
- Deterministic Markdown reports for today, yesterday, this week, the last seven days, or this month.
- Standup format focused on Done, Pending, and Blockers.
- Detailed format with per-project and per-session context.
- Copy Markdown to the clipboard from the report view or the tray menu.
- Optional AI refinement through OpenCode Go, OpenCode Console, a custom gateway, or local Ollama.
- Free-form AI context field for audience, tone, points to emphasize, and target length.

### Desktop experience
- Native macOS menu bar and Windows system tray integration.
- Closing the window keeps background sync running in the tray.
- Five color themes plus an automatic light/dark option.
- Self-hosted fonts, so the interface renders consistently offline.
- Read-only harness detection and configurable Git workspace roots.
- Local SQLite storage with no external database service.

## How capture works

Breadcrumbs reads existing local session data. It does not require plugins or hooks, and it never writes back to the source stores.

| Harness | Source | What is imported |
| --- | --- | --- |
| OpenCode | `~/.local/share/opencode/opencode.db`, with fallbacks under the platform local data directory | Sessions, models, tokens, costs, titles, file changes, and timestamps |
| Claude Code | `~/.claude/projects` plus `history.jsonl` | Transcripts, user prompts, models, token usage, touched files, and session timing |
| Pi Coding Agent | `~/.pi/agent/sessions`, or `PI_CODING_AGENT_SESSION_DIR` / `PI_CODING_AGENT_DIR` | JSONL transcripts, model switches, costs, tool edits, and session timing |
| AGY (Antigravity) | `~/.gemini/antigravity` and `~/.gemini/antigravity-cli` | Conversation summaries, transcripts, tokens, workspace paths, and touched files |
| Git | Repositories under the configured workspace roots | Commit history, authors, timestamps, and messages |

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
│   ├── App.tsx           Application shell and views
│   ├── App.css           Themes, layout, and component styles
│   ├── pixelArt.tsx      Pixel-art logo, sprites, and palette definitions
│   └── assets/fonts/     Self-hosted Latin font subsets and licenses
├── src-tauri/            Rust backend and Tauri shell
│   ├── src/              Session importers, Git sync, reports, AI client, and commands
│   ├── tests/            Backend integration tests
│   └── tauri.conf.json   Window, tray, bundle, and security configuration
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

- Additional session sources behind the same importer interface.
- Shareable report cards.
- Export reports to a file with a save dialog.
- Optional encrypted backup of the diary database.
