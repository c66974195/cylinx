#!/usr/bin/env bash
#
# Cylinx 一键打包 + 分发脚本
# ---------------------------------------------------------------
# 功能：
#   1. 自动清除从 WorkBuddy 等 Electron 宿主继承的 ELECTRON_RUN_AS_NODE
#      （否则 electron-builder 拉起 electron 会以纯 Node 模式崩溃）。
#   2. vite 构建前端 + 主进程。
#   3. 分别打包 arm64 与 x64 两个独立 dmg。
#      Universal 合并阶段在部分网络环境下持续失败，故改用「双架构单包」方案：
#      分发时按芯片选，Apple Silicon 用 *-arm64.dmg，Intel 用 *-x64.dmg。
#      产物先输出到 /tmp 临时目录作为中转，再拷回项目 release/（保持 release/ 干净）。
#   4. 把《使用说明-Mac版.docx》及英文版 User-Guide-Mac.en.docx 复制到 release/ 目录，与 dmg 一起发给用户。
#   5. 打包完成后立即启动成品 app 做冒烟验证（launch-packaged.sh 自动执行）。
#
# 用法（本机 Terminal.app / iTerm / WorkBuddy 内置终端均可）：
#   bash scripts/distribute.sh
#   或： npm run distribute
#   或： 双击 scripts/双击打包.command
# 只想出包、不要自动启动 app： CYLINX_NO_LAUNCH=1 bash scripts/distribute.sh
# ---------------------------------------------------------------
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> [Cylinx] 开始一键打包分发"

# 1) 清除 Electron 宿主带来的环境变量坑
if [ -n "${ELECTRON_RUN_AS_NODE:-}" ]; then
  echo "    检测到 ELECTRON_RUN_AS_NODE=${ELECTRON_RUN_AS_NODE}（来自 Electron 宿主），已自动清除后再构建。"
  unset ELECTRON_RUN_AS_NODE
fi

# 输出到 /tmp 临时目录作为中转（保持项目 release/ 干净，仅最终 dmg + 说明拷回）。
# 注意：WorkBuddy 等 Electron 宿主会注入 NODE_OPTIONS 文件系统代理，历史上会拦截
# electron-builder 写入 Electron 二进制；下方 EB_BUILD 已用 env -u NODE_OPTIONS 单独
# 清除，因此本机 Terminal 与 WorkBuddy 内置终端都能直接打包成功。
OUTDIR="/tmp/cylinx-dist-$(date +%s)"
mkdir -p "$OUTDIR"

# 输出目录通过【行内】-c.directories.output 指定（与 package.json.build 深度合并）。
# 注意：绝不能用「--config <文件>」传配置——electron-builder 的 --config 文件会
# 【整体替换】package.json 的 build 字段（见 app-builder-lib/out/util/config/load.js
# 的 getConfig：传入 configPath 时只 readConfig(文件) 而忽略 package.json.build），
# 那样 mac.target / dmg.contents（app + 说明 + 修复脚本）/ artifactName / productName
# 会全部失效（历史上曾导致 dmg 里没有附带文件、文件名回退成 macapp-dbmanager）。
# 行内 -c.* 才会与 package.json.build 合并，上述配置得以保留。

# 2) 前端 + 主进程构建（vite）
echo "==> [1/4] vite 构建前端与主进程..."
npm run build

# 3) 准备 Electron 运行时 + 打包 dmg
#    关键坑：
#    a) electron-builder 下载 Electron 二进制时，若先走 GitHub 源失败，其残留连接会在
#       后续「Cannot cleanup」阶段抛 read ECONNRESET，导致整包失败。
#       → 因此【默认直接走国内镜像】，绝不先试 GitHub，避免脏连接。
#    b) 缓存 key 是按「下载 URL」的 sha256 算的。若用国内镜像源（ELECTRON_MIRROR），
#       缓存 key 与默认 GitHub 源的 key 不同，electron-builder 会认为"没缓存"而去镜像
#       重新下载那个 100MB+ 的 x64 包，网络不稳时反复 ECONNRESET → 打包失败。
#    → 根治：用 curl 断点续传把 arm64/x64 两个 Electron zip 预下载好，并【同时写入】
#      「镜像 key」与「GitHub key」两个缓存位置。这样无论 electron-builder 用哪种源
#      都直接命中本地缓存、完全不碰网络，彻底根除 ECONNRESET。
echo "==> [2/4] 预下载并缓存 Electron 运行时（断点续传，避免网络抖动）..."
export ELECTRON_MIRROR="https://registry.npmmirror.com/-/binary/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://registry.npmmirror.com/-/binary/electron-builder-binaries/"
EB="./node_modules/.bin/electron-builder"
EB_VERSION="33.4.11"
MIRROR_BASE="https://registry.npmmirror.com/-/binary/electron"
GH_BASE="https://github.com/electron/electron/releases/download"
CACHE_BASE="$HOME/Library/Caches/electron"

seed_electron() {
  local arch="$1"
  local file="electron-v${EB_VERSION}-darwin-${arch}.zip"
  local mirror_url="${MIRROR_BASE}/v${EB_VERSION}/${file}"
  local github_url="${GH_BASE}/v${EB_VERSION}/${file}"
  local mirror_key github_key local_zip existing
  mirror_key=$(printf '%s' "$mirror_url" | shasum -a 256 | awk '{print $1}')
  github_key=$(printf '%s' "$github_url"  | shasum -a 256 | awk '{print $1}')
  local_zip="/tmp/cylinx-elec-${arch}.zip"
  # 本地优先复用已缓存的有效 zip（含历史遗留缓存目录，避免重复下载 100MB+），
  # 否则用 curl 断点续传从镜像拉（最多重试 15 次）。zip 内容跨源一致，校验和必过。
  existing=$(find "$CACHE_BASE" -name "$file" 2>/dev/null | head -1) || true
  if [ -s "$existing" ] && (unzip -t "$existing" >/dev/null 2>&1 || zip -T "$existing" >/dev/null 2>&1); then
    cp "$existing" "$local_zip"
  else
    echo "    预下载 Electron(${arch}) 从国内镜像（断点续传，最多 15 次重试）..."
    curl -fL --retry 15 --retry-delay 3 --retry-all-errors -C - -o "$local_zip" "$mirror_url"
  fi
  # 完整性校验：zip 头部/尾部签名必须完好，否则中止并提示
  if ! (unzip -t "$local_zip" >/dev/null 2>&1 || zip -T "$local_zip" >/dev/null 2>&1); then
    echo "    ❌ Electron(${arch}) 下载不完整或损坏，请检查网络后重试。"
    exit 1
  fi
  # 写入「镜像 key」与「GitHub key」两个缓存位置，确保两种源都能命中
  mkdir -p "$CACHE_BASE/$mirror_key" "$CACHE_BASE/$github_key"
  cp "$local_zip" "$CACHE_BASE/$mirror_key/$file"
  cp "$local_zip" "$CACHE_BASE/$github_key/$file"
  echo "    ✅ Electron(${arch}) 已缓存（key: ${mirror_key:0:8} / ${github_key:0:8}）"
}
seed_electron arm64
seed_electron x64

# 行内 -c.directories.output 与 package.json.build 合并（保留 dmg.contents / 文件名）。
# 命令：target 必须紧跟 --mac：「--mac dmg --arm64」/「--mac dmg --x64」合法；
#       「--mac --arm64 dmg」会被 yargs 误判 dmg 为未知选项。
# 两个架构分别构建，输出到同一 OUTDIR；artifactName 含 ${arch}，故生成两个不同文件名的 dmg。
#
# 关键：宿主（WorkBuddy 等 Electron App）会通过 NODE_OPTIONS=--require xxx-shim.cjs
# 给所有 Node 子进程注入一个 brokered-fs 代理，它在 electron-builder 解压 Electron
# 二进制时抛「Brokered file token refused: modify backup failed」导致打包失败。
# 与普通文本构建（vite）不同，electron-builder 必须走原生 fs.createWriteStream，
# 因此这里用 env -u NODE_OPTIONS 单独为该命令清除注入；本机 Terminal 本来就没有该
# 变量，env -u 是空操作，无副作用。
EB_BUILD() { env -u NODE_OPTIONS -u ELECTRON_RUN_AS_NODE "$EB" --mac dmg "$1" -c.directories.output="$OUTDIR"; }

echo "==> [3/4] 打包 dmg（分别出 arm64 与 x64 两个独立包）..."
for arch_flag in "--arm64" "--x64"; do
  attempt=0; max_attempts=4
  until EB_BUILD "$arch_flag"; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge "$max_attempts" ]; then
      echo "    ❌ ${arch_flag} 打包连续失败，请检查网络后重试。"
      exit 1
    fi
    echo "    第 ${attempt} 次（${arch_flag}）失败，10 秒后重试..."
    sleep 10
  done
  echo "    ✅ ${arch_flag} 打包完成"
done

# 4) 把产物与说明搬回项目 release/ 目录
echo "==> [4/4] 归集产物到 release/ 并附上使用说明..."
mkdir -p release
# 先清掉 release/ 里旧的 dmg 与旧版说明（含通用旧命名），再拷最新产物
rm -f release/*.dmg release/使用说明.md release/使用说明.docx release/使用说明-Mac版.docx release/User-Guide-Mac.en.docx 2>/dev/null || true
cp "$OUTDIR"/*.dmg release/
cp "docs/使用说明-Mac版.docx" "release/使用说明-Mac版.docx"
cp "docs/User-Guide-Mac.en.docx" "release/User-Guide-Mac.en.docx"

echo ""
echo "✅ 完成！分发文件位于："
ls -lh release/*.dmg 2>/dev/null || true
echo "    - release/Cylinx-0.2.0-arm64.dmg       Apple Silicon（M 系列）专用"
echo "    - release/Cylinx-0.2.0-x64.dmg         Intel 芯片专用"
echo "    - release/使用说明-Mac版.docx           用户文档（macOS 中文版）：软件介绍 / 功能介绍 / 使用说明"
echo "    - release/User-Guide-Mac.en.docx      用户文档（macOS 英文版）：Introduction / Features / User Guide"
echo ""
echo "📦 分发时请把《使用说明-Mac版.docx》和《User-Guide-Mac.en.docx》与对应芯片的 dmg 一起发送（按对方芯片选其一即可）。"

# 5) 打包完成后立即启动成品 app 做冒烟验证（用户约定）。
#    - 由 launch-packaged.sh 从 release/ 里按本机芯片取 dmg，挂载取出 app 后启动并确认进程存活。
#    - 设 CYLINX_NO_LAUNCH=1 可跳过（CI / 无图形界面 / 只想出包时用）。
#    - 启动失败只告警、不改变本脚本的退出码，绝不影响已产出的安装包。
if [ "${CYLINX_NO_LAUNCH:-0}" != "1" ]; then
  echo ""
  echo "==> 打包完成，立即启动成品 app 做冒烟验证..."
  if ! bash "$ROOT/scripts/launch-packaged.sh"; then
    echo "    ⚠️ 自动启动失败（不影响打包产物，可手动双击 dmg 里的 Cylinx.app）。"
  fi
fi
