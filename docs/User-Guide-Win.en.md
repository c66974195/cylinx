> English | [中文](使用说明-Win版.md)

# Cylinx User Guide (Windows Edition)

> Version 0.2.0 | An AI-powered visual database management tool for developers

## 1. Overview

Cylinx brings database connections, table structure browsing, SQL queries, and AI Q&A together in a single window:

- Manage connections and table structures on the left, ask the AI questions in natural language in the middle, and view query results on the right.
- The AI checks the real table structure before generating SQL; if generated SQL fails, it automatically corrects and retries; if your hand-written SQL fails, it shows the cause along with corrected SQL.
- Supports six database types: MySQL, PostgreSQL, SQL Server, Oracle, Redis, and MongoDB.

## 2. Installation

**System requirements**: Windows 10 / 11, 64-bit (x64). No .NET or database client installation is required.

1. Download `Cylinx-0.2.0-win-x64-Setup.exe` and double-click to run it.
2. If the blue "Windows protected your PC" screen appears, click **More info → Run anyway**.
   > This software does not have a commercial code-signing certificate, so Windows SmartScreen warns about the unsigned installer. This is normal and does not mean the file contains a virus.
3. The installer first displays a language-selection dialog: choose **English** or **简体中文 (Simplified Chinese)**, then click **OK**. The rest of the setup wizard (including the installation progress) is shown in the selected language.
4. You can choose the installation folder in the wizard; by default it installs to the current user's `%LOCALAPPDATA%\Programs\Cylinx`, so **no administrator rights are required**. We recommend checking "Create a desktop shortcut".
5. Once installation finishes, launch Cylinx from the desktop or the Start menu.

> Portable use: You can double-click `release/win-unpacked/Cylinx.exe` directly (keep the entire `win-unpacked` folder). To build a single-file portable version, run `npx electron-builder --win portable --x64 -c.directories.output=release` in a development environment to generate `*-Portable.exe`.

## 3. First-time use

1. **Create a connection**: Click "New Connection" on the left, select the database type, fill in host / port / database name / username and password, and optionally check "Remember password" (the password is encrypted on this machine, never stored in plain text).
2. **Configure the AI model** (optional, only needed for AI Q&A): Open "Model Configuration" from the top right or Settings, enter the OpenAI-compatible `Base URL`, `API Key`, and `Model Name`; after saving, click "Test Connection" to verify. You can also use the environment variables `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`.
3. **Start asking questions**: Type a question in natural language in the input box in the middle, such as "How many users are there?" or "Show me the last 10 alert records". The AI will check the table structure, generate SQL, and run it read-only; write operations prompt for confirmation first.
4. **Write SQL manually**: You can write and run SQL directly. If it fails, click error analysis to see a check of keywords / table names / columns along with the corrected SQL.

## 4. Window overview

The Windows edition uses a borderless window with a draggable title bar at the top. Besides the product name and icon, the top-right corner has three custom buttons: **Minimize, Maximize / Restore, and Close**. On macOS, the system's red, yellow, and green buttons are used instead.

## 5. Uninstallation

- Settings → Apps → Installed apps → Cylinx → Uninstall, or run the uninstaller in the installation folder.
- Uninstalling does not delete user data; for a complete cleanup, manually delete `%APPDATA%\Cylinx` (connection settings, model settings, and chat history).

## 6. Frequently asked questions

**Q: Double-clicking the installer does nothing, or antivirus deletes it?**
A: This is usually a false positive from SmartScreen or antivirus software about an unsigned exe. Choose "Run anyway" or add it to the whitelist; an administrator can also sign it with a corporate certificate before distributing it.

**Q: Can't connect to Oracle?**
A: This edition uses Oracle Thin mode (pure JavaScript), so Oracle Instant Client is not required, but the Oracle database must be version 12.1 or later. Older databases require a separate client installation and Thick mode.

**Q: The AI returns an error or doesn't respond?**
A: Check that the Base URL ends with `/v1`, the API Key is valid, and the model name is correct; clicking "Test Connection" in "Model Configuration" helps pinpoint the issue.

**Q: Where is the data stored?**
A: Connection settings, model settings, and chat history are all in `%APPDATA%\Cylinx` and are never written to the installation folder.

## 7. Developers: Building your own package

```bash
npm ci
npm test
npx tsc --noEmit
bash scripts/build-win.sh          # cross-build from macOS / Git Bash
# or double-click scripts/build-windows.bat on Windows
```

The output is in `release/`: `Cylinx-0.2.0-win-x64-Setup.exe` (NSIS installer) and `win-unpacked/` (portable folder). `scripts/verify-win.sh` validates the PE header, asar resources, and renderer layer. Exe files cannot run on macOS, so please do the final smoke test by double-clicking on a Windows machine.
