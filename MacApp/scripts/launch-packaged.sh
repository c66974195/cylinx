#!/usr/bin/env bash
#
# 启动「刚打包好的成品 app」做冒烟验证
# ---------------------------------------------------------------
# 从 release/ 里按本机芯片选对应 dmg → 挂载取出 Cylinx.app → 拷到 /private/tmp
# → 立即卸载 dmg → 清 quarantine → open 启动 → 等待并确认进程存活。
#
# 关键坑与对策：
#  1) 不能用「cp -R」：它会连带复制扩展属性/ACL，从 dmg 只读卷拷 app.asar 时
#     报 `Operation not permitted`。用 `cp -R -X`（不复制扩展属性）即可，
#     `ditto --noextattr` 作兜底。两者都失败才降级为直接从挂载卷启动。
#  2) 挂载点必须用 /private/tmp 真实路径（/tmp 是符号链接，按路径 detach 会
#     失败并残留卷）；卸载一律按 /dev/diskNsM 设备号。
#  3) 同一 dmg 若被反复挂载没推出会报「资源忙」。故每次启动前先停旧实例、
#     清理 Cylinx 家族的历史挂载卷，attach 失败时再清理重试一次。
#  4) 必须先 pkill 旧实例：否则 macOS 因相同 Bundle ID 只激活旧窗口，跑的不是新包。
#
# 用法： bash scripts/launch-packaged.sh
# ---------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

case "$(uname -m)" in
  arm64)  ARCH="arm64" ;;
  x86_64) ARCH="x64" ;;
  *) echo "❌ 未知 CPU 架构：$(uname -m)"; exit 1 ;;
esac

DMG=$(ls -t "$ROOT"/release/Cylinx-*-"$ARCH".dmg 2>/dev/null | head -1 || true)
if [ -z "$DMG" ] || [ ! -f "$DMG" ]; then
  echo "❌ 未找到 ${ARCH} 架构安装包：$ROOT/release/Cylinx-*-${ARCH}.dmg"
  echo "   请先执行 bash scripts/distribute.sh 打包。"
  exit 1
fi
echo "==> 安装包：$(basename "$DMG")（本机架构 ${ARCH}）"

DEST="/private/tmp/Cylinx-packaged"
APP="$DEST/Cylinx.app"

# 清理 Cylinx 家族 dmg 遗留的挂载卷（含用户手动双击没推出的卷）。
cleanup_stale_mounts() {
  hdiutil info | awk '
    /^image-path/ { p = substr($0, index($0, ": ")+2); hit = (p ~ /Cylinx|macapp-dbmanager/); next }
    hit && /^\/dev\/disk[0-9]+s[0-9]+/ { print $1 }
  ' | sort -u | while IFS= read -r dev; do
    [ -z "$dev" ] && continue
    env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE hdiutil detach "$dev" -force >/dev/null 2>&1 || true
  done
}

# 先停旧实例，再清历史卷（顺序不能反：卷上可能正跑着旧 app）
echo "==> 结束旧实例并清理历史挂载卷 ..."
pkill -x "Cylinx" 2>/dev/null || true
sleep 1
cleanup_stale_mounts

MP=$(mktemp -d /private/tmp/cylinx-launch-XXXXXX)
DEV=""
detach_mount() {
  if [ -n "$DEV" ]; then
    env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE hdiutil detach "$DEV" -quiet >/dev/null 2>&1 \
      || env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE hdiutil detach "$DEV" -force >/dev/null 2>&1 \
      || true
  else
    env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE hdiutil detach "$MP" -force >/dev/null 2>&1 || true
  fi
  rmdir "$MP" 2>/dev/null || true
}
trap detach_mount EXIT

attach_dmg() {
  env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE hdiutil attach -nobrowse -readonly -mountpoint "$MP" "$DMG" 2>&1
}

echo "==> 挂载 dmg，取出 Cylinx.app ..."
OUT=$(attach_dmg) || {
  echo "    ⚠️ 首次挂载失败，清理历史挂载后重试一次..."
  cleanup_stale_mounts
  OUT=$(attach_dmg) || {
    echo "$OUT"
    echo "❌ 挂载 dmg 失败。"
    exit 1
  }
}
DEV=$(printf '%s\n' "$OUT" | awk '/\/dev\/disk[0-9]+s[0-9]+/{print $1; exit}' || true)

if [ ! -d "$MP/Cylinx.app" ]; then
  echo "❌ dmg 内未找到 Cylinx.app，安装包可能损坏。"
  exit 1
fi

EXE=$(plutil -extract CFBundleExecutable raw -o - "$MP/Cylinx.app/Contents/Info.plist" 2>/dev/null || echo "Cylinx")
[ "$EXE" = "Cylinx" ] || pkill -x "$EXE" 2>/dev/null || true

# cp -R -X 不复制扩展属性（普通 cp -R 会在此报 Operation not permitted）
rm -rf "$APP" 2>/dev/null || true
mkdir -p "$DEST"
COPIED=0
if cp -R -X "$MP/Cylinx.app" "$APP" 2>/dev/null; then
  COPIED=1
elif ditto --norsrc --noextattr --noacl "$MP/Cylinx.app" "$APP" 2>/dev/null; then
  COPIED=1
fi

if [ "$COPIED" = "1" ]; then
  RUN_APP="$APP"
  detach_mount
  trap - EXIT
  echo "    app 已落到 ${APP}，dmg 卷已卸载（不会残留挂载卷）"
else
  rm -rf "$APP" 2>/dev/null || true
  RUN_APP="$MP/Cylinx.app"
  trap - EXIT   # 保留挂载卷，下次启动脚本会自动清理
  echo "    ⚠️ 拷贝仍失败，直接从 dmg 挂载卷启动（该卷会保留到下次启动）"
fi

# 本地生成的包通常不带 quarantine，清掉以防 Gatekeeper 首次拦截。
xattr -dr com.apple.quarantine "$RUN_APP" 2>/dev/null || true

echo "==> 启动 Cylinx（可执行文件：${EXE}）..."
env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE open "$RUN_APP"

# 等待主进程出现（最多 15 秒）
for _ in $(seq 1 15); do
  if pgrep -x "$EXE" >/dev/null 2>&1; then break; fi
  sleep 1
done

PID=$(pgrep -x "$EXE" | head -1 || true)
if [ -n "$PID" ]; then
  echo "✅ Cylinx 已启动（PID ${PID}）"
  echo "   运行路径：$RUN_APP"
  echo "   来自安装包：$DMG"
  exit 0
fi

echo "❌ 未检测到 Cylinx 进程，启动可能失败。"
echo "   可直接运行看报错：\"$RUN_APP/Contents/MacOS/$EXE\""
exit 1
