> English | [中文](使用说明.md)

# User Guide

> Cylinx 0.1.0. The installation package includes a docx version for the corresponding platform (Mac / Win). This article merges the common content of both versions; platform-specific installation and window instructions are in the [Installation Guide](EN-Installation.md).

## 1. Introduction

Cylinx is a database visualization management tool with a built-in AI Agent: like a traditional client, you can browse structures, write and execute SQL, and you can also ask the database questions in natural language — the AI automatically explores table structures, generates and runs read-only queries, and reports conclusions in Chinese.

- Supports six database types: MySQL, PostgreSQL, SQL Server, Oracle, Redis, and MongoDB.
- AI endpoint compatible with OpenAI `/chat/completions` (GPT / DeepSeek / Tongyi Qianwen (Qwen) / Ollama / WorkBuddy).
- Write operations require a second confirmation; connection passwords and AI configuration are encrypted with AES-256-GCM on the local machine.

## 2. Basic Usage

1. **New connection**: left "Connections" panel → New Connection → select type, enter host/port/username/database name/password → Save. The password is encrypted at rest.
2. **Browse structure**: the left tree shows database → table → column; table and column names can be dragged into the input box.
3. **AI conversation**: ask a question in the AI panel in natural language, e.g. "How many records are in the sys_user table? Count how many for each status". The Agent first inspects the real table structure, generates and executes read-only SQL, then reports in Chinese; for modifications it presents a plan for you to confirm first.
4. **Execute SQL directly**: write SQL (relational) / JSON (MongoDB) / Redis commands in the middle editor and press `Ctrl/Cmd + Enter` to execute; read-only statements run directly, write operations require a second confirmation.
5. **Smart error correction**: if AI-generated SQL fails, the Agent automatically re-checks table structure, corrects, and retries; for manually written SQL, click "🤖 Analyze" to see the error cause + real columns + corrected SQL, with one-click execution.
6. **Configure models**: in Settings, enter the endpoint URL, model name, and API Key (or environment variables `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`); model group management and drag-to-reorder are supported.

## 3. Platform Differences

- **macOS**: provides arm64 / x64 dmg installers; see the [Installation Guide](EN-Installation.md) for a fix for Gatekeeper "can't be opened".
- **Windows**: uses a borderless window with custom minimize / maximize / close buttons in the top-right corner; see the [Installation Guide](EN-Installation.md) for SmartScreen warnings.

## 4. Data Locations and FAQ

Connection settings, model settings, and conversation history are stored only on your machine: Windows at `%APPDATA%\Cylinx`, macOS at `~/Library/Application Support/Cylinx/`. Uninstalling does not delete user data.

For more questions see the [FAQ](EN-FAQ.md); for a UI walkthrough see [Quick Start](EN-Quick-Start.md).
