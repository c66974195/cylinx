# Cylinx v0.2.0 发行说明

> 发布日期：2026-12-03 ｜ 版本标签：`v0.2.0`

## 本次更新

### 新增与改进

- **AI 回复语言跟随界面语言**：切换到 English 后，AI 回答、执行过程阶段、工具与结果说明、SQL 纠错分析、写操作确认与执行结果提示全部为英文，不再整段回中文。
- 模型下拉与 AI 面板可见文案全部本地化：执行过程、清空对话、立即执行、配置模型、新建组、生成 SQL、确认执行全部 N 条、停止等。
- 系统文案双语化：连接测试回显、保存 SQL / 导出 Excel 对话框标题与过滤器等。

### 修复

- 修复英文界面下 AI 仍整段回中文。根因：语言漂移重置判断读请求 `locale`，而模型调用读全局 `ipcLocale`，两者靠异步同步对齐，时序错位时产生「英文 system + 中文工具定义」的混合上下文，模型据此改用中文回答。现在请求 `locale` 是语言唯一权威源，并在续写阶段沿用同一 locale。
- 修复写操作 / 多表批量确认后的回复未跟随界面语言。
- 修复错误分析（explainError）在英文界面下仍输出中文。

## 下载

| 平台 | 芯片 / 架构 | 文件 | 大小 |
|---|---|---|---|
| macOS | Apple Silicon (M1/M2/M3/M4) | `Cylinx-0.2.0-arm64.dmg` | 123 MB |
| macOS | Intel | `Cylinx-0.2.0-x64.dmg` | 128 MB |
| Windows | 64 位 | `Cylinx-0.2.0-win-x64-Setup.exe` | 96 MB |

下载地址：[GitHub Releases](https://github.com/c66974195/cylinx/releases/tag/v0.2.0)（三个文件已作为发行版附件直接提供）｜ [Gitee 发行版](https://gitee.com/c66974195/cylinx/releases/tag/v0.2.0)。

夸克网盘备用下载：[arm64](https://pan.quark.cn/s/a64439549641) ｜ [x64](https://pan.quark.cn/s/a94cd83aa495) ｜ [Windows](https://pan.quark.cn/s/6c0f0fa76b89)。

> v0.1.0 的旧下载（夸克网盘）仍可用：[arm64](https://pan.quark.cn/s/4616b6ec14ab) ｜ [x64](https://pan.quark.cn/s/e856523f2092) ｜ [Windows](https://pan.quark.cn/s/4ced0d411d3e)。

## 安装说明

### macOS
1. 根据芯片选择对应 dmg：Apple Silicon 选 `arm64`，Intel 选 `x64`（不知道芯片可点左上角  → 关于本机查看）。
2. 双击 dmg 挂载，把 `Cylinx.app` 拖入「应用程序」文件夹。
3. 首次打开若提示「无法验证开发者」，右键 → 打开 → 再点「打开」；或在「系统设置 → 隐私与安全性」中允许。

### Windows
1. 双击 `Cylinx-0.2.0-win-x64-Setup.exe` 安装。
2. 若 SmartScreen 提示，点「更多信息」→「仍要运行」。

## 校验（可选）

| 文件 | SHA-256 |
|---|---|
| `Cylinx-0.2.0-arm64.dmg` | `d760c3284bbe8e9d8a9d988837ff08f3d296b10e2128527882840ccfb93b78ad` |
| `Cylinx-0.2.0-x64.dmg` | `42da69c8a2189111bfe8c06a5f608b42987348bb6e4e5c8ec9070372a813bb54` |
| `Cylinx-0.2.0-win-x64-Setup.exe` | `651c3cef21c18fc08dd3a7a7a2f51f3ff1bafba4f399378ce0adf9183e2efd82` |

> 生成校验值：`shasum -a 256 <文件>`（macOS）或 `certutil -hashfile <文件> SHA256`（Windows）。

## 反馈

遇到问题请在仓库 [Issues](https://github.com/c66974195/cylinx/issues) 反馈，并附上：系统版本、芯片架构、复现步骤、相关 SQL（如有）。
