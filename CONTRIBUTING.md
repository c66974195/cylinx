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

本项目包含 macOS 与 Windows 两个独立 Electron 工程（`MacApp/`、`WinApp/`），大部分业务代码共用，但有若干平台差异文件。

- **双端同步**：任何功能或修复，Mac 与 Win 两端都要同步落地。
- **平台差异文件必须分别修改，禁止整文件互相复制**：`electron/ipc.ts`、`electron/preload.ts`、`electron/db.ts`、`src/App.tsx`、`electron/logicTest.ts` 等。其余共用文件（`src/`、`types.ts`、`store.ts`、`api.ts`、纯逻辑模块等）可复制。
- **测试命令**（测试须串行运行，不要并发）：
  ```bash
  cd MacApp && npm test && npx tsc --noEmit
  cd WinApp && npm test && npx tsc --noEmit
  ```
- **打包**：改动完成后请打包验证。
  ```bash
  cd MacApp && env -u ELECTRON_RUN_AS_NODE bash scripts/distribute.sh
  cd WinApp && bash scripts/build-win.sh
  ```
- UI 文案使用中文；改动尽量最小化，不要动无关文件。

## 许可

- 本项目源码采用 **Business Source License 1.1（BSL 1.1）** 授权，完整条款见 [LICENSE](./LICENSE)。
- 你提交 Pull Request 即表示同意：你的贡献内容按本项目的 BSL 1.1 条款授权，作者有权将其纳入项目并以相同条款或后续变更许可发布。
- 项目中包含第三方 MIT 许可的代码（如 `electron/workbuddy.ts`，© Ebony-Vinyl/Corinne Hu），该部分遵循其原有许可，不受上述限制。
- 「Cylinx」名称与 Logo 为商标，不随许可证授权。

## 问题反馈

功能建议请提 Issue；安全问题请尽量私聊维护者，不要在公开 Issue 中披露细节。
