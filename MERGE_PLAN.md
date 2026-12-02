# Cylinx 双端代码合并方案（单一项目 + 平台条件分支）

> 状态：**已执行完成并验收通过（2026-12-02）**，单一工程 `CylinxApp/` 已建立并通过全部本机验证；用户验收通过后，旧 `MacApp/`、`WinApp/` 及根目录遗留 `main.js` 已清理。
> 回滚点：git tag `pre-merge-backup`（commit `4a2ddf9`）随时可回滚合并前完整代码。清理前已将 `.env.example` 保留到 `CylinxApp/.env.example`。
> 验证结果：`CylinxApp/` 下 `tsc --noEmit` 通过、`npm test` **597/0**、`npm run build` 通过；Mac arm64/x64 dmg 打包 + 自动启动冒烟通过；Win Setup.exe 打包 + 渲染层校验通过；合并版 Mac 渲染分支校验（`platform=darwin`、品牌靠右、无窗口按钮）通过。
> 待用户配合：Windows 实机双击 Setup.exe 冒烟（macOS 无法运行 exe）。
> 基线：`git 4a2ddf9`，合并前双端 `tsc --noEmit` 通过、`npm test` 597/0。

---

## 1. 结论摘要

可以合并，且收益明显。经逐文件对比：

| 目录 | 文件数 | 完全相同 | 有差异 |
|---|---|---|---|
| `src/` | 33 | 32 | 1（`src/App.tsx`） |
| `electron/` | 28 | 23 | 4（`ipc.ts`/`main.ts`/`preload.ts`/`logicTest.ts`） |
| 仅 Win 有 | — | — | `crashHandler.ts`、`oracledbLazy.ts` |

**约 90% 源码已逐字节相同**，剩余差异全部是平台条件分支，**没有一处业务逻辑差异**。

合并后：以后加功能从"改两遍 + 手动 cp + 双端回归"变成"改一遍"，可从根上消除两端不同步风险（本轮模型组功能就出现过 Win `ipc.ts` 漏同步、需手工补插 handler 的情况）。

---

## 2. 目标结构

新建唯一工程目录 `CylinxApp/`（避免与现有 `MacApp/`、`WinApp/` 混淆）：

```
Cylinx/
├── CylinxApp/                    ← 唯一源码工程
│   ├── src/                      ← 共用（来自 MacApp/src，App.tsx 见 §3.1）
│   ├── electron/                 ← 共用 + 平台条件（见 §3.2~§3.5）
│   ├── build/                    ← 合并两端图标/entitlements
│   ├── scripts/
│   │   ├── distribute.sh         ← Mac 打包（原样保留）
│   │   ├── build-win.sh          ← Win 打包（原样保留）
│   │   ├── verify-renderer.cjs   ← Win 渲染校验（保留）
│   │   ├── installer.nsh         ← Win NSIS（保留）
│   │   └── make-ico.py           ← Win 图标生成（保留）
│   ├── docs/                     ← 合并两端使用说明
│   ├── public/app-icon.png
│   ├── index.html                ← title 统一为 Cylinx
│   ├── package.json              ← 统一依赖 + scripts + build 配置（见 §4，不再拆 builder JSON）
│   ├── vite.config.ts            ← 完全相同，直接复用
│   ├── tsconfig.json             ← 完全相同，直接复用
│   └── release/                  ← 两端产物统一输出目录
├── MacApp/                       ← （已删除）原 macOS 工程，回滚见 tag pre-merge-backup
├── WinApp/                       ← （已删除）原 Windows 工程，回滚见 tag pre-merge-backup
├── .workbuddy/memory/MEMORY.md   ← 更新为单工程约定
└── README.md                     ← 合并平台章节
```

> 说明：选择"新建 `CylinxApp/`"而非"把 MacApp 提升到根目录"，是为了让旧目录在验收前保持可用、可随时回退；验收通过后删除即可，最终仍是单一工程根目录。

---

## 3. 差异文件的合并方式

### 3.1 `src/App.tsx`（唯一有差异的 src 文件）

Win 版多出 `WindowControls()` 组件（最小化/最大化/关闭，经 `window.api.win.*` IPC）与"品牌靠左 + 主题/窗口按钮靠右"的布局分支。

**合并策略**：以 Win 版为基础（它已含 Mac 分支），确认 `isWindows = window.api?.app?.platform === 'win32'` 在 Mac preload 暴露 `platform` 后成立即可。文件本身已同时包含两条分支，**直接取 Win 版作为合并版**，无需再改。

依赖：`preload.ts` 必须暴露 `platform` 字段（§3.3）。

### 3.2 `electron/main.ts`

差异点：
- Mac：无条件 `app.disableHardwareAcceleration()` + `no-sandbox` + `disable-gpu`
- Win：`import './crashHandler'` + `isMac` 条件 GPU 开关 + `frame: false` + `render-process-gone`/`did-fail-load` 错误弹窗 + `logStartup()` 埋点 + try/catch 包裹 `createWindow()`

**合并策略**：以 Win 版为基础（它已用 `const isMac = process.platform === 'darwin'` 做条件）。将 `crashHandler` 作为**全平台通用**启动诊断保留（对 Mac 无副作用：日志路径取不到 `LOCALAPPDATA` 时 fallback 到 `cwd`），既消除差异又增强 Mac 排障能力。合并后只剩 `isMac` 处的平台分支，属于合理差异。

### 3.3 `electron/preload.ts`

差异点：Win 多 `platform: process.platform` 和 `win: { minimize, toggleMaximize, close }`。

**合并策略**：**无条件暴露**两者。理由：
- `platform` 是 App.tsx 判断分支的前提，Mac 端也需要；
- `win.*` 只是 IPC 包装，Mac 上 UI 不渲染按钮就不会被调用，即使调用也因 §3.4 的空安全 handler 而无害。

合并后 preload 两端完全一致。

### 3.4 `electron/ipc.ts`

差异点：Win 多 3 个 handler（`win:minimize` / `win:toggleMaximize` / `win:close`），以及 1 行注释差异。

**合并策略**：**无条件注册**这 3 个 handler，实现已用 `BrowserWindow.fromWebContents(event.sender)` + `?.` 空安全，Mac 上无人调用。合并后 ipc.ts 两端完全一致。

### 3.5 `electron/logicTest.ts`

差异仅为：4 条断言块的位置不同（Win 在 ~1929 行、Mac 在 ~2119 行，内容完全相同）+ 2778 行 Mac 版正则写了 `!/title=\"上移\"/`、Win 版写 `!/title="上移"/`（正则语义等价，两端测试都通过）。

**合并策略**：取 Mac 版为基准，把引号统一为 `!/title="上移"/`，断言总数保持 597 不变。

### 3.6 仅 Win 有的两个文件

- `electron/crashHandler.ts`：**保留并全平台启用**（见 §3.2）。
- `electron/oracledbLazy.ts`：**死代码，建议删除**。全项目搜索无任何 import 引用，`db.ts` 两端已相同且都未使用它；其文档价值可转移到 `README` 的"已知问题"或保留注释在 `db.ts`。若不放心，可先保留，无害。

### 3.7 `index.html`

仅一行 title 差异：Mac 为 `DB Manager · AI 数据库管理工具`（旧标题），Win 为 `Cylinx · AI 数据库管理工具`。**统一取 Win 版**（与品牌一致）。

---

## 4. `package.json` 与构建配置

统一一份 `package.json`：
- `name`: `cylinx`（或沿用 `cylinx-win`，建议中性化）
- `version`/`author`/`license`/`main`: 保持一致
- `dependencies` / `devDependencies`: **两端完全相同**，直接合并
- `scripts` 合并：
  - `dev` / `build` / `preview` / `test` / `test:agent` / `test:logic` 共用
  - `distribute:mac`: `bash scripts/distribute.sh`（脚本内部已含完整 electron-builder 命令）
  - `distribute:win`: `bash scripts/build-win.sh`（同上）
  - `icon`: `python3 scripts/make-ico.py`

**关键决策（踩坑修正）：打包配置合并到同一份 `package.json.build`，绝不使用 `--config <文件>`**。

> 两个打包脚本的注释明确警告：electron-builder 的 `--config` 文件会**整体替换** `package.json.build`（见 `app-builder-lib/out/util/config/load.js` 的 `getConfig`），使 `mac.target` / `dmg.contents` / `artifactName` / `productName` 全部失效——历史上曾因此导致 dmg 里不附带说明文档、文件名回退成 `macapp-dbmanager`。脚本实际使用的是**行内** `-c.directories.output`（与 build 深度合并），因此必须保留这一机制。

合并方式：把 Win 的 `build` 字段整体并入 Mac 的 `build`（两者键互不冲突）：
- Mac 侧：`mac`（`icon.icns` / `hardenedRuntime` / entitlements）、`dmg`（window / artifactName / contents：Cylinx.app + 使用说明 + 修复脚本）
- Win 侧：`win`（`icon.ico` / `nsis` / `signAndEditExecutable` / `requestedExecutionLevel`）、`nsis`（含 `installer.nsh` / 快捷方式 / `artifactName`）、`portable`、`copyright`、`npmRebuild: false`
- `artifactName` 冲突：Mac 用 `dmg.artifactName`，Win 用顶层 `artifactName` + `nsis.artifactName`，**分属不同键，不冲突**，照搬即可
- `asarUnpack` / `npmRebuild`：Win 的 oracledb 原生模块需要 `npmRebuild: false`，该键放顶层对 Mac 打包无实质影响（Mac 脚本原本也没显式开启 rebuild），可直接保留

**脚本原样搬迁、无需修改**：两个脚本都用 `ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"` 相对自身定位，全项目搜索无硬编码 `MacApp/`、`WinApp/` 路径（仅 2 处注释文字）。搬到 `CylinxApp/` 后照常工作。

---

## 5. 非代码资源

| 资源 | 处理方式 |
|---|---|
| `build/icon.icns`、`icon.png` 及各尺寸 png | 两端相同，取一份 |
| `build/icon.ico` | Win 专有，保留 |
| `build/entitlements.mac.plist` | 两端都有，取一份 |
| `docs/使用说明-Mac版.docx`、`-Win版.docx` | 平台专有，都保留 |
| `docs/使用说明.md` | 两端有差异，**需人工确认**：合并为一份或改名保留两份（建议先 diff 后决定，不在方案阶段擅自取舍） |
| `README.md` | 合并平台章节，指向统一工程目录 |
| `.gitignore` | 根已有，补齐 `CylinxApp/` 下的产物忽略规则 |
| `package-lock.json` | 依赖相同但 lock 有差异（元数据不同），合并后重新 `npm install` 生成一份 |

---

## 6. 分阶段执行步骤

| 阶段 | 内容 | 验收点 |
|---|---|---|
| 0. 基线备份 | 在当前 `4a2ddf9` 打 tag `pre-merge-backup`；确认双端 597/0 | tag 存在 |
| 1. 建骨架 | 创建 `CylinxApp/`，复制 `src/`、`electron/`、`build/`、`scripts/`、`docs/`、`public/`、`index.html`、`vite.config.ts`、`tsconfig.json` | 文件齐全 |
| 2. 合并差异文件 | 按 §3 处理 5 个差异文件 + 2 个专有文件 | `cmp` 确认无意外差异 |
| 3. 配置合并 | 写统一 `package.json`（build 键合并两端配置）；`npm install` 生成新 lock | `npm run build` 成功 |
| 4. 测试 | `npx tsc --noEmit` + `npm test` | 597/0 |
| 5. Mac 打包冒烟 | `distribute:mac` 出 arm64 + x64 dmg，启动检查模型组 UI | 能启动、无破图、模型组可用 |
| 6. Win 打包验证 | `distribute:win` 出 Setup.exe；本机做渲染层校验（`verify-renderer.cjs`） | 校验通过；**Windows 实机冒烟需用户配合** |
| 7. 收尾 | 更新 `README`、`MEMORY.md`；验收通过后按用户指示清理旧目录并提交 | 2026-12-02 验收通过，旧目录已清理、已提交 |

---

## 7. 风险与回退

| 风险 | 缓解措施 |
|---|---|
| 打包产物路径从 `MacApp/release/` 变为 `CylinxApp/release/`，影响脚本/文档引用 | 全局搜索旧路径并更新；README 注明新路径 |
| `npmRebuild` / `asarUnpack` 差异导致某端原生模块（oracledb）失效 | 配置键分属 mac/win 不同层级不冲突；双端各打一次包并冒烟 Oracle 连接 |
| Win 无边框窗口在 Mac 上误渲染按钮 | `isWindows` 条件渲染已存在；Mac 冒烟时确认无窗口按钮 |
| `platform` 字段缺失导致 `isWindows` 判定失败 | preload 无条件暴露，Mac 冒烟确认品牌区在右侧、无窗口按钮 |
| Windows 实机行为无法在 macOS 验证 | 保留 `verify-renderer.cjs` 渲染校验；用户实机冒烟未通过时用 git tag 回滚 |
| 合并过程中误改业务代码 | 阶段 0 打 tag；合并前完整代码在 tag 中永久保留 |

**回退方式**：`git reset --hard pre-merge-backup`（tag 中含合并前全部源码）。

---

## 8. 验收标准

1. 单一工程 `CylinxApp/` 下 `npx tsc --noEmit` 通过、`npm test` 597/0；
2. Mac arm64/x64 dmg 能启动，模型组增删改/拖动/配色/内置组只读均正常；
3. Win Setup.exe 通过渲染层校验 ✅，并在 Windows 实机冒烟通过（**待用户配合**）；
4. 旧 `MacApp/`、`WinApp/` 已在验收通过后清理，合并前代码通过 git tag `pre-merge-backup` 保留 ✅；
5. `.workbuddy/memory/MEMORY.md` 已更新为单工程约定（不再需要双端 cp / 双端 tsc）✅。

---

*本文件记录了合并方案与执行结果。源码改动均在 `CylinxApp/`，旧工程已清理、回滚靠 git tag `pre-merge-backup`。*
