# dsh-bricks v0.1.0 发布清单

> v0.1.0 是 `dsh-bricks` 的首个正式版本（单包双半：host 插件 + client 蓝图视图）。本清单登记在
> `v0.1.0-test` 候选树（g-037 执行分支 `g-037-att-01`，基线 `1ba405e`）上的构建、类型检查、测试与打包证据；
> **`git tag` / `git push` / `gh repo create` / `gh release create` / `npm publish` 由主管在负责人确认后执行**。

## 1. 版本号与声明面一致性

- [x] 根 [package.json](../package.json)：`name = "dsh-bricks"`、`version = "0.1.0"`、`private = false`、
      `license = "MIT"`、`repository = https://github.com/miuzel/dsh-bricks.git`、`engines.node = ">=22"`、
      `keywords` 含 `dsh` / `dsh-plugin` / `deepseek-harness` / `plugin` / `bricks` / `architecture` / `blueprint`
- [x] `dist/package.json`（构建产物）随构建跟随为 `0.1.0`（`node -p "require('./dist/package.json').version"`）
- [x] `files` 白名单补齐 `dist/script-templates`（`brick_init` 运行时资产，缺陷 E）；构建脚本内的
      `dist/` 形态 `files` 已含 `script-templates`（`scripts/build-host.sh` / `scripts/build-client.sh`）
- [x] `LICENSE`（MIT，`Copyright (c) 2026 miuzel`）已加入仓库根，随 `npm pack` 自动进包
- [x] `CHANGELOG.md` v0.1.0 条目与版本一致
- [x] [README.md](../README.md) 新增「安装」「版本要求」「快速开始」章节
- [x] [docs/release-handbook.md](release-handbook.md)、[docs/release-notes-v0.1.0.md](release-notes-v0.1.0.md)
      与版本号对齐

## 2. 本版内容（`f4db4c8..1ba405e` 的 34 个目标，g-001–g-036）

| 阶段 | 目标 | 内容 |
| --- | --- | --- |
| 核心（Phase 1–4） | `g-001`–`g-003`、`g-007`–`g-010` | 蓝图领域模型与分层/Sibling/契约校验引擎；控制面状态机、事件存储、CAS 提案、漂移同步与写守卫；确定性集成引擎与 Sibling Mock 编排；`brick_pack` / `brick_publish` / `brick_import_brick` 跨项目复用闭环 |
| 插件（Phase 2–3） | `g-004`–`g-006`、`g-011`–`g-015`、`g-023`–`g-024`、`g-026` | DSH Host 插件（`brick_*` 工具集、嵌套工作区、`/api/dsh-bricks` REST+SSE）；Client 蓝图视图；mini-ledger E2E；工具按需注入与 Master 徽章；工具可见性门控加固；Supervisor 会话恢复补回工具；master 专属工具面；元数据根收口到 `.dsh-bricks/` |
| 体验修复 | `g-016`–`g-022`、`g-027`、`g-029`–`g-032` | 提案审批面板渲染 diff、连线分道与避让、审批面板改版；situation/guide-hint 提示词收窄到建造者会话；提案审批 CAS 基线与冲突合并；Supervisor 回执持久化 + 空闲扫描；写守卫默认关闭 + 工作区设置 |
| 收尾（DevShelf 反馈） | `g-033`–`g-036` | Supervisor 会话命名 + Graph 主管接管闭环；激活通知改用 `agent.inject` 投递；交付语义（frozen / recompilable）与跨建筑构建依赖诊断；`brick_integrate` 升级锁路径与 build 透传 |

> 目标明细见 `.dsh-graph/versions/v0.1.0/goals/g-001…g-036`；发布说明见
> [docs/release-notes-v0.1.0.md](release-notes-v0.1.0.md)。

## 3. 平台状态（本版实测口径）

| 平台 | 本版状态 | 证据 |
| --- | --- | --- |
| Linux / WSL2 | ✅ 已实测通过 | 候选树构建、类型检查、打包与全量测试全绿；见 §4、§5 |
| 原生 Windows | ⚠️ 本版未验证 | — |
| 原生 macOS | ⚠️ 本版未验证 | — |

## 4. 构建与打包（g-037 执行树 + 发布树复跑）

候选树：`.worktrees/g-037-att-01`（基线 `1ba405e`，`node_modules` 软链至同仓 `v0.1.0-test` 树的
`node_modules`，不提交软链）。全部命令在仓库根执行、退出码 0：

- [x] `npm run build` → exit 0（`dist/host.js` 591194 B、`dist/client.js` 221907 B、`dist/prompts/` 3 个资产、
      `dist/script-templates/` 4 个模板、`dist/cordis.patch.yml`、`dist/package.json`）
- [x] `npm run build:check` → exit 0（`✅ dist/ 新鲜（host.js、prompts/ 与 script-templates/ 均与源码一致）`、
      `✅ dist/client.js 新鲜（与源码一致）`）
- [x] `npm run typecheck` → exit 0（`tsc --noEmit` + `tsc --noEmit -p tsconfig.client.json`，0 错）
- [x] `npm pack --dry-run` → 13 个文件（清单见 §5）
- [x] `npm pack --pack-destination ./tmp` → 产出 `tmp/dsh-bricks-0.1.0.tgz`（不提交）

产物（`tmp/dsh-bricks-0.1.0.tgz`）：

| 文件 | sha256 | bytes | files |
| --- | --- | --- | --- |
| `dsh-bricks-0.1.0.tgz` | `3fba0de3d56732e7dfe0100aa722736a3bc2fc9c6a554b09ee5edbac2d12b598` | 219597 | 13 |

> `npm pack` 复算得到稳定 sha256（本地字节可复现；两次一致）。发布树复跑（§7 步骤 1–4，detached
> `827550c`）应得同一 sha256，否则说明构建树 ≠ tag 树。
> 早先 g-037 执行树 pack 得到 `989b9dab…`/219600 B：差异仅来自 `LICENSE` 的文件模式（g-037 树为
> `600`，`v0.1.0-test` 合并树为 `0644`）；文件内容逐字节一致，模式已统一为 `0644`。

## 5. 包清单（`npm pack` 13 个文件，`dist/` 11 个文件 + README + LICENSE + package.json）

```text
LICENSE
README.md
dist/client.js
dist/cordis.patch.yml
dist/host.js
dist/prompts/guide-hint.md
dist/prompts/master-skill.md
dist/prompts/supervisor-context.md
dist/script-templates/install-git-hooks.body.js
dist/script-templates/integrate.body.js
dist/script-templates/scripts-runtime.js
dist/script-templates/verify.body.js
package.json
```

- `dist/` 的 11 个文件 = `npm pack` 的 13 个文件 − README/LICENSE/package.json + `dist/package.json`
  （`dist/package.json` 是构建产物的发布形态清单，不随根打包进包；它的 `files` 是 `dist/` 形态）。
- 已核对：无 `.ts` 泄漏、无 `.tgz` 污染、无 `node_modules/` 进包。
- 核对命令：`find dist -type f | wc -l` → 11；`tar -tzf tmp/dsh-bricks-0.1.0.tgz | wc -l` → 13。

## 6. 门禁

- [x] `npm run test:everything` → exit 0：`tests 785 + 274 + 71 = 1130`、`fail 0`、`skipped 0`、`cancelled 0`、`todo 0`
      （core+host 785 / client 274 / e2e 71）
- [x] 未削弱任何既有断言；未修改测试文件（仅改文档/元数据/包清单）

## 7. 待执行命令（负责人确认后由主管执行；g-037 未执行）

### 7.1 待负责人执行项

- [ ] **npm 登录**（人工 gate）：`npm login --registry=https://registry.npmjs.org`，
      并确认 `npm whoami --registry=https://registry.npmjs.org` 打印出用户名（当前 401）
- [ ] **推送确认**：确认 `miuzel/dsh-bricks` 公开仓库名与 `main` 合并范围（把 `v0.1.0-test` 并进 `main`）
- [ ] 确认发布时间（负责人实测体验后决定，见 `AGENTS.md` 的发布门禁）

### 7.2 待主管执行项

> 以下命令按顺序执行；执行前先 `cd` 到仓库根。命令中的 `tmp/dsh-bricks-0.1.0.tgz` 需与 §4 的
> sha256 一致。

- [ ] **B11 合并 main + 打 tag**：

  ```sh
  git checkout main
  git merge --no-ff v0.1.0-test
  git tag -a v0.1.0 -m "dsh-bricks v0.1.0"
  ```

- [ ] **B7/B8 建公开仓库并推送**（二选一）：

  ```sh
  # a) 建 repo + remote + push 一步执行
  gh repo create miuzel/dsh-bricks --public --source=. --remote=origin \
    --description "Layered architecture blueprint engine and DSH plugin for dsh-bricks"
  # b) 或建空仓库后手绑 remote
  gh repo create miuzel/dsh-bricks --public
  git remote add origin https://github.com/miuzel/dsh-bricks.git
  git push -u origin main
  git push origin v0.1.0
  ```

- [ ] **发布树构建 + 打包**（不打扰开发实例；tag 树的 tree 必须与本地已验 tree 逐字相等）：

  ```sh
  git worktree add --detach .worktrees/release-v0.1.0 v0.1.0
  ln -sfn "$PWD/node_modules" .worktrees/release-v0.1.0/node_modules
  git -C .worktrees/release-v0.1.0 describe --tags      # 必须输出 v0.1.0
  (cd .worktrees/release-v0.1.0 && npm run build && npm run build:check && npm run typecheck && npm run test:everything)
  mkdir -p tmp
  (cd .worktrees/release-v0.1.0 && npm pack --pack-destination "$PWD/tmp")
  shasum -a 256 tmp/dsh-bricks-0.1.0.tgz                # 期望 3fba0de3…
  ```

- [ ] **B12/Release 创建**（正文真源 = `docs/release-notes-v0.1.0.md`，附件 = 发布用 tarball）：

  ```sh
  gh release create v0.1.0 tmp/dsh-bricks-0.1.0.tgz \
    --title "dsh-bricks v0.1.0" --notes-file docs/release-notes-v0.1.0.md
  # 发布后核对线上正文与真源（允许 GitHub 对文末换行的归一化）
  gh release view v0.1.0 -R miuzel/dsh-bricks --json body --jq .body > tmp/release-body.md
  diff tmp/release-body.md docs/release-notes-v0.1.0.md
  ```

- [ ] **B9 topics**：

  ```sh
  gh repo edit miuzel/dsh-bricks \
    --add-topic dsh-plugin --add-topic dsh --add-topic plugin --add-topic bricks
  ```

- [ ] **npm 发布**（负责人完成 `npm login` 后）：

  ```sh
  npm publish tmp/dsh-bricks-0.1.0.tgz --registry=https://registry.npmjs.org
  ```

- [ ] **发布后对账**：

  ```sh
  npm view dsh-bricks version                          # 期望 0.1.0
  npm view dsh-bricks@0.1.0 dist --json                # 核对 shasum / integrity / fileCount
  git worktree remove .worktrees/release-v0.1.0        # 收尾清理
  ```

## 8. 复跑环境

- 执行树：`.worktrees/g-037-att-01`（`node_modules -> ../v0.1.0-test/node_modules`，不提交）
- Node `v26.13.1`、npm `11.20.0`；`npm run test:everything` 日志在 `tmp/test-everything.log`（不提交）
- 未执行 git tag / git push / gh repo create / gh release create / npm publish
