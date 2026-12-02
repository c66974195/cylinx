#!/bin/bash
#
# Cylinx 一键打包分发（双击运行版）
# ---------------------------------------------------------------
# 本文件可直接双击运行，无需任何命令行知识：
#   - 自动检查 Node.js / npm 是否已安装；
#   - 调用同目录下的 distribute.sh 完成构建与打包；
#   - 构建结束后窗口会停留，方便你查看结果与错误信息。
#
# 说明：双击后系统会用“终端”程序运行本脚本并显示实时进度。
#      如果中途失败，请阅读窗口中红色的错误信息，或联系开发者。
# ---------------------------------------------------------------

# 定位到脚本所在目录（scripts/）
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

clear
echo "=================================================="
echo "        Cylinx 一键打包分发（双击运行）"
echo "=================================================="
echo ""

# 1) 前置检查：Node.js
if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 Node.js。"
  echo "   请先到 https://nodejs.org 下载并安装 Node.js（LTS 版），"
  echo "   安装完成后再双击本文件运行。"
  echo ""
  echo "按回车键关闭窗口..."
  read
  exit 1
fi

# 2) 前置检查：npm
if ! command -v npm >/dev/null 2>&1; then
  echo "❌ 未检测到 npm（通常随 Node.js 一起安装）。"
  echo "   请重新安装 Node.js：https://nodejs.org"
  echo ""
  echo "按回车键关闭窗口..."
  read
  exit 1
fi

# 3) 前置检查：依赖是否已安装
if [ ! -d "$SCRIPT_DIR/../node_modules" ]; then
  echo "⚠️  尚未安装项目依赖（node_modules 不存在）。"
  echo "   正在自动执行 'npm install'（首次较慢，请耐心等待）..."
  echo ""
  ( cd "$SCRIPT_DIR/.." && npm install )
  if [ $? -ne 0 ]; then
    echo ""
    echo "❌ 依赖安装失败，请检查网络后重试，或联系开发者。"
    echo ""
    echo "按回车键关闭窗口..."
    read
    exit 1
  fi
  echo ""
fi

# 4) 执行打包（distribute.sh 会自动定位到项目根目录）
echo "🚀 开始构建与打包，请稍候（首次会下载 Electron 运行时，可能需几分钟）..."
echo ""
bash "$SCRIPT_DIR/distribute.sh"
RC=$?

echo ""
echo "=================================================="
if [ $RC -eq 0 ]; then
  echo "🎉 打包完成！分发文件已生成在项目的 release/ 目录："
  echo "   - Cylinx-0.1.0-arm64.dmg   Apple Silicon（M 系列）专用"
  echo "   - Cylinx-0.1.0-x64.dmg     Intel 芯片专用"
  echo "   - 使用说明-Mac版.docx     用户文档（macOS 中文版）"
  echo "   - User-Guide-Mac.en.docx 用户文档（macOS 英文版）"
  echo ""
  echo "   把《使用说明-Mac版.docx》和《User-Guide-Mac.en.docx》与对应芯片的 dmg 一起发给对方即可（按芯片选其一）。"
  echo "   打包完成后 Cylinx 已自动启动，可直接体验最新版本。"
else
  echo "⚠️  打包过程中出现错误（退出码 $RC）。"
  echo "   请向上滚动查看红色错误信息，或联系开发者协助。"
fi
echo "=================================================="
echo ""
echo "按回车键关闭窗口..."
read
