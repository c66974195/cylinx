#!/usr/bin/env bash
#
# Windows 产物校验：安装包格式、asar 资源、原生模块、渲染层端到端。
# macOS 无法直接运行 exe，因此用本机 Electron 加载 win 包内 asar 页面，
# 验证 React 界面与静态资源确实可用（等价于「打包后启动」的渲染层部分）。
# ---------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> 安装包文件"
shopt -s nullglob
EXES=(release/*.exe)
if [ ${#EXES[@]} -eq 0 ]; then
  echo "❌ release/ 下没有 exe，打包可能未成功"
  exit 1
fi
for f in "${EXES[@]}"; do
  echo "  $f  ($(du -h "$f" | awk '{print $1}'))"
  file "$f"
  # PE/NSIS 可执行文件以 MZ 开头
  MAGIC="$(head -c 2 "$f")"
  if [ "$MAGIC" != "MZ" ]; then
    echo "❌ $f 不是有效的 Windows PE 文件（缺少 MZ 头）"
    exit 1
  fi
done

ASAR="release/win-unpacked/resources/app.asar"
if [ ! -f "$ASAR" ]; then
  echo "❌ 缺少 $ASAR"
  exit 1
fi

echo "==> asar 内页面与图标资源"
npx asar list "$ASAR" | grep -E '^/dist/(app-icon\.png|icons/icon\.png|index\.html)$' || {
  echo "❌ asar 内缺少页面或图标资源"; exit 1;
}

echo "==> 解包的原生模块（oracledb win32-x64 等）"
if [ -d release/win-unpacked/resources/app.asar.unpacked ]; then
  find release/win-unpacked/resources/app.asar.unpacked -name '*.node' | head -20
else
  echo "  （无解包目录，纯 JS 依赖不需要）"
fi

echo "==> 渲染层端到端验证"
if [ "$(uname)" = "Darwin" ]; then
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    node_modules/electron/dist/Electron.app/Contents/MacOS/Electron scripts/verify-renderer.cjs 2>&1 \
    | grep -E 'WIN_RENDER_CHECK|WIN_RENDER_CHECK_ERROR' | head -5
  RC=${PIPESTATUS[0]}
  if [ "$RC" -ne 0 ]; then
    echo "❌ 渲染层验证未通过（exit=$RC）"
    exit "$RC"
  fi
  echo "✅ 渲染层验证通过；Windows exe 无法在 macOS 运行，请在 Windows 上双击安装包做最终冒烟"
else
  echo "  当前为 Windows 环境：请直接运行 release/win-unpacked/Cylinx.exe 或双击安装包验证"
fi

echo "==> ✅ Windows 产物校验完成"
