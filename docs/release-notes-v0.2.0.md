# dsh-bricks v0.2.0 发布说明

## v0.2.0 — 2026-12-28

`dsh-bricks` 0.2.0：在 0.1.0 的基础上补齐蓝图视图头部的版本触发器与 About 浮层，并完成对 DSH 0.4.0-rc.1 的
兼容性评估（评估结论，非全功能兼容承诺）。本版仍为零运行时依赖的单包（host + client 两半边）。

### 变更

- **版本触发器与 About 浮层**（g-038）：蓝图视图头部新增 `v{版本号}` 触发器（位于设置按钮左侧），点击弹出
  About 浮层——感谢语、GitHub 仓库、★ Star、提 Issue 入口；`position: fixed` 依触发器位置与视口上下翻转并
  左右钳位；支持 Esc / 点击外部 / 再次点击关闭；`role="tooltip"` + `aria-expanded/controls/label`；文案
  zh/en 双语；版本号来自唯一来源 `PLUGIN_VERSION`（与 `package.json` 一致）。
- **MIT 声明面**：`LICENSE`（Copyright (c) 2026 miuzel）、`package.json` 的 `license: "MIT"`、README
  `## License` 节保持一致。

### DSH 0.4.0-rc.1 兼容性评估（g-061，仅限实测范围）

- 隔离环境（独立 `DSH_HOME`）内使用 DSH 0.4.0-rc.1 CLI：`dsh plugin add` 本地 dsh-bricks dist exit 0；
  web profile 可启动并注册 `/api/dsh-bricks`（REST + SSE）；`/tool-visibility` 200；
  `root.html` 含 `dsh-bricks/client.js`。
- **未做全功能兼容承诺**：真实的 rc.1 宿主模块解析/工具行为证据受 `require:running-install` 解析到全局
  0.3.0-rc.4 的 `dsh-tools/lib/pipeline.js` 影响而不能成立；无 LLM 密钥未跑真实 turn；`brick_*` 工具调用、
  Master 流水线、agent create/resume/followup/steer、workspace provisioning、HTTP POST/SSE、User-Only 审批、
  真实浏览器 bundle/React slots、Workspace v3、schema/store 迁移均未验证。
- 本版不包含 Round 2 改进建议的 22 个 backlog 目标（g-039…g-060），它们在后续版本落地。

### 安装 / 升级

```sh
dsh plugin --profile <profile-name> add dsh-bricks
```

或从 GitHub Release 附件 `dsh-bricks-0.2.0.tgz` 本地安装。

从 0.1.0 升级：与 0.1.0 相同的安装路径；无破坏性 schema/数据变更（g-061 未改任何代码），蓝图元数据根仍为
`<workspace>/.dsh-bricks/`。

### 验证与产物

- **平台真机门禁**：
  - **Linux / WSL2**：✅ 已实测（发布准备树）：`npm run build`、`npm run build:check`、`npm run typecheck`、
    `npm run test:everything` 全绿（1142 例），`npm pack` 产出 13 个文件的 `dsh-bricks-0.2.0.tgz`。
  - **原生 Windows**：⚠️ 本版未验证。
  - **原生 macOS**：⚠️ 本版未验证。
- **发布产物**：

| 包 | 文件 | sha256 | bytes | files |
| --- | --- | --- | --- | --- |
| `dsh-bricks` | `dsh-bricks-0.2.0.tgz` | （见 `docs/release-checklist-v0.2.0.md`） | — | 13 |

- **发布记录**：[docs/release-checklist-v0.2.0.md](release-checklist-v0.2.0.md)
- **可复现性**：在 tag 树的独立发布树中执行 `npm run build && npm run build:check && npm pack` 即可复现
  同构产物；构建依赖 `esbuild` / `typescript`（devDependencies），零运行时依赖。当前只做发布准备：
  **未打 tag、未推送、未发布**；`npm publish` 由负责人执行。

### 已知限制

- 蓝图视图为 Web 平台（`dsh.client.platform: web`），需要宿主提供 `sidebarRightTabs` 能力。
- DSH 0.4.0-rc.1 兼容性见上：仅完成隔离安装/启动/HTTP 表面初步验证，完整宿主行为未验证。
- 本版无历史破坏性变更；0.1.0 的已知限制（原生 Windows/macOS 未验证）延续。
