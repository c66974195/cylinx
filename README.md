> English | [中文](README.zh-CN.md)

# Cylinx

An AI-powered database visualization tool: **multi-database management** and **AI Agent–driven data tasks** in one interface. Describe what you need in natural language; Cylinx automatically inspects the schema, generates and executes SQL, and writes require an in-app confirmation before they ever touch your data.

## Key Features

- **Multi-database support**: MySQL / PostgreSQL / SQL Server / Oracle / Redis / MongoDB.
- **Unified input box**: type SQL to execute it directly (queries and results never pass through the LLM); type natural language to hand the task to the AI Agent. Attachments are handled with multimodal understanding.
- **AI Agent (function calling)**: automatically calls `list_tables` / `describe_table` / `sample_rows` to inspect the schema, then produces a read-only query or a write plan. Read-only tasks run automatically; write operations are submitted as a plan and executed only after a second confirmation in the UI.
- **Batch operations across tables**: when clearing / deleting / dropping multiple tables, Cylinx lists the table names for you to check, deterministically generates one SQL statement per line in the correct dialect, and executes them all at once after you confirm.
- **Self-healing SQL errors**: deterministic static checks (keyword / table name / column name verification) plus a second model review to avoid repeated retries; for hand-written SQL errors, Cylinx suggests a fix with an "Execute now" action.
- **Results and editing**: custom-drawn result grid (NULL highlighting, row numbers, column resizing, header sorting, database-side pagination, Excel export); single-table query results support inline insert / edit / delete.
- **Schema management**: browse tables / columns / indexes / foreign keys, edit tables with a live preview of the SQL to be executed, and dump SQL (schema only or with data).
- **Multiple models**: configure multiple OpenAI-compatible models and switch by task; context usage ring, cache hit rate, and token usage are displayed.
- **WorkBuddy auto-sync**: automatically discovers WorkBuddy accounts signed in on this machine and syncs their available models, grouped by account; hover a group to see that account's live credits and expiring credits, and refresh each group's model list independently.
- **Free model collection**: built-in "Our Free Model" channel that automatically fetches community free models (Kilo gateway, no account or API key needed), ready out of the box; empty groups are kept so you can refresh the latest list at any time.
- **Model call cache**: identical inputs reuse cached responses (tools still run live), reducing call count; clearing a chat also clears that connection's cache.
- **Session persistence**: AI conversations, query result snapshots, and workspace tabs are persisted per connection and restored after reconnecting; each tab is independent.
- **Security and UX**: connection passwords are stored with AES-256-GCM encryption (never plain text); dark / light themes, draggable panel layout, prompt history (↑↓), and SQL autocomplete.

## UI Preview

> Unlike traditional database clients, Cylinx is built around an **embedded AI Agent**: describe a need in natural language, and it inspects the schema, generates and executes SQL, and reports the result. These four screenshots show the core workflow in English: write-operation confirmation, SQL error self-healing, multimodal file attachments, and a completed task with conclusions.

| AI-proposed write operation with confirmation | SQL error self-healing with AI analysis |
| :---: | :---: |
| ![AI-proposed write operation with confirmation](docs/images/en/write.png) | ![SQL error self-healing with AI analysis](docs/images/en/error.png) |

| Multimodal chat with file attachments | AI task completion with conclusions |
| :---: | :---: |
| ![Multimodal chat with file attachments](docs/images/en/attachments.png) | ![AI task completion with conclusions](docs/images/en/complete.png) |

> More screenshots (main UI overview, schema editing, result-to-SQL dump, light theme, etc.) are in `docs/images/`; the English-UI counterparts are in `docs/images/en/`. The four previews above show the actual English UI against a live MySQL database and AI model.

## Project Structure

**The only project is the repository root `Cylinx/`**, with source code directly under the root directory; platform-specific behavior is handled through runtime branches to support both macOS and Windows:

| Path | Description |
| --- | --- |
| `src/` | React renderer (App / components / Zustand store) |
| `electron/` | Main process, IPC, database drivers, AI Agent, SQL diagnostics, config and cache |
| `scripts/` | Mac / Win packaging and distribution scripts, Windows icon and render verification scripts |
| `docs/` | Two versions of the user guide (Markdown + docx), in Chinese and English |
| `release/` | Final installers and user docs (output for both platforms) |

> The old `MacApp/` and `WinApp/` projects were removed after acceptance; the full pre-merge code can still be rolled back via git tag `pre-merge-backup` (commit `4a2ddf9`). Code before the directory relocation can be rolled back via git tag `pre-relocation-backup`.

> Platform differences have been consolidated into runtime branches: `main.ts` uses `process.platform` for GPU flags and windows, `preload.ts` unconditionally exposes `platform` / `win.*`, `ipc.ts` unconditionally registers window-control handlers, and `src/App.tsx` uses `window.api.app.platform` to decide whether to render window buttons. `crashHandler.ts` is enabled on all platforms.

## Quick Start

```bash
npm install
npm run dev      # start development mode
npm test         # agent + logic tests (597/0)
npx tsc --noEmit # type check
```

Production build and packaging (run from the repository root; all outputs go to `release/`):

```bash
# macOS: dual-architecture dmg (arm64 / x64), smoke test starts automatically at the end
npm run distribute:mac

# Windows (can be cross-built on macOS): NSIS Setup.exe + renderer verification
npm run distribute:win
```

## Tech Stack

- Desktop: Electron 33
- Renderer: React 18 + Vite + TypeScript + Zustand + CodeMirror
- Databases: mysql2 / pg / mssql / oracledb / ioredis / mongodb
- AI: OpenAI-compatible `/chat/completions` (function calling, SSE streaming), compatible with GPT / DeepSeek / Qwen / Ollama / WorkBuddy and more
- Other: xlsx (Excel export), aes-256-gcm (password encryption), localStorage + userData file persistence

## Documentation

User guides for both platforms are in `docs/` (Chinese and English):

- macOS: `使用说明-Mac版.md` / `User-Guide-Mac.en.md` (the installer includes `使用说明-Mac版.docx` / `User-Guide-Mac.en.docx`)
- Windows: `使用说明-Win版.md` / `User-Guide-Win.en.md` (the installer includes `使用说明-Win版.docx` / `User-Guide-Win.en.docx`)

> When editing a document, please update its corresponding language version as well.

## License

This project is licensed under the **Business Source License 1.1 (BSL 1.1)**; see [LICENSE](./LICENSE) for the full terms. It is a "source-available, not open-source" license:

- **Permitted**: non-commercial purposes such as personal use, academic research, teaching, and internal use by non-profit organizations; copying, modifying, creating derivative works, and redistribution (subject to retaining this license).
- **Restricted**: for-profit entities using the project in production, or providing the project as a service to third parties, require a separate written commercial license from the copyright holder (Licensor: Chen Xuecheng).
- **Change Date: 2029-12-01**. On that date, or four years after first public release (whichever is earlier), the project automatically converts to the **Apache License 2.0**, free for everyone to use.

The "Cylinx" name and logo are trademarks and are not licensed under this license; all rights remain with the copyright holder.

> Part of this project's code contains third-party MIT attribution notices (e.g. © Ebony-Vinyl/Corinne Hu in `electron/workbuddy.ts`); that portion remains under its original MIT license and is not covered by this project's license.
