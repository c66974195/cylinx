# Cylinx v0.1.0 发行说明

> 发布日期：2026-12-01 ｜ 版本标签：`v0.1.0`

## 本次更新

### 修复
- 修复数据展示区偶发「共 ? 条」「第 1 / ? 页」的问题：分页总数统计增加多策略兜底，绕开多表查询、行尾注释等导致的 COUNT 失败；翻页时不再用失败结果覆盖上一次的有效总数。
- 修正 SQL 编辑框误导文案：改为「按 Enter 就地重跑」。

### 新增与改进
- 结果标签支持双击 / 右键重命名。
- 结果标签内的 SQL 可直接编辑，按 Enter 就地重跑（不新建标签）。
- SQL 补全逻辑重构，表名字段补全更稳定。
- 总页数大于 1 时，「复制」按钮显示为「复制当前页」。

## 下载

> ⚠️ 安装包体积较大（Mac 双架构约 122–126 MB，Win 约 96 MB），Gitee 发行版单附件有大小限制，下载地址统一放夸克网盘。

| 平台 | 芯片 / 架构 | 文件 | 大小 | 下载 |
|---|---|---|---|---|
| macOS | Apple Silicon (M1/M2/M3/M4) | `Cylinx-0.1.0-arm64.dmg` | 122 MB | [夸克网盘](https://pan.quark.cn/s/4616b6ec14ab) |
| macOS | Intel | `Cylinx-0.1.0-x64.dmg` | 126 MB | [夸克网盘](https://pan.quark.cn/s/e856523f2092) |
| Windows | 64 位 | `Cylinx-0.1.0-win-x64-Setup.exe` | 96 MB | [夸克网盘](https://pan.quark.cn/s/4ced0d411d3e) |

> 三个链接均为永久有效、无提取码；打开后点保存到自己的网盘即可下载。

## 安装说明

### macOS
1. 根据芯片选择对应 dmg：Apple Silicon 选 `arm64`，Intel 选 `x64`（不知道芯片可点左上角  → 关于本机查看）。
2. 双击 dmg 挂载，把 `Cylinx.app` 拖入「应用程序」文件夹。
3. 首次打开若提示「无法验证开发者」，右键 → 打开 → 再点「打开」；或在「系统设置 → 隐私与安全性」中允许。

### Windows
1. 双击 `Cylinx-0.1.0-win-x64-Setup.exe` 安装。
2. 若 SmartScreen 提示，点「更多信息」→「仍要运行」。

## 校验（可选）

| 文件 | SHA-256 |
|---|---|
| `Cylinx-0.1.0-arm64.dmg` | `48b1af470cfb265303f232c6975e5362f10599f04d43960ac0e1c3194f53b138` |
| `Cylinx-0.1.0-x64.dmg` | `ac0dd5ebc2fa4755877ac7e3379377618b32bb3f4ff6ae4a409bb5fecd624da8` |
| `Cylinx-0.1.0-win-x64-Setup.exe` | `74a3cc5834f1a23bc88a20f9ab633c72cac2a3325ef65c99d7fa23c1657fb0c1` |

> 生成校验值：`shasum -a 256 <文件>`（macOS）或 `certutil -hashfile <文件> SHA256`（Windows）。

## 反馈

遇到问题请在仓库 [Issues](https://gitee.com/c66974195/cylinx/issues) 反馈，并附上：系统版本、芯片架构、复现步骤、相关 SQL（如有）。
