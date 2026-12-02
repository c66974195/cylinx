> English | [中文](双端合并记录.md)

# Dual-Platform Merge Record (Process Document)

> This article records the process and verification results of merging the MacApp / WinApp projects into a single project on 2026-12-02, for traceability; for daily use and development see [Quick Start](EN-Quick-Start.md) / [Development Guide](EN-Development.md).

## Background

Before the merge, about 90% of the source code on both platforms was byte-for-byte identical; all differences were platform conditional branches, with no business logic differences. However, during development of the model group feature, Win `ipc.ts` once missed a sync and required manually inserting a handler — maintaining two platforms was error-prone.

## Execution Summary

1. Created the rollback tag `pre-merge-backup` at commit `4a2ddf9`.
2. Created the single project (initially `CylinxApp/`, migrated to the repository root `Cylinx/` the same day), copied the skeleton from the Mac side, and merged the Win-specific files: `src/App.tsx` (with WindowControls and `isWindows` layout branches), `electron/main.ts` (`isMac` conditions and crashHandler), `electron/preload.ts` (exposes `platform` and `win.*`), `electron/ipc.ts` (registers `win:*` handlers), `index.html` (title unified as Cylinx).
3. Unified dependencies and scripts in `package.json`; merged the build configuration into a single `package.json.build`.
4. Kept both versions of the user guide (Mac / Win), distributed with their respective installers.

## Key Decisions

- **Did not use `--config builder-*.json` to split configuration**: electron-builder's `--config <file>` replaces `package.json.build` wholesale, which historically caused dmg packages to omit the guide document and file names to revert to `macapp-dbmanager`; instead we merged the build fields (mac/win keys don't conflict) and kept the inline `-c.directories.output` deep-merge mechanism in scripts.
- **Enabled crashHandler on all platforms**: eliminates differences and improves Mac troubleshooting; `oracledbLazy.ts` was dead code and was not carried over.
- **Cleaned up old directories only after acceptance passed**, keeping git tags for rollback at any time.

## Verification Results

- `npx tsc --noEmit` passed; `npm test` 597/0; `npm run build` passed.
- Mac arm64 / x64 dmg packaged and automatic smoke test passed; Mac render branch check (`platform=darwin`, branding right-aligned, no window buttons) passed.
- Win Setup.exe packaging and renderer-layer verification passed; Windows real-machine smoke test requires user cooperation.
- IPC pairing: 43 handlers ↔ 43 invokes, zero missing in both directions.
- 21 real main-process IPC smoke items and UI interactions (model groups / theme / new connection dialog) all passed.

## Rollback

```bash
git reset --hard pre-merge-backup
```

The tag contains all pre-merge source code; the pre-migration state can also be rolled back with `git reset --hard pre-relocation-backup`. After acceptance passed, the old `MacApp/` and `WinApp/` were deleted; the process documents were removed from the code repository, and this article is best kept in the Wiki.
