# dsh-bricks v0.1.0 发布说明

## v0.1.0 — 2026-12-22

`dsh-bricks` 首个正式版本：把分层架构蓝图与 DSH 插件连成一条闭环——描述蓝图、校验边界、协作修订、
冻结契约、确定性集成与跨项目复用，可视化的蓝图视图随插件一起交付。

- **蓝图领域模型与校验引擎**：L0–Ln 分层、砖块与 Sibling（隔壁建筑）、全局互斥 ID 命名空间、内部边
  只允许自上层依赖下层（含跨层向下依赖）、跨建筑边只允许 `Brick -> Sibling`、契约提供方一致性与
  SemVer 2.0.0 版本范围求值；错误诊断带精确字段路径与诊断码。
- **控制面持久化与协作状态机**：事件流、CAS 乐观锁修订、提案审批流、契约漂移同步与只读导入节点写入守卫。
- **确定性集成与跨项目复用**：`dist-extract` / `git-archive` 两种抽取模式、确定性 `artifact_sha256`、
  Sibling Mock 编排（按进程组回收）、两种交付语义（`frozen` 冻结产物 / `recompilable` 重编译）与跨建筑
  构建依赖诊断；`brick_pack`（确定性 `.brick.tgz`）→ `brick_publish`（只登记待批准请求）→
  `brick_import_brick`（校验 `SHA256SUMS`、只读节点导入）的闭环。
- **DSH Host 插件**：`brick_*` 工具面（24 个工具，按 `dsh-bricks-master` 激活按需注册，仅当前 Master 或
  砖块 Supervisor 可用）、嵌套子工作区编排、写守卫、`/api/dsh-bricks` REST + SSE 与 User-Only 审批路由。
- **DSH 蓝图视图**：自下而上分层画布、隔壁建筑侧翼、Inspector、提案审批面板（修订/影响面）、zh/en 双语；
  以 `conversation.view` 与右侧栏 tab 呈现，带会话顶栏徽章与会话行标记。

### 安装 / 升级

```sh
dsh plugin --profile <profile-name> add dsh-bricks
```

或从本页下方的 GitHub Release 附件 `dsh-bricks-0.1.0.tgz` 本地安装。

**本版需要留意的手工动作**：首次使用前需要加载 `dsh-bricks-master` Skill 来激活 `brick_*` 工具面；
蓝图元数据根为 `<workspace>/.dsh-bricks/`，旧布局（`.dsh-brick-project/`）可通过 `brick_migrate_layout`
迁移。这是首个正式版本，无历史版本升级路径。

### 验证与产物

- **平台真机门禁**：
  - **Linux / WSL2**：✅ 已实测（`v0.1.0-test` 候选树 + g-037 执行树）：`npm run build`、`npm run build:check`、
    `npm run typecheck`、`npm run test:everything` 全绿（1130 例），`npm pack` 产出 13 个文件的
    `dsh-bricks-0.1.0.tgz`。
  - **原生 Windows**：⚠️ 本版未验证。
  - **原生 macOS**：⚠️ 本版未验证。
- **发布产物**：

| 包 | 文件 | sha256 | bytes | files |
| --- | --- | --- | --- | --- |
| `dsh-bricks` | `dsh-bricks-0.1.0.tgz` | `989b9daba6598232eea289693556e4ae00684bc566eea355be8296ef5b6e8fb1` | 219600 | 13 |

  发布后以 `npm view dsh-bricks@0.1.0 dist` 的 `shasum`/`integrity` 与本地包对账（直发 tarball 时字节级
  一致；内容级 `diff -r` 为兜底判据）。
- **发布记录**：[docs/release-checklist-v0.1.0.md](release-checklist-v0.1.0.md)
- **可复现性**：在 tag 树的独立发布树中执行 `npm run build && npm run build:check && npm pack` 即可复现
  同构产物；构建依赖 `esbuild` / `typescript`（devDependencies），零运行时依赖。当前候选**未打 tag、未推送、
  未发布**，发布源树由负责人在人工 gate 确认后选定并打 tag。

### 已知限制

- 首次发布尚未创建远端仓库与 tag，GitHub Release 与 npm 发布由主管在负责人确认后执行（见手册 §4–§6）。
- 蓝图视图为 Web 平台（`dsh.client.platform: web`），需要宿主提供 `sidebarRightTabs` 能力；缺失时右侧栏
  tab 不注册，`conversation.view` 仍可用。
