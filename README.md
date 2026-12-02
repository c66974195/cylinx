# Cylinx

一个 AI 数据库可视化管理工具：把 **多数据库管理** 与 **AI Agent 自动完成数据任务** 放在同一个界面里。用自然语言描述需求，Cylinx 会自动探查表结构、生成并执行 SQL；写操作必须经过界面确认，避免误操作。

## 核心特性

- **多数据库支持**：MySQL / PostgreSQL / SQL Server / Oracle / Redis / MongoDB。
- **统一输入框**：输入 SQL 直接执行（过程与结果不过大模型）；输入自然语言交给 AI Agent 处理。带附件时走多模态理解。
- **AI Agent（function calling）**：自动 `list_tables` / `describe_table` / `sample_rows` 探查结构，再生成只读查询或写操作方案；只读任务自动执行，写操作先提交方案、界面二次确认后才执行。
- **多表批量操作**：涉及多个表的清空 / 删除 / DROP 时，列出表名清单供勾选，按方言确定性生成「每条一行」的 SQL，再次确认后一次全部执行。
- **SQL 报错自愈**：确定性静态诊断（关键字 / 表名 / 字段名核对）+ 模型二次复核，避免反复返工；手写 SQL 报错时给出修正建议与「立即执行」。
- **结果与编辑**：自绘结果表格（NULL 高亮、行号、列宽、表头排序、数据库层分页、Excel 导出）；单表查询结果支持行内新增 / 修改 / 删除。
- **表结构管理**：浏览表 / 字段 / 索引 / 外键，编辑表并实时预览将要执行的 SQL，支持转存 SQL（仅结构或含数据）。
- **多大模型管理**：可配置多个 OpenAI 兼容模型，按任务切换；支持上下文使用环、缓存命中率、token 用量展示。
- **WorkBuddy 自动同步**：自动发现本机已登录的 WorkBuddy 账号并同步其可用模型，按账号分组展示；目录悬停即可查看该账号的实时积分与即将到期积分，模型列表支持按目录单独刷新。
- **免费模型集合**：内置「Our Free Model」渠道，自动拉取社区免费模型（Kilo 网关，免账号免 Key），开箱即用；空目录也会保留，可随时点刷新按钮拉取最新清单。
- **模型调用缓存**：相同输入复用响应（工具仍实时执行），减少调用次数；清空对话时同步清掉该连接的缓存。
- **会话持久化**：AI 对话、查询结果快照、工作区标签按连接持久化，重连后恢复；多个标签各自独立。
- **安全与体验**：连接密码 AES-256-GCM 加密保存（非明文）；暗 / 亮主题、可拖拽面板布局、提示词历史（↑↓）与 SQL 自动补全。

## 界面预览

> 与传统数据库客户端不同，Cylinx 的核心是**内置 AI Agent**：用自然语言描述需求，自动探查结构、生成并执行 SQL、给出结论，写操作必须界面确认。以下截图集中展示这一差异化能力。

| AI 对话与写操作二次确认 | SQL 报错自愈（智能纠错） |
| :---: | :---: |
| ![AI 对话与写操作二次确认](CylinxApp/docs/images/write.png) | ![SQL 报错自愈](CylinxApp/docs/images/error.png) |

| 附件多模态对话 | AI 任务完成结论 |
| :---: | :---: |
| ![附件多模态对话](CylinxApp/docs/images/attachments.png) | ![AI 任务完成结论](CylinxApp/docs/images/complete.png) |

> 更多截图（主界面总览、表结构编辑、结果转存 SQL、亮色主题等）见 `CylinxApp/docs/images/`。

## 项目结构

**单一工程 `CylinxApp/`**，通过平台条件分支同时支持 macOS 与 Windows：

| 目录 | 说明 |
| --- | --- |
| `CylinxApp/` | **唯一源码工程**，一次修改、双端共用 |
| `.workbuddy/` | 项目长期约定与开发日志 |

> 旧的 `MacApp/`、`WinApp/` 工程已在验收通过后清理；合并前的完整代码仍可通过 git tag `pre-merge-backup`（commit `4a2ddf9`）随时回滚。

工程内部：

| 路径 | 说明 |
| --- | --- |
| `src/` | React 渲染层（App / 组件 / Zustand store） |
| `electron/` | 主进程、IPC、数据库驱动、AI Agent、SQL 诊断、配置与缓存 |
| `scripts/` | Mac / Win 打包分发脚本、Windows 图标与渲染校验脚本 |
| `docs/` | 两版使用说明（Markdown + docx） |
| `release/` | 最终安装包与用户文档（两端产物统一输出） |

> 平台差异已收敛为运行期条件分支：`main.ts` 用 `process.platform` 控制 GPU 开关与窗口，`preload.ts` 无条件暴露 `platform` / `win.*`，`ipc.ts` 无条件注册窗口控制 handler，`src/App.tsx` 用 `window.api.app.platform` 决定是否渲染窗口按钮。`crashHandler.ts` 全平台启用。

## 快速开始

```bash
cd CylinxApp
npm install
npm run dev      # 启动开发模式
npm test         # agent + 逻辑测试（597/0）
npx tsc --noEmit # 类型检查
```

生产构建与打包（均在 `CylinxApp/` 下执行，产物统一在 `CylinxApp/release/`）：

```bash
# macOS：双架构 dmg（arm64 / x64），脚本末尾自动启动冒烟
npm run distribute:mac

# Windows（可在 macOS 交叉打包）：NSIS Setup.exe + 渲染层校验
npm run distribute:win
```

## 技术栈

- 桌面：Electron 33
- 渲染：React 18 + Vite + TypeScript + Zustand + CodeMirror
- 数据库：mysql2 / pg / mssql / oracledb / ioredis / mongodb
- AI：OpenAI 兼容 `/chat/completions`（function calling，SSE 流式），兼容 GPT / DeepSeek / 通义千问 / Ollama / WorkBuddy 等
- 其它：xlsx（Excel 导出）、aes-256-gcm（密码加密）、localStorage + userData 文件持久化

## 文档

两版使用说明均保存在 `CylinxApp/docs/`：

- macOS：`使用说明-Mac版.md`（安装包内附 `使用说明-Mac版.docx`）
- Windows：`使用说明-Win版.md`（安装包内附 `使用说明-Win版.docx`）

## 版权与许可

本项目采用 **Business Source License 1.1（BSL 1.1）** 授权，完整条款见仓库根目录的 [LICENSE](./LICENSE)。这是一种「源码公开、非开源」的许可证：

- **允许**：个人使用、学术研究、教学、非营利组织内部使用等非商业目的；复制、修改、创建衍生作品、再分发（须保留本许可证）。
- **限制**：以营利为目的的实体在生产环境中使用本项目，或将本项目作为服务提供给第三方，需事先获得著作权人（Licensor: 陈学成）的单独书面商业授权。
- **Change Date：2029-12-01**。届时或首次公开发布满四年（以较早者为准），本项目自动转为 **Apache License 2.0**，所有人可无条件使用。

「Cylinx」名称与 Logo 为商标，不随本许可证授权，保留归著作权人所有。

> 本项目部分代码包含第三方 MIT 许可归属声明（如 `electron/workbuddy.ts` 中 © Ebony-Vinyl/Corinne Hu），该部分仍遵循其原有 MIT 许可，本项目许可证不覆盖之。
