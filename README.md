# dsh-bricks Core（Phase 1 蓝图领域模型与离线校验切片）

`dsh-bricks` Phase 1 的第一个独立 TypeScript 切片：提供零 DSH 宿主依赖、零运行时第三方依赖、零副作用的蓝图（Blueprint）领域模型、自下而上分层与隔壁建筑（Sibling）边界校验引擎，以及 SemVer 2.0.0 版本范围求值器。

架构总览与完整设计见 [`DESIGN.md`](./DESIGN.md)（本切片对应 §2.2、§3 与 §9.2 中的纯模型与依赖约束部分）。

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

### 明确非目标（不在此切片实现）
- **不依赖 DSH 运行时**：不接入 DSH Host/Client 插件接口，不安装插件，不启动 HTTP/SSE 服务，不发布制品。
- **零副作用、不执行蓝图命令**：`build_cmd`、`verify_cmd`、`start_cmd` 等字段仅作结构校验，绝不执行任何 shell 命令或读写目标业务仓库。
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
│   └── tests/
│       ├── model.test.ts             # Schema、路径、全局 ID 互斥与无副作用单测
│       ├── dag.test.ts               # 分层、跨层、Sibling 边界、契约与拓扑单测
│       └── semver.test.ts            # SemVer 解析、排序与范围求值单测
└── examples/
    ├── run-validate.ts               # 离线校验 CLI 示例脚本
    ├── valid-acme-platform.json      # 合法多层/跨层/Sibling 示例蓝图
    └── invalid-blueprint.json        # 多类违例负向示例蓝图
```
