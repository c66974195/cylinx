> English | [中文](更新日志.md)

# Changelog

## v0.2.1 (2026-12-07)

### Added and Improved

- **Column filtering in the data grid**: filter result rows by column; the filter panel moved above the refresh row and now has a border.
- **Result tabs reuse by table set**: queries on the same batch of tables no longer open duplicate tabs.

### Fixed

- Fixed the editor still showing the old statement after a corrected SQL was written back to the result tab (the write-back patch omitted the `sql` field).
- Fixed MySQL pool dead connections causing `Can't add new command when connection is in closed state`.
- Fixed only one WorkBuddy account being listed when several are signed in: the DSH vault directory was skipped entirely by the filename whitelist, and credential dedup preferred an expired backup that had `lastRefreshTime` over a valid copy without it, so the account was wrongly treated as expired and hidden.

### Downloads

| Platform | File | Download |
| :--- | :--- | :--- |
| macOS Apple Silicon | `Cylinx-0.2.1-arm64.dmg` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.1) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.1) | [Quark](https://pan.quark.cn/s/6a00b1a4e84e452888c2e5cba1467036) |
| macOS Intel | `Cylinx-0.2.1-x64.dmg` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.1) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.1) | [Quark](https://pan.quark.cn/s/e19bd319225f4f438ce652e02108ec5e) |
| Windows x64 | `Cylinx-0.2.1-win-x64-Setup.exe` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.1) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.1) | [Quark](https://pan.quark.cn/s/5fd964f79114443fa3cd7eb56eb49ee7) |

> Gitee / Quark downloads for v0.2.0 and earlier still work.

### Checksums (SHA-256)

| File | SHA-256 |
| :--- | :--- |
| `Cylinx-0.2.1-arm64.dmg` | `58efade0299b71429a22d7fc40ecf8e4a61066d6281651d8b6f3f1647199a839` |
| `Cylinx-0.2.1-x64.dmg` | `bf064d502774b765e2cfc19260bc6b3f06ad96121c2691c421ae62a6f19ab8e7` |
| `Cylinx-0.2.1-win-x64-Setup.exe` | `ffe640803c19e5ed4d09172c253466d644280497e1a91c0347f0d5b7bc27084e` |

## v0.2.0 (2026-12-03)

### Added and Improved

- **AI replies now follow the UI language**: after switching to English, the AI answer, execution phases, tool and result descriptions, SQL error analysis, and write-confirmation / execution messages are all in English.
- All visible copy in the model dropdown and AI panel is localized: Execution, Clear conversation, Run now, Configure Model, New Group, Generate SQL, Execute all N, Stop, and more.
- System copy localized: connection test echo, Save SQL / Export Excel dialog titles and filters.

### Fixed

- Fixed the AI answering in Chinese on an English UI (root cause: the language-drift reset check read the request `locale` while the model call read the global `ipcLocale`, so async timing produced a mixed context of English system prompt + Chinese tool definitions).
- Fixed replies after write / multi-table batch confirmation not following the UI language.
- Fixed error analysis (explainError) still returning Chinese on an English UI.

### Downloads

| Platform | File | Download |
| :--- | :--- | :--- |
| macOS Apple Silicon | `Cylinx-0.2.0-arm64.dmg` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.0) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.0) | [Quark](https://pan.quark.cn/s/a64439549641) |
| macOS Intel | `Cylinx-0.2.0-x64.dmg` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.0) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.0) | [Quark](https://pan.quark.cn/s/a94cd83aa495) |
| Windows x64 | `Cylinx-0.2.0-win-x64-Setup.exe` | [GitHub](https://github.com/c66974195/cylinx/releases/tag/v0.2.0) | [Gitee](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.0) | [Quark](https://pan.quark.cn/s/6c0f0fa76b89) |

### Checksums (SHA-256)

| File | SHA-256 |
| :--- | :--- |
| `Cylinx-0.2.0-arm64.dmg` | `d760c3284bbe8e9d8a9d988837ff08f3d296b10e2128527882840ccfb93b78ad` |
| `Cylinx-0.2.0-x64.dmg` | `42da69c8a2189111bfe8c06a5f608b42987348bb6e4e5c8ec9070372a813bb54` |
| `Cylinx-0.2.0-win-x64-Setup.exe` | `651c3cef21c18fc08dd3a7a7a2f51f3ff1bafba4f399378ce0adf9183e2efd82` |

## v0.1.0 (2026-12-01)

### Added and Improved

- Model group management: create / rename / delete groups, drag-to-reorder, color tags; add models to groups, drag to reorder within and between groups; built-in groups are read-only.
- Batch operations across multiple tables: AI lists candidate tables → user selects them → main process deterministically generates one SQL statement per line → all executed at once after user confirmation; multi-table `TRUNCATE` is split into per-table statements.
- Result tabs support double-click / right-click renaming; SQL in a tab can be edited and re-run in place with Enter.
- SQL completion refactored for more reliable table and column completion; when the total page count is greater than 1, the "Copy" button shows "Copy Current Page".
- "New Group" and "Configure Model" appear on the same row in the model dropdown with unified styling.
- Single-project merge (2026-12-02): macOS / Windows share one codebase; the old dual-project layout was removed.

### Fixed

- Added multi-strategy fallbacks to total row counting, fixing occasional "? total rows" / "Page 1 / ?" displays.
- Corrected misleading SQL editor hint text to "Press Enter to re-run in place".
- Fixed the issue where only one statement ran after confirming an AI write operation, multi-table `TRUNCATE` syntax errors, and stale cache after clearing a session.

### Downloads

| Platform | File | Download |
| :--- | :--- | :--- |
| macOS Apple Silicon | `Cylinx-0.1.0-arm64.dmg` | [Quark Cloud Drive](https://pan.quark.cn/s/4616b6ec14ab) |
| macOS Intel | `Cylinx-0.1.0-x64.dmg` | [Quark Cloud Drive](https://pan.quark.cn/s/e856523f2092) |
| Windows x64 | `Cylinx-0.1.0-win-x64-Setup.exe` | [Quark Cloud Drive](https://pan.quark.cn/s/4ced0d411d3e) |

### Checksums (SHA-256)

| File | SHA-256 |
| :--- | :--- |
| `Cylinx-0.1.0-arm64.dmg` | `48b1af470cfb265303f232c6975e5362f10599f04d43960ac0e1c3194f53b138` |
| `Cylinx-0.1.0-x64.dmg` | `ac0dd5ebc2fa4755877ac7e3379377618b32bb3f4ff6ae4a409bb5fecd624da8` |
| `Cylinx-0.1.0-win-x64-Setup.exe` | `74a3cc5834f1a23bc88a20f9ab633c72cac2a3325ef65c99d7fa23c1657fb0c1` |

> Verification commands: macOS `shasum -a 256 <file>`; Windows `certutil -hashfile <file> SHA256`.
>
> Note: checksums come from the v0.1.0 release notes; if repackaged later, please update them accordingly.
