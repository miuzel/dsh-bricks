# Changelog

本文件记录 `dsh-bricks` 的显著变更，格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.2.0] - 2026-12-28

### Added

- 蓝图视图头部新增版本触发器与 About 浮层（g-038）：显示插件版本，点击弹出感谢语、GitHub 仓库、
  ★ Star 与提 Issue 入口；支持 Esc / 点击外部 / 再次点击关闭，fixed 定位并随视口翻转钳位，文案 zh/en 双语。

### Notes

- 本版为 DSH 0.4.0-rc.1 兼容性评估之后的发布准备版本（g-061 评估结论：rc.1 CLI 可安装可启动、
  HTTP 表面初步兼容；未做全功能兼容承诺）。
- 本版未含 Round 2 改进建议的 22 个 backlog 目标（g-039…g-060，详见 `.dsh-graph/backlog/`）；
  它们计划在后续版本落地。

## [0.1.0] - 2026-12-22

### Added

- **蓝图领域模型与校验引擎**（`core/`）：蓝图层级（L0–Ln）与砖块/Sibling 模型、全局互斥 ID 命名空间、
  内部边「自上层依赖下层」（含跨层向下依赖）、跨建筑边仅允许 `Brick -> Sibling`、契约提供方一致性与
  SemVer 2.0.0 版本范围求值的离线校验，错误诊断带精确字段路径与诊断码。
- **控制面持久化与协作状态机**：事件流、CAS 乐观锁修订、提案（proposal）审批流、契约漂移（drift）
  同步与只读导入节点（`external-published`）写入守卫。
- **确定性集成引擎**：`dist-extract` / `git-archive` 两种抽取模式、确定性 `artifact_sha256`、
  Sibling Mock 生命周期编排（按进程组回收）、两种交付语义（`frozen` 冻结产物 / `recompilable` 重编译）
  与跨建筑构建依赖诊断；`bricks.lock.json` 落盘。
- **DSH Host 插件**：`brick_*` 工具面（24 个工具，按 `dsh-bricks-master` 激活按需注册，仅当前 Master
  或砖块 Supervisor 可用）、嵌套子工作区编排、写守卫、systemPrompt 态势/提示词资产、`/api/dsh-bricks`
  REST + SSE 与 User-Only 审批路由。
- **DSH Client 蓝图视图**：自下而上分层画布、隔壁建筑侧翼（Sibling 可选）、Inspector、提案审批面板、
  修订/影响面展示、zh/en 双语；以 `conversation.view` 与右侧栏 tab 呈现，并带会话顶栏徽章与会话行标记。
- **标准化的跨项目复用闭环**：`brick_pack`（确定性 `.brick.tgz`，成员排序 + mtime/uid/gid 归零）、
  `brick_publish`（仅登记待批准请求；正式推送必须由 User-Only 路由批准）、`brick_import_brick`（校验
  `SHA256SUMS` 并以只读节点导入）。
- **独立脚本**：`brick_init` 生成只依赖 Node.js 内置模块的 `scripts/verify.mjs` / `scripts/integrate.mjs`
  与 git hooks，可在未安装插件的克隆或 CI 中运行。
- **多会话协作**：Master 与砖块 Supervisor 会话的命名与接管闭环（`brick_claim_master` /
  `brick_bind_supervisor` / `brick_dispatch_directive`）、激活通知改用 `agent.inject` 作为下一步上下文
  投递、Supervisor 回执持久化与空闲期扫描。

### Changed

- 蓝图元数据根统一为 `<workspace>/.dsh-bricks/`，砖块与交付物位于项目根；旧布局
  （`.dsh-brick-project/`）可按存在性识别并通过 `brick_migrate_layout` 迁移。
- 写守卫默认关闭，且只拦截砖块路径；`/dev/null` 等设备路径豁免；蓝图视图提供工作区设置开关。
- 连线默认隐藏，hover 砖块时高亮其入边/出边（分道 + 路径避让 + 标签避让）。
- 提案审批改为以当前 revision 作为 CAS 基线，并在冲突时给出可读的合并后状态。

### Fixed

- 修复 `brick_integrate` 在 mock 模式下未启动 Sibling Mock（`verify_cmd` 收不到 `endpoint_env`）。
- 修复 `getSupervisorContext` 入边方向推导导致 `consumes` 恒为空。
- 修复 `webServer` 在 `apply` 后激活导致 `/api/dsh-bricks/*` 全部 404。
- 修复子砖块 Supervisor 会话无 provider/model 导致 dispatch 后立即失败。
- 修复子砖块 Supervisor 会话绕开宿主 preset 组装导致工具集残缺。
- 修复 `brick_integrate` 正式工具缺少「升级锁（按现 HEAD 重基）」路径并透传 build 开关。
- 修复 `guide-hint` / situation 提示词对所有会话生效（收窄到建造者会话）。
- 修复 `AgentToolRegistry` 在带 profile 时解析失败导致工具可见性门控静默退化。

### Documentation

- 新增发布手册 [`docs/release-handbook.md`](docs/release-handbook.md)、发布清单
  [`docs/release-checklist-v0.1.0.md`](docs/release-checklist-v0.1.0.md) 与发布说明
  [`docs/release-notes-v0.1.0.md`](docs/release-notes-v0.1.0.md)。
- README 增补「安装」「版本要求」「快速开始」章节。
- 补齐包元数据（`license`、`repository`、`homepage`、`bugs`、`keywords`、`engines`、`private: false`）
  与 `LICENSE`。
