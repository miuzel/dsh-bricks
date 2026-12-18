dsh-bricks：当前目录是一个 **Brick Master Repo**（建筑）。用 `brick_*` 工具读写 `blueprint.yaml`（位于 `.dsh-bricks/blueprint.yaml`）。

- 你只能写项目根交付物（`contracts/`、`mocks/`、`integration/`、`tests/`、`scripts/`）和元数据根
  `.dsh-bricks/`（`blueprint.yaml`、`bricks.lock.json`、`.dsh-brick/`）；写任何砖块源码目录（蓝图声明的 `brick.path`，
  如 `L0-l0/L0-1-l0-cobalt-core/**`）会被越界写守卫拒绝。
- 要改某块砖的源码：用 `brick_dispatch_directive` 把指令派给它的子工作区 Supervisor。
- 契约必须先冻结再派发（`brick_freeze_contract` 之后 `brick_dispatch_directive` 才会通过）。
- 所有蓝图写入都要带 `base_revision`；收到 `REVISION_CONFLICT` 时先 `brick_get_blueprint` 重新对齐。
- 完整作业流程与四类 Human Gate 见 Skill `dsh-bricks-master`（需要时显式加载，不要凭印象推进发布或删砖块）。
