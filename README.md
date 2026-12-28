# dsh-bricks Core（蓝图领域模型、控制面引擎与确定性集成）

`dsh-bricks` 的独立 TypeScript 核心：提供零 DSH 宿主依赖、零运行时第三方依赖的蓝图（Blueprint）领域模型、自下而上分层与隔壁建筑（Sibling）边界校验引擎、SemVer 2.0.0 版本范围求值器、控制面持久化（事件流/CAS/状态机），以及 Phase 4 的确定性集成引擎与脱离插件运行的顶层脚本。

架构总览与完整设计见 [`DESIGN.md`](./DESIGN.md)（本切片对应 §2.2、§3 与 §9.2 中的纯模型与依赖约束部分）。

## 安装

`dsh-bricks` 是一个 DSH 插件（单包双半：host 半边 + client 蓝图视图半边），发布形式是 npm 包
[`dsh-bricks`](https://www.npmjs.com/package/dsh-bricks)。

在 DSH 宿主内安装到指定 profile（首次安装后插件自动激活）：

```sh
dsh plugin --profile <profile-name> add dsh-bricks
```

不使用 npm 时，可从 GitHub Release 下载 `dsh-bricks-0.1.0.tgz` 后本地安装：

```sh
npm i -g dsh-bricks-0.1.0.tgz          # 或直接以 tarball 安装到 profile 的插件目录
dsh plugin --profile <profile-name> add /path/to/dsh-bricks-0.1.0.tgz
```

> 仓库源码开发模式：在仓库根 `npm ci` 安装 devDependencies 后执行 `npm run build`，
> `dist/` 是发布物（`npm pack` 只从 `dist/` 取产物，见 [`docs/release-handbook.md`](./docs/release-handbook.md)）。

## License

MIT — see [LICENSE](./LICENSE).

## 版本要求

- **Node.js `>= 22`**（`engines.node`；建议使用 `>= 22.18`，原生支持直接执行 `.ts` 与 `node --test`，
  已在 Node `v26.13.1` 验证通过）；
- **DSH**：需要提供 `webServer`、`agent`、`skills`、`subagents` 等宿主服务，且需要
  `@deepseek-ai/dsh-client-ui-sidebar-right` 客户端模块（`dsh.client.inject`）；
- **依赖**：零运行时依赖（`dependencies: {}`）；`devDependencies`（`typescript`、`esbuild`、`react`
  等）只用于构建与类型检查，不随包分发。

## 快速开始

1. 在项目工作区启动会话并加载 `dsh-bricks-master` Skill（`bricks-master` 激活后，`brick_*` 工具按需
   注册出来）；
2. `brick_init` 初始化蓝图（在 `<workspace>/.dsh-bricks/` 下建立元数据根，并按层创建砖块目录）；
3. 用 `brick_set_layers` / `brick_upsert_brick` / `brick_set_edge` / `brick_define_contract` 描述分层与
   契约，`brick_validate` 校验（分层单向依赖 + Sibling 边界 + 契约版本范围）；
4. `brick_propose_changes` 生成提案，用户在蓝图视图（`conversation.view` / 右侧栏）或审批路由里批准；
5. `brick_freeze_contract` → `brick_integrate` 完成确定性集成（`bricks.lock.json`），
   `brick_pack` / `brick_publish` / `brick_import_brick` 完成跨项目复用；
6. 蓝图视图内可查看分层画布、隔壁建筑侧翼、Inspector 与提案审批面板。

## 模块定位与非目标

### 本切片提供
- **纯领域模型与 Schema 校验**（`core/model.ts`）：校验 `schema_version`（当前支持 `1`）、`revision`、`structure`、`layers`、`bricks`、`siblings`（可选，默认 `[]`）、`contracts`、`edges`、`integration` 的类型、枚举、相对路径安全性与 SemVer 格式；强制 `layers` 非空且 `id`/`level` 唯一，强制 `bricks` 与 `siblings` 共享全局互斥 ID 命名空间，强制 `contracts`/`edges` ID 唯一，检查 `brick.layer` 与 `contract.provider` 引用闭合。
- **分层单向依赖、Sibling 边界与契约一致性校验**（`core/dag.ts`）：
  - 内部砖块边严格满足 `layer(from).level > layer(to).level`，支持相邻层与跨层向下依赖（如 `L2 -> L0`、`L3 -> L1`），拦截同层依赖、逆层依赖与自环；
  - 跨建筑边仅允许单向 `Brick -> Sibling`，拦截 `Sibling -> Brick`、`Sibling -> Sibling` 及 Sibling 自环；
  - 校验 `edge.contract_id` 存在、非 `deprecated`、`contract.provider === edge.to`，以及 `contract.version` 满足 `edge.version_range`；
  - 计算确定性的自底向上层级分组、拓扑序（依赖先于消费方）及边分类（`internalEdges` / `crossLayerEdges` / `siblingEdges`）。
- **SemVer 2.0.0 解析与范围求值**（`core/semver.ts`）：支持精确版本、比较符（`=`/`>`/`>=`/`<`/`<=`）、`^`、`~`、通配/X-range（`*`/`1.x`/`1.2.*`）、连字符范围（`1.2.3 - 2.3.4`）、空格与（AND）和 `||` 或（OR）组合，以及 npm 风格预发布门禁。
- **离线示例与单元测试**（`examples/`、`core/tests/`）：可直接离线复现合法与非法蓝图诊断。
- **确定性集成引擎**（`core/integrate.ts`，Phase 4）：
  - `dist-extract` / `git-archive` 两种抽取模式，产物挂载到 `integration/` 并按「排序路径 + 规范化内容」计算确定性 `artifact_sha256`（跨机器、跨换行符一致）；
  - Sibling Mock 生命周期编排：`local-server` 按 `start_cmd` 拉起、轮询 `healthcheck`、注入 `endpoint_env`、**按进程组回收**（`SIGTERM` → `SIGKILL`，含孙进程），`fixture` / `adapter-stub` 无需进程；
  - `brick_integrate` 零副作用门禁：脏子仓库、`drifted`、非法状态、契约未冻结或哈希失配、Mock 校验失败、生产产物混入 Mock 假数据、**跨建筑构建依赖**（g-035），任一不满足即在写盘前拒绝并给出明确原因；
  - **两种交付语义**（`delivery.build`，g-035）：`frozen` = 组装方只接受/解包/检查/挂载已提交产物、**不执行** `build_cmd`；`recompilable` = 在封闭 scratch 树里重编译，构建表面不得引用 `../`、绝对路径、向上扫描或临时目录；缺省按 `dist-extract + build_cmd` 推断为 `recompilable`（向后兼容）。`brick_validate` 与 `brick_integrate` 对跨建筑依赖报 `CROSS_BUILD_DEPENDENCY`（brick / 字段或文件 / 命中 token / 规则 / 怎么改）；
  - 生成 `bricks.lock.json`（`bricks` + `siblings/mock_sha256` 快照，含每砖 `delivery_build` / `build_ran`）并落盘 `.dsh-bricks/.dsh-brick/reports/`。
- **脱离插件的顶层 `scripts/`**（`core/scripts.ts` + `core/script-templates/`）：`brick_init` 生成的 `scripts/verify.mjs` 与 `scripts/integrate.mjs` **只依赖 Node.js 内置模块**，可直接在 CI 或未安装插件的克隆中运行契约校验与确定性集成。

### 明确非目标（不在此切片实现）
- **不依赖 DSH 运行时**：不接入 DSH Host/Client 插件接口，不安装插件，不启动 HTTP/SSE 服务，不发布制品。
- **模型/校验层不执行蓝图命令**：`core/model.ts`、`core/dag.ts` 等纯校验模块只做结构校验，绝不执行 shell 命令；`build_cmd` / `verify_cmd` / `start_cmd` 的执行只发生在 `core/integrate.ts` 的显式集成/Mock 编排路径中，且门禁失败时零副作用。
- **不含控制面持久化与运行时编排**：CAS 乐观锁写入、生命周期状态机事务、越界写守卫、Host/UI 视图及 Sibling Mock Runner 均拆分在后续目标中实现。

## 环境要求与依赖安装

- **Node.js**：建议使用 `>= 22.18`（原生支持直接执行 `.ts` 与 `node --test`；已在 Node `v26.13.1` 验证通过）。
- **依赖说明**：`package.json` 中 `dependencies` 为空（零运行时依赖）；仅含 `devDependencies`（`typescript`、`@types/node`）用于静态类型检查。

在仓库根目录安装开发依赖：

```bash
npm ci
```

如本地 npm 缓存已预热，可使用离线安装：

```bash
npm ci --offline
```

## 类型检查与离线测试

运行严格 TypeScript 类型检查（`tsc --noEmit`）：

```bash
npm run typecheck
```

运行全量离线单元测试（`node --test core/tests/*.test.ts`，覆盖 `model`、`dag`、`semver` 正反例）：

```bash
npm test
```

## 跨项目复用：`.brick.tgz` 打包、发布与导入（Phase 4）

`core/pack.ts`（+ 确定性归档编解码 `core/archive.ts`）实现 DESIGN.md §8.2 的闭环，全部只用 Node 内置模块：

- **`brick_pack`** → 生成确定性 `.brick.tgz`：`brick.yaml`、`contracts/`、`payload/`、`BRICK_GUIDE.md`、`SHA256SUMS`。
  同样输入两次打包**逐字节相同**（成员按 POSIX 路径排序、mtime/uid/gid 归零、gzip 头无时间戳与文件名），
  因此已发布的 `integrity` 不会因为重打包而无故变化。`SHA256SUMS` 覆盖除自身外的每一个成员，其摘要
  与 `computeSpecHash`（去 BOM、CRLF→LF）**同一套归一化**，所以包内契约摘要就是蓝图里的 `spec_hash`。
- **`brick_publish`** → **只登记待确认发布请求**，不推送任何字节。正式推送只能由 User-Only HTTP 路由
  `POST /api/dsh-bricks/bricks/:id/publish/approve`（或 `.../reject`）触发，且引擎侧 `approvePublish` 与
  服务侧 `approvePublishRequest` **各自**调用 `assertUserActor`：Agent 没有任何工具可以发布（§6 由「缺失」保证）。
  发布适配器首期只实装 `local-registry`（写入 `<registry>/<brick-id>/<version>/` 与 `index.json`），
  `git-release` / `npm` 为预留扩展点，会以固定错误码拒绝而不是静默降级。
- **`brick_import_brick`** → 从 registry 导入 `<brick-id>@<version>`：校验 `SHA256SUMS`、交叉核对 registry
  中解包出的契约副本与包内成员、比对 `source.integrity`，随后把冻结契约原样写入 `contracts/`、把
  `payload/` 落到 `delivery.mount_to`，并在蓝图中生成**只读** `kind: external-published` 节点。
  该节点的 `source`/`kind`/`version` 被引擎冻结（`assertImportReadOnly` 在 `BricksService.applyChange` 内执行，
  Agent 工具与 User-Only HTTP 路由共用同一条规则），改写或删除都会得到 `WRITE_GUARD_DENIED`。
- **隔离**：测试只写入临时目录下的 registry；`~/.dsh-bricks` 是真实的机器级 registry，测试夹具在路径
  命中它时直接抛错（`assertIsolatedRegistry`）。

跨项目闭环由 `e2e/mini-ledger/loop9-cross-project.test.ts` 端到端覆盖：
在隔离 registry 中把 `money-core` 打包 → 登记请求 → User-Only 批准推送 → 在第二个全新 Structure 导入为只读节点 →
篡改/改写/未授权发布全部被拒 → 消费方 `brick_integrate` 跑通。

## 客户端半边（蓝图视图）构建与测试

`client/` 是 DSH Web UI 插件（Phase 3）：原生 React、全部样式走 `--dsw-alias-*` 主题 token、无 iframe。
它由 `scripts/build-client.sh` 打包为 `dist/client.js`（`window.__ModuleLoader__.load({ id: "dsh-bricks", factory })`，
与宿主 client 模块表契约一致；React 保持 external，由宿主提供，产物内**不含**第二份 React）。

```bash
npm run build:client     # 打包 + 红线自检（无 iframe / 无宿主私有包 / node --check）→ dist/client.js
npm run build:client:check        # 只校验 dist/client.js 是否与源码一致（陈旧即判红）
npm run typecheck        # 根 tsconfig（core/host）+ tsconfig.client.json（client 源码）各查一遍
npm run test:client      # 组件/交互测试（.tsx 需经 esbuild 加载钩子）
```

客户端测试以 `react-dom/server` 渲染**真实组件**，并用 `client/tests/harness.ts` 的 Mock Host
（内存版 REST + SSE，与 `host/http.ts` 同契约）驱动交互：层级带顺序、Siblings Wing 可选性、
单向内部边/虚线跨建筑边、非法连线拦截、Proposal 批准/驳回、CAS 冲突提示、zh/en 切换、
后台审批角标的 SSE 实时出现/清除、`uiWorkspace` 缺失时的优雅降级，以及打包红线。

> **React 类型与运行时的来源**：`react`/`react-dom` 只是 `devDependencies`，浏览器端由宿主模块表提供。
> `tsc -p tsconfig.client.json` 需要 `node_modules/@types/react` 与 `node_modules/@types/react-dom`；
> 若隔离工作树里没有 `npm install` 过，请先在该树执行 `npm install`，否则 client 类型检查会因为找不到
> React 声明而整片报错（这不是源码问题）。

## CLI 离线示例运行

示例入口为 `examples/run-validate.ts`，仅读取指定 JSON 文件并调用 `validateBlueprint`，不会启动服务或执行蓝图中的任何命令。

### 1. 运行合法示例（退出码 `0`）

校验 `examples/valid-acme-platform.json`（包含 L0–L3 四层、跨层向下依赖 `L2 -> L0`/`L3 -> L1` 以及 `Brick -> Sibling` 外部调用）：

```bash
npm run example
```

预期输出示例：

```text
VALID blueprint: acme-platform@0.2.0 (rev 14)
Layers (bottom-up): L0:foundation[audit-logger] -> L1:core[auth-core] -> L2:capability[billing-engine] -> L3:application[api-gateway]
Topological brick order: audit-logger -> auth-core -> billing-engine -> api-gateway
Edges: total=6 internal=5 crossLayer=2 sibling=1
```

### 2. 运行非法示例（非零退出码 `1`）

校验 `examples/invalid-blueprint.json`（包含未声明层级、未声明契约提供方、逆层依赖、版本范围不匹配及 Sibling 作为起点）：

```bash
npm run example:invalid
```

预期向 `stderr` 输出带诊断码与精确字段路径的错误列表，并以退出码 `1` 退出：

```text
INVALID blueprint: .../examples/invalid-blueprint.json (5 diagnostic(s))
  - [UNKNOWN_LAYER] bricks[2].layer: ...
  - [UNKNOWN_CONTRACT_PROVIDER] contracts[1].provider: ...
  - [UPWARD_LAYER_DEPENDENCY] edges[0].to: ...
  - [CONTRACT_VERSION_MISMATCH] edges[0].version_range: ...
  - [SIBLING_AS_EDGE_SOURCE] edges[1].from: ...
```

### 3. 校验自定义 JSON 蓝图文件

```bash
node examples/run-validate.ts path/to/blueprint.json
```

## 核心 TypeScript API

统一由 `core/index.ts` 导出（亦在 `package.json` 的 `exports` 中映射为 `.` 与 `./core`）。

### 主要函数

| 函数 | 说明 |
| :--- | :--- |
| `validateBlueprint(input: unknown): ValidationResult` | 端到端离线验证主入口；顺序执行模型解析、关系校验与拓扑计算。纯函数、不修改入参、无副作用。 |
| `parseAndValidateModel(input: unknown): ParsedBlueprintModel` | 仅执行 Schema、字段类型、相对路径、全局 ID 唯一性及 `layer`/`provider` 存在性校验，并构建索引。 |
| `validateBlueprintRelations(parsed: ParsedBlueprintModel): ValidationDiagnostic[]` | 基于已解析模型校验边端点、分层方向、Sibling 单向边界、契约状态/提供方一致性与版本范围。 |
| `computeLayerTopology(blueprint: Blueprint)` | 对合法蓝图计算自底向上层级分组、确定性拓扑序及边分类，并做防御性环检测。 |
| `parseSemver` / `isValidSemver` / `compareSemver` | SemVer 2.0.0 严格解析与排序比较（遵循 §11，忽略 build metadata）。 |
| `isValidSemverRange` / `satisfiesSemverRange` | SemVer 范围语法校验与版本匹配求值。 |

### 调用示例

```ts
import { validateBlueprint } from './core/index.ts';

const result = validateBlueprint(rawBlueprintObject);

if (result.valid && result.blueprint && result.topology) {
  console.log('Topological order:', result.topology.topologicalOrder);
  console.log('Cross-layer edges:', result.topology.crossLayerEdges);
  console.log('Sibling edges:', result.topology.siblingEdges);
} else {
  for (const diag of result.diagnostics) {
    console.error(`[${diag.code}] ${diag.path}: ${diag.message}`);
  }
}
```

## 诊断与返回数据结构

### `ValidationResult`

```ts
interface ValidationResult {
  readonly valid: boolean;
  readonly blueprint?: Blueprint;       // 仅当 valid === true 时返回规范化后的 Blueprint
  readonly diagnostics: readonly ValidationDiagnostic[];
  readonly topology?: TopologySummary;  // 仅当 valid === true 时返回
}
```

### `TopologySummary`

```ts
interface TopologySummary {
  readonly layers: readonly TopologyLayerGroup[]; // 按 level 严格升序（L0 -> L1 -> ...）
  readonly topologicalOrder: readonly string[];   // 依赖先于消费方的确定性砖块顺序
  readonly internalEdges: readonly string[];      // Brick -> lower-layer Brick 边 ID
  readonly crossLayerEdges: readonly string[];    // 跨越至少一个中间声明层的内部边 ID
  readonly siblingEdges: readonly string[];       // Brick -> Sibling 边 ID
}
```

### `ValidationDiagnostic`

```ts
interface ValidationDiagnostic {
  readonly code: DiagnosticCode;
  readonly severity: 'error' | 'warning';
  readonly path: string;                          // 精确字段路径，如 "$"、"bricks[2].layer"、"edges[0].version_range"
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}
```

### 诊断码一览（`DiagnosticCode`）

| 类别 | 诊断码 | 典型 `path` 示例 |
| :--- | :--- | :--- |
| 输入与基础 Schema | `INVALID_INPUT`, `UNSUPPORTED_SCHEMA_VERSION`, `MISSING_REQUIRED_FIELD`, `INVALID_FIELD_TYPE`, `INVALID_IDENTIFIER`, `INVALID_ENUM_VALUE`, `INVALID_SEMVER`, `INVALID_VERSION_RANGE` | `$`, `schema_version`, `revision`, `structure.version`, `bricks[0].path`, `edges[0].version_range` |
| 层级约束 | `EMPTY_LAYERS`, `INVALID_LAYER_LEVEL`, `DUPLICATE_LAYER_ID`, `DUPLICATE_LAYER_LEVEL`, `UNKNOWN_LAYER` | `layers`, `layers[1].id`, `layers[1].level`, `bricks[0].layer` |
| 全局身份与引用闭合 | `DUPLICATE_BRICK_ID`, `DUPLICATE_SIBLING_ID`, `ENTITY_ID_CONFLICT`, `DUPLICATE_CONTRACT_ID`, `DUPLICATE_EDGE_ID`, `UNKNOWN_CONTRACT_PROVIDER` | `bricks[1].id`, `siblings[0].id`, `contracts[1].id`, `contracts[1].provider`, `edges[1].id` |
| 边方向、Sibling 与环 | `MISSING_EDGE_SOURCE`, `MISSING_EDGE_TARGET`, `SIBLING_AS_EDGE_SOURCE`, `SELF_LOOP_EDGE`, `SAME_LAYER_DEPENDENCY`, `UPWARD_LAYER_DEPENDENCY`, `DEPENDENCY_CYCLE` | `edges[0].from`, `edges[0].to`, `edges` |
| 契约一致性与版本 | `MISSING_CONTRACT`, `DEPRECATED_CONTRACT_REFERENCE`, `CONTRACT_PROVIDER_MISMATCH`, `CONTRACT_VERSION_MISMATCH` | `edges[0].contract_id`, `edges[0].version_range` |

## 目录结构

```text
.
├── DESIGN.md                         # 完整架构与详细设计文档
├── README.md                         # 本切片使用说明
├── package.json                      # 脚本与开发依赖（零运行时依赖）
├── tsconfig.json                     # 严格 TypeScript 配置
├── core/
│   ├── index.ts                      # 公共导出入口
│   ├── model.ts                      # 领域类型、常量、Schema 与身份唯一性校验
│   ├── dag.ts                        # 分层/Sibling/契约关系校验与拓扑计算
│   ├── semver.ts                     # SemVer 2.0.0 解析、比较与范围求值
│   ├── integrate.ts                  # 确定性抽取、Sibling Mock 生命周期、集成门禁与 bricks.lock.json
│   ├── scripts.ts                    # 顶层独立脚本生成器
│   ├── script-templates/             # 独立脚本模板（runtime + verify/integrate/hooks 正文）
│   └── tests/
│       ├── model.test.ts             # Schema、路径、全局 ID 互斥与无副作用单测
│       ├── dag.test.ts               # 分层、跨层、Sibling 边界、契约与拓扑单测
│       ├── semver.test.ts            # SemVer 解析、排序与范围求值单测
│       ├── integrate.test.ts         # 确定性哈希、路径安全、glob、抽取与 Mock 泄漏审计
│       ├── integrate-gates.test.ts   # 集成门禁正反控（脏树/漂移/契约/Mock/泄漏，零副作用）
│       ├── integrate-mock.test.ts    # Mock 生命周期、进程组回收与 verifyContracts
│       ├── integrate-e2e.test.ts     # mini-ledger 端到端（临时目录、双抽取模式、确定性）
│       ├── integrate-fixtures.ts     # 集成测试夹具（真实 git 子仓库、Mock server、项目构建）
│       └── scripts.test.ts           # 独立脚本生成与「无插件运行时」执行验证
└── examples/
    ├── run-validate.ts               # 离线校验 CLI 示例脚本
    ├── valid-acme-platform.json      # 合法多层/跨层/Sibling 示例蓝图
    └── invalid-blueprint.json        # 多类违例负向示例蓝图
```
