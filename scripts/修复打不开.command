#!/bin/bash
# ============================================================
#  Cylinx 打不开？双击我，自动修复 macOS 拦截
# ============================================================
# 适用场景：把本 dmg 里的 Cylinx.app 拖到「应用程序」后，
# 双击 Cylinx.app 提示「无法验证开发者 / 已损坏」时，运行本脚本即可。
# 原理：移除 macOS 给 app 打上的隔离标记（quarantine），从而允许打开。

APP="/Applications/Cylinx.app"

echo "=================================================="
echo "        Cylinx 打不开？一键修复工具"
echo "=================================================="
echo ""

if [ ! -d "$APP" ]; then
  echo "[提示] 没有在「应用程序」文件夹找到 Cylinx.app"
  echo "        请先把本窗口里的 Cylinx.app 拖到右侧「Applications」图标，"
  echo "        再双击运行本脚本。"
  echo ""
  read -p "按回车键关闭窗口"
  exit 1
fi

echo "正在移除系统安全拦截标记（可能需要输入开机密码）..."
echo "（密码输入时屏幕不显示字符，输完直接按回车即可）"
echo ""

# 优先用 sudo 移除；若 sudo 失败（普通用户对自己拖入的 app 也常可直接移除），
# 则降级为不加 sudo 重试；两者都失败才提示手动执行。
if sudo xattr -rd com.apple.quarantine "$APP" 2>/dev/null; then
  echo "已成功移除拦截标记。"
elif xattr -rd com.apple.quarantine "$APP" 2>/dev/null; then
  echo "已成功移除拦截标记。"
else
  echo "自动移除失败，请手动在「终端」里执行下面这行命令后输入密码回车："
  echo "    sudo xattr -rd com.apple.quarantine /Applications/Cylinx.app"
fi

echo ""
echo "现在回到「应用程序」，双击 Cylinx.app 即可打开。"
echo ""
read -p "按回车键关闭窗口"
