> English | [中文](功能特性.md)

# Features

## AI Natural-Language Q&A (Core)

- Ask about your data in plain language; the AI Agent automatically inspects the real table structure, generates read-only SQL, runs it, and reports the conclusion in Chinese — it never guesses column names.
- When SQL execution fails, it automatically re-checks the table structure, self-corrects, and retries.
- When manually written SQL fails, a "🤖 Analyze" card appears: error cause + real column list + corrected SQL + run immediately.
- Write operations (`INSERT/UPDATE/DELETE/DROP`) always require a second user confirmation; neither the AI nor manual input executes them automatically.

## Multi-Database Support

Six database types: MySQL, PostgreSQL, SQL Server, Oracle, Redis, and MongoDB. Oracle uses Thin mode, so no local Oracle client is needed (requires database 12.1+).

## SQL Editor and Results Display

- Built on CodeMirror, with completion dialect switching by database type and Tab-to-complete;
- Database → table → column tree; identifiers can be dragged into the input box;
- Paginated, sortable results with inline editing and Excel export / SQL dump;
- Result tabs support double-click / right-click renaming; SQL in a tab can be edited and re-run in place by pressing Enter.

## Batch Operations Across Multiple Tables

For cleanup / delete / truncate tasks involving multiple tables:

1. The AI lists candidate tables; the user selects several;
2. Click "Generate SQL"; the main process deterministically generates the statements, one per line;
3. After user confirmation, all are executed at once.

> Multi-table `TRUNCATE` is split into per-table statements to avoid syntax errors.

## Model Configuration and Model Groups

- Supports custom OpenAI-compatible endpoints (GPT / DeepSeek / Tongyi Qianwen (Qwen) / Ollama / WorkBuddy);
- Model group management: create / rename / recolor / reorder (drag); drag models between groups to move them, drag within a group to reorder;
- Built-in groups (Free Models, WorkBuddy) are read-only and cannot be dropped into; deleting a custom group moves its models to "Ungrouped";
- "New Group" and "Configure Model" appear on the same row in the model dropdown.

## Security and Privacy

- Connection passwords and AI configuration (including API keys) are encrypted with AES-256-GCM on your machine;
- No database data is uploaded; queries are sent only to your configured AI endpoint and your database.

## Cross-Platform

Installers for macOS (arm64 / x64) and Windows (x64); a single project shares one set of business code across platforms via runtime conditional branches.
