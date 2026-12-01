# Cylinx · Windows 版

与 macOS 版（`../MacApp`）共用同一套业务代码的独立 Electron 工程：React 渲染层、主进程 IPC、6 种数据库驱动、AI Agent、SQL 诊断、配置持久化全部复用，只做 Windows 平台适配与打包。

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/` | React 渲染层（含 Windows 无边框窗口控制按钮） |
| `electron/` | 主进程 / IPC / 数据库 / AI / 诊断 |
| `public/`、`build/` | 应用图标（含 `icon.ico`，由 `scripts/make-ico.py` 生成） |
| `scripts/build-win.sh` | 一键打包（macOS 交叉打包 / Git Bash 均可） |
| `scripts/build-windows.bat` | Windows 机器上的一键打包 |
| `scripts/verify-win.sh` | 产物校验（PE 头、asar 资源、渲染层） |
| `docs/使用说明.md` | 给最终用户的安装与使用说明 |
| `release/` | 打包产物：`Cylinx-0.1.0-win-x64-Setup.exe` |

## 常用命令

```bash
npm run dev                 # 开发模式（Windows / macOS 均可）
npm test                    # agent + 逻辑测试
npx tsc --noEmit            # 类型检查
npm run build               # 前端 + 主进程构建
bash scripts/build-win.sh   # 验证 + 生成 NSIS 安装包 + 产物校验
```

在 Windows 上原生出包：双击 `scripts/build-windows.bat`（需 Node.js 18+）。

## 与 macOS 版的差异

1. `electron/main.ts`：`titleBarStyle: 'hiddenInset'` 仅 macOS 使用；Windows 用 `frame: false` 无边框窗口，右上角的最小化 / 最大化 / 关闭由 `src/App.tsx` 的 `WindowControls` 经 `win:*` IPC 控制。
2. 关闭 GPU / 沙箱的兼容开关只在 macOS 生效，Windows 保留 GPU 加速。
3. `package.json` 使用 `win` + `nsis` 配置（无 dmg / entitlements / hardenedRuntime）。
4. 图标由 `build/icon_*.png` 合成为多尺寸 `build/icon.ico`。
5. 数据仍写入 `app.getPath('userData')`（Windows 上为 `%APPDATA%\Cylinx`）。

## 交叉打包说明

macOS 10.15+ 上 electron-builder 使用纯 JS 读取卸载器（`UninstallerReader`），**不需要 Wine** 即可生成 NSIS 安装包；若该步骤失败会回退到 Wine / Parallels 虚拟机。Windows 二进制（Electron win32-x64、NSIS、winCodeSign）默认从国内镜像下载。macOS 无法运行 exe，因此 `verify-win.sh` 会用本机 Electron 加载 win 包内 asar 页面验证渲染层与图标，最终冒烟仍建议在 Windows 上双击完成。
