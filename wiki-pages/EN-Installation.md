> English | [中文](安装指南.md)

# Installation Guide

## macOS

### Installation Steps

1. Choose the installer based on your chip: Apple Silicon (M1/M2/M3/M4) → `arm64`, Intel → `x64`. If you don't know your chip, click the  → About This Mac in the top-left menu.
2. Double-click the dmg to mount it, then drag `Cylinx.app` into "Applications".
3. If the first launch says the developer cannot be verified, see the solution below.

### Fix: App Won't Open (Gatekeeper)

This software is not signed and notarized with a paid Apple Developer ID certificate, so macOS blocks "unidentified" apps and shows "app is damaged and can't be opened" or "developer cannot be verified". **This is not a virus or corruption** — use any one of the following methods:

- **Method 0 (easiest)**: Go back to the dmg window, double-click `打不开点我.command`, enter your login password as prompted, then double-click `Cylinx.app` to open it. If the script itself is blocked, right-click → Open → Open Anyway.
- **Method 1 (recommended)**: Right-click `Cylinx.app` → Open → Open Anyway. The app will then be trusted by the system.
- **Method 2**: In Terminal run `sudo xattr -rd com.apple.quarantine /Applications/Cylinx.app`, enter your login password, and press Enter.
- **Method 3**: Transfer the app via AirDrop / USB drive — no quarantine attribute is set, so usually a single right-click → Open is enough.
- **Method 4**: System Settings → Privacy & Security → Security → Cylinx was blocked from use → Open Anyway.

> If an Apple Developer ID certificate and notarization environment are configured later (`APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` / `APPLE_TEAM_ID`), repackaging will let you open the app with a simple double-click.

## Windows

### Installation Steps

1. Download `Cylinx-0.2.0-win-x64-Setup.exe` (Windows 10/11, 64-bit; no .NET or database client installation required).
2. Double-click to run; if you see the blue "Windows protected your PC" message, click **More info → Run anyway** (SmartScreen warns about unsigned executables — this is normal).
3. The installer first asks you to choose a language — **English** or **简体中文 (Simplified Chinese)**. Select your preferred language, then click **OK**; the rest of the setup wizard (including the installation progress) will be displayed in that language.
4. In the setup wizard, choose an installation directory; the default is `%LOCALAPPDATA%\Programs\Cylinx`. **No administrator privileges are required**; we recommend enabling the desktop shortcut option.
5. Launch from the desktop or Start menu.

### Portable Version (No Installation)

- `win-unpacked/Cylinx.exe` can be run directly (keep the entire directory intact).
- Developers can build a portable version: `npx electron-builder --win portable --x64 -c.directories.output=release`.

## Uninstallation and Data Locations

- Windows: Settings → Apps → Installed apps → Cylinx → Uninstall. Uninstalling does not delete user data; to remove it completely, delete `%APPDATA%\Cylinx`.
- macOS: Drag `Cylinx.app` to the Trash; user data is in `~/Library/Application Support/Cylinx/`.
