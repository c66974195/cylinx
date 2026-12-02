#!/usr/bin/env bash
#
# Cylinx Windows 版一键打包：生成 NSIS 安装包 exe
# ---------------------------------------------------------------
# 可在 macOS 上交叉打包（需 macOS 10.15+，electron-builder 用纯 JS 提取卸载器，
# 不需要 Wine），也可在 Windows 的 Git Bash / MSYS2 中运行。
#
# 用法： bash scripts/build-win.sh   或   npm run distribute
# 只想构建不验证： CYLINX_NO_VERIFY=1 bash scripts/build-win.sh
# ---------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> [Cylinx Windows] 开始打包 win32-x64 / NSIS"

# 清除 Electron 宿主（WorkBuddy 等）注入的环境变量，否则 electron-builder 会崩或写二进制被拦
unset ELECTRON_RUN_AS_NODE 2>/dev/null || true
unset NODE_OPTIONS 2>/dev/null || true

# 默认走国内镜像：下载 Electron win32-x64 与 NSIS / winCodeSign 工具包更稳
export ELECTRON_MIRROR="https://registry.npmmirror.com/-/binary/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://registry.npmmirror.com/-/binary/electron-builder-binaries/"

echo "==> [1/4] 生成 Windows 多尺寸图标 build/icon.ico"
if command -v python3 >/dev/null 2>&1; then
  python3 scripts/make-ico.py
else
  echo "    未找到 python3，使用仓库中已有的 build/icon.ico"
fi

echo "==> [2/4] 验证：npm test + tsc + vite build"
npm test
npx tsc --noEmit
npm run build

echo "==> [3/4] electron-builder 打 NSIS 安装包（win32-x64）"
# -c.directories.output 是行内合并配置，绝不能用 --config 文件整体替换 package.json.build
# 直接调 node 入口 + 抬高堆上限：之前默认堆下打包阶段偶发 OOM（RC=134），12G 稳定通过
env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE \
  node --max-old-space-size=12288 ./node_modules/electron-builder/out/cli/cli.js --win --x64 -c.directories.output=release

echo "==> 附带用户说明到 release/（Windows 版，中英双语）"
cp docs/使用说明-Win版.docx release/使用说明-Win版.docx
cp docs/User-Guide-Win.en.docx release/User-Guide-Win.en.docx

echo "==> [4/4] 产物校验"
if [ "${CYLINX_NO_VERIFY:-0}" = "1" ]; then
  echo "    已按 CYLINX_NO_VERIFY=1 跳过校验"
else
  bash scripts/verify-win.sh
fi
