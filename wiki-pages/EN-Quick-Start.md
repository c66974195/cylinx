> English | [中文](快速上手.md)

# Quick Start (Get Running in 5 Minutes)

## 1. Create a Database Connection

1. In the left **Connections** panel, click **New Connection**.
2. Select the database type: MySQL / PostgreSQL / SQL Server / Oracle / Redis / MongoDB.
3. Enter the host, port, username, database name, and password, then save.
4. The password is encrypted on your machine and never written to disk in plain text.

## 2. Ask a Data Question

In the **AI panel** on the right, ask a question in natural language, for example:

- `How many records are in the sys_user table? Count how many are enabled and disabled by status.`
- `Find the 10 users with the highest order amounts in the last 7 days.`
- `What columns does the orders table have? What are their types?`

The AI Agent automatically:

1. Inspects the real table structure and sampled data;
2. Generates read-only SQL and executes it;
3. Reports the conclusion in Chinese; the raw results can be viewed in the data area on the right.

> When data modification or schema changes are involved, the AI first presents a plan and executes only after you confirm.

## 3. Write SQL Manually (Optional)

The middle editor supports SQL (relational databases), JSON (MongoDB), and Redis commands:

- Read-only statements execute directly;
- Write operations such as `INSERT / UPDATE / DELETE / DROP` trigger a second confirmation prompt;
- When SQL fails, click "🤖 Analyze" to see the error cause, the real column list, and the corrected SQL.

## 4. Configure the AI Model (Optional, only needed for AI Q&A)

In "Model Configuration", enter an endpoint compatible with OpenAI `/chat/completions`:

- Base URL (e.g. `https://api.openai.com/v1`)
- API Key
- Model name

Supports GPT / DeepSeek / Tongyi Qianwen (Qwen) / Ollama / WorkBuddy and other compatible endpoints. You can click "Test Connection" to verify.

## 5. Next Steps

- To explore the full feature set: [Features](EN-Features.md)
- For installation issues: [Installation Guide (macOS)](EN-Installation.md) / [Installation Guide (Windows)](EN-Installation.md)
- If you run into problems: [FAQ](EN-FAQ.md)
