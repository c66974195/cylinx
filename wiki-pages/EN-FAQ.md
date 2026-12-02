> English | [中文](常见问题.md)

# FAQ

## Installation / Startup

**Q: macOS says "Cylinx.app is damaged" or "developer cannot be verified"?**
A: The software is not signed/notarized with a paid Apple certificate, so this block is normal. Right-click → Open → Open Anyway; or run `sudo xattr -rd com.apple.quarantine /Applications/Cylinx.app` in Terminal; or double-click `打不开点我.command` in the dmg. See [Installation Guide](EN-Installation.md) for details.

**Q: Double-clicking the Windows installer does nothing / antivirus deleted it?**
A: Usually a SmartScreen or antivirus false positive on an unsigned exe. Click "More info → Run anyway" or add it to the whitelist; in enterprise environments you can sign it with an internal certificate before distributing.

## Database Connections

**Q: Database connection fails?**
A: Check that the host is reachable, and verify the port, account permissions, and whether SSL is required. Oracle uses Thin mode and needs no client, but requires Oracle 12.1+; older versions require Thick mode.

## AI Q&A

**Q: AI doesn't respond / throws an error?**
A: Check the model configuration's Base URL (an OpenAI-compatible endpoint, usually ending in `/v1`), API Key, and model name, and confirm the network is reachable. Click "Test Connection" to pinpoint the issue. Environment variables `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` are also supported.

**Q: What if the AI-generated SQL fails?**
A: The Agent automatically re-checks the real table structure, self-corrects, and retries; for manually written SQL, click "🤖 Analyze" to see the cause and corrected SQL.

**Q: Is my data uploaded to third parties?**
A: No. Connection passwords and AI configuration are encrypted locally; queries are sent only to your configured AI endpoint and your database.

## Data and Storage

**Q: Where is user data stored?**

- Windows: `%APPDATA%\Cylinx` (connection settings, model settings, conversation history);
- macOS: `~/Library/Application Support/Cylinx/`.

**Q: Does uninstalling delete my data?**
A: No. On Windows you must manually delete `%APPDATA%\Cylinx` after uninstalling for a complete cleanup.

## Other Questions

Please report them in [Issues](https://gitee.com/c66974195/cylinx/issues), including your OS version, chip architecture, reproduction steps, and relevant SQL (if any).
