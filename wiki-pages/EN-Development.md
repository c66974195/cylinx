> English | [中文](开发指南.md)

# Development Guide

## Environment Setup

- Node.js (20+ recommended), npm
- Python 3 (only needed for the Windows icon generation script)
- A database server (optional, needed to test connections)

```bash
git clone https://gitee.com/c66974195/cylinx.git
cd cylinx
npm install
```

> On networks in China you can add `--registry=https://registry.npmmirror.com`; if the Electron install script fails to download, add `--ignore-scripts` and reuse a locally installed Electron binary.

## Day-to-Day Development

```bash
npm run dev          # Development mode (Vite + Electron)
npm test             # 597 assertions, logic tests + Agent tests
npx tsc --noEmit     # Type checking
npm run build        # Build renderer + main
```

## Packaging

```bash
npm run distribute:mac   # macOS arm64 + x64 dmg (smoke test launches automatically at the end of the script)
npm run distribute:win   # Windows NSIS Setup.exe (can cross-build on macOS)
```

All artifacts go to `release/`. Windows packages can be verified at the renderer layer with `scripts/verify-renderer.cjs`; real-machine installation and window buttons on Windows require a manual smoke test.

## Code Conventions

- The only project is the repository root `Cylinx/`; new features change just one place; platform differences are handled with `process.platform === 'darwin'` (`main.ts`) and `window.api.app.platform === 'win32'` (`App.tsx`) branches.
- Business code in `src/` and `electron/` is shared across both platforms; APIs exposed by `preload.ts` must pair with handlers in `ipc.ts`.
- Tests live in `electron/logicTest.ts` / `electron/agentTest.ts`; add assertions for new features.
- Resources bundled with a release (e.g. `docs/*.docx`) are kept in the repository; build artifacts, editor settings, and process documents are not committed.

## License

Business Source License 1.1 (source visible, non-commercial use; automatically converts to Apache 2.0 on the Change Date 2029-12-01). See the repository [LICENSE](../LICENSE) for details.
