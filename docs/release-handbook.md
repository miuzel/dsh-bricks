# dsh-bricks v0.1.0 发布手册

> 状态：**v0.1.0 发布准备**（g-037，已在集成分支 `v0.1.0-test` 完成元数据/文档/构建验证）。
> 本手册针对**单包 `dsh-bricks`** （host + client 两半边同包交付）裁剪，不涉及 dsh-graph 的多包流程。
> 配套文件：[`docs/release-checklist-v0.1.0.md`](release-checklist-v0.1.0.md)、
> [`docs/release-notes-v0.1.0.md`](release-notes-v0.1.0.md)、[`../CHANGELOG.md`](../CHANGELOG.md)。

## 0. 总体路径

补齐元数据与文档 → 合并 `v0.1.0-test` 到 `main`（`--no-ff`）→ 打 tag `v0.1.0` →
发布树构建 → `npm pack` 产出 `dsh-bricks-0.1.0.tgz` → 建公开 GitHub 仓库并推送 →
GitHub Release 附件 + 发布说明 → `npm publish <tarball>` → 发布后对账 → 清理发布树。

**发布物只有一个**：`dsh-bricks` 一个 npm 包（两个半边：`dist/host.js` + `dist/client.js`）。
没有任何包外依赖，所以没有「按需发布多包」的判定步骤。

> ⚠️ **谁执行什么**：`git tag`、`git push`、`gh repo create`、`gh release create`、`npm publish`
> **只能由主管在负责人确认后执行**。本仓库的 g-037 只完成发布准备（文档 + 元数据 + 构建证据 + 待执行命令）。
> g-037 的执行 attempt **不得**执行上述任何一条命令。

## 1. 前置阻塞清单

| # | 阻塞 | 归属 | 状态 |
|---|------|------|------|
| B1 | `package.json` `private: true` | g-037 | ✅ 已改 `private: false` |
| B2 | 缺 `LICENSE` | g-037 | ✅ 已补 MIT（版权 `miuzel`，2026） |
| B3 | 缺 `repository` / `homepage` / `bugs` / `keywords` / `engines` / `license` | g-037 | ✅ 已补（见 §2.1） |
| B4 | 缺 `CHANGELOG.md` | g-037 | ✅ 已补 v0.1.0 条目 |
| B5 | README 缺「安装 / 快速开始 / 版本要求」 | g-037 | ✅ 已补（见 §2.2） |
| B6 | `files` 白名单缺 `dist/script-templates`（`brick_init` 运行时 ENOENT，缺陷 E） | g-037 | ✅ 已加入 `files`；`dist/script-templates` 4 个模板进包 |
| B7 | git 无 `remote` | 发布时配置 | ⏳ `gh repo create` 或 `git remote add`（见 §4） |
| B8 | 无 GitHub 仓库 `miuzel/dsh-bricks` | 发布时创建 | ⏳ `gh repo create`（见 §4） |
| B9 | 无 `dsh-plugin` / `dsh` / `plugin` / `bricks` topic | 建 repo 后打 | ⏳ `gh repo edit --add-topic`（见 §4） |
| B10 | **npm 官方 registry 未登录**（`npm whoami` → 401） | 人工 gate | ⚠️ 需负责人本机 `npm login` |
| B11 | `main` 只有 `DESIGN.md`（`f4db4c8`），集成分支未合并 | 发布前合并 | ⏳ `git merge --no-ff v0.1.0-test`（见 §4） |
| B12 | 未打 tag `v0.1.0` | 发布时打 | ⏳ `git tag -a v0.1.0`（见 §4） |

**只有 B7–B12 尚未完成**；B1–B6 是 g-037 已交付的发布准备。发布清单
[`docs/release-checklist-v0.1.0.md`](release-checklist-v0.1.0.md) 的 §7 登记这 6 项的待执行命令。

## 2. 发布缺口补齐（B1–B6，已完成）

### 2.1 包元数据（`package.json`）

- `"name": "dsh-bricks"`、`"version": "0.1.0"`、`"private": false`、`"license": "MIT"`；
- `repository` → `{ "type": "git", "url": "https://github.com/miuzel/dsh-bricks.git" }`；
- `homepage` → `https://github.com/miuzel/dsh-bricks#readme`；
- `bugs` → `https://github.com/miuzel/dsh-bricks/issues`；
- `keywords`: `dsh`、`dsh-plugin`、`deepseek-harness`、`plugin`、`bricks`、`architecture`、`blueprint`；
- `engines.node: ">=22"`（README 的「版本要求」与此一致：运行建议 Node `>= 22.18`）；
- `files` 白名单：`dist/host.js`、`dist/client.js`、`dist/prompts`、`dist/script-templates`、
  `dist/cordis.patch.yml` —— `README.md`、`LICENSE`、`package.json` 由 npm 自动跟包，无需列入；
- `dsh.bundle.patch` → `./cordis.patch.yml`；`dsh.client`（`platform: web`，
  `inject: ["@deepseek-ai/dsh-client-ui-sidebar-right"]`）保持原样；
- `dependencies: {}`（零运行时依赖），`devDependencies` 只用于构建与类型检查（不进包）。

> **`dist/script-templates` 为什么必须进 `files`**：`core/scripts.ts` 用
> `new URL('./script-templates/', import.meta.url)` 定位模板；打包后 `import.meta.url` 落点就是
> `dist/host.js`，所以运行时读的是 `dist/script-templates/`。漏掉这个目录，`brick_init` 会以
> `ENOENT ... dist/script-templates/scripts-runtime.js` 失败（缺陷 E）。`dist/package.json`（发布形态清单）
> 早已包含它，根 `package.json` 此前漏了——本次补齐。构建脚本
> （`scripts/build-host.sh` / `scripts/build-client.sh`）里的 `files` 是 `dist/` 形态清单，**不用改**。

### 2.2 README

README 新增「安装」「快速开始」「版本要求」三节（位于原「模块定位」之前，保留原有的核心库向说明），
写明 npm 安装与 GitHub Release tarball 两种安装方式、开发依赖与零运行时依赖、Node 版本要求。

### 2.3 LICENSE

MIT License，`Copyright (c) 2026 miuzel`。npm pack 会自动把仓库根的 `LICENSE` 带进包（不需要写进 `files`）。
`package.json` 的 `license: MIT` 与这个文件一致（SPDX 标识）。

## 3. 打包口径（唯一正确做法）

**发布物是 `dist/`**，它被 `.gitignore` 忽略，所以发布树里必须先构建。

```
npm run build  →  npm run build:check  →  npm pack
```

- `npm run build` = `bash scripts/build-host.sh && bash scripts/build-client.sh`；
  host 半边产出 `dist/host.js` + `dist/prompts/` + `dist/script-templates/` + `dist/cordis.patch.yml`，
  client 半边产出 `dist/client.js`，两者在 `dist/package.json` 里合并发布形态清单；
- `npm run build:check` 只读校验 `dist/` 是当前源码的新鲜产物（逐字节比对 + 资产集合相等），过期即判红；
- `npm pack` 在**仓库根**执行，产出 `dsh-bricks-0.1.0.tgz`（`files` 白名单决定进包文件）。

**红线**：

1. **不要**在 `.worktrees/v0.1.0-test` 或任何集成分支直接发布——分支会继续提交，发布物可能 ≠ tag 内容；
2. **不要**在 `dist/` 里 `npm pack` / `npm publish`（本仓的发布形态清单在 `dist/package.json` 但
   `npm pack` 只从仓库根按 `files` 取产物；在 `dist/` 里打包会把 `dist` 自己的 `files` 当白名单，
   产出的是另一种布局）。不要照搬 dsh-graph 的 `(cd dist && npm pack)`，那是多包结构的做法；
3. **不要**提交 `dist/`、`tmp/` 或 tarball；它们都在 `.gitignore` 里（`tmp/` 用来放 tarball，不提交）；
4. 打包后先核对清单：`npm pack --dry-run` 的文件数应与「`dist/` 文件集合 + README + LICENSE」一致；
   `dist/` 里出现 `.tgz` 是污染（必须先删掉）。

当前预期清单（v0.1.0，13 个文件）：

```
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

## 4. 发布树标准流程（发布由主管执行）

**权威流程**：发布必须在「发布 tag 的独立 worktree」里执行，不允许在集成分支或主工作区直接发布。

```sh
# 0. 前置：确认 npm 官方 registry 与登录态（人工 gate）
npm config get registry                             # 期望 https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org    # 必须打印出用户名；401 则先 npm login
npm login --registry=https://registry.npmjs.org

# 1. 把待发布内容合并到 main 并打 tag（由负责人确认后执行；g-037 不执行）
git checkout main
git merge --no-ff v0.1.0-test
git tag -a v0.1.0 -m "dsh-bricks v0.1.0"
git push -u origin main
git push origin v0.1.0

# 2. 为 tag 建独立发布树（不打扰集成分支/开发实例），并软链仓库根 node_modules 供 esbuild/tsc 使用
git worktree add --detach .worktrees/release-v0.1.0 v0.1.0
ln -sfn "$PWD/node_modules" .worktrees/release-v0.1.0/node_modules
git -C .worktrees/release-v0.1.0 describe --tags   # 必须输出 v0.1.0

# 3. 在发布树里构建 dist/ 并核对新鲜度
(cd .worktrees/release-v0.1.0 && npm run build && npm run build:check)
(cd .worktrees/release-v0.1.0 && npm run typecheck)
(cd .worktrees/release-v0.1.0 && npm run test:everything)
node -p "require('./.worktrees/release-v0.1.0/dist/package.json').version"   # 必须 == 0.1.0
(cd .worktrees/release-v0.1.0 && npm pack --dry-run)                          # 核对 13 个文件

# 4. 打包（tarball 落仓库 tmp/，不提交），记录 sha256/bytes/文件数
mkdir -p tmp
(cd .worktrees/release-v0.1.0 && npm pack --pack-destination "$PWD/../../../tmp")
shasum -a 256 tmp/dsh-bricks-0.1.0.tgz
wc -c tmp/dsh-bricks-0.1.0.tgz

# 5. 发布（推荐直发已验 tarball —— registry 不重打，指纹与本地逐字一致）
npm publish /abs/path/tmp/dsh-bricks-0.1.0.tgz --registry=https://registry.npmjs.org
#     ⚠️ tarball 必须来自「与 tag 树 tree 逐字相等」的构建树，且已记录 sha256；
#     ⚠️ 不要从 dist/ 目录直接 publish（见 §3 红线 2）

# 6. 发布后对账（内容级；不要拿 registry 重写的 tarball sha256 比对）
npm view dsh-bricks version                                    # 期望 0.1.0
mkdir -p tmp/pubcheck && cd tmp/pubcheck && npm pack dsh-bricks@0.1.0 && tar -xzf dsh-bricks-0.1.0.tgz
diff -r tmp/pubcheck/package <本地已验包解包目录>                # 期望无输出（允许 package.json 末尾换行差异）

# 7. 清理发布树
git worktree remove .worktrees/release-v0.1.0
```

> **发布后对账判据**：`npm publish` 会重新压缩并改写 tarball，因此**不能**用本地 sha256 去比对 registry
> 的 tarball 指纹（只有直发 tarball 时 registry 侧 `dist.integrity` 与本地逐字一致）。跨机器传递用
> tarball sha256 对账；registry 侧一律用**内容级**对账（解包后 `diff -r` 或逐文件 sha256）。
> 已知唯一合法差异：registry 规范化可能删掉 `package.json` 末尾的换行，其余任何差异都要查清再放行。

## 5. GitHub 步骤（待执行；由主管在负责人确认后执行）

```sh
# 5.1 建公开仓库并推送（二选一）
#   a) 一条命令建 repo + remote + push（仓库当前无 remote，见 §1 B7/B8）
gh repo create miuzel/dsh-bricks --public --source=. --remote=origin --description "Layered architecture blueprint engine and DSH plugin for dsh-bricks"
#   b) 或先建空仓库再手绑 remote：
gh repo create miuzel/dsh-bricks --public
git remote add origin https://github.com/miuzel/dsh-bricks.git
git push -u origin main

# 5.2 推 tag（tag 已在 §4 步骤 1 打好）
git push origin v0.1.0

# 5.3 GitHub Release（正文真源 = docs/release-notes-v0.1.0.md；附件 = 发布用 tarball）
gh release create v0.1.0 tmp/dsh-bricks-0.1.0.tgz \
  --title "dsh-bricks v0.1.0" \
  --notes-file docs/release-notes-v0.1.0.md

# 5.4 仓库 topic
gh repo edit miuzel/dsh-bricks \
  --add-topic dsh-plugin --add-topic dsh --add-topic plugin --add-topic bricks

# 5.5 发布后核对：线上正文与真源逐字相等（唯一可接受差异：GitHub 对文末换行的归一化）
diff <(gh release view v0.1.0 -R miuzel/dsh-bricks --json body --jq .body) docs/release-notes-v0.1.0.md
```

> **为什么用 tarball 作附件而不是 `--notes-file` 之外的文件**：Release 附件是用户不经 npm 安装的路径
> （`npm i <url>` 或下载后本地装）。附件必须就是 §4 打包并验过的同一份字节（此刻已记录 sha256）。
> **为什么 topic 用 `dsh-plugin`**：awesome-dsh-plugin 等社区索引按这个 topic 抓取。

## 6. npm 步骤与人工 gate

- **人工 gate（负责人）**：本机执行 `npm login --registry=https://registry.npmjs.org` 并确认
  `npm whoami` 打印出用户名。未登录时 `npm publish` 必定 401。**不要**把 npm 凭据写进仓库、脚本或 CI 变量。
- 发布命令见 §4 步骤 5（推荐直发 tarball）；如遇 registry 冲突/版本已存在，`npm view dsh-bricks versions`
  确认当前线上版本后再决定是否改版本号（本仓当前 0.1.0 未被占用，`npm view dsh-bricks` → 404）。
- `npm publish` 前确认 `private: false`（否则 npm 直接拒绝）。

## 7. 本地验收（发布后）

```sh
# 全新隔离 profile 安装（不污染现有 profile）
DSH_HOME=./tmp/dsh-pub-check dsh plugin --profile web add dsh-bricks
DSH_HOME=./tmp/dsh-pub-check dsh --profile web "ping"     # 插件加载激活 OK
```

验收点：profile 内安装的是 npm 包（非 `link:`）；插件加载后 `brick_*` 工具懒注册（`dsh-bricks-master`
加载后激活 24 个工具）；web 模式下 `/api/dsh-bricks` 返回 200；蓝图视图（`conversation.view` /
右侧栏 tab）出现。发布树里跑过 `npm run test:everything` 全绿（见发布清单），装包后主要是加载/激活链路复验。

## 8. 回滚与清理

| 情形 | 动作 |
|------|------|
| 刚发的 GitHub Release 有问题、尚未关联任何用户 | `gh release delete v0.1.0 -R miuzel/dsh-bricks --yes`（如已推 tag：`git push --delete origin v0.1.0 && git tag -d v0.1.0`） |
| npm 上刚发布的版本有问题 | `npm deprecate dsh-bricks@0.1.0 "..."` 标记弃用；npm 不允许重发同版本号，修复后发 `0.1.1` |
| 发布树用完 | `git worktree remove .worktrees/release-v0.1.0`；`tmp/` 里的 tarball、解包目录按需清理 |
| 误提交了 `dist/` / tarball | `git rm --cached`（它们应在 `.gitignore` 内），确认 `git status` 干净 |
| 建错仓库 / 组合 | `gh repo delete miuzel/dsh-bricks --yes`（谨慎；确认无外部引用后再执行） |

## 9. 版本一致性检查清单（发布前逐项核对）

- [ ] 根 `package.json` `version` == 期望发布版本 == tag 名（`v0.1.0`）
- [ ] `dist/package.json` 的 `version`（构建产物）与根一致
- [ ] `CHANGELOG.md` 顶部条目与版本一致
- [ ] `docs/release-notes-v0.1.0.md` 的版本号与日期
- [ ] `npm run build && npm run build:check` 绿（`dist/` 与源码一致）
- [ ] `npm run typecheck` 0 错
- [ ] `npm run test:everything` 全绿（基线 1130）
- [ ] `npm pack --dry-run` 文件清单含 `dist/script-templates/`（13 文件）
- [ ] `dist/` 里无 `.tgz`、无 `.ts` 泄漏
- [ ] `private: false` + `LICENSE` 存在 + `repository.url` 指向真实仓库
