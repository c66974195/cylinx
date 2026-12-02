# 贡献指南

感谢你对 Cylinx 的关注！本项目采用 **Fork + Pull Request** 的协作方式，任何人都可以参与贡献，无需联系作者开通权限。

## 贡献流程

1. **Fork 本仓库**：点击仓库右上角「Fork」，把项目复制到你的账号下。
2. **克隆你的 Fork**：
   ```bash
   git clone https://gitee.com/<你的用户名>/cylinx.git
   cd cylinx
   ```
3. **创建分支**：基于 `master` 建一个功能分支，例如 `git checkout -b fix/pagination-count`。
4. **修改并测试**（见下方「开发约定」）。
5. **提交并推送**到你的 Fork。
6. **新建 Pull Request**：源分支选你 Fork 的分支，目标分支选本仓库 `master`，说明改动内容与原因。

维护者会审核、讨论并合并。请保持每个 PR 聚焦单一主题。

## 开发约定

本项目是**仓库根目录下的单一 Electron 工程**，源码直接放在 `Cylinx/` 根目录，通过平台条件分支同时支持 macOS 与 Windows（2026-12-02 合并完成，同日目录迁移到根目录）。

- **一次修改双端共用**：无需在 Mac/Win 两端分别落地同一改动。
- **平台差异用运行时分支处理**：`main.ts` 用 `process.platform`，`preload.ts` 无条件暴露 `platform` / `win.*`，`ipc.ts` 无条件注册窗口 control handler，`src/App.tsx` 用 `window.api.app.platform` 决定是否渲染窗口按钮。
- **测试命令**（在仓库根目录执行）：
  ```bash
  npm test && npx tsc --noEmit
  ```
- **打包**：改动完成后请打包验证（产物统一在 `release/`）。
  ```bash
  npm run distribute:mac
  npm run distribute:win
  ```
- UI 文案使用中文；改动尽量最小化，不要动无关文件。
- **文档双语维护**：仓库中的文档（README、`docs/`、`wiki-pages/`）均提供中英双语版本。GitHub 默认展示英文 README（`README.md`），中文版为 `README.zh-CN.md`；其他文档中英文版用 `.en` 后缀（如 `docs/User-Guide-Mac.en.md`），wiki 中用 `EN-` 前缀。修改任一语言文档时，必须同步更新对应版本；`.docx` 请勿直接在 Word 中修改。

## 许可

- 本项目源码采用 **Business Source License 1.1（BSL 1.1）** 授权，完整条款见 [LICENSE](./LICENSE)。
- 你提交 Pull Request 即表示同意：你的贡献内容按本项目的 BSL 1.1 条款授权，作者有权将其纳入项目并以相同条款或后续变更许可发布。
- 项目中包含第三方 MIT 许可的代码（如 `electron/workbuddy.ts`，© Ebony-Vinyl/Corinne Hu），该部分遵循其原有许可，不受上述限制。
- 「Cylinx」名称与 Logo 为商标，不随许可证授权。

## 问题反馈

功能建议请提 Issue；安全问题请尽量私聊维护者，不要在公开 Issue 中披露细节。
