> 中文 | [English](User-Guide-Win.en.md)

# Cylinx 使用说明（Windows 版）

> 版本 0.2.0 ｜ 一款面向开发者的 AI 数据库可视化管理工具

## 一、软件简介

Cylinx 把「数据库连接 / 表结构浏览 / SQL 查询 / AI 问答」放在一个窗口里：

- 左侧管理连接与表结构，中间用自然语言向 AI 提问，右侧查看查询结果。
- AI 会先查真实表结构再生成 SQL；生成的 SQL 执行报错会自动纠正后重试；手写 SQL 报错会给出错误原因与修正 SQL。
- 支持 MySQL、PostgreSQL、SQL Server、Oracle、Redis、MongoDB 六类数据库。

## 二、安装

**系统要求**：Windows 10 / 11，64 位（x64），无需安装 .NET 或数据库客户端。

1. 下载 `Cylinx-0.2.0-win-x64-Setup.exe`，双击运行。
2. 若出现蓝色提示「Windows 已保护你的电脑」：点 **更多信息 → 仍要运行**。
   > 本软件未购买商业代码签名证书，Windows SmartScreen 会对未签名的 installer 弹出提示，这是正常现象，不代表文件有病毒。
3. 安装包启动后会先弹出语言选择对话框，可选 **English** 或 **简体中文**；选择后点 **OK**，后续安装向导（含安装进度）将以所选语言显示。
4. 安装向导中可选择安装目录，默认装到当前用户的 `%LOCALAPPDATA%\Programs\Cylinx`，**不需要管理员权限**；建议勾选「创建桌面快捷方式」。
5. 安装完成后从桌面或开始菜单启动 Cylinx。

> 免安装用法：`release/win-unpacked/Cylinx.exe` 可直接双击运行（需保留整个 `win-unpacked` 目录）。如需单文件便携版，在开发者环境执行 `npx electron-builder --win portable --x64 -c.directories.output=release` 生成 `*-Portable.exe`。

## 三、首次使用

1. **新建连接**：左侧「新建连接」，选择数据库类型，填写主机 / 端口 / 库名 / 账号密码，可勾选「记住密码」（密码在本机加密保存，非明文）。
2. **配置 AI 模型**（可选，仅 AI 问答需要）：右上角或设置里打开「模型配置」，填写兼容 OpenAI 接口的 `Base URL`、`API Key`、`模型名`，保存后可先点「测试连接」。也可以使用环境变量 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`。
3. **开始提问**：在中间输入框输入自然语言，例如「多少个用户？」「查一下最近 10 条预警记录」，AI 会自动查表结构、生成并只读执行 SQL；写操作会先弹出确认。
4. **手写 SQL**：可直接写 SQL 执行；报错时点错误分析，会给出关键字 / 表名 / 字段的核对结果与修正 SQL。

## 四、窗口说明

Windows 版使用无边框窗口，顶部标题栏可拖动；右上角除了产品名和图标外，还有三个自定义按钮：**最小化、最大化 / 还原、关闭**。macOS 版则由系统红黄绿按钮控制。

## 五、卸载

- 设置 → 应用 → 已安装的应用 → Cylinx → 卸载；或运行安装目录下的卸载程序。
- 卸载不会删除用户数据；如需彻底清理，手动删除 `%APPDATA%\Cylinx`（连接配置、模型配置、对话历史）。

## 六、常见问题

**Q：双击安装包没反应 / 被杀毒软件删除？**
A：多为 SmartScreen 或杀软对未签名 exe 的误报。选择「仍要运行」或加入白名单；也可让管理员用企业证书签名后分发。

**Q：Oracle 连不上？**
A：本版使用 Oracle Thin 模式（纯 JS），不需要安装 Oracle Instant Client，但要求 Oracle 数据库 12.1 或更高版本。老版本数据库需另行安装客户端并改用 Thick 模式。

**Q：AI 回答报错 / 没反应？**
A：检查 Base URL 是否以 `/v1` 结尾、API Key 是否有效、模型名是否正确；在「模型配置」里点「测试连接」可快速定位。

**Q：数据存在哪里？**
A：连接配置、模型配置与对话历史都在 `%APPDATA%\Cylinx`，不会写入安装目录。

## 七、开发者：自行打包

```bash
npm ci
npm test
npx tsc --noEmit
bash scripts/build-win.sh          # macOS / Git Bash 交叉打包
# 或在 Windows 上双击 scripts/build-windows.bat
```

产物在 `release/`：`Cylinx-0.2.0-win-x64-Setup.exe`（NSIS 安装包）与 `win-unpacked/`（免安装目录）。`scripts/verify-win.sh` 会校验 PE 头、asar 资源与渲染层。macOS 上无法运行 exe，最终冒烟请在 Windows 机器双击完成。
