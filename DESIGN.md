# `dsh-bricks` 架构与详细设计文档

> **目标运行环境**：DeepSeek Harness (`@deepseek-ai/dsh` `0.2.3-alpha.2` 及兼容宿主)  
> **插件包名**：`dsh-bricks`（单包双半：Host + Client + `cordis.patch.yml`）  
> **元数据根目录（g-026）**：`.dsh-bricks/`（内嵌控制面 `.dsh-bricks/.dsh-brick/`）；砖块目录与交付物位于项目根  
> **Agent 工具前缀**：`brick_*`

---

## 1. 定位、愿景与设计哲学

### 1.1 解决的核心问题

大型软件研发在 Agent 协作下存在两个正交的失控维度：

- **时间维度**（单个工作区内的需求演进与交付纪律）：由 [`dsh-graph`](../dsh-graph) 解决（`draft → active → delivered → released`、先定验收标准再执行、独立 worktree 隔离）。
- **空间维度**（大型系统的模块化分治、上下文隔离与集成装配）：由 **`dsh-bricks`** 解决——将一个复杂产品（**Structure / 建筑**）拆解为若干独立自治的子工作区砖块（**Brick / 砖块**），用显式可验证契约（**Contract / 契约**）约束内部自下而上依赖边以及对外部系统/隔壁建筑（**Sibling / 隔壁建筑**）的能力调用，由 **Brick Master Agent** 与**人类负责人**双端共编蓝图（**Blueprint / 蓝图**，对应 **蓝图视图**），通过内置 Sibling Mock 实现自包含的契约测试与确定性集成发布，并支持将成熟 Brick 打包发布给其他项目复用。

### 1.2 核心设计原则

1. **交付面与控制面两层分离（First-Class Git Deliverables）**
   - **项目根 = 交付面（内容根）**：跨 Brick 与 Sibling 契约（`contracts/`）、隔壁建筑自包含模拟层（`mocks/`）、产品集成胶水（`integration/`）、契约与集成测试（`tests/`）、构建/校验/发布脚本（`scripts/`）以及按蓝图层级组织的砖块目录（`L1-base/L1-1-db/database-service/`）都属于项目根的一等 Git 资产。**即使完全脱离 DSH 与 `dsh-bricks` 插件，也不连接真实外部系统，克隆该仓库依然可以独立读懂架构、基于 `mocks/` 运行完整契约与集成测试、完成最终产品构建与发布。**
   - **`.dsh-bricks/` = 元数据根（g-026）**：对齐 `.dsh-graph/`，存放插件元数据：蓝图（`blueprint.yaml`）、锁定清单（`bricks.lock.json`）、元数据 `.gitignore`、`README.md`，以及内嵌的控制面 `.dsh-bricks/.dsh-brick/`——只追加事件流（`events.jsonl`）、版本台账（`versions/`）、配置（`config.yaml`）、指令单与回执（`directives/`）、待审提案（`proposals/`）、验证报告（`reports/`）、画布坐标布局（`layout.json`）与本机运行态绑定（`runtime/`）。拖拽画布或换机重绑 Session **绝不污染顶层 Git Diff**。旧项目的混合布局 `<project>/.dsh-brick-project/` 通过显式迁移（`migrateLegacyLayout` / `brick_migrate_layout`）一次性拆分为本布局。
2. **只追加事件流 + 交付物双向对齐**
   - 所有经由插件（UI 或 Agent 工具）触发的写操作，遵循「**先校验与 CAS 检查 → 先追加 `.dsh-bricks/.dsh-brick/events.jsonl` → 再原子落盘交付物或控制面投影**」。
   - 用户直接编辑 `.dsh-bricks/blueprint.yaml` / `contracts/*` 或执行 `git pull` / `git checkout` 时，插件通过校验与同步（`brick_validate` / `brick_sync` + 文件监听）感知外部变更，自动刷新蓝图视图并计算契约哈希漂移（`drifted`）。
3. **自下而上分层垒砌，从源头消除循环依赖**
   - 蓝图强制定义自下而上的建筑层级（**Layer**，如 `L0 基础层 → L1 核心领域层 → L2 业务能力层 → L3 产品应用层`），每块 Brick 必须归属且仅归属一个层级；
   - **硬不变量**：上层砖块只能依赖**严格更低层级**的砖块（`layer(from).level > layer(to).level`），禁止自环、禁止同层互依、禁止底层反向依赖上层。该规则在数学上天然保证全局严格无环（DAG），同时让蓝图视图呈现为**自下而上、单向清晰、无回边交叉的建筑立面架构图**。
4. **引擎强守不变量，纪律与人工 Gate 守判断权**
   - 机械可验证的红线（防 Master 越界写 Brick 源码、自下而上严格分层与无环校验、契约冻结后才允许开工、并发写入 `base_revision` 乐观锁、集成前零脏树/零漂移校验、User-Only 审批端点不暴露给 Agent）由**代码强制拦截**；
   - 架构拆分品味、层级划分决策、破坏性契约变更决策、最终产品集成与对外发布由**人类负责人在 UI Gate 拍板**。
5. **One Operation, Two Callers（单一业务真源）**
   - 每项业务能力只在 Host `BricksService` 实现一次。Agent 工具（`brick_*`）与 Web UI（`/api/dsh-bricks/*` REST + SSE）共享同一套校验器、状态机与本地并发锁。
6. **与 `dsh-graph` 正交协作、零强耦合**
   - 每个子 Brick 工作区可自由决定是否启用 `dsh-graph` 管理其内部迭代；`dsh-bricks` 不强依赖 `dsh-graph`。当检测到砖块目录（`brick.path`，如 `L0-l0/L0-1-l0-cobalt-core/.dsh-graph/`）存在 `.dsh-graph/` 时，`dsh-bricks` 以**只读投影**方式在蓝图卡片上展示该砖块的活跃目标数、阻塞态与最近交付摘要。

### 1.3 六个核心实体（闭集）

| 实体 | 定义 | 物理归属 |
| :--- | :--- | :--- |
| **Structure（建筑）** | 父工作区承载的完整产品项目 | Brick Master Repo（父工作区根目录 + 独立父 Git Repo） |
| **Brick（砖块）** | 自治功能单元，归属于蓝图中的某一明确层级，含独立代码库、SemVer、导出契约与构建/打包配置 | 本地 Brick 位于 `bricks/<brick-id>/`（独立 Git Repo + 独立 DSH Workspace）；外部已发布 Brick 为蓝图中的只读外部节点（参与构建抽取） |
| **Sibling（隔壁建筑）** | 与当前建筑并列运行在外部边界之外的外部系统/服务或其他独立建筑；**不参与本建筑代码抽取**，而是通过显式契约被本建筑砖块调用，并在本建筑内提供自包含 Mock 实现离线测试与独立发布 | 蓝图 `siblings:` 声明 + 契约落 `contracts/` + 自包含 Mock/Stub 落 Master Repo 顶层 `mocks/<sibling-id>/` |
| **Contract（契约）** | Brick 或 Sibling 对外接口承诺（TS API / HTTP / RPC / CLI / Event / Schema / 文档）及**可执行验证命令** | Master Repo 顶层 `contracts/`，是砖块间依赖边及跨建筑调用边的唯一合法承载物 |
| **Blueprint（蓝图）** | 整个建筑（Structure）的声明式分层拓扑定义（自下而上 `layers` 分层、Brick 层级归属、隔壁建筑 `siblings` 边界、契约引用、严格向下内部边与向外 Sibling 调用边、集成策略）；在 UI 中对应 **蓝图视图** | Master Repo 顶层 `blueprint.yaml`（纯项目资产，不含 UI 坐标和本机 ID） |
| **Integration / Release（集成与发布）** | 按锁定的 Brick commit/version 及 Sibling 契约快照确定性组装最终产品，或将单个 Brick 打包为跨项目可复用制品 | 集成快照落 `.dsh-bricks/bricks.lock.json` + `integration/`；建筑版本台账落 `.dsh-bricks/.dsh-brick/versions/`；制品发布至 Registry / Git / npm |

### 1.4 角色分工与隔离拓扑

```mermaid
flowchart TB
    User["负责人（User）"]

    subgraph MasterRepo["父工作区 / Brick Master Repo (Git Repo A)"]
        UI["蓝图视图 (Blueprint View)<br/>(conversation.view / sidebar.right.pane.tab)"]
        Master["Brick Master Agent<br/>(允许写顶层交付物与 mocks/ · 禁写 bricks/*/ 源码)"]
        Engine["dsh-bricks Core & Host BricksService<br/>(events.jsonl · CAS · 分层守卫 · 编排)"]
        Deliverables["顶层交付物<br/>blueprint.yaml · bricks.lock.json<br/>contracts/ · mocks/ · integration/ · tests/ · scripts/"]
        Ctrl[".dsh-bricks/<br/>blueprint.yaml · bricks.lock.json · .dsh-brick/<br/>events.jsonl · versions/ · config.yaml · directives/ · runtime/"]
    end

    subgraph BrickA["子工作区 bricks/auth-core (独立 Git Repo B)"]
        SupA["Brick Supervisor Session A<br/>(cwd 锁定在 bricks/auth-core)"]
        GraphA[".dsh-graph/ (可选只读投影)"]
    end

    subgraph BrickB["子工作区 bricks/billing-engine (独立 Git Repo C)"]
        SupB["Brick Supervisor Session B<br/>(cwd 锁定在 bricks/billing-engine)"]
        GraphB[".dsh-graph/ (可选只读投影)"]
    end

    Ext["外部已发布 Brick<br/>(local-registry / git-release / npm)"]
    Sib["隔壁建筑 (Sibling)<br/>(外部系统 / 独立建筑 · 本地 mocks/ 模拟)"]

    User <-->|"画布共编 / Proposal 审批 / 跳转子会话"| UI
    User <-->|"架构对话"| Master
    UI <-->|"HTTP + SSE (/api/dsh-bricks/*)"| Engine
    Master <-->|"brick_* 工具"| Engine
    Engine <--> Deliverables
    Engine <--> Ctrl
    Engine -->|"directive + agent.followup()"| SupA
    Engine -->|"directive + agent.followup()"| SupB
    SupA -.->|"提供冻结契约 auth-core/token-api"| SupB
    SupA -.->|"approval/asked · turn/end 事件聚合"| Engine
    BrickA -->|"确定性抽取 (dist-extract / git-archive)"| Deliverables
    BrickB -->|"确定性抽取"| Deliverables
    Ext -.->|"brick_import_brick (入层只读节点)"| Deliverables
    BrickB -.->|"跨建筑契约调用 (测试期走 mocks/)"| Sib
```

- **Brick Master Agent（父工作区主管）**：负责架构分解、蓝图与契约编写、子工作区初始化与指令编排、集成胶水与跨 Brick 测试维护、以及最终打包发布流水线。**禁止直接修改已初始化的子 Brick 源码目录（蓝图声明的 `brick.path`，如 `L0-l0/L0-1-l0-cobalt-core/**`；旧项目为 `bricks/<id>/**`）。**
- **Brick Supervisor Agent（子工作区主管）**：每个本地 Brick 对应一个独立 DSH Workspace 与独立顶层 Session（在 DSH 左侧边栏原生可见，用户可随时点击进入对话或审批）。其 `cwd` 锁定在 `bricks/<brick-id>/`，天然受 DSH `workspace-write` 沙盒约束，无法修改兄弟 Brick 或父 Master Repo。

---

## 2. 两层目录结构与数据模型

### 2.1 Brick Master Repo 磁盘布局

```text
<project-root>/                      # 项目根 = 内容根（Brick Master Git Repo / 父工作区）
│
├── # ===== 一、项目根交付物（脱离插件亦可独立运行） =====
├── contracts/                       # 跨 Brick 及隔壁建筑（Sibling）契约与约束文档/Schema/接口定义
│   ├── auth-core__token-api.md
│   └── payment-gateway__checkout-api.md
├── mocks/                           # 隔壁建筑（Sibling）自包含 Mock/Stub 服务与夹具（支撑离线测试与独立发布）
│   └── payment-gateway/
├── integration/                     # 最终产品组装代码、胶水层、抽取挂载点（如 integration/vendor/）
├── tests/                           # 契约验收测试与跨 Brick 联调/E2E 测试
│   ├── contracts/
│   └── integration/
├── scripts/                         # 可脱离插件直接执行的构建、契约校验、抽取与发布脚本
│
├── # ===== 二、元数据根（对齐 .dsh-graph/，隐藏目录） =====
├── .dsh-bricks/
│   ├── blueprint.yaml               # 纯净蓝图（自下而上层级、砖块归属、Sibling、契约引用、内部与跨建筑边）
│   ├── bricks.lock.json             # 集成锁定清单（各 Brick 来源/版本/commit/产物 sha256 与 Sibling 契约/Mock 快照）
│   ├── .gitignore                   # 元数据 gitignore（忽略 bricks/、.dsh-brick/runtime/ 与每个砖块目录）
│   ├── README.md
│   └── .dsh-brick/                  # 插件控制面
│       ├── events.jsonl             # 只追加事件流（控制面与建筑演化审计真源）
│       ├── config.yaml              # 插件项目级配置（edit_mode、守卫、默认模型/执行器、registry 等）
│       ├── versions/                # 建筑（Structure）版本台账（记录各发布版本对应的 Brick 组合、锁快照与变更说明）
│       │   └── v0.1.0.yaml
│       ├── directives/              # Master → 子 Brick Supervisor 的结构化指令单与回执
│       │   └── dir-0001-auth-core.md
│       ├── proposals/               # 双端共编待审提案（UI Proposal Diff Overlay 数据源）
│       │   └── prop-0001.json
│       ├── reports/                 # 契约验证与集成流水线执行证据归档
│       │   └── int-0001.json
│       ├── layout.json              # 蓝图视图 UI 布局（不参与 blueprint revision）
│       ├── next-seq.json            # 序号分配器状态（dir / prop / int 递增序号）
│       └── runtime/                 # 本机运行态（默认 gitignore）
│           └── bindings.json        # 本机 DSH workspace_id / session_id 绑定与临时越界写解锁状态
│
└── # ===== 三、本地子工作区（元数据 .gitignore 忽略，各自独立 Git Repo，位于项目根按蓝图层级） =====
    L0-l0/
    └── L0-1-l0-cobalt-core/         # 独立 DSH Workspace + 独立 Git Repo
        ├── brick.yaml               # 砖块自身元清单（id/version/exports/build/delivery/publish）
        ├── .dsh-graph/              # 可选：该砖块自己的目标看板
        └── src/
    L1-l1/
    └── L1-1-l1-cobalt-contract/     # ...
    ...
```

> **为什么不用 Git Submodule？**  
> Git Submodule 在多 Agent 并发开发、分支切换、独立 worktree 隔离下极易出现 detached HEAD 冲突、脏指针与递归 clone 故障。采用「元数据 `.gitignore` 忽略每个砖块目录 + `.dsh-bricks/bricks.lock.json` 锁定精确 `repo/commit/version/sha256` + 显式抽取进 `integration/`」，既保证本地嵌套目录的零延迟协作，又让父仓库随时可脱离本地子目录独立复现构建。

> **`.dsh-bricks/` 的 Git 追踪策略**：  
> `.dsh-bricks/.dsh-brick/runtime/`（含本机 `workspace_id` / `session_id`）默认加入 `.dsh-bricks/.gitignore`。其余元数据文件（`blueprint.yaml`、`bricks.lock.json`、`events.jsonl`、`versions/`、`config.yaml`、`directives/`、`layout.json` 等）可按项目偏好选择随 Master Repo 提交、独立 `.dsh-bricks/.dsh-brick/.git` 追踪或本地忽略，均不影响项目根交付物的完整性与可独立构建性。

> **旧布局迁移（g-026）**：`<project>/.dsh-brick-project/`（元数据、内容与扁平 `bricks/<id>` 混放）通过 `brick_migrate_layout` / `migrateLegacyLayout` 迁移：先把旧根完整备份到 `<project>/.dsh-bricks-backup-<ISO>/`，再把元数据移入 `.dsh-bricks/`、内容移到项目根、砖块目录移到蓝图推导的分层路径，并重写 `blueprint.yaml` 的 `brick.path`；成功后删除空旧根并追加 `layout.migrated` 事件。迁移前写操作一律以 `LEGACY_LAYOUT` 拒绝（零副作用），读操作仍回退读取旧根；重复执行是 no-op。


### 2.2 核心文件 Schema

#### 1. `blueprint.yaml`（顶层交付物，纯架构真源）

```yaml
schema_version: 1
revision: 14                           # 单调递增乐观锁；经插件写入必带 base_revision
structure:
  id: acme-platform
  title: Acme Platform
  description: 多砖块组装的 Acme 平台主仓库
  version: "0.2.0"

# 自下而上的建筑层级定义（level 越小越靠底部；上层仅允许依赖严格更低层级）
layers:
  - id: foundation
    level: 0                           # L0：最底层地基（日志、通用基建、外部基础砖块）
    title: 基础层
    description: 零上游业务依赖的底层基础设施与通用能力
  - id: core
    level: 1                           # L1：核心领域层（依赖 L0）
    title: 核心领域层
    description: 认证、账户等跨业务共享的核心领域砖块
  - id: capability
    level: 2                           # L2：业务能力层（依赖 L0–L1）
    title: 业务能力层
    description: 计费、订单等独立业务域砖块
  - id: application
    level: 3                           # L3：顶层应用与入口层（依赖 L0–L2）
    title: 应用入口层
    description: 对外 API 网关、前端控制台或 CLI 装配层

bricks:
  - id: audit-logger
    title: 通用审计日志
    layer: foundation                  # 归属 L0 基础层（支持外部已发布砖块入层）
    kind: external-published
    source:
      registry: local-registry         # local-registry | git-release | npm
      ref: "audit-logger@1.4.0"
      integrity: "sha256:..."
    version: "1.4.0"
    status: published
    delivery:
      mode: dist-extract
      mount_to: "integration/vendor/audit-logger"

  - id: auth-core
    title: 认证与令牌核心
    description: 负责 JWT 签发、验签与会话撤销
    layer: core                        # 归属 L1 核心领域层
    kind: local                        # local | external-published
    path: bricks/auth-core             # kind=local 时的相对路径
    repo: git@github.com:org/auth-core.git # 可选远端地址（用于跨机重建或 git-release）
    version: "0.3.1"
    status: ready                      # 闭集状态（见 3.1）
    delivery:
      mode: dist-extract               # dist-extract | git-archive | pack-tarball | workspace-link
      build: recompilable              # 交付语义（g-035）：frozen | recompilable；缺省按 mode/build_cmd 推断
      build_cmd: "pnpm build"          # 仅 recompilable 会在集成期执行；只读本砖已提交源码与声明依赖
      extract_from: "dist/**"
      mount_to: "integration/vendor/auth-core"

  - id: billing-engine
    title: 计费引擎
    description: 负责用量计量、账单结算与发票生成
    layer: capability                  # 归属 L2 业务能力层
    kind: local
    path: bricks/billing-engine
    version: "0.2.0"
    status: active
    delivery:
      mode: dist-extract
      build: frozen                    # 冻结产物：集成只接受/解包/检查/挂载，不执行 build_cmd
      extract_from: "dist/**"
      mount_to: "integration/vendor/billing-engine"

# 隔壁建筑（Sibling）：外部系统 / 独立部署的另一建筑，不参与本建筑构建抽取，支持本地 Mock 自包含测试
siblings:
  - id: payment-gateway
    title: 第三方支付网关
    description: 外部支付系统，提供收单、退款与异步回调能力
    kind: external-system              # external-system | sibling-structure
    protocol: http                     # http | rpc | event | cli | sdk
    endpoint_env: PAYMENT_GATEWAY_URL  # 生产/联调期通过环境变量注入真实对端，绝不硬编码 Mock
    source:                            # 可选：kind=sibling-structure 时可关联隔壁建筑仓库/契约版本
      repo: git@github.com:org/payment-structure.git
      contract_ref: "v2.1.0"
    mock:
      strategy: local-server           # local-server | fixture | adapter-stub
      path: mocks/payment-gateway      # Master Repo 顶层自包含 Mock 实现目录
      start_cmd: "pnpm mock:payment-gateway"       # 可选：集成测试自动拉起本地 Mock
      healthcheck: "http://127.0.0.1:4101/health"  # 可选：Mock 就绪探针
      verify_cmd: "pnpm test:mock:payment-gateway" # 验证本地 Mock 严格符合 Sibling 契约

contracts:
  - id: auth-core/token-api
    provider: auth-core                # 提供方 ID（bricks 与 siblings 全局命名空间唯一）
    version: "1.2.0"
    kind: ts-api                       # ts-api | http | rpc | cli | event | schema | doc
    spec_path: contracts/auth-core__token-api.md
    verify_cmd: "pnpm test:contract:auth-token"
    verify_cwd: master                 # master | provider（默认 master，也可在 provider 目录执行）
    status: frozen                     # draft | frozen | breaking | deprecated
    spec_hash: "sha256:8f3c..."        # 对 spec_path 规范化内容计算的 SHA-256

  - id: payment-gateway/checkout-api
    provider: payment-gateway          # 由隔壁建筑（Sibling）提供的外部能力契约
    version: "2.1.0"
    kind: http
    spec_path: contracts/payment-gateway__checkout-api.md
    verify_cmd: "pnpm test:contract:payment-checkout"
    verify_cwd: master                 # 默认对本地 mocks/payment-gateway 验证；支持 live 探活模式
    status: frozen
    spec_hash: "sha256:4a9b..."

edges:
  # 1) 内部砖块依赖边：严格满足 layer(from).level > layer(to).level（支持跨层向下，如 L2→L0）
  - id: e-billing-auth
    from: billing-engine               # 消费方 (consumer, L2)
    to: auth-core                      # 提供方 (provider, L1)
    contract_id: auth-core/token-api
    version_range: "^1.2.0"
    note: 计费接口校验访问令牌

  # 2) 跨建筑能力调用边：from 必须是本建筑内部砖块，to 为隔壁建筑（单向出边，绝不构成环）
  - id: e-billing-payment
    from: billing-engine               # 消费方 (consumer, L2)
    to: payment-gateway                # 隔壁建筑 (sibling)
    contract_id: payment-gateway/checkout-api
    version_range: "^2.1.0"
    note: 账单结算调用外部支付收单与退款接口

integration:
  entry: "integration/"
  verify_cmd: "pnpm test:integration"
  scripts_dir: "scripts/"
```

#### 2. `bricks.lock.json`（顶层交付物，确定性集成快照）

```json
{
  "schema_version": 1,
  "generated_at": "2026-12-01T12:00:00.000Z",
  "blueprint_revision": 14,
  "structure_version": "0.2.0",
  "bricks": {
    "auth-core": {
      "kind": "local",
      "version": "0.3.1",
      "commit": "a1b2c3d4e5f6...",
      "delivery_mode": "dist-extract",
      "delivery_build": "recompilable",
      "build_ran": true,
      "mount_to": "integration/vendor/auth-core",
      "artifact_sha256": "sha256:...",
      "contracts": {
        "auth-core/token-api": {
          "version": "1.2.0",
          "spec_hash": "sha256:8f3c...",
          "verified_exit_code": 0
        }
      }
    }
  },
  "siblings": {
    "payment-gateway": {
      "kind": "external-system",
      "protocol": "http",
      "endpoint_env": "PAYMENT_GATEWAY_URL",
      "mock_strategy": "local-server",
      "mock_sha256": "sha256:7d1e...",
      "mock_verified_exit_code": 0,
      "contracts": {
        "payment-gateway/checkout-api": {
          "version": "2.1.0",
          "spec_hash": "sha256:4a9b...",
          "verified_mode": "mock",
          "verified_exit_code": 0
        }
      }
    }
  },
  "integration_verify": {
    "command": "pnpm test:integration",
    "sibling_mode": "mock",
    "exit_code": 0,
    "verified_at": "2026-12-01T12:00:12.000Z"
  }
}
```

#### 2.1 砖块目录布局（g-013）

砖块目录路径由 `brick.path`（blueprint 一等字段）决定；**未显式声明时**按下面的确定性规则生成，并在
`brick_init` / `brick_upsert_brick` / `brick_provision_workspace` 写回 `blueprint.yaml`：

```
<L<level>-<层 slug>>/<L<level>-<该层内序号>-<层 slug>-<砖块 slug>>
```

- 层 slug 与砖块 slug 均来自标题（NFKD 折叠 → 小写 → 非字母数字压成 `-`），空结果回退到 id，
  再回退到固定词 `item`，因此段永不为空。
- 「该层内序号」是砖块在同一层中按 blueprint 顺序的 1-based 位置；同名标题因此不会碰撞，
  叶子目录还保留了层标记（`L1-base/L1-1-db/database-service` 单看也读得出层与归属）。
- 极端情况下（同层位置相同等）再追加 `-2`/`-3` 后缀，保证 `brick.id → path` 是双射且重算稳定。
- **显式写入的 `brick.path` 永远优先**：规则只填空缺，不搬动已有历史。
- 零 Sibling 的纯内部砖块适用同一规则——布局只依赖「层 + 标题」，与依赖边无关。

**重排**：`brick_relocate_workspace(brick_id, target_path?)` 将目录整体 `rename` 到新路径并更新
`brick.path`。

- **整体搬移**：目录内的一切（`.git`、其他插件目录、未跟踪文件、符号链接指向的内容）原样跟随；
  `dsh-bricks` 不枚举、不过滤、不解释目录内容，**不为任何第三方插件目录写特例**。
- **控制面不动**：`.dsh-bricks/`（元数据根，含 `.dsh-bricks/.dsh-brick/` 控制面）在砖块路径之外，几何上不受影响；事件流只追加一条
  `brick.relocated`。
- **零副作用拒绝**：目标已存在、路径越界、目标位于 `.dsh-bricks/`（元数据根/控制面）内、目标位于自身子目录——全部
  在任何文件系统调用之前拒绝。
- 写守卫按 blueprint 中的 `brick.path` 判定归属（最长匹配优先），因此移动后守卫自动指向新目录；
  旧项目的 `bricks/<id>` 容器保留为「未声明砖块」的保守守卫回退（新项目不再创建）。

#### 3. `<brick.path>/brick.yaml`（子 Brick 独立清单，路径即蓝图声明的分层路径）

```yaml
schema_version: 1
id: auth-core
title: 认证与令牌核心
version: "0.3.1"
exports:
  - contract_id: auth-core/token-api
    version: "1.2.0"
    entry: "dist/index.js"
    types: "dist/index.d.ts"
build:
  command: "pnpm build"
  test_command: "pnpm test"
  outputs: ["dist/**"]
publish:
  guide: "BRICK_GUIDE.md"
  default_target: local-registry
```

#### 4. `.dsh-bricks/.dsh-brick/config.yaml`（插件项目级配置）

```yaml
schema_version: 1
edit_mode: proposal-on-breaking        # direct | proposal-on-breaking | proposal-always
write_guard:
  enabled: false                       # 可选硬门，默认关闭（默认靠提示词软约束）；开启后禁止 Master 直接写砖块源码目录（brick.path，如 L0-l0/…/**）
  allow_paths: []                      # 额外放行 glob（通常为空）
supervisor:
  default_agent_preset: null           # 子 Supervisor 的 Agent preset；null = 继承 DSH 注册表默认（见 §6.2）
  auto_init_dsh_graph: false           # provision 时是否顺带初始化子目录 .dsh-graph
registry:
  local_dir: "~/.dsh-bricks/registry"  # local-registry 默认目录
integration:
  allow_workspace_link_on_release: false
```

#### 5. `.dsh-bricks/.dsh-brick/layout.json` 与 `.dsh-bricks/.dsh-brick/runtime/bindings.json`

- `layout.json`：仅保存 `{ viewport, layer_order: { [layerId]: string[] }, sibling_order: string[], collapsed_layers: string[], siblings_wing_collapsed?: boolean, edge_style?: 'orthogonal' | 'bezier' }`。纵向分层与隔壁建筑边界完全由 `blueprint.yaml` 决定；同层内水平排序、侧翼排序、折叠与缩放直接防抖落盘到 `layout.json`，**不递增 `blueprint.yaml` 的 `revision`，不写业务变更事件**。
- `runtime/bindings.json`（gitignore）：保存本机环境绑定：
  ```json
  {
    "master_session_id": "sess-master-xxx",
    "bricks": {
      "auth-core": {
        "workspace_id": "ws-xxx",
        "supervisor_session_id": "sess-sup-yyy",
        "write_guard_unlocked_until": null,
        "write_guard_unlocked_by": null
      }
    }
  }
  ```

#### 6. `.dsh-bricks/.dsh-brick/events.jsonl`（只追加事件流）

每行一条规范 JSON 对象：`{ seq, ts, actor: { kind: "user" | "master" | "supervisor" | "system", session_id? }, type, payload }`。

核心事件类型闭集：
- 建筑与蓝图：`structure.init`, `blueprint.layers_set`, `blueprint.brick_upserted`, `blueprint.brick_removed`, `blueprint.sibling_upserted`, `blueprint.sibling_removed`, `blueprint.edge_set`, `blueprint.external_sync`
- 契约与模拟：`contract.defined`, `contract.frozen`, `contract.breaking_bumped`, `contract.verified`, `sibling.mock_verified`
- 提案共编：`proposal.created`, `proposal.edited`, `proposal.approved`, `proposal.rejected`
- 生命周期：`brick.transition`, `brick.drifted`, `brick.blocked`, `brick.unblocked`
- 工作区与指令：`workspace.provisioned`, `supervisor.bound`, `directive.dispatched`, `directive.reported`
- 守卫与门禁：`guard.write_denied`, `guard.override_toggled`
- 集成与发布：`integration.executed`, `version.released`, `brick.packed`, `brick.published`, `brick.imported`

---

## 3. 生命周期状态机、契约漂移与外部同步

### 3.1 Brick 生命周期状态机（闭集）

由 `core/machine.ts` 唯一定义，任何状态迁移必须满足前置条件，先写 `brick.transition` 事件再更新投影；非法迁移零副作用抛出结构化 `BricksError`：

```mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> scaffolded: brick_provision_workspace (建目录/Git/Workspace)
    scaffolded --> active: brick_bind_supervisor + brick_dispatch_directive
    active --> verifying: brick_report_brick(ready) / brick_verify_contracts
    verifying --> ready: 契约测试通过 + 子仓库 Git 洁净
    verifying --> active: 验证失败打回修复
    ready --> integrated: brick_integrate 通过集成门禁
    ready --> published: brick_publish 打包发布
    integrated --> published: brick_publish 打包发布

    active --> drifted: 上游冻结契约发生 breaking 变更
    ready --> drifted: 上游冻结契约或依赖版本漂移
    integrated --> drifted: 锁文件与上游契约/HEAD 失配
    drifted --> active: 下发适配指令单重新开发

    scaffolded --> blocked: 登记阻塞原因 (记录 blocked_from)
    active --> blocked: 登记阻塞原因
    verifying --> blocked: 登记阻塞原因
    blocked --> active: 解除阻塞回原状态

    proposed --> archived
    ready --> archived
```

### 3.2 Contract 状态机与 `drifted` 传播

- **`draft`**：设计草稿阶段，允许 Master 与用户直接修改契约文档与验证命令；**但关联了 `draft` 契约的 Brick 禁止进入开发派发（Contract-Before-Dispatch）**。
- **`frozen`**：冻结契约时计算 `spec_hash = sha256(contracts/<file>)` 并锁定版本号，允许下游 Brick 消费与开工。
- **破坏性修改（`breaking` / 主版本升级）**：
  - 在默认 `edit_mode: proposal-on-breaking` 下，Master 修改已 `frozen` 契约（无论是内部 Brick 提供还是隔壁建筑 Sibling 提供）必须先生成 Proposal，在 UI 展示受影响消费砖块清单，由用户批准后生效；
  - 生效后引擎沿拓扑边自动遍历所有消费该契约的内部 Brick（`status ∈ {active, ready, integrated}`），自动标记为 `drifted`、记录 `brick.drifted` 事件、并立即阻断后续 `brick_integrate` 直到全部受影响砖块完成适配并重新验证通过；若该契约由 **Sibling** 提供，同时将对应 `mocks/<sibling-id>/` 的验证状态失效，要求同步更新 Mock 并通过 `mock.verify_cmd`。
- **`deprecated`**：标记废弃后禁止新增指向该契约的依赖边。

### 3.3 外部 Git 改动对齐（`brick_sync` / `brick_validate`）

因为 `blueprint.yaml` 与 `contracts/*` 位于 Master Repo 顶层 Git 树，用户随时可能在编辑器中手改文件或执行 `git pull` / `git checkout`：

1. Host `BricksService` 监听 Master Repo 顶层 `blueprint.yaml`、`bricks.lock.json`、`contracts/**` 与 `mocks/**` 的文件变更（防抖 + 忽略插件自身刚写入的 mtime/hash），也支持主动调用 `brick_validate` / `brick_sync`。
2. 同步流程：
   - 校验 `blueprint.yaml` Schema、自下而上分层与外部边界约束（`layers` 合法、`bricks` 与 `siblings` ID 全局唯一、所有 Brick 归属有效层级、内部边满足 `layer(from).level > layer(to).level`、跨建筑边为单向 `Brick → Sibling` 从而严格无环）及所有 `contract_id` 引用闭合；若存在语法或约束错误，在 UI 顶部与 `systemPrompt` 态势条中显示精确诊断，不破坏已有控制面状态。
   - 重新计算所有 `frozen` 契约的 `spec_hash`：若检测到某冻结契约文件在外部被改动且哈希失配，自动记录 `blueprint.external_sync` 事件，将该契约标示为「哈希漂移（需重新冻结或回滚）」并将下游消费 Brick 标记为 `drifted`。
   - 校验通过后广播 SSE 刷新蓝图画布。

---

## 4. 指导与约束 Brick Master Agent 的双层机制

### 4.1 引擎层六道硬约束（代码强制，不可绕过）

| # | 门禁 | 拦截点 | 强制规则与失败语义 |
| :--- | :--- | :--- | :--- |
| **1** | **越界写守卫（可选硬门，默认关闭；防 Master 越界写砖块源码）** | `ctx.tools.guard()`（挂在 Master 会话 `agent.ctx`） | **默认关闭**（`write_guard.enabled: false`，默认靠提示词与 Skill 软约束）；由用户在蓝图视图的「工作区设置」中开启。开启后同步检查文件写类工具（`write` / `edit` 等）及 `bash` 显式目标路径解析（Best-effort 静态路径检测 + 文件工具严格 `realpath` 判定）：<br>• **放行**：项目根交付物（`contracts/`、`mocks/`、`integration/`、`tests/`、`scripts/` 等）以及元数据根 `.dsh-bricks/`（`blueprint.yaml`、`bricks.lock.json`、`.dsh-brick/`）；仓库外路径（`outside-root`）与设备/伪文件路径（`/dev/null`、`/dev/stdout|stderr|stdin|tty`、`/proc/self/fd/*`、`/proc/<pid>/fd/*`）不属于砖块路径，不归本守卫管（由宿主沙箱负责）；<br>• **拦截**：所有已 `scaffolded` 及之后状态的砖块源码目录（蓝图声明的 `brick.path`，如 `L0-l0/L0-1-l0-cobalt-core/**`；旧布局的 `bricks/<id>/**` 作为保守回退继续拦截）（除非用户在 UI 显式开启该 Brick 的临时解锁开关）。symlink 解析后落入砖块目录（或字面位于砖块目录、真实目标逃出仓库）仍拦截，symlink 指向仓库外则不算砖块写。被拒时写 `guard.write_denied` 事件，并返回明确指引：「请使用 `brick_dispatch_directive` 将变更指令派发给该 Brick 的子工作区 Supervisor」。 |
| **2** | **自下而上分层与无环守卫（Bottom-Up Layer & Boundary Guard）** | `core/dag.ts`（所有层级/砖块/隔壁建筑/边写入口） | 写入前强制校验：① `layers` 非空且 `level` 严格递增（自下而上 `0 < 1 < 2 ...`）；② `bricks` 与 `siblings` ID 全局互斥唯一，每块 Brick 归属有效 `layer`；③ 内部边（`to ∈ bricks`）严格满足 `layer(from).level > layer(to).level`（禁止自环、禁止同层互依、禁止底层反向依赖上层；允许跨层向下，如 `L3 → L0`）；④ 跨建筑调用边（`to ∈ siblings`）仅允许单向出边（`from ∈ bricks`，严禁 `from ∈ siblings`）；⑤ 指向存在且非 `deprecated` 契约。数学上必然无环，违规时返回精确冲突说明并零副作用拒绝。 |
| **3** | **契约先于开工（Contract-Before-Dispatch）** | `brick_dispatch_directive` | 检查目标 Brick 作为提供方或消费方关联的所有边（含指向 Sibling 的外部能力调用边）：任一关联契约仍为 `draft` 或 `spec_hash` 漂移时拒绝派发，迫使先对齐并冻结契约（涉及 Sibling 时同时提醒对齐 `mocks/<sibling-id>/`）。 |
| **4** | **双端并发 CAS 锁** | 所有蓝图写入口（工具 + HTTP） | 必须携带 `base_revision`；若与当前 `blueprint.yaml` 的 `revision` 不一致，零副作用拒绝并返回 `REVISION_CONFLICT` 及 `base_revision → current_revision` 期间的变更摘要，防止 Master 静默覆盖用户在画布上的编辑。 |
| **5** | **集成零脏树 / 零漂移 / 自包含门禁** | `brick_integrate` | 抽取前逐一核验：① 所有参与集成的 Brick 状态 `∈ {ready, integrated, published}` 且无 `drifted`；② 本地子仓库 `git status --porcelain` 为空且 `HEAD` 与声明一致；③ 所有关联 Brick 契约与 Sibling 契约/Mock 验证全部绿灯（`exit_code === 0`，默认在 `mocks/` 自包含模式下执行）；④ 若执行正式 Release，禁止存在 `delivery.mode === 'workspace-link'`，且 Sibling 仅绑定运行期 `endpoint_env`、不得打包 Mock 假数据进生产产物。任一不满足即零副作用拒绝。 |
| **6** | **权限分立（User-Only Gate）** | Host HTTP 路由层 | **批准/驳回蓝图提案**、**批准正式对外发布**、**切换单个 Brick 临时越界写解锁**、**修改 `edit_mode` 与守卫开关**仅作为 Web UI HTTP 路由暴露，**绝不注册为 Agent 工具**，从协议层面杜绝 Agent 自批。 |

> **关于 `bash` 写守卫的诚实边界**：对 `write` / `edit` 等结构化文件工具，Host 可通过 canonical `realpath` 做到 100% 精确拦截；对 `bash` 任意 Shell 脚本，静态命令解析可拦截常见重定向/修改目标指向砖块目录（`brick.path`）的误操作，但理论上无法在无 OS 容器隔离的前提下完备拦截所有间接 Shell 写法——因此在 `dsh-bricks-master` Skill 纪律与 `brick_integrate` 的「子仓库 `git status` 洁净 + commit 归属审计」形成纵深防线。

### 4.2 引导层（Prompt 注入 + 内置 Skill + 子会话注入）

1. **Master 动态态势注入（`ctx.systemPrompt.context()` / `section()`）**：
   - 在已绑定为 Brick Master 的会话中，每轮模型步前自动注入精简建筑摘要：当前 `blueprint.yaml` 的 `revision`、`edit_mode`、各 Brick 状态表（含 `drifted` / `blocked` / 待审批提示）、隔壁建筑（Sibling）与 Mock 校验状态摘要、待审 Proposal 列表与各子 Supervisor 活跃态，避免 Master 盲猜或反复全量读文件。
2. **内置 Master 作业指南 Skill（`dsh-bricks-master`）**：
   - 通过 `ctx.skills.register(...)` 注册，规范 Master 的标准作业闭环：**① 自下而上划分建筑层级、内部砖块与隔壁建筑（Sibling）外部边界 → ② 定义并冻结内部契约与 Sibling 外部契约，同时在 `mocks/<sibling-id>/` 实现并校验自包含 Mock → ③ Provision 子工作区并绑定 Supervisor → ④ 按 `L0 → L1 → L2 → ...` 层级顺序分批下发指令单并追踪回执（同层砖块天然无互依、可高并发开发）→ ⑤ 基于 `mocks/` 离线跑通全量契约与集成验收 → ⑥ 版本发布（校验零 Mock 泄漏进生产包）或单砖块打包**。
   - 显式声明必须停轮请人类负责人确认的四类 **Human Gate**：
     1. 重大架构拆分 / 删除 Brick / 删除依赖边；
     2. 修改已冻结契约的破坏性版本；
     3. 最终产品集成合入与版本发布（`version.released`）；
     4. 对外打包发布单个 Brick（`brick_publish`）。
3. **子工作区 Supervisor 契约上下文注入**：
   - 当 `brick_bind_supervisor` 创建或恢复子工作区会话时，在子会话的 `agent.ctx` 上挂载作用域限定（agent-scoped）的：
     - **只读系统上下文**：所属建筑（Structure）名称、本砖块（Brick）定位与职责边界、本砖块**提供的契约列表**（含契约文件绝对路径与验证命令）、本砖块**消费的上游砖块与隔壁建筑（Sibling）契约列表**（含对应 `mocks/<sibling-id>/` 本地模拟接入说明与 `endpoint_env` 约束）、以及「仅在本工作区目录内开发，契约有疑义时通过 `brick_report_brick` 向上回报而非私自变更接口」的明确约束；
     - **专属回执工具 `brick_report_brick`**：仅对已绑定的子 Supervisor 会话可见（不暴露给无关会话），支持回报 `progress`、`contract-question`、`blocked`、`ready`（携带 `commit` 与自检摘要）。

---

## 5. 双端共编协议与完整接口设计

### 5.1 Agent 工具目录（统一前缀 `brick_*`）

| 分类 | 工具名 | 作用域 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **初始化与查询** | `brick_init` | Master | 初始化项目根交付物 `contracts/`、`mocks/`、`integration/`、`tests/`、`scripts/` 与元数据根 `.dsh-bricks/`（`blueprint.yaml`、`bricks.lock.json`、`.gitignore`、`.dsh-brick/`）；自动将 `bricks/<id>` 路径改写为推导的分层路径；未迁移的旧布局项目以 `LEGACY_LAYOUT` 拒绝 |
| | `brick_claim_master` | Master | 将当前会话绑定为本仓库的 Brick Master（写 `.dsh-bricks/.dsh-brick/runtime/bindings.json` 并激活守卫与态势注入） |
| | `brick_migrate_layout` | Master | 把旧布局项目（`.dsh-brick-project/` + 扁平 `bricks/<id>`）迁移到新布局；幂等、先备份、冲突零副作用拒绝、写 `layout.migrated` 事件 |
| | `brick_get_blueprint` | Master | 读取当前 `blueprint.yaml`（含 `layers`/`bricks`/`siblings`/`contracts`/`edges`）、`revision`、锁信息与各 Brick/Sibling 实时运行与 Mock 校验态 |
| | `brick_validate` | Master | 校验自下而上分层与外部边界约束（内部边 `layer(from).level > layer(to).level`、跨建筑边单向 `Brick → Sibling`）、契约哈希与 `mocks/` 完整性、本地目录/Git/Workspace 绑定状态与外部改动同步 |
| **蓝图与契约共编** | `brick_set_layers` | Master | 定义、重命名或调整自下而上的建筑层级（带 `base_revision`；全量校验已有砖块与依赖边仍满足严格向下依赖） |
| | `brick_upsert_brick` | Master | 新增或修改 Brick 元信息与所属 `layer`（带 `base_revision`；跨层迁移前校验关联边合法性，按 `edit_mode` 决定直写或转 Proposal） |
| | `brick_remove_brick` | Master | 删除 Brick（带 `base_revision`；默认 `proposal-on-breaking` 下强制转为 Proposal） |
| | `brick_upsert_sibling` | Master | 新增或修改隔壁建筑（Sibling）外部系统声明、通信协议、`endpoint_env` 与 `mocks/<id>/` 自包含 Mock 配置（带 `base_revision`；校验 ID 与 `bricks` 互斥唯一） |
| | `brick_remove_sibling` | Master | 删除隔壁建筑（Sibling）声明（带 `base_revision`；默认 `proposal-on-breaking` 下若存在关联契约或调用边则强制转为 Proposal） |
| | `brick_define_contract` | Master | 创建或更新 `contracts/<file>` 文档、Schema 与 `verify_cmd`（`provider` 可为内部 Brick 或隔壁建筑 Sibling） |
| | `brick_freeze_contract` | Master | 冻结契约计算 `spec_hash`；或对已冻结契约发起破坏性升级（默认转 Proposal，批准后自动传播 `drifted` 并使对应 Sibling Mock 验证态失效） |
| | `brick_set_edge` | Master | 添加、修改或移除依赖/调用边（绑定 `contract_id` + `version_range`；写入前强制校验内部边满足 `layer(from).level > layer(to).level`、外部调用边仅允许 `Brick → Sibling`；删边默认走 Proposal） |
| | `brick_propose_changes` | Master | 批量提交一份架构变更提案（原子增删改层级/砖块/隔壁建筑/边/契约），在蓝图视图以 Diff Overlay 呈现待用户审阅 |
| **工作区与 Supervisor 编排** | `brick_provision_workspace` | Master | 在项目根创建砖块目录（蓝图 `path`，缺省按层推导如 `L1-l1/L1-1-l1-database-service/`，旧 `bricks/<id>` 声明被改写为分层路径）、`git init`、写入 `brick.yaml`、更新元数据 `.gitignore`、调用 DSH `workspaceRegistry.create()` 注册独立子工作区 |
| | `brick_bind_supervisor` | Master | 在子工作区创建或绑定独立 DSH Supervisor 会话，挂载契约与 Sibling Mock 上下文及 `brick_report_brick` 工具 |
| | `brick_dispatch_directive` | Master | 生成 `.dsh-bricks/.dsh-brick/directives/dir-XXXX.md`（附契约快照、Sibling Mock 接入说明与验收清单），通过 `agent.followup()` 唤醒子 Supervisor |
| | `brick_inspect_brick` | Master | 只读检查某 Brick 的 Git 状态/最新提交、契约验证状态、指令回执历史、子会话状态及 `.dsh-graph` 进度 |
| **校验、集成与复用** | `brick_verify_contracts` | Master | 执行指定或全部 Brick 契约与 Sibling 契约/Mock 验证命令（支持 `mode: 'mock' | 'live'`，默认 `mock` 自包含模式；对 `local-server` 策略自动拉起与回收 Mock 服务），落盘 `.dsh-bricks/.dsh-brick/reports/` 并更新状态 |
| | `brick_integrate` | Master | 通过零脏树/零漂移/Sibling 自包含门禁后，按各 Brick 的 `delivery.mode` 确定性抽取挂载到 `integration/`、在 `sibling_mode: 'mock'`（或显式 `'live'`）下运行集成测试、更新 `bricks.lock.json` 并审计生产产物零 Mock 泄漏。参数：`release`（正式发布门禁）、`accept_head`（升级锁：成员交付新 commit 后把锁重基到当前 HEAD，见 §8.1.2）、`build`（`false` 时不跑 `recompilable` 砖的 `build_cmd`，`frozen` 永不跑） |
| | `brick_pack` | Master | 将单个 ready Brick 打包为标准 `.brick.tgz`（含 `brick.yaml`、`contracts/`、`payload/`、`BRICK_GUIDE.md`、`SHA256SUMS`） |
| | `brick_publish` | Master | 发起 Brick 发布请求（首期支持 `local-registry`，预留 `git-release`/`npm`；受 User-Only Gate 确认后正式推送） |
| | `brick_import_brick` | Master | 从已发布源导入外部 Brick，校验哈希与契约并在蓝图中创建 `kind: external-published` 只读节点 |
| **子 Supervisor 专属** | `brick_report_brick` | Sub-Supervisor | **仅注入到子 Brick Supervisor 会话**：结构化回传进度、契约疑义、阻塞原因或提交 `ready` 候选 commit |

> **Master 独占语义（g-024）**：只有 `bindings.json` 当前 `master_session_id` 的会话持有 Master 工具面，砖块 Supervisor 只持只读面 + `brick_report_brick`，其余会话（含被取代的旧 Master）在任何激活路径上都不被授予工具、不收到激活通知。`brick_claim_master` 只在「未绑定」或「当前 Master 自己重 claim」时成功；其他会话得到 `MASTER_ALREADY_CLAIMED`。换绑没有 UI/HTTP 路由，需显式清空（或改写）`.dsh-brick/runtime/bindings.json` 的 `master_session_id` 后再 claim；claim 事件会立即收回 live 旧 Master 的工具面（相对 root 懒创建的仓库同样订阅）。

### 5.2 HTTP + SSE 路由表（单一前缀 `/api/dsh-bricks`）

遵循 `dsh-graph` 已验证的单一前缀注册模式：Host 仅注册一次 `ctx.webServer.register({ kind: 'prefix', path: '/api/dsh-bricks', handler })`，内部按路径分发并校验当前 workspace 上下文。

| 方法与路径 | 调用方 | 职责 |
| :--- | :--- | :--- |
| `GET /api/dsh-bricks/state` | UI | 获取完整蓝图快照、`revision`、`layout.json`、运行时绑定、pending 审批/提问列表、待审 Proposals、子 `.dsh-graph` 投影 |
| `GET /api/dsh-bricks/events` | UI | SSE 长连接流，推送蓝图变更、Brick 状态迁移、Proposal 更新、Supervisor 活跃态、后台审批/提问到达与清除 |
| `PUT /api/dsh-bricks/blueprint/layers` | UI | 新增/重命名/重排自下而上层级带（校验全部边仍满足 `layer(from).level > layer(to).level` + `base_revision`） |
| `POST /api/dsh-bricks/blueprint/bricks` | UI | 画布新建/编辑 Brick 或跨层拖拽变更 `layer`（带 `base_revision` + 分层合法性校验） |
| `DELETE /api/dsh-bricks/blueprint/bricks/:id` | UI | 画布删除 Brick（带 `base_revision`） |
| `POST /api/dsh-bricks/blueprint/siblings` | UI | 画布在隔壁建筑侧翼新建/编辑 Sibling 及 Mock 配置（带 `base_revision`） |
| `DELETE /api/dsh-bricks/blueprint/siblings/:id` | UI | 画布删除隔壁建筑 Sibling（带 `base_revision`） |
| `POST /api/dsh-bricks/blueprint/edges` / `DELETE ...` | UI | 画布拖拽连线/删边（实时校验内部边 `layer(from).level > layer(to).level` 或外部边 `Brick → Sibling` + `base_revision`） |
| `POST /api/dsh-bricks/contracts` / `POST .../freeze` | UI | 在线编辑契约文件、冻结契约并预览受影响下游（及需同步的 Sibling Mock） |
| `PUT /api/dsh-bricks/layout` | UI | 持久化层内砖块水平顺序、隔壁建筑侧翼排序与折叠、连线样式与缩放至 `.dsh-bricks/.dsh-brick/layout.json`（不递增 `revision`） |
| `POST /api/dsh-bricks/bricks/:id/provision` | UI | 一键创建子工作区并初始化独立 Git Repo |
| `POST /api/dsh-bricks/bricks/:id/supervisor` | UI | 创建/绑定子 Supervisor 会话或直接发送指令单 |
| `POST /api/dsh-bricks/verify` / `POST .../integrate` | UI | 触发契约/Sibling Mock 校验（支持 `mock` / `live` 模式）或确定性集成流水线并流式查看报告 |
| **`POST /api/dsh-bricks/proposals/:id/approve`** | **User-Only** | **批准提案（支持携带用户在画布上的微调 Patch）落盘并 `followup` 通知 Master** |
| **`POST /api/dsh-bricks/proposals/:id/reject`** | **User-Only** | **驳回提案并附带评语通知 Master** |
| **`POST /api/dsh-bricks/bricks/:id/publish/approve`** | **User-Only** | **批准待确认的外部发布请求并执行发布** |
| **`POST /api/dsh-bricks/bricks/:id/write-guard`** | **User-Only** | **临时解锁或重新锁定 Master 对该 Brick 目录的写守卫** |
| **`PUT /api/dsh-bricks/config`** | **User-Only** | **修改 `.dsh-bricks/.dsh-brick/config.yaml`（如 `edit_mode`、`write_guard.enabled`）** |

### 5.3 双端共编冲突与 Proposal Diff Overlay 交互流

```mermaid
sequenceDiagram
    participant U as 用户 (蓝图视图)
    participant S as Host BricksService (CAS + Event Log)
    participant M as Brick Master Agent

    U->>S: 画布新建 Brick / 调整依赖边 (base_revision=14)
    S-->>U: 落盘 revision=15 + SSE 广播
    M->>S: brick_set_edge(..., base_revision=14)
    S-->>M: 拒绝 REVISION_CONFLICT (当前=15, 附 14→15 变更摘要)
    M->>S: brick_get_blueprint() 重新对齐用户改动
    M->>S: brick_propose_changes(重构方案, base_revision=15)
    S-->>U: SSE 推送 Proposal Overlay (高亮增/删/受影响 drifted 下游)
    U->>S: 画布上微调提案并点击「批准并通知 Master」
    S->>S: 写 events.jsonl + 原子更新 blueprint.yaml (revision=16)
    S->>M: agent.followup("用户已批准提案 prop-0003 并微调了...")
```

---

## 6. DSH `0.2.3-alpha.2` 实机接入契约（全部已核实）

以下所有 Host / Client Service、事件与 UI 槽位均已通过 `cordis_inspect` 与当前实机 `@deepseek-ai/dsh@0.2.3-alpha.2` 源码逐项核实：

### 6.1 嵌套 DSH Workspace（Host `workspaceRegistry`）

- `ctx.workspaceRegistry.create(path: string, title?: string): Promise<Workspace>`
  - DSH 内部仅以 `fs.realpath` 字符串精确相等判断重复，**原生支持父目录（项目根）与砖块目录（`L0-l0/L0-1-l0-…/`）同时注册为独立 Workspace**。
  - `provision` 时先 `mkdir` + `git init` + 写 `brick.yaml`，再调 `workspaceRegistry.create(brickAbsPath, brick.title)`，将返回的 `workspace.id` 写入 `.dsh-bricks/.dsh-brick/runtime/bindings.json`。
  - 通过 `workspace.attachSession(sessionId)` 将子 Supervisor 会话显式挂入该 Brick 工作区，使其原生显示在 DSH 左侧工作区列表中。

### 6.2 子 Supervisor 会话编排与指令唤醒（Host `agents`）

- **创建子会话**：
  ```ts
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: brickAbsPath, agentPreset },
    setup: (agentCtx, agent) => {
      // 注入所属 Brick 契约边界上下文 + 专属 brick_report_brick 工具 + 被动问题观察器
    },
  });
  await workspace.attachSession(sessionId);
  ```
- **必须自行组装 Agent preset（g-018）**：
  - 宿主的 preset 组装只发生在 `api-session-controller` 的 `composeAgent` 自己的 setup 回调里
    （`presets.mount(agentCtx, resolvedId)` 在该包内**仅此一处**）。插件走的是低层 `ctx.agents.create({ setup })`，
    而 `CreateAgentOptions.setup` 是**单个回调字段、无合并语义** —— 传了插件的 setup，宿主的 setup 就不会被调用。
  - 因此插件 setup 内**自己 mount**：`await agentCtx.get('agentPresets')?.mount(agentCtx, resolvedId)`，
    **再**注册 `brick_report_brick`、注入契约上下文。二者叠加，不互相替代。
  - `resolvedId` 解析链（**禁止硬编码 `'standard'`**，宿主 `resolve` 对未知名会抛 `agent-preset/not-found`）：
    1. `.dsh-bricks/.dsh-brick/config.yaml` 的 `supervisor.default_agent_preset`（本项目配置，**每次绑定实时读取**，改完下次绑定即生效）；
    2. 插件 `insert.config.supervisorPreset`（部署级覆盖）；
    3. `agentPresets.resolve(undefined)` —— 与宿主 `requested(undefined)` → `defaultId` 同语义。
    空串按「未配置」处理，与模型路由的非空校验一致。
  - **fail-loud（创建会话前拒绝，`AGENT_PRESET_UNAVAILABLE`）**：`agentPresets` 服务缺失（插件 ctx 或 agent ctx 任一处）、
    `resolve` 抛错（`agent-preset/not-found` / `agent-preset/no-default`）、`resolve` 返回 `broken` 诊断。
    每种拒绝都带可操作 `hint`；`dispatch` 的恢复路径在**写指令单之前**同样先解析，避免留下无人消费的指令单。
  - **未干掉的方案**：仅在 `meta.agentPreset` 里传 id。`meta` 只是耐久会话数据，它不会触发 mount —— 正是旧实现「看起来绑定了、
    实际没有标准工具」的原因；`supervisor.default_agent_preset` 原先因此是个零引用的死配置，现已接入上面的解析链成为真实生效项。
- **恢复与唤醒**：
  - 派发指令单时先查 `ctx.agents.get(supervisorSessionId)`；若未加载则调用 `ctx.agents.resume({ resumeSessionId, setup })` 恢复并重新挂载 `setup`；
  - 通过 `agent.followup(userMessage)` 投递指令单摘要与 `.dsh-bricks/.dsh-brick/directives/dir-XXXX.md` 路径，唤醒子 Supervisor 执行。
- **状态观测（禁止轮询 `agent/status`）**：
  - 监听 `ctx.on('session/event', (session, event) => ...)` 追踪 `turn/start`、`turn/end`、`assistant/message`、`tool/result` 等持久事件，更新子 Supervisor 活跃态与最近产出摘要，并经 SSE 推送给画布。

### 6.3 跨工作区/会话一步跳转（Client `uiWorkspace` — 已实机核实）

通过 `cordis_inspect(client, Service, listService, { service: 'uiWorkspace' })` 核实，Client 侧原生提供 `ctx.uiWorkspace`：

- **打开已绑定的子 Brick Supervisor 会话**：
  ```ts
  // 签名：openSession(target: SessionTarget): void
  // 其中 SessionTarget = SessionId | SubagentAddress
  ctx.uiWorkspace.openSession(brick.runtime.supervisor_session_id);
  ```
  一步完成工作区选中、会话加载与对话视图切换，用户可直接查看子 Supervisor 的完整对话与工具轨迹，或响应待审批卡片。
- **尚未绑定 Supervisor 但已创建子工作区时**：
  ```ts
  // 签名：openWorkspace(workspaceId: WorkspaceId, beforeOpen?, options?): Promise<void>
  await ctx.uiWorkspace.openWorkspace(brick.runtime.workspace_id);
  ```
  自动连接该子工作区并复用/打开其会话。
- **降级处理**：通过 `ctx.get('uiWorkspace')` 可选读取；若在精简 Client 环境下不可用，则退化为展示可复制的 `workspace_id` / `session_id` 提示，不抛错。

### 6.4 后台子工作区审批与提问的汇总提示（已实机核实）

通过核查 `dsh-user-approval`、`dsh-user-questions`、`dsh-api-remotes` 与 `dsh-api-session-controller` 实机源码，确认 DSH 审批与提问机制如下：

1. **DSH 原生事实**：
   - `dsh-user-approval` 每次调用 `approval.request(req)` 时，**必然**在请求者的持久会话日志中成对追加：
     - 请求发起时：`session.append('approval/asked', { id, toolName, callId?, reason? })`
     - 请求结算时：`session.append('approval/decided', { id, outcome })`（`outcome ∈ {'allowed-once', 'rejected', 'cancelled', 'unavailable'}`）
     - 且严格受 `turn/start` ~ `turn/end` 边界包裹。
   - 同时，`dsh-api-remotes` 将 `approval/request` 与 `user-questions/request` waterfall 转发给 Web 客户端；`dsh-api-session-controller` 的 `pendingInput` 即由等待中的这两类事件组成。
   - `dsh-user-questions` 仅触发 `user-questions/request` waterfall（不追加独立的 `asked/decided` 持久事件对）。
2. **`dsh-bricks` 的汇总聚合设计（零私有 API 依赖）**：
   - **审批追踪（耐久 + 实时）**：Host `BricksService` 在 `ctx.on('session/event', (session, event) => ...)` 中过滤所有已绑定子 Brick 的 `supervisor_session_id`：
     - 收到 `approval/asked` → 写入内存态 `pendingApprovals.set(id, { brickId, sessionId, id, toolName, callId, reason, askedAt })`，立即广播 SSE；
     - 收到 `approval/decided` → 删除对应 `id`，广播 SSE；
     - 收到 `turn/end` → 兜底清理该 session 上任何残留的未结算项，保证绝无僵尸角标。
   - **提问追踪（被动透传）**：在子 Supervisor 的 `setup(agentCtx)` 中注册纯被动观察器：
     ```ts
     agentCtx.on('user-questions/request', async (req, next) => {
       bricksService.markPendingQuestion(brickId, sessionId, req);
       try {
         return await next(); // 严格委托，绝不劫持回答权
       } finally {
         bricksService.clearPendingQuestion(brickId, sessionId);
       }
     });
     ```
   - **UI 汇总闭环**：
     - 蓝图画布顶部栏出现汇总提醒条（如「`auth-core` 等待审批：`bash` — 点击跳转处理」），对应 Brick 节点卡片亮起醒目的 **待审批 / 待回答** 徽章；
     - 点击卡片角标或横幅按钮即调用 `ctx.uiWorkspace.openSession(supervisorSessionId)`，**一步跳转到该子 Supervisor 对话页**，直接由 DSH 原生 `ApprovalPanel` / 提问卡片完成交互；用户批准后，返回主蓝图即可看到角标实时熄灭。
3. **无界面/断连边界的诚实说明**：
   - DSH `approval/request` 遵循 **fail-closed** 原则：若当前没有任何可用的交互式应答客户端连接，审批会结算为 `'unavailable'`。`dsh-bricks` **绝不静默篡改子会话的 `approval.policy` 或绕过沙箱**；审批策略始终归属用户与 DSH Profile 配置。

### 6.5 WebServer 与 Client UI 槽位挂载（已实机核实）

- **Host `webServer`**：对 `webServer` 采用可选/惰性接入（缺失时不阻断 headless / CLI profile 启动）；存在时仅注册唯一前缀 `/api/dsh-bricks`。
- **Client UI 挂载（对齐 `dsh-graph` 已验证范式）**：
  - 主视图（蓝图视图）：`ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: 'dsh-bricks-blueprint', order: 82, label: () => t('blueprint.title') /* 中文「蓝图视图」/ 英文「Blueprint」 */ }, BlueprintView))`
  - 右侧分屏页签（按需延迟注入，无 `sidebarRightTabs` 时静默降级不阻塞）：
    ```ts
    ctx.inject(['sidebarRightTabs'], (scope) => {
      // 注册 sidebarRightTabs + sidebar.right.pane.tab + sidebar.right.pane.tab.title
      // 复用同一份 BlueprintView（蓝图视图）组件与数据源，支持「左侧聊需求、右侧看蓝图与 Diff」
    });
    ```
  - 会话顶栏徽章：`ctx.slots.inject('conversation.session.header.actions', ...)` 展示当前角色（`Master` / `Brick`）及 `drifted` / 待审 Proposal / 后台待审批聚合计数。
  - 左侧工作区列表轻量标记：`sidebar.session.row.leading` / `sidebar.session.row.trailing`（为 Master 与子 Brick 会话叠加轻量角色标记与待审批圆点）。
  - 插件全局设置页：`settings.plugins.tab`（配置默认 `edit_mode`、`local-registry` 目录与默认子 Supervisor Preset）。
- **Client 视觉与打包红线**：原生 React 渲染，严禁 iframe；全部颜色/间距/边框使用 `--dsw-alias-*` 主题 token（原生跟随亮/暗色与主题切换）；运行时严禁 `import '@deepseek-ai/dsh-client-ui-primitives'`；i18n 标签全部使用 thunk 函数以响应 `locale/change`。

---

## 7. 蓝图视图（Blueprint View）可视化 UI 设计

### 7.1 三大子视图

1. **Layered Blueprint Canvas（自下而上分层蓝图画布 — 默认视图）**
   - **顶部状态与告警条**：显示建筑（Structure）名称、当前 `revision`、`edit_mode` 徽章、**一键极简重排（层内交叉最小化排布）**、**导出架构图（SVG / Mermaid）**、**待审 Proposal 审阅横幅**、以及**后台子 Brick 待审批/待回答聚合跳转条**。
   - **自下而上的建筑层级带（Bottom-Up Layer Bands）**：
     - 画布按 `blueprint.yaml` 的 `layers` **自下而上水平堆叠**（`L0 基础层` 在最底部作为地基，逐层向上垒砌至顶层应用/入口层），视觉上如同清晰克制的建筑立面架构图；
     - 左侧固定层级标尺（`L0 / L1 / L2 ...`、层标题、砖块计数与单层折叠开关），层级间以极细分隔线与极淡主题底色区分（全用 `--dsw-alias-*` token），不产生视觉噪音；
     - 同一层内的砖块卡片等高对齐、水平整齐排布；支持**层内拖拽调序**（仅写 `layout.json`，不触发 `revision` 变更）与**跨层拖拽**（实时高亮目标层合法性，合法时更新 `brick.layer` 并写 `blueprint.yaml`）；一键极简重排采用 **barycenter 交叉最小化算法**自动排布每层水平顺序，让架构图天然整洁美观。
   - **Brick Card（砖块卡片）**：
     - 标题、ID、类型徽章（本地砖块 / 外部已发布砖块）、SemVer；
     - 状态色带（`proposed` / `scaffolded` / `active` / `verifying` / `ready` / `integrated` / `published` / `drifted` / `blocked`）；
     - 实时运行灯（Supervisor 运行中 / 空闲 / **待审批角标**）；
     - 只读 `.dsh-graph` 进度摘要（若存在，如 `3/5 goals · 1 blocked`）。
   - **Downward Contract Edge & Cross-Boundary Sibling Edge（单向内部边与跨建筑外调边）**：
     - **内部依赖边**：因强制 `layer(from).level > layer(to).level`，所有内部边严格自上层砖块底部的消费端口指向下层砖块顶部的提供端口，**零逆向回边、零同层横穿线**；
     - **跨建筑能力调用边（Brick → Sibling）**：画布右侧以一条克制的纵向虚线建筑边界（「本建筑边界 | 隔壁建筑 / 外部系统」）划出可折叠的 **Siblings Wing（隔壁建筑侧翼区）**；任意层级的 Brick 从右侧外调端口拉出低调的虚线/强调色连线跨越边界连至目标 Sibling 卡片的左侧能力端口，使「建筑内部自下而上依赖」与「对外系统/隔壁建筑调用」在视觉上天然正交、毫不缠绕；
     - **默认不画连线**（g-021）：无悬停/选中时画布只有砖块卡片与分层，连线整体隐藏——「不显示就不凌乱」；
     - **悬停即显示一跳邻居**：悬停（或选中、或拖拽起点）某块砖时，只显示**离开它**与**到达它**的边，其余边不画；悬停移开即恢复全隐藏。注意是**直接邻居**，不是「向下依赖链 + 向上受影响链」的传递闭包——闭包正是「合规但绕得乱」的来源；
     - **直线**：每条边就是「源端口 → 目标端口」的单段直线 `M … L …`，无折点、无 lane 分道、不避让卡片。外部边界边仍用**虚线**区分，箭头方向即数据流向；
     - **不必悬停也能看出连通性**：卡片右下角标注入度/出度 `↗出 ↙入`（无边的砖不显示标记）；悬停某砖时其一跳邻居卡片加描边与光晕以标示方向；工具栏提供**默认关闭**的「显示全部连线」开关，供整体扫视拓扑；
     - 标注精简 `contract_id@version_range` 与验证图标（绿勾 / 灰未验 / 红失败 / 黄漂移），置于直线中点；
     - **已知取舍（负责人知情选择）**：直线不避让，hover 场景下 9 块砖有 5 块会出现连线穿过卡片（cobalt-next 实测：`cobalt-app` 5 条穿 3、`cobalt-core` 7 条穿 2、`cobalt-http` / `cobalt-contract` / `cobalt-config` 各穿 1）。这是「简单优于完美布线」的取舍，不是漏修的缺陷；`client/edge-router.ts` 的避让/分道实现仍保留并有单测与变异守卫，将来需要密集场景时可重新接入；
     - **聚焦高亮模式**：悬停某条边时，该边与其 label 同步高亮（加粗、变主色），画面内其余可见边淡出；
     - **防违规拖线实时引导**：从砖块底部消费端口拖线时，仅**严格更低层级**的砖块顶端口亮起可连接提示；拖向同层或更高层砖块时柔和灰显并实时提示「仅允许向下依赖更低层级砖块，避免循环依赖」；从右侧外调端口拖线时，右侧 Siblings Wing 内所有隔壁建筑端口亮起可连接提示（且禁止从 Sibling 反向拖回本建筑）。
   - **Sibling Card（隔壁建筑卡片 — 右侧 Siblings Wing）**：
     - 独立视觉样式（微虚线外框 + 外部边界徽章：`External System` / `Sibling Structure`），明确区分于本建筑内部砖块；
     - 展示标题、ID、通信协议徽章（`HTTP` / `RPC` / `Event` / `CLI` / `SDK`）、运行期 `endpoint_env`；
     - 实时 **Mock 健康灯**（`Mock Ready` 绿 / `Mock Drifted` 黄 / `Mock Failed` 红 / `No Mock` 灰），支持一键执行 Mock 契约校验。
   - **Proposal Diff Overlay（提案审阅层）**：
     - Master 提交 Proposal 后，画布叠加差异层：绿框高亮新增层级/砖块/隔壁建筑/边、红虚线标注待删元素、虚影箭头标示跨层迁移、琥珀光晕标示受契约变更波及的所有上层 `drifted` 砖块与需同步更新的 Sibling Mock；
     - 用户可在提案草稿上直接微调，点击 **Approve & Apply（通知 Master）** 或 **Reject with Comment**。
   - **右侧 Inspector 抽屉（选中层级、砖块、隔壁建筑或边展开）**：
     - **选中 Brick**：编辑描述/所属层级/交付模式、`Provision 子工作区`、`启动/打开 Supervisor 会话`（调 `uiWorkspace.openSession`）、下发指令单、查看指令与回执时间线、单砖块契约验证、打包/发布操作、以及用户专属的「临时解锁 Master 写守卫」开关；
     - **选中 Sibling（隔壁建筑）**：编辑外部系统元信息/协议/`endpoint_env`/上游 `source` 引用、配置与查看 `mocks/<sibling-id>/`（`strategy` / `start_cmd` / `healthcheck` / `verify_cmd`）、一键运行 **Verify Mock** 或切换 **Live 探活**、查看本建筑内所有调用该隔壁建筑的 Brick 列表；
     - **选中 Edge / Contract**：在线编辑 `contracts/<file>` Markdown/Schema 与 `verify_cmd`，点击 **Freeze Contract** 时弹窗列出所有将被置为 `drifted` 的消费砖块（及受影响的 Sibling Mock）供确认；
     - **层级管理面板**：新增、重命名、重排或删除空层级（自动前置校验所有依赖边仍满足严格向下约束）。

2. **Contract Matrix（契约依赖矩阵）**
   - 当系统规模超过 8–10 个 Brick 时提供高密度表格视角：按契约列出提供方（区分「本建筑 Brick」与「隔壁建筑 Sibling」）、所有消费方、版本范围、`spec_hash` 一致性、Mock/Live 验证退出码与耗时，支持一键批量跑契约校验与筛选 `drifted` / 失败项。

3. **Integration & Releases（集成、版本与复用台）**
   - **锁快照对比**：并排展示 `bricks.lock.json` 已锁定 commit/version vs 各本地 Brick 当前 `HEAD` 与 Git 洁净度，以及各隔壁建筑（Sibling）的 `mock_sha256` / 契约校验状态（一眼识别哪些 Brick 有新提交待集成、哪些存在未提交脏文件、哪些 Sibling Mock 发生漂移）；
   - **一键集成流水线**：触发「全部契约与 Sibling Mock 校验 → 确定性抽取挂载 → 在 `sibling_mode=mock`（或显式 `live`）下运行 `integration.verify_cmd` → 审计零 Mock 泄漏 → 更新 `bricks.lock.json`」并实时展示步骤结果与归档报告；
   - **建筑（Structure）版本台账**：查看 `.dsh-bricks/.dsh-brick/versions/` 历史发布版本与对应 Brick 组合快照；
   - **砖块打包与复用**：展示各 Brick 已打包的 `.brick.tgz` / 发布坐标，并提供「从 Registry 导入外部已发布砖块」向导。

---

## 8. 确定性集成组装与 Brick 打包复用

### 8.1 四种可插拔集成抽取模式（语言栈无关）

`brick_integrate` 不绑定特定编程语言，按 `blueprint.yaml` 中每个 Brick 的 `delivery.mode` 执行确定性抽取：

| 模式 | 首期支持 | 适用场景 | 抽取行为与锁文件记录 |
| :--- | :--- | :--- | :--- |
| **`dist-extract`**（默认） | **Phase 4 首期实装** | 编译型 / 前端 / 多语言构建产物 | 清空目标 `mount_to` 并按 `extract_from` 复制文件，计算目录内容确定性 `artifact_sha256` 写入 `bricks.lock.json`；是否先跑 `build_cmd` 由 `delivery.build` 决定（见下） |
| **`git-archive`** | **Phase 4 首期实装** | 纯源码复用（脚本、配置、无编译语言） | 从子仓库洁净 `HEAD` 执行 `git archive` 展开至 `mount_to`（彻底剥离 `.git`），记录 `commit` 与 `artifact_sha256` |
| **`pack-tarball`** | 预留扩展点（后续迭代） | Node `.tgz` / Python `.whl` 等标准包生态 | 调用包管理器产出 tarball 放入 `integration/vendor/` 或指定目录，锁文件记录包哈希 |
| **`workspace-link`** | 预留扩展点（后续迭代） | 本地高频联调加速 | 建立本地符号链接/workspace 挂载；**正式 Release 门禁默认拒绝 `workspace-link`**，要求先切回确定性快照模式 |

> **脱离插件独立构建保障**：`brick_init` 同时在 Master Repo 顶层 `scripts/` 生成轻量可独立运行的校验与集成脚本（读取 `blueprint.yaml` 与 `bricks.lock.json`），CI 与脱离 DSH 的开发者可直接执行。

#### 8.1.1 两种交付语义：冻结产物 vs 允许重编译（g-035）

一块 Brick 必须能在**另一座建筑**里被消费：换一个目录、换一条绝对路径、换一个临时解包位置，旁边没有原来那些
兄弟检出（sibling checkout），仍能按约定装配或重建。`delivery.build` 把这件事表达成二选一：

| `delivery.build` | 谁构建 | 组装方（`brick_integrate`）做什么 | Brick 必须交付 |
| :--- | :--- | :--- | :--- |
| **`frozen`**（冻结产物） | Brick 自己（提交产物） | 只**接受、解包、检查、挂载**；**不执行**该砖的 `build_cmd`，不能在组装时把未授权代码补写或构建当普通复制 | 入口、依赖清单、运行资源与可验证来源（按 `extract_from` 提交的 `dist/` 等） |
| **`recompilable`**（允许重编译） | 组装方在**封闭构建树**（clean `git archive` 到临时目录）里重跑 `build_cmd` | 先做构建表面扫描，再在隔离临时树里重建；只允许读取本砖已提交源码 + 锁文件 / 声明版本的标准包 / 明确提供的上游产物 | 自包含的构建输入与脚本（无 `../`、无绝对路径、无向上扫描、无原 sibling 目录、无插件临时目录） |

- **缺省推断（向后兼容）**：`delivery.build` 省略时按既有字段推断 —— `dist-extract` + 非空 `build_cmd` ⇒
  `recompilable`；其余 ⇒ `frozen`。既有蓝图不改也能跑，且含义与历史行为一致。
- **字段冲突**：`build: frozen` 却声明 `build_cmd`，或 `build: recompilable` 却没有 `build_cmd`，蓝图校验报
  `DELIVERY_POLICY_CONFLICT`。
- **跨建筑依赖诊断**：`recompilable` 的 `build_cmd` 或构建表面（`package.json` scripts、构建脚本）出现
  `../`、绝对路径、向上扫描（`find ..`、`../*`）、临时目录时，蓝图校验报 `CROSS_BUILD_DEPENDENCY`（命令级，
  纯函数无 I/O）；`brick_integrate` 在抽取前扫描已提交构建表面，命中即 `CROSS_BUILD_DEPENDENCY` 拒绝，
  诊断写明 brick / 字段或文件 / 命中 token / 违反规则 / 怎么改。`brick_validate` 把同类引用作为 warning 报告。
- **禁止的"修复"**：不要指导 Brick 改脚本去扩大搜索范围、移动临时目录，更不要建议取消门禁来伪装集成通过。
- **迁移验收**：`brick_integrate` 在独立暂存目录（无原 sibling 的布局）下消费/重建产物；只在本仓跑通、
  在祖先目录找到邻居、加等待/搜索后才变绿，都不是充分的迁移证据。
- **状态层次**：Brick `ready` ≠ 产物可集成 ≠ 集成成功 ≠ 整体验收通过；`bricks.lock.json` 记录
  `delivery_build` 与 `build_ran`，能看出该砖这次是挂载产物还是被重建。
- **职责边界**：Master 只选版本、处理兼容与集成验收；需要手工布置兄弟目录/找路径/修临时文件才对得上构建时，
  应暴露为交付约束或契约缺口，不由集成器或 Brick 临时脚本兜底。

#### 8.1.2 升级锁（重基 `bricks.lock.json`）与 `build` 开关（g-036）

**背景**：成员 Brick（L2 等）交付新 commit 后，`bricks.lock.json` 里登记的还是旧 commit，
`brick_integrate` 的 `SUBREPO_HEAD_MISMATCH` 门禁会把锁的 declared commit 与子仓库 HEAD 比较，不一致即拒绝。
重新生成锁本身是**正式版本推进流程**，必须经正式工具完成，**禁止手改 `bricks.lock.json`**——锁是门禁输入，
手改等于绕过门禁。

**升级锁流程**（正式路径）：
1. 成员交付新 commit（子仓库工作树干净）。
2. Master 调用 `brick_integrate`，带 `accept_head: true`（CLI/工具参数名 `accept_head`，core API 为 `IntegrateOptions.acceptHead`）。
3. 门禁语义：`SUBREPO_HEAD_MISMATCH` 不再拒绝，改为「按当前 HEAD 重基锁」；**其余门禁全部照跑**
   （零脏树、契约冻结 / `spec_hash`、`verify`、`CROSS_BUILD_DEPENDENCY`、Mock 泄漏、`integration.verify_cmd` 等），
   任一失败即零副作用拒绝，锁文件保持原字节不变（不会写入新 commit）。
4. 成功时：新 `bricks.lock.json` 记录新 HEAD；`IntegrateResult.lockRebased` 列出重基条目
   `[{ brickId, from, to }]`（`from` = 锁里原来的 commit，`to` = 新 HEAD）；摘要注明 `N lock commit(s) rebased`；
   `integration.executed` 事件记录 `accept_head`、`build` 与 `lock_rebased`。
5. 不传 `accept_head`（默认 `false`）时行为不变：`SUBREPO_HEAD_MISMATCH` 仍零副作用拒绝；
   诊断信息提示用 `accept_head: true` 升级锁。

**`build` 开关**：`brick_integrate` 的 `build`（core `IntegrateOptions.build`，默认 `true`）透传到工具层。
`build: false` 时 `recompilable` 砖不跑 `build_cmd`，直接挂载其已提交产物；`frozen` 砖**永远**不跑 `build_cmd`
（与 `build` 取值无关）。锁文件 `build_ran` 如实记录是否真的跑过构建。

**「按旧锁集成」评估**：用旧 commit 快照（而非当前 HEAD）复现 / 对比集成的需求，当前判断**不值得**做成正式参数：
升级锁路径 + 锁记录的 `commit` 已足以追溯与复现（可按锁 commit 检出子仓库再集成），而新增 `from_lock` 类参数会
引入「同一工作区两套源码视图切换」的复杂度与门禁歧义（门禁比较的是子仓库 HEAD，按旧快照集成必须临时改写子仓库或
旁路门禁，反而制造绕过门禁的口子）。如后续确有复现需求，优先由测试夹具按锁 commit 检出后走默认集成路径。

### 8.2 标准化 `.brick.tgz` 制品包与跨项目复用

- **`.brick.tgz` 包内容（由 `brick_pack` 生成）**：
  ```text
  auth-core-0.3.1.brick.tgz
  ├── brick.yaml                # 砖块元数据、SemVer、导出契约声明
  ├── contracts/                # 该砖块提供且已冻结的契约 Spec 与验证定义
  ├── payload/                  # 确定性构建产物或洁净 git-archive 源码
  ├── BRICK_GUIDE.md            # 面向消费侧 Agent 的精简接入指南（降低跨项目接入 token 消耗）
  └── SHA256SUMS                # 全量文件完整性校验清单
  ```
- **发布适配器（`brick_publish`，受 User-Only Gate 确认）**：
  - **`local-registry`（首期实装，零外部依赖）**：发布至 `~/.dsh-bricks/registry/<brick-id>/<version>/`（含 `.brick.tgz`、解包后的 `brick.yaml` 与索引 `index.json`），本机其他任意项目立即可见并导入；
  - **`git-release`（预留扩展点）**：为独立子 Brick 仓库打 SemVer Git Tag 并推送/附加 Release 资产；
  - **`npm`（预留扩展点）**：当子 Brick 为标准 npm 包时对接 `npm publish`。
- **跨项目接入（`brick_import_brick`）**：
  - 从 `local-registry`（及后续远端源）选定 `<brick-id>@<version>` → 校验 `SHA256SUMS` → 将其冻结契约导入新项目的 `contracts/` → 在 `blueprint.yaml` 中生成 `kind: external-published` 只读节点；
  - 新项目中的其他本地 Brick 即可直接向该节点连线，将其契约纳入自身开发上下文与集成抽取流程。

### 8.3 隔壁建筑（Sibling）自包含 Mock、离线测试与安全发布

**Brick（外部已发布砖块）vs Sibling（隔壁建筑）的本质区别**：
- `kind: external-published` 的 **Brick** 是**会打包/抽取进本建筑内部**的复用依赖（如日志库、SDK 组件），归属本建筑的某一层级（如 `L0`）；
- **Sibling（隔壁建筑）** 是**运行在本建筑边界之外的独立系统或其他建筑**（如第三方支付网关、公司内部用户中心、隔壁团队独立部署的另一个 Structure），**绝不参与本建筑代码抽取**，而是通过显式外部契约调用。

为实现 Structure **零外部环境依赖的自包含测试与安全发布**，引擎对 Sibling 实施三项机制：

1. **一等 `mocks/<sibling-id>/` 自包含模拟层（三种策略）**：
   - `local-server`：本地轻量 HTTP/RPC Mock 服务；执行 `brick_verify_contracts` 或 `brick_integrate`（默认 `sibling_mode: 'mock'`）时，引擎按 `mock.start_cmd` 自动拉起、轮询 `mock.healthcheck`、将本地地址注入对应 `endpoint_env` 环境变量供测试调用，测试结束后自动安全回收进程；
   - `fixture`：静态确定性契约夹具/录制回放（适合事件流、Webhook、文件/CLI 协议）；
   - `adapter-stub`：内存级桩适配器（适合 SDK / 进程内接口模拟）。
2. **Mock-to-Contract 双向一致性校验**：
   - 每个 Sibling 的本地 Mock 必须通过其 `mock.verify_cmd`（验证 Mock 的请求/响应严格符合已冻结的 `contracts/<sibling>__<name>` 契约），其目录确定性哈希 `mock_sha256` 写入 `bricks.lock.json`；
   - 一旦 Sibling 契约升级或 `spec_hash` 变更，对应 Mock 验证态自动失效，防止「测试靠过期 Mock 假绿、上线对接真系统崩盘」。
3. **测试走 Mock、发布走 `endpoint_env` 的严格隔离**：
   - 子 Brick 与 `integration/` 胶水层只能通过约定的 `endpoint_env`（或注入适配器）寻址 Sibling，禁止将本地 Mock 代码或硬编码 Mock URL 打包进最终生产产物；
   - `brick_integrate` 与顶层独立 `scripts/` 默认在 `sibling_mode: 'mock'` 下完成全量离线验收并生成可发布版本；同时保留显式 `sibling_mode: 'live'` 联调探活入口，便于在预发环境对真实隔壁建筑做端到端契约回归。

---

## 9. 仓库代码架构与分阶段实施路线

### 9.1 `dsh-bricks` 插件仓库目录结构

参照 `dsh-graph` 的单包双半工程结构组织 `/home/miuzel/workspace/personal/dsh-bricks`：

```text
dsh-bricks/
├── DESIGN.md                   # 本架构与详细设计文档
├── package.json                # 单包双半导出（"." Host / "./client" Client / "./cordis.patch.yml"）
├── cordis.patch.yml            # DSH 插件 bundle 注册声明
├── tsconfig.json
├── core/                       # 纯 TypeScript 领域引擎（零 DSH 运行时依赖，可 100% 单测覆盖）
│   ├── model.ts                # Blueprint / Layer / Brick / Sibling / Contract / Edge / Lock / Proposal / Directive 类型与校验
│   ├── machine.ts              # Brick & Contract 闭集状态机与合法转移表
│   ├── dag.ts                  # 自下而上分层与外部边界校验 (内部边 level(from) > level(to)、跨建筑单向 Brick → Sibling)、逐层拓扑序与 drifted 传播
│   ├── events.ts               # .dsh-bricks/.dsh-brick/events.jsonl 追加、读取与状态重建
│   ├── storage.ts              # 项目根交付物 + .dsh-bricks/ 元数据原子读写、CAS revision 锁、文件锁
│   ├── sync.ts                 # 外部 Git 修改检测、spec_hash / mock_sha256 校验与 drifted 传播
│   ├── guard.ts                # 路径规范化与 Master 越界写守卫判定逻辑（放行 mocks/ 等顶层交付物）
│   ├── integrate.ts            # dist-extract / git-archive 抽取器、Sibling Mock 生命周期管理与 bricks.lock.json 生成器
│   ├── pack.ts                 # .brick.tgz 打包、SHA256SUMS 与 local-registry 适配器
│   └── tests/                  # 覆盖全部不变量与负控回归的纯单测套件
├── host/                       # DSH Cordis Host 插件
│   ├── index.ts                # 插件入口（name / inject / apply）与可选 webServer 挂载
│   ├── service.ts              # BricksService（One Operation, Two Callers 唯一业务编排层）
│   ├── tools.ts                # 全部 brick_* 工具注册 + Master 越界写 tools.guard + 子会话 brick_report_brick
│   ├── prompt.ts               # Master 态势 context/section 注入 + 子 Supervisor 契约上下文注入 + Skill 注册
│   ├── orchestrator.ts         # workspaceRegistry / agents.create / resume / followup / approval&question 聚合
│   ├── graph-bridge.ts         # 可选只读读取子目录 .dsh-graph/ 进度投影
│   └── http.ts                 # 单一前缀 /api/dsh-bricks REST + SSE 路由与 User-Only Gate 分发
├── client/                     # DSH Web UI 插件（React + --dsw-alias-* tokens，无 iframe）
│   ├── index.ts                # Client 插件入口（slots.inject + deferred sidebarRightTabs + uiWorkspace）
│   ├── api.ts                  # /api/dsh-bricks REST + SSE 客户端与乐观更新
│   ├── i18n.ts                 # zh / en 双语字典与 locale/change 订阅
│   ├── components/
│   │   ├── BlueprintView.tsx   # 蓝图视图主容器（Layered Canvas / Matrix / Integration 切换 + 顶部审批与提案横幅）
│   │   ├── LayeredCanvas.tsx   # 自下而上分层泳道、等高砖块卡片、barycenter 极简排布、单向正交/贝塞尔边、防违规拖线、SVG/Mermaid 导出与 Diff Overlay
│   │   ├── InspectorDrawer.tsx # 节点/契约/指令/守卫解锁抽屉
│   │   ├── ContractMatrix.tsx  # 契约依赖矩阵视图
│   │   ├── IntegrationPanel.tsx# 锁快照对比、集成流水线、版本台账与打包导入台
│   │   └── HeaderBadge.tsx     # 会话顶栏与左侧栏轻量状态标记
│   └── tests/                  # 真实组件渲染与交互回归测试
└── prompts/                    # 内置 Prompt 模板与 Skill 文档
    ├── master-skill.md         # dsh-bricks-master 作业手册
    └── supervisor-context.md   # 子工作区 Supervisor 契约边界提示模板
```

### 9.2 分阶段实施路线与验证门槛

#### Phase 1 — Core 领域引擎与不变量（纯单测全覆盖）
- **交付**：`core/` 全模块（`model`、`machine`、`dag`、`events`、`storage`、`sync`、`guard`），涵盖两层目录初始化（含 `mocks/`）、自下而上分层与外部边界校验（内部边 `layer(from).level > layer(to).level`、跨建筑单向 `Brick → Sibling`、ID 全局互斥）、CAS 乐观锁、`edit_mode` 分流（直写 vs Proposal）、契约冻结与上层 `drifted` / Sibling Mock 失效传播、外部 Git 修改同步、越界写路径守卫。
- **验证门槛**：纯单测覆盖全部合法/非法状态迁移、同层互依/底层反依/跨层改层/Sibling 反向连边违例拦截、并发 `REVISION_CONFLICT`、外部改动触发 `drifted`、符号链接/相对路径绕过越界写守卫的负控测试。

#### Phase 2 — Host 插件、约束守卫与嵌套工作区编排
- **交付**：`host/` 全模块、`prompts/` Skill 模板、`cordis.patch.yml`；注册全部 `brick_*` 工具（含 `brick_upsert_sibling` / `brick_remove_sibling`）、`ctx.tools.guard()` 写守卫（放行 `mocks/` 顶层交付物、拦截 `brick.path/**`）、`systemPrompt` 态势注入（含 Sibling 与 Mock 状态）、`workspaceRegistry` + `agents` 嵌套子工作区编排、`approval/asked|decided` 与 `user-questions/request` 后台聚合、子 `.dsh-graph` 只读投影、以及单一前缀 `/api/dsh-bricks` REST + SSE。
- **验证门槛**：Mock Host + 隔离真实 DSH 实例测试，验证：① Master 写顶层交付物与 `mocks/` 放行、写砖块源码目录（`brick.path/**`）拦截；② `provision` 创建真实独立子工作区且不破坏父目录；③ `dispatch_directive` 唤醒子 Supervisor（附带上游与 Sibling Mock 契约上下文）并接收 `brick_report_brick` 回执；④ 子会话触发审批时 SSE 实时上报待审批项并在决定后清除；⑤ User-Only Gate 未注册为 Agent 工具；⑥ headless 无 `webServer` 时不阻断启动。

#### Phase 3 — 蓝图视图（Blueprint View）可视化与双端共编 UI
- **交付**：`client/` 全模块，挂载 `conversation.view`（蓝图视图）、`sidebar.right.pane.tab`（deferred）、`conversation.session.header.actions`、`sidebar.session.row.*`、`settings.plugins.tab`；实现自下而上 `LayeredCanvas`（层级带、右侧可折叠 Siblings Wing 隔壁建筑侧翼、barycenter 层内极简排布、单向内部边 + 跨建筑虚线外调边、悬停聚焦高亮、防违规拖线引导、SVG/Mermaid 架构图导出）、Proposal Diff Overlay、Inspector 抽屉（含 Sibling Mock 管理与一键校验）、Contract Matrix，以及点击节点/审批角标经 `ctx.uiWorkspace.openSession()` 一步跳转子 Supervisor。
- **验证门槛**：组件级交互测试（含亮/暗色 token 核查、i18n 切换、Proposal 审阅与微调、CAS 冲突提示、层内与侧翼拖拽排序仅写 `layout.json` 不改 `blueprint.yaml`、跨层与 Sibling 反向拖线违例拦截）+ 真实 DSH Web GUI 联调验证。

#### Phase 4 — 确定性集成、自包含 Mock 验收、打包发布与跨项目复用
- **交付**：`core/integrate.ts`（`dist-extract` + `git-archive` + Sibling `local-server`/`fixture`/`adapter-stub` Mock 生命周期编排 + `bricks.lock.json` 含 `siblings` 快照 + 零脏树/零漂移/零 Mock 泄漏门禁 + 顶层可独立运行 `scripts/` 模板）、`core/pack.ts`（`.brick.tgz` + `SHA256SUMS` + `local-registry` + `brick_import_brick`）、`IntegrationPanel.tsx` 与 `.dsh-bricks/.dsh-brick/versions/` 建筑版本台账；预留 `pack-tarball` / `workspace-link` / `git-release` / `npm` 扩展接口。
- **验证门槛**：端到端真实多仓库演练——从零创建含 2 个本地砖块（Brick）与 1 个隔壁建筑（Sibling + `mocks/`）的建筑（Structure）→ 冻结内部与 Sibling 契约并校验 Mock → 双子工作区分别提交代码 → 在零外部系统依赖下基于 `mocks/` 完成自包含集成测试与发布，并**完全脱离插件单独跑通顶层 `scripts/` 与集成测试** → 将其中一个砖块发布至 `local-registry` → 在第二个全新建筑项目中 `brick_import_brick` 成功接入并集成。
