> English | [中文](架构说明.md)

# Architecture

## Project Structure

Since 2026-12-02, the project is a **single project at the repository root**, with source code directly in `Cylinx/`. macOS and Windows share all business code; platform differences are handled via runtime conditional branches (`isMac` in `main.ts`, `isWindows` in `App.tsx`, `platform` and `win.*` in `preload.ts`). The old dual-project layout (`MacApp/`, `WinApp/`) was removed after acceptance testing; rollback points are git tag `pre-merge-backup` (and `pre-relocation-backup` for the pre-migration state).

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| Desktop shell | Electron 33 |
| Rendering | React 18 + Vite + TypeScript + Zustand + CodeMirror |
| Database drivers | mysql2 / pg / mssql / oracledb / ioredis / mongodb |
| AI | OpenAI-compatible `/chat/completions` (function calling, SSE streaming) |
| Other | xlsx (Excel export), AES-256-GCM (password encryption), localStorage + userData file persistence |

## Directory Structure (Cylinx/ root)

- `src/`: React UI and Zustand store (connection management, SQL editor, results display, AI panel, model groups, etc.).
- `electron/`: Main process — IPC handlers, AI Agent loop (`runAgent` / `continueConversation`), database adapters, SQL guard and multi-table splitting (`sqlSplit.ts`), config storage (`configStore.ts`), model group migration (`migrateLegacyGroups`), crash diagnostics.
- `scripts/`: Mac packaging `distribute.sh`, Win packaging `build-win.sh` / `build-windows.bat`, render verification `verify-renderer.cjs`, etc.
- `docs/`: Two versions of the user guide (md + bundled docx).
- `build/`: Icons, macOS entitlements, Win ico / NSIS configuration.

## Key Design Decisions

- **AI Agent function calling**: tools `list_tables` / `describe_table` / `sample_rows` / `execute_readonly_sql` / `propose_write` / `propose_table_action`; write operations are suspended pending user confirmation.
- **SQL safety**: read-only statements execute directly, write operations require a second confirmation; multi-table `TRUNCATE` is split into per-table statements.
- **Context and caching**: token-budget trimming, LLM response caching (keyed by connection / model / message window), cache invalidation when a session is cleared.
- **Local data**: passwords and API keys are encrypted at rest; database contents are never uploaded.
