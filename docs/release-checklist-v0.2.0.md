# dsh-bricks v0.2.0 发布清单

> v0.2.0 是 `dsh-bricks` 0.1.0 之后的第二个正式版本（单包双半：host 插件 + client 蓝图视图）。
> 本清单登记发布准备树 `release/v0.2.0`（从 `main` `7cca333` 出发，合入 `v0.1.0-test` 的 g-038 后，
> 版本升至 `0.2.0`）的构建、类型检查、测试与打包证据。
> **`git tag` / `git push` / `gh release create` 由主管在负责人确认后执行；`npm publish` 由负责人执行。**

## 1. 版本号与声明面一致性

- [x] 根 [package.json](../package.json)：`name = "dsh-bricks"`、`version = "0.2.0"`、`private = false`、
      `license = "MIT"`、`repository = https://github.com/miuzel/dsh-bricks.git`、`engines.node = ">=22"`
- [x] `package-lock.json` 根 `version` 与 `packages[""].version` 跟随 `0.2.0`
- [x] `dist/package.json`（构建产物）随构建跟随为 `0.2.0`
- [x] `client/constants.ts` 的 `PLUGIN_VERSION = '0.2.0'`（唯一版本来源，测试守卫 = `package.json`）
- [x] `CHANGELOG.md` 含 `[0.2.0] - 2026-12-28` 条目
- [x] [README.md](../README.md) tarball 示例更新为 `dsh-bricks-0.2.0.tgz`
- [x] [docs/release-notes-v0.2.0.md](release-notes-v0.2.0.md) 与版本号对齐

## 2. 本版内容

| 阶段 | 目标 | 内容 |
| --- | --- | --- |
| 新功能 | `g-038` | 蓝图视图头部版本触发器 + About 浮层（感谢语 / GitHub 仓库 / ★ Star / 提 Issue），Esc/点外/再点关闭，aria 与 fixed 翻转钳位，zh/en 文案；MIT 声明面检查 |
| 兼容性评估 | `g-061` | DSH 0.4.0-rc.1 隔离安装 / 启动 / HTTP 表面初步兼容（**仅评估，未改代码，不构成全功能兼容承诺**） |

> 目标明细见 `.dsh-graph/versions/v0.1.0/goals/g-038`、`g-061`；Round 2 的 22 个 backlog 目标
> （g-039…g-060）不在本版内，计划后续版本落地。

## 3. 平台状态（本版实测口径）

| 平台 | 本版状态 | 证据 |
| --- | --- | --- |
| Linux / WSL2 | ✅ 已实测通过 | 发布准备树构建、类型检查、全量测试与打包全绿；见 §4、§5 |
| 原生 Windows | ⚠️ 本版未验证 | — |
| 原生 macOS | ⚠️ 本版未验证 | — |
| DSH 0.4.0-rc.1 | ⚠️ 仅隔离 CLI 安装/启动/HTTP 表面初步验证 | 见 `docs/release-notes-v0.2.0.md` 的 g-061 段；`require:running-install` 解析到全局 0.3.0-rc.4 的 dsh-tools 造成证据污染，真实宿主行为未验证 |

## 4. 构建、测试与打包（`release/v0.2.0` 发布准备树）

`node_modules` 软链至同仓 `v0.1.0-test` 树的 `node_modules`（不提交）。全部命令在发布准备树根执行，退出码 0：

- [x] `npm run typecheck` → exit 0（`tsc --noEmit` + `tsc --noEmit -p tsconfig.client.json`，0 错）
- [x] `npm run build` → exit 0
- [x] `npm run build:check` → exit 0（host/prompts/script-templates 与 client 均新鲜）
- [x] `npm run test:everything` → exit 0：`tests 1142, pass 1142, fail 0, skipped 0`
      （core+host + client + e2e；较 v0.1.0 的 1130 增加 12 条 g-038 About 浮层测试）
- [x] `npm pack --dry-run` → 13 个文件（清单见 §5）
- [x] `npm pack --pack-destination tmp/release-v0.2.0` → 产出 `tmp/release-v0.2.0/dsh-bricks-0.2.0.tgz`（不提交）

产物（`tmp/release-v0.2.0/dsh-bricks-0.2.0.tgz`）：

| 文件 | sha256 | bytes | files |
| --- | --- | --- | --- |
| `dsh-bricks-0.2.0.tgz` | `9217dfc83c1fb017518915e3601b23ba2f818b750872c96ba99e9b02435e3083` | 221770 | 13 |

- 解包核对：`package/package.json` version = `0.2.0`；`package/dist/client.js` 含
  `var PLUGIN_VERSION = "0.2.0"` 且不含 `0.1.0` 版本字面量。

## 5. 包清单（`npm pack` 13 个文件）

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

- 已核对：无 `.ts` 泄漏、无 `.tgz` 污染、无 `node_modules/` 进包（`tar -tzf … | wc -l` → 13）。

## 6. 门禁

- [x] `npm run test:everything` → exit 0：`tests 1142 / pass 1142 / fail 0 / skipped 0`
- [x] 未削弱任何既有断言；未删除测试

## 7. 待执行命令（负责人确认后由主管/负责人执行）

### 7.1 待负责人执行项

- [ ] **npm publish**（负责人执行，本工作不代做）：
      `npm publish tmp/release-v0.2.0/dsh-bricks-0.2.0.tgz --registry=https://registry.npmjs.org`
- [ ] **推送确认**：把 `release/v0.2.0`（含本次 0.2.0 发布准备与 g-038/g-061 记录）合入 `main` 并推送到
      `origin`（`miuzel/dsh-bricks`），由主管在负责人确认后执行。

### 7.2 待主管执行项（负责人确认后）

```sh
# 合并 main + 打 tag
git checkout main
git merge --no-ff release/v0.2.0
git tag -a v0.2.0 -m "dsh-bricks v0.2.0"
git push -u origin main
git push origin v0.2.0

# 发布树构建 + 打包（不打扰开发实例；tag 树的 tree 必须与本地已验 tree 逐字相等）
git worktree add --detach .worktrees/release-v0.2.0-tag v0.2.0
ln -sfn "$PWD/.worktrees/v0.1.0-test/node_modules" .worktrees/release-v0.2.0-tag/node_modules
git -C .worktrees/release-v0.2.0-tag describe --tags      # 必须输出 v0.2.0
(cd .worktrees/release-v0.2.0-tag && npm run build && npm run build:check && npm run typecheck && npm run test:everything)
(cd .worktrees/release-v0.2.0-tag && npm pack --pack-destination "$PWD/tmp/release-v0.2.0")
sha256sum tmp/release-v0.2.0/dsh-bricks-0.2.0.tgz       # 期望 9217dfc8…

# GitHub Release（正文真源 = docs/release-notes-v0.2.0.md，附件 = 发布用 tarball）
gh release create v0.2.0 tmp/release-v0.2.0/dsh-bricks-0.2.0.tgz \
  --title "dsh-bricks v0.2.0" --notes-file docs/release-notes-v0.2.0.md
git worktree remove .worktrees/release-v0.2.0-tag
```

## 8. 复跑环境

- 发布准备树：`.worktrees/release-v0.2.0`（`node_modules -> ../v0.1.0-test/node_modules`，不提交）
- Node `v26.13.1`；`npm run test:everything` 全绿
- 本次**未执行** `git tag` / `git push` / `gh release create` / `npm publish`
