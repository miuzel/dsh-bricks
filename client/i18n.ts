/**
 * `client/i18n.ts` — zh/en dictionaries plus the locale binding.
 *
 * Design constraints (DESIGN §6.5: "i18n 标签全部使用 thunk 函数以响应 `locale/change`"):
 *
 * - **Thunks, not snapshots.** Slot labels are functions so the host can re-evaluate them after a
 *   language switch; nothing in this module caches a translated string across a locale change.
 * - **The locale service is optional.** Per the verified dsh-graph pattern (`g-425`), `locale` must
 *   never be a hard `inject`: a lean profile without it would block the whole client apply. We read
 *   it through `ctx.get('locale')` inside a try/catch and fall back to a local dictionary.
 * - **zh and en are structurally identical.** {@link dictionaryShape} lets the test suite assert
 *   symmetry, which is the only cheap defence against a half-translated release.
 *
 * This file is React-free on purpose: the translator is usable from plain modules (api error text,
 * slot labels) and testable without a renderer.
 *
 * @module client/i18n
 */

export type Locale = 'zh' | 'en';

/**
 * The immutable locale state the real service publishes.
 *
 * Copied shape-for-shape from `@deepseek-ai/dsh-client-locale`'s `LocaleSnapshot` (`src/client/index.ts`
 * 0.2.3-alpha.3). **The active language lives in `active`** — there is no `current` / `locale` property
 * anywhere on `LocaleRuntime`, which is exactly the bug the B1 review caught: reading the wrong fields
 * made every English session render Chinese.
 */
export interface LocaleSnapshotLike {
  readonly active: string;
  readonly locales?: readonly { readonly id: string; readonly label: string }[];
  /** Monotonic change counter (locale switch *or* dictionary registration). */
  readonly revision?: number;
}

/**
 * Minimal shape of DSH's locale service (`ctx.get('locale')`), transcribed from the real
 * `LocaleRuntime`:
 *
 * - `getLocale()` → `LocaleSnapshot` (the documented read entry);
 * - `getSnapshot()` / `subscribe()` → the LocaleFace pair (`uSES`-compatible; registrations also bump
 *   `revision`, so already-mounted outlets pick up late dictionaries);
 * - `bind(ns)` → a translate function that reads `snapshot.active` **at call time**;
 * - `register(ns, { zh, en })` → all locales in one call (duplicate namespace+locale throws).
 *
 * `preference` / `locale` / `active` are kept as read-only fallbacks for older or stubbed services;
 * they are *not* part of the shipped shape, and {@link languageOf} treats them as last resorts.
 */
export interface LocaleServiceLike {
  getLocale?(): LocaleSnapshotLike;
  getSnapshot?(): LocaleSnapshotLike;
  /** @deprecated Compatibility fallbacks for pre-snapshot services; not present on `LocaleRuntime`. */
  readonly preference?: string;
  /** @deprecated See {@link LocaleServiceLike.preference}. */
  readonly locale?: string;
  /** @deprecated See {@link LocaleServiceLike.preference}. */
  readonly active?: string;
  bind(namespace: string): {
    (key: string, params?: Readonly<Record<string, string | number>>): string;
    readonly language?: string;
  };
  register?(namespace: string, dictionaries: Readonly<Record<string, Readonly<Record<string, string>>>>): unknown;
  subscribe?(listener: () => void): unknown;
  on?(event: string, listener: () => void): unknown;
}

export const I18N_NAMESPACE = 'dsh-bricks';

/** Simplified-Chinese dictionary. Keys are the single source of truth for both languages. */
export const zh: Readonly<Record<string, string>> = {
  'blueprint.title': '蓝图视图',
  'blueprint.subtitle': '自下而上的建筑立面',
  'sidebar.tab.title': '蓝图',
  'sidebar.guide.description': '在右侧查看建筑蓝图、提案与集成状态',

  'common.loading': '加载中…',
  'common.retry': '重试',
  'common.refresh': '刷新',
  'common.close': '关闭',
  'common.cancel': '取消',
  'common.confirm': '确认',
  'common.none': '无',
  'common.expand': '展开',
  'common.collapse': '折叠',
  'common.unknown': '未知',

  // -- blueprint view states (g-013 problem 2: a blank panel is never an answer) ----
  'view.state.loading': '正在加载蓝图…',
  'view.state.loadingDetail': '正在向宿主读取当前工作区的蓝图状态。',
  'view.state.noWorkspace': '无法确定此会话的工作区',
  'view.state.noWorkspaceDetail':
    '没有拿到该会话的项目路径，因此不会发起无参请求。请确认此会话由工作区打开，然后重试。',
  'view.state.uninitialized': '此项目尚未初始化蓝图',
  'view.state.uninitializedDetail':
    '工作区已确定，但其中还没有 blueprint.yaml。请在 bricks-master 会话中运行 brick_init 初始化。',
  'view.state.failed': '蓝图加载失败',
  'view.state.failedDetail': '读取蓝图状态时出错，蓝图内容不可用。',
  'view.state.notMaster': '此会话不是本项目绑定的 Master',
  'view.state.notMasterDetail':
    '蓝图视图只对已绑定的 bricks-master 会话开放。请切换到该项目的 Master 会话查看。',

  'canvas.tab': '蓝图画布',
  'canvas.integration': '集成与发布',
  'canvas.layerScale': '层级标尺',
  'canvas.layerOf': 'L{level} · {title}',
  'canvas.brickCount': '{count} 块',
  'canvas.siblingsWing': '隔壁建筑 / 外部系统',
  'canvas.siblingsWing.empty': '尚未声明隔壁建筑',
  'canvas.siblingsWing.add': '＋ 新增隔壁建筑',
  'canvas.siblingsWing.show': '显示隔壁建筑侧翼',
  'canvas.siblingsWing.hide': '收起隔壁建筑侧翼',
  'canvas.tidy': '一键极简重排',
  'canvas.hovered': '聚焦：{title}',
  'canvas.selectHint': '悬停砖块查看连线',
  'canvas.edgesAll.show': '显示全部连线',
  'canvas.edgesAll.hide': '隐藏全部连线',
  'canvas.edge.degree': '依赖 {out} 项，被 {in} 项依赖',
  'canvas.boundary': '本建筑边界 | 隔壁建筑',

  // -- workspace settings (g-032) ------------------------------------------
  'settings.button': '设置',
  'settings.title': '工作区设置',
  'settings.userOnly': '仅用户可修改',
  'settings.writeGuard.section': 'Master 越界写守卫',
  'settings.writeGuard.enabled': '开启写守卫',
  'settings.writeGuard.hint': '默认关闭，由提示词与 Skill 软约束；开启后 Master 不可直接写砖块源码目录（brick.path / bricks/<id>）。',
  'settings.writeGuard.allowPaths': '额外放行',
  'settings.writeGuard.enabledOn': '写守卫已开启',
  'settings.writeGuard.enabledOff': '写守卫已关闭',
  'settings.stateOn': '开',
  'settings.stateOff': '关',
  'settings.general.section': '其余配置（只读）',
  'settings.editMode': '编辑模式',
  'settings.supervisorPreset': '子 Supervisor Preset',
  'settings.autoInitGraph': '自动初始化 .dsh-graph',
  'settings.registryDir': '本地注册表目录',

  'brick.kind.local': '本地砖块',
  'brick.kind.externalPublished': '外部已发布砖块',
  'brick.deliveryMode': '交付模式',
  'brick.deliveryBuild': '交付语义',
  'brick.deliveryBuild.frozen': '冻结产物',
  'brick.deliveryBuild.recompilable': '允许重编译',
  'brick.deliveryMode.dist-extract': 'dist-extract 抽取',
  'brick.deliveryMode.git-archive': 'git-archive 归档',
  'brick.deliveryMode.pack-tarball': 'pack-tarball 包',
  'brick.deliveryMode.workspace-link': 'workspace-link 挂载',
  'brick.version': '版本',
  'brick.layer': '所属层级',
  'brick.description': '描述',
  'brick.id': 'ID',
  'brick.running': '运行中',
  'brick.idle': '空闲',
  'brick.offline': '未绑定',
  'brick.approvalBadge': '待审批 {count}',
  'brick.questionBadge': '待回答 {count}',
  'brick.graphProgress': '子图进度',
  'brick.graphNotClaimed': 'Graph 未接管',

  'status.proposed': '待提案',
  'status.scaffolded': '已脚手架',
  'status.active': '开发中',
  'status.verifying': '校验中',
  'status.ready': '就绪',
  'status.integrated': '已集成',
  'status.published': '已发布',
  'status.drifted': '契约漂移',
  'status.blocked': '阻塞',

  'sibling.kind.externalSystem': '外部系统',
  'sibling.kind.siblingStructure': '隔壁建筑',
  'sibling.protocol': '协议',
  'sibling.endpointEnv': '运行期环境变量',
  'sibling.mock.ready': 'Mock 就绪',
  'sibling.mock.drifted': 'Mock 漂移',
  'sibling.mock.failed': 'Mock 失败',
  'sibling.mock.noMock': '未配置 Mock',
  'sibling.mock.strategy': 'Mock 策略',
  'sibling.mock.verify': '校验 Mock',
  'sibling.callers': '调用此隔壁建筑的砖块',

  'edge.internal': '内部依赖',
  'edge.external': '跨建筑外调',
  'edge.contract': '{contract}@{range}',
  'edge.invalid.sameLayer': '仅允许向下依赖更低层级砖块，避免循环依赖',
  'edge.invalid.upward': '不允许从低层砖块反向依赖高层砖块',
  'edge.invalid.siblingReverse': '禁止从隔壁建筑反向连回本建筑',
  'edge.invalid.duplicate': '这两个节点之间已存在依赖边',
  'edge.invalid.self': '不允许自环依赖',
  'edge.valid.target': '可连接：{title}',
  'edge.routeMissing': '当前版本尚未暴露连线写入路由，无法从界面保存 {from} → {to}；请在 Master 会话中用 brick_* 工具提交变更。',

  'proposal.banner': '待审提案 {count} 项',
  'proposal.title': '提案',
  'proposal.baseRevision': '基于 revision {revision}',
  'proposal.stale': '该提案基于 revision {base}，蓝图已推进到 revision {current}（间隔 {span}）；批准后会在当前蓝图之上落地，界面会如实显示实际落地 revision',
  'proposal.staleHint': '批准不会回滚其他写入者此后新增的内容，只会叠加本提案改动的实体',
  'proposal.stale.unprovable': '该提案没有保存创建时的蓝图快照（基于 revision {base}，当前 revision {current}，间隔 {span} 个 revision），引擎无法把它和期间的变更逐项比对，因此批准会被拒绝。这条拒绝不针对某一项：期间发生过哪些改动，引擎只能给出总数，无法指出具体冲突对象。请驳回，并在当前 revision 上重新提交。',
  'proposal.staleHistory': '该提案基于 revision {base}，实际在 revision {applied} 之上落地（跨 {span} 个 revision，期间未发现内容冲突）',
  'proposal.note': '说明',
  'proposal.approve': '批准并应用',
  'proposal.reject': '驳回并留言',
  'proposal.rejectComment': '驳回理由（会回传给 Master）',
  'proposal.approved': '提案已批准，蓝图更新至 revision {revision}',
  'proposal.approvedDrifted': '提案（基于 revision {base}）已批准，在 revision {applied} 之上落地，蓝图更新至 revision {revision}；跨 {span} 个 revision，期间未发现内容冲突',
  'proposal.rejected': '提案已驳回',
  'proposal.userOnly': '批准 / 驳回只能由用户在界面完成',
  'proposal.drifted': '将被置为漂移的砖块',
  'proposal.mocks': '需同步更新的 Mock',

  // -- proposal change detail (g-016: a gate must show what is being gated) ----
  'proposal.diff.title': '变更内容',
  'proposal.diff.revision': 'revision {from} → {to}',
  'proposal.diff.revisionUnknown': 'revision 范围未知',
  'proposal.diff.total': '{count} 项变更',
  'proposal.diff.destructive': '破坏性变更 {count} 项',
  'proposal.diff.destructiveShort': '破坏性',
  'proposal.diff.destructiveIds': '影响：{ids}',
  'proposal.diff.breakingContracts': '将破坏已冻结契约：{ids}',
  'proposal.diff.safe': '无破坏性变更',
  'proposal.diff.show': '展开变更明细',
  'proposal.diff.hide': '收起变更明细',

  // -- g-031: why this revision (always visible) + collapsible details ----------------
  'proposal.why.title': '为什么做这次修订',
  'proposal.why.note': '{note}',
  'proposal.why.derivedNoTitle': '本次修订共影响 {total} 项变更（{facts}）{destructive}',
  'proposal.why.derived': '《{title}》：共影响 {total} 项变更（{facts}）{destructive}',
  'proposal.why.fact': '{category} {count} 项',
  'proposal.why.factsJoiner': '，',
  'proposal.why.destructive': '其中 {count} 项为破坏性变更',
  'proposal.why.destructiveWhenStated': '，其中 {count} 项为破坏性变更',
  'proposal.why.missing': '该提案没有附带修订理由（note）。可让 Master 在调用 brick_propose_changes 时补上 note，说明为什么要这样改。',
  'proposal.diff.toggle.all': '展开明细',
  'proposal.diff.toggle.exit': '收起明细',
  'proposal.diff.toggle.changeCount': '展开明细 · {count} 项变更',
  'proposal.diff.toggle.hide.changeCount': '收起明细 · {count} 项变更',
  'proposal.diff.section.detail': '修订内容',
  'proposal.diff.section.impact': '影响面',
  'proposal.impact.none': '对现有砖块、Mock 和已冻结契约没有额外影响。',
  'proposal.impact.driftedHeading': '会被置为 drifted 的砖块',
  'proposal.impact.mocksHeading': '需要同步更新的 Mock',
  'proposal.impact.breakingHeading': '会被破坏的已冻结契约',
  'proposal.impact.drifted': '批准后，这些砖块会被置为 drifted，需要重新对齐并验证：{ids}',
  'proposal.impact.mocks': '批准后，这些 Mock 需要重建或同步：{ids}',
  'proposal.impact.breaking': '批准后，这些已冻结契约会被破坏，消费方需要跟着更新：{ids}',
  'proposal.impact.unknown': '该提案没有预览数据，无法判断影响面。',
  'proposal.impact.unavailable': '该提案没有附带变更清单，影响面无法判断；请让 Master 重新提交以附带变更预览。',

  'proposal.diff.unavailable': '该提案没有附带变更清单，无法在此判断影响面；请让 Master 用 brick_propose_changes 重新提交以附带变更预览（当前提案需重新提交）。',
  'proposal.diff.empty': '该提案未产生任何蓝图变更。',
  'proposal.diff.noFields': '无字段明细',
  'proposal.diff.fields': '字段：{fields}',
  'proposal.diff.reason': '原因：{reason}',
  'proposal.diff.tally.added': '+{count}',
  'proposal.diff.tally.removed': '−{count}',
  'proposal.diff.tally.modified': '~{count}',
  'proposal.diff.category.brick': '砖块',
  'proposal.diff.category.sibling': '隔壁建筑',
  'proposal.diff.category.edge': '依赖边',
  'proposal.diff.category.layer': '层',
  'proposal.diff.category.contract': '契约',
  'proposal.diff.category.structure': '结构信息',
  'proposal.diff.category.integration': '集成配置',
  'proposal.diff.category.unknown': '未知变更（{kind}）',
  'proposal.diff.action.added': '新增',
  'proposal.diff.action.removed': '删除',
  'proposal.diff.action.modified': '修改',

  'approval.banner': '{title} 等待审批：{tool}',
  'approval.banner.more': '还有 {count} 项后台审批',
  'approval.jump': '跳转处理',

  'inspector.title': '详情',
  'inspector.selectPrompt': '在画布中选择砖块、隔壁建筑或契约',
  'inspector.provision': 'Provision 子工作区',
  'inspector.openSupervisor': '打开 Supervisor 会话',
  'inspector.openWorkspace': '打开子工作区',
  'inspector.writeGuard': 'Master 写守卫临时解锁',
  'inspector.writeGuardOn': '已解锁至 {until}',
  'inspector.writeGuardUserOnly': '仅用户可操作',
  'inspector.writeGuardMinutes': '解锁分钟数',
  'inspector.freezeContract': '冻结契约',
  'inspector.freezeConfirm': '冻结后，以下消费砖块将变为 drifted：{bricks}',
  'inspector.freezeConfirm.recompute': '确认冻结（spec_hash 由文件现算）',
  'inspector.verify': '触发契约校验',
  'inspector.verifyMock': 'Mock 模式',
  'inspector.verifyLive': 'Live 模式',
  'inspector.inspectGit': '仓库状态',
  'inspector.dispatchable': '可派发',
  'inspector.blockedReasons': '派发阻塞原因',
  'inspector.noUiWorkspace': '当前环境无 uiWorkspace，请复制以下 ID 自行打开',
  'inspector.copyId': '复制 ID',
  'inspector.copied': '已复制',
  'inspector.contractStatus': '契约状态',
  'inspector.loadInspect': '读取仓库状态',
  'inspector.specDrift': 'spec 漂移',
  'inspector.specDrifted': '已漂移',
  'inspector.specIntact': '一致',

  'contract.status.draft': '草稿',
  'contract.status.frozen': '已冻结',
  'contract.status.drifted': '已漂移',
  'contract.status.retired': '已下线',
  'contract.specPath': '契约文件',
  'contract.clientMissing': '当前形态暂不支持在线编辑契约',
  'contract.freezeRouteMissing': '当前版本尚未暴露契约冻结的 HTTP 路由，请在 Master 会话中调用 brick_freeze_contract（spec_hash 始终由文件现算）。',

  'integration.title': '集成与发布',
  'integration.lockCompare': 'bricks.lock.json 对比',
  'integration.lockMissing': '尚未生成 bricks.lock.json（先跑一次集成）',
  'integration.run': '运行确定性集成',
  'integration.release': '正式发布（零 Mock 泄漏审计）',
  'integration.siblingMode': '隔壁建筑模式',
  'integration.mode.mock': 'mock（自包含）',
  'integration.mode.live': 'live（真实探活）',
  'integration.lockStatus.inSync': '一致',
  'integration.lockStatus.versionDrift': '版本漂移',
  'integration.lockStatus.unlocked': '未锁定',
  'integration.lockStatus.stale': '陈旧',
  'integration.result': '集成结果',
  'integration.failures': '失败项',
  'integration.lockHeader': '构件',
  'integration.blueprintHeader': '蓝图声明',
  'integration.lockHeaderVersion': '锁定版本',

  'header.approvals': '审批 {count}',
  'header.proposals': '提案 {count}',
  'header.drifted': '漂移 {count}',
  'header.driftedTooltip': '有 {count} 个砖块处于「契约漂移」状态：它们所消费的已冻结契约发生了破坏性变更，或其 spec 文件的 hash 与冻结记录不一致（被改动或缺失）。需要重新对齐并验证，砖块才会从 drifted 回到 active。',
  'header.master': 'Master',
  'header.brick': 'Brick',
  // 目标 §B：bricks-master 会话标题栏徽标（与 dsh-graph「GRAPH主管」同机制、同位置）。
  'header.master.badge': 'BRICKS建造者',
  'header.master.badgeTooltip': '本会话是本项目的 Brick Master',

  // -- about popover (g-038) ----------------------------------------------------
  'about.triggerLabel': 'v{version}',
  'about.title': '关于 dsh-bricks v{version}',
  'about.thanks': '感谢使用 dsh-bricks！如果你觉得它有帮助，欢迎前往 GitHub 点个 Star 或提交 Issue。',
  'about.repoLabel': 'GitHub 仓库',
  'about.repoUrl': 'https://github.com/miuzel/dsh-bricks',
  'about.star': '★ Star',
  'about.issue': '提 Issue',

  'error.revisionConflict': '蓝图已被他处修改（revision 冲突），请刷新后重试',
  'error.staleProposal': '该提案已被处理，请刷新',
  'error.proposalConflict': '该提案与既有变更冲突（会覆盖别处更新的内容），已拒绝落地；请驳回并在最新蓝图上重新提交',
  'error.userOnly': '该操作仅限用户在界面执行',
  'error.notFound': '目标不存在或已被删除',
  'error.transport': '连接失败，请检查 DSH Web 服务',
  'error.generic': '操作失败：{message}',
  'error.reloadAndRetry': '刷新并重试',
  'error.reconnecting': '实时连接中断，正在重连…',
};

/** English dictionary — must stay key-identical to {@link zh} (asserted by the i18n test). */
export const en: Readonly<Record<string, string>> = {
  'blueprint.title': 'Blueprint',
  'blueprint.subtitle': 'Bottom-up architectural elevation',
  'sidebar.tab.title': 'Blueprint',
  'sidebar.guide.description': 'Inspect the architecture, proposals and integration status on the right',

  'common.loading': 'Loading…',
  'common.retry': 'Retry',
  'common.refresh': 'Refresh',
  'common.close': 'Close',
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.none': 'None',
  'common.expand': 'Expand',
  'common.collapse': 'Collapse',
  'common.unknown': 'Unknown',

  // -- blueprint view states (g-013 problem 2: a blank panel is never an answer) ----
  'view.state.loading': 'Loading blueprint…',
  'view.state.loadingDetail': 'Reading the blueprint state of this workspace from the host.',
  'view.state.noWorkspace': 'Cannot determine this session’s workspace',
  'view.state.noWorkspaceDetail':
    'The session’s project path is unknown, so no request without a workspace is sent. Open this session from its workspace, then retry.',
  'view.state.uninitialized': 'This project has no blueprint yet',
  'view.state.uninitializedDetail':
    'The workspace is known, but it has no blueprint.yaml. Run brick_init in the bricks-master session to initialize it.',
  'view.state.failed': 'Blueprint failed to load',
  'view.state.failedDetail': 'Reading the blueprint state failed, so the blueprint is unavailable.',
  'view.state.notMaster': 'This session is not the bound Master for this project',
  'view.state.notMasterDetail':
    'The blueprint view is only available to the bound bricks-master session. Switch to that project’s Master session.',

  'canvas.tab': 'Canvas',
  'canvas.integration': 'Integration & Releases',
  'canvas.layerScale': 'Layer scale',
  'canvas.layerOf': 'L{level} · {title}',
  'canvas.brickCount': '{count} bricks',
  'canvas.siblingsWing': 'Siblings / External systems',
  'canvas.siblingsWing.empty': 'No sibling declared yet',
  'canvas.siblingsWing.add': '+ Add sibling',
  'canvas.siblingsWing.show': 'Show siblings wing',
  'canvas.siblingsWing.hide': 'Collapse siblings wing',
  'canvas.tidy': 'Tidy layout',
  'canvas.hovered': 'Focus: {title}',
  'canvas.selectHint': 'Hover a brick to see its edges',
  'canvas.edgesAll.show': 'Show all edges',
  'canvas.edgesAll.hide': 'Hide all edges',
  'canvas.edge.degree': 'Depends on {out}, depended on by {in}',
  'canvas.boundary': 'This structure | Siblings',

  // -- workspace settings (g-032) ------------------------------------------
  'settings.button': 'Settings',
  'settings.title': 'Workspace settings',
  'settings.userOnly': 'User-only',
  'settings.writeGuard.section': 'Master write guard',
  'settings.writeGuard.enabled': 'Enable write guard',
  'settings.writeGuard.hint': 'Off by default (the prompt and skill steer the Master). When on, the Master cannot write brick sources (brick.path / bricks/<id>) directly.',
  'settings.writeGuard.allowPaths': 'Extra allow paths',
  'settings.writeGuard.enabledOn': 'Write guard enabled',
  'settings.writeGuard.enabledOff': 'Write guard disabled',
  'settings.stateOn': 'On',
  'settings.stateOff': 'Off',
  'settings.general.section': 'Other settings (read-only)',
  'settings.editMode': 'Edit mode',
  'settings.supervisorPreset': 'Supervisor agent preset',
  'settings.autoInitGraph': 'Auto-init .dsh-graph',
  'settings.registryDir': 'Local registry directory',

  'brick.kind.local': 'Local brick',
  'brick.kind.externalPublished': 'External published brick',
  'brick.deliveryMode': 'Delivery',
  'brick.deliveryBuild': 'Delivery semantics',
  'brick.deliveryBuild.frozen': 'Frozen artifact',
  'brick.deliveryBuild.recompilable': 'Recompilable',
  'brick.deliveryMode.dist-extract': 'dist-extract',
  'brick.deliveryMode.git-archive': 'git-archive',
  'brick.deliveryMode.pack-tarball': 'pack-tarball',
  'brick.deliveryMode.workspace-link': 'workspace-link',
  'brick.version': 'Version',
  'brick.layer': 'Layer',
  'brick.description': 'Description',
  'brick.id': 'ID',
  'brick.running': 'Running',
  'brick.idle': 'Idle',
  'brick.offline': 'Unbound',
  'brick.approvalBadge': '{count} approval',
  'brick.questionBadge': '{count} question',
  'brick.graphProgress': 'Sub-graph progress',
  'brick.graphNotClaimed': 'Graph not claimed',

  'status.proposed': 'Proposed',
  'status.scaffolded': 'Scaffolded',
  'status.active': 'Active',
  'status.verifying': 'Verifying',
  'status.ready': 'Ready',
  'status.integrated': 'Integrated',
  'status.published': 'Published',
  'status.drifted': 'Drifted',
  'status.blocked': 'Blocked',

  'sibling.kind.externalSystem': 'External system',
  'sibling.kind.siblingStructure': 'Sibling structure',
  'sibling.protocol': 'Protocol',
  'sibling.endpointEnv': 'Runtime env var',
  'sibling.mock.ready': 'Mock ready',
  'sibling.mock.drifted': 'Mock drifted',
  'sibling.mock.failed': 'Mock failed',
  'sibling.mock.noMock': 'No mock',
  'sibling.mock.strategy': 'Mock strategy',
  'sibling.mock.verify': 'Verify mock',
  'sibling.callers': 'Bricks calling this sibling',

  'edge.internal': 'Internal dependency',
  'edge.external': 'Cross-boundary call',
  'edge.contract': '{contract}@{range}',
  'edge.invalid.sameLayer': 'Only strictly lower layers may be depended on — cycles are not allowed',
  'edge.invalid.upward': 'A lower-layer brick may not depend on a higher layer',
  'edge.invalid.siblingReverse': 'A sibling may not point back into this structure',
  'edge.invalid.duplicate': 'An edge already exists between these nodes',
  'edge.invalid.self': 'Self-dependency is not allowed',
  'edge.valid.target': 'Connectable: {title}',
  'edge.routeMissing': 'This release exposes no edge-write route, so {from} → {to} cannot be saved from the UI. Ask the Master to submit the change with a brick_* tool.',

  'proposal.banner': '{count} pending proposal(s)',
  'proposal.title': 'Proposal',
  'proposal.baseRevision': 'Based on revision {revision}',
  'proposal.stale': 'This proposal was captured at revision {base}; the blueprint is now at revision {current} ({span} behind). Approval lands it on top of the current blueprint and reports the revision it actually landed on.',
  'proposal.staleHint': 'Approving does not roll back what others added since; only the entities this proposal changed are applied.',
  'proposal.stale.unprovable': 'This proposal carries no creation-time snapshot (captured at revision {base}, blueprint now at revision {current}, {span} revisions apart), so the engine cannot compare its changes against the intervening ones item by item — approval will be refused. This refusal does not point at a particular item: the engine can only report how much happened in between, not which entity is in the way. Reject it and resubmit on the current revision.',
  'proposal.staleHistory': 'Captured at revision {base}, landed on revision {applied} ({span} revisions later, no content conflicts detected)',
  'proposal.note': 'Note',
  'proposal.approve': 'Approve & apply',
  'proposal.reject': 'Reject with comment',
  'proposal.rejectComment': 'Rejection reason (sent back to the Master)',
  'proposal.approved': 'Proposal approved; blueprint now at revision {revision}',
  'proposal.approvedDrifted': 'Proposal (captured at revision {base}) approved and landed on revision {applied}; blueprint now at revision {revision} — {span} revisions later, no content conflicts detected',
  'proposal.rejected': 'Proposal rejected',
  'proposal.userOnly': 'Only a user can approve or reject in the UI',
  'proposal.drifted': 'Bricks that would become drifted',
  'proposal.mocks': 'Mocks to re-sync',

  // -- proposal change detail (g-016: a gate must show what is being gated) ----
  'proposal.diff.title': 'What changes',
  'proposal.diff.revision': 'revision {from} → {to}',
  'proposal.diff.revisionUnknown': 'Revision span unknown',
  'proposal.diff.total': '{count} change(s)',
  'proposal.diff.destructive': '{count} destructive change(s)',
  'proposal.diff.destructiveShort': 'Destructive',
  'proposal.diff.destructiveIds': 'Affects: {ids}',
  'proposal.diff.breakingContracts': 'Breaks frozen contracts: {ids}',
  'proposal.diff.safe': 'No destructive change',
  'proposal.diff.show': 'Show change details',
  'proposal.diff.hide': 'Hide change details',

  // -- g-031: why this revision (always visible) + collapsible details ----------------
  'proposal.why.title': 'Why this revision',
  'proposal.why.note': '{note}',
  'proposal.why.derivedNoTitle': 'This revision touches {total} change(s) ({facts}){destructive}',
  'proposal.why.derived': '{title}: touches {total} change(s) ({facts}){destructive}',
  'proposal.why.fact': '{category} {count}',
  'proposal.why.factsJoiner': ', ',
  'proposal.why.destructive': '{count} of them destructive',
  'proposal.why.destructiveWhenStated': ', {count} of them destructive',
  'proposal.why.missing': 'This proposal carries no stated reason (note). Ask the Master to add a note to brick_propose_changes explaining why the change is being made.',
  'proposal.diff.toggle.all': 'Show details',
  'proposal.diff.toggle.exit': 'Hide details',
  'proposal.diff.toggle.changeCount': 'Show details · {count} change(s)',
  'proposal.diff.toggle.hide.changeCount': 'Hide details · {count} change(s)',
  'proposal.diff.section.detail': 'What changes',
  'proposal.diff.section.impact': 'Impact',
  'proposal.impact.none': 'No additional impact on existing bricks, mocks or frozen contracts.',
  'proposal.impact.driftedHeading': 'Bricks that would become drifted',
  'proposal.impact.mocksHeading': 'Mocks that need re-syncing',
  'proposal.impact.breakingHeading': 'Frozen contracts that would break',
  'proposal.impact.drifted': 'After approval these bricks become drifted and have to be re-aligned and verified: {ids}',
  'proposal.impact.mocks': 'After approval these mocks need to be rebuilt or re-synced: {ids}',
  'proposal.impact.breaking': 'After approval these frozen contracts break; their consumers have to follow: {ids}',
  'proposal.impact.unknown': 'This proposal carries no preview data, so its impact cannot be judged.',
  'proposal.impact.unavailable': 'This proposal carries no change list, so its impact cannot be judged. Ask the Master to re-submit with a change preview attached.',

  'proposal.diff.unavailable': 'This proposal carries no change list, so its impact cannot be judged here. Ask the Master to re-submit through brick_propose_changes with a change preview attached (the current proposal has to be re-submitted).',
  'proposal.diff.empty': 'This proposal produces no blueprint change.',
  'proposal.diff.noFields': 'No field detail',
  'proposal.diff.fields': 'Fields: {fields}',
  'proposal.diff.reason': 'Reason: {reason}',
  'proposal.diff.tally.added': '+{count}',
  'proposal.diff.tally.removed': '−{count}',
  'proposal.diff.tally.modified': '~{count}',
  'proposal.diff.category.brick': 'Bricks',
  'proposal.diff.category.sibling': 'Siblings',
  'proposal.diff.category.edge': 'Edges',
  'proposal.diff.category.layer': 'Layers',
  'proposal.diff.category.contract': 'Contracts',
  'proposal.diff.category.structure': 'Structure metadata',
  'proposal.diff.category.integration': 'Integration config',
  'proposal.diff.category.unknown': 'Unknown change ({kind})',
  'proposal.diff.action.added': 'added',
  'proposal.diff.action.removed': 'removed',
  'proposal.diff.action.modified': 'modified',

  'approval.banner': '{title} is waiting for approval: {tool}',
  'approval.banner.more': '+{count} more background approvals',
  'approval.jump': 'Jump to handle',

  'inspector.title': 'Details',
  'inspector.selectPrompt': 'Select a brick, sibling or contract on the canvas',
  'inspector.provision': 'Provision workspace',
  'inspector.openSupervisor': 'Open supervisor session',
  'inspector.openWorkspace': 'Open sub-workspace',
  'inspector.writeGuard': 'Temporarily unlock the Master write guard',
  'inspector.writeGuardOn': 'Unlocked until {until}',
  'inspector.writeGuardUserOnly': 'User-only action',
  'inspector.writeGuardMinutes': 'Unlock minutes',
  'inspector.freezeContract': 'Freeze contract',
  'inspector.freezeConfirm': 'After freezing, these consumer bricks become drifted: {bricks}',
  'inspector.freezeConfirm.recompute': 'Confirm freeze (spec_hash is recomputed from the file)',
  'inspector.verify': 'Verify contracts',
  'inspector.verifyMock': 'Mock mode',
  'inspector.verifyLive': 'Live mode',
  'inspector.inspectGit': 'Repository state',
  'inspector.dispatchable': 'Dispatchable',
  'inspector.blockedReasons': 'Dispatch blockers',
  'inspector.noUiWorkspace': 'No uiWorkspace here — copy the ids below and open them manually',
  'inspector.copyId': 'Copy id',
  'inspector.copied': 'Copied',
  'inspector.contractStatus': 'Contract status',
  'inspector.loadInspect': 'Load repository state',
  'inspector.specDrift': 'spec drift',
  'inspector.specDrifted': 'Drifted',
  'inspector.specIntact': 'Intact',

  'contract.status.draft': 'Draft',
  'contract.status.frozen': 'Frozen',
  'contract.status.drifted': 'Drifted',
  'contract.status.retired': 'Retired',
  'contract.specPath': 'Spec file',
  'contract.clientMissing': 'Editing contracts online is not available in this deployment',
  'contract.freezeRouteMissing': 'This release exposes no HTTP route for freezing contracts — ask the Master to call brick_freeze_contract (spec_hash is always computed from the file).',

  'integration.title': 'Integration & releases',
  'integration.lockCompare': 'bricks.lock.json comparison',
  'integration.lockMissing': 'No bricks.lock.json yet — run an integration first',
  'integration.run': 'Run deterministic integration',
  'integration.release': 'Formal release (zero mock-leak audit)',
  'integration.siblingMode': 'Sibling mode',
  'integration.mode.mock': 'mock (self-contained)',
  'integration.mode.live': 'live (real probe)',
  'integration.lockStatus.inSync': 'In sync',
  'integration.lockStatus.versionDrift': 'Version drift',
  'integration.lockStatus.unlocked': 'Not locked',
  'integration.lockStatus.stale': 'Stale',
  'integration.result': 'Integration result',
  'integration.failures': 'Failures',
  'integration.lockHeader': 'Brick',
  'integration.blueprintHeader': 'Declared',
  'integration.lockHeaderVersion': 'Locked',

  'header.approvals': '{count} approvals',
  'header.proposals': '{count} proposals',
  'header.drifted': '{count} drifted',
  'header.driftedTooltip': '{count} brick(s) are in contract drift: a frozen contract they consume had a breaking change, or their spec file hash no longer matches the frozen record (edited or missing). Re-align and verify them to move back from drifted to active.',
  'header.master': 'Master',
  'header.brick': 'Brick',
  'header.master.badge': 'BRICKS BUILDER',
  'header.master.badgeTooltip': 'This session is the Brick Master for this project',

  // -- about popover (g-038) ----------------------------------------------------
  'about.triggerLabel': 'v{version}',
  'about.title': 'About dsh-bricks v{version}',
  'about.thanks': 'Thanks for using dsh-bricks! If it helps, please give it a Star on GitHub or open an Issue.',
  'about.repoLabel': 'GitHub repository',
  'about.repoUrl': 'https://github.com/miuzel/dsh-bricks',
  'about.star': '★ Star',
  'about.issue': 'Open Issue',

  'error.revisionConflict': 'The blueprint changed elsewhere (revision conflict). Refresh and retry.',
  'error.staleProposal': 'This proposal was already decided. Refresh.',
  'error.proposalConflict': 'This proposal conflicts with newer changes (applying it would overwrite them), so it was not landed. Reject it and resubmit on top of the current blueprint.',
  'error.userOnly': 'Only a user can perform this action in the UI',
  'error.notFound': 'The target does not exist or was removed',
  'error.transport': 'Connection failed — check the DSH web service',
  'error.generic': 'Operation failed: {message}',
  'error.reloadAndRetry': 'Refresh and retry',
  'error.reconnecting': 'Live connection lost — reconnecting…',
};

export const DICTIONARIES: Readonly<Record<Locale, Readonly<Record<string, string>>>> = { zh, en };

/** Fill `{name}` placeholders; an unknown placeholder is left verbatim so a bug is visible. */
export function formatMessage(template: string, params?: Readonly<Record<string, string | number>>): string {
  if (params === undefined) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export type TranslateFn = (key: string, params?: Readonly<Record<string, string | number>>) => string;

/** Build a translator over one dictionary; missing keys fall back to the key itself. */
export function createTranslatorFor(locale: Locale): TranslateFn {
  const dict = DICTIONARIES[locale];
  return (key, params) => formatMessage(dict[key] ?? key, params);
}

/**
 * Normalize an arbitrary locale string (`zh-CN`, `en-US`, `fr`) to a supported one.
 *
 * Default is `zh` to match the plugin's authoring language and dsh-graph's degradation rule.
 */
export function normalizeLocale(raw: unknown): Locale {
  if (typeof raw !== 'string') return 'zh';
  return raw.toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/**
 * Read the active language out of a locale service, in the real service's own precedence order:
 *
 * `getLocale()?.active ?? getSnapshot()?.active ?? preference ?? locale ?? active`
 *
 * The first two arms read the shipped `LocaleRuntime` (`getLocale` and the LocaleFace `getSnapshot`
 * return the *same* frozen snapshot); the rest are compatibility fallbacks for stubs that expose only a
 * bare string. Every arm is inside one try/catch: a half-initialized service whose getter throws
 * degrades to `zh` rather than failing the client apply.
 */
export function languageOf(service: LocaleServiceLike | null): Locale {
  if (service === null) return 'zh';
  try {
    const snapshot = typeof service.getLocale === 'function'
      ? service.getLocale()
      : typeof service.getSnapshot === 'function'
        ? service.getSnapshot()
        : undefined;
    const active = snapshot?.active;
    if (typeof active === 'string' && active !== '') return normalizeLocale(active);
  } catch {
    // A throwing `getLocale()` must not stop the fallbacks below from being tried.
  }
  try {
    if (typeof service.preference === 'string') return normalizeLocale(service.preference);
    if (typeof service.locale === 'string') return normalizeLocale(service.locale);
    if (typeof service.active === 'string') return normalizeLocale(service.active);
  } catch {
    // A throwing getter on a half-initialized service must not break translation.
  }
  return 'zh';
}

export interface I18nBinding {
  readonly translate: TranslateFn;
  readonly locale: Locale;
}

/**
 * Create a translator bound to the locale service (or to a local dictionary when it is absent).
 *
 * Two layers matter, and they are deliberately different:
 *
 * - `service.bind(ns)` reads `snapshot.active` **at call time**, so once the dictionaries are registered
 *   the very same function switches language by itself (that is the host's documented currency).
 * - The local-dictionary fallback is a *snapshot*: it captures `locale` when this function runs. So the
 *   path that matters when a key is missing from the service (or the service is absent/throws) is only as
 *   fresh as the last {@link createI18nRuntime.refresh} — which is why the runtime must be refreshed (and
 *   components re-rendered) on every `subscribe` notification. `createI18nRuntime` also registers the
 *   dictionaries *before* binding, so the service itself normally carries the current language and the
 *   fallback is the safety net rather than the primary path.
 */
export function createI18n(service: LocaleServiceLike | null): I18nBinding {
  const locale = languageOf(service);
  if (service === null) return { translate: createTranslatorFor(locale), locale };
  try {
    const bound = service.bind(I18N_NAMESPACE);
    if (typeof bound === 'function') {
      const local = createTranslatorFor(locale);
      const translate: TranslateFn = (key, params) => {
        // The bound function applies its own dictionary; if it returns the key unchanged the
        // namespace is not registered (yet), so fall through to the local dictionary.
        let value: unknown;
        try {
          value = (bound as (k: string, p?: unknown) => unknown)(key, params);
        } catch {
          // A throwing bound function must not blank the view; the snapshot dictionary still answers.
          return local(key, params);
        }
        if (typeof value === 'string' && value !== key) return formatMessage(value, params);
        return local(key, params);
      };
      return { translate, locale };
    }
  } catch {
    // Fall through to the local dictionary: a broken locale service degrades, it does not crash.
  }
  return { translate: createTranslatorFor(locale), locale };
}

/**
 * The i18n registry installed on the plugin.
 *
 * `t` is a live getter — always reflects the current language, never a captured string.
 */
export interface I18nRuntime {
  t: TranslateFn;
  readonly locale: Locale;
  /** Re-bind after the locale service changes language; returns the new locale. */
  refresh(): Locale;
  /**
   * Follow the locale service: `fn` runs after every snapshot change (locale switch *or* dictionary
   * registration). Returns an unsubscribe; never throws, and is a no-op when the service has no
   * `subscribe` (a stub) — in that case the caller's `refresh`/broadcast path is the only trigger.
   */
  subscribe(fn: () => void): () => void;
}

export function createI18nRuntime(
  resolveService: () => LocaleServiceLike | null,
  onChange?: () => void,
): I18nRuntime {
  // Two corrections before the first binding is built, both load-bearing:
  //
  // 1. Register our dictionaries **first**. `createI18n` inspects the bound function's result to decide
  //    whether the namespace is live; registering afterwards makes the very first call answer from the
  //    local fallback and — worse — pins the binding to whatever language existed at creation.
  // 2. Then bind, so `binding.locale` is read from a service that can actually translate.
  const initial = resolveService();
  if (initial !== null && typeof initial.register === 'function') {
    try {
      initial.register(I18N_NAMESPACE, { zh, en });
    } catch {
      // already registered on this service instance — the *expected* outcome on a re-apply
    }
  }
  let binding = createI18n(initial);
  const runtime: I18nRuntime = {
    t: (key, params) => binding.translate(key, params),
    get locale() {
      // `binding.locale` is a snapshot taken at bind time. The bound translator itself follows
      // `snapshot.active` at call time, so re-reading here keeps `locale` from going stale between
      // refreshes (a component that re-renders on `subscribe` reads this getter).
      try {
        return languageOf(resolveService());
      } catch {
        return binding.locale;
      }
    },
    refresh() {
      binding = createI18n(resolveService());
      runtime.t = (key, params) => binding.translate(key, params);
      try {
        onChange?.();
      } catch {
        // A throwing listener is the listener's problem; the language itself did switch.
      }
      return binding.locale;
    },
    subscribe(fn) {
      const service = resolveService();
      if (service === null || typeof service.subscribe !== 'function') return () => {};
      try {
        const dispose = service.subscribe(fn);
        return typeof dispose === 'function' ? (dispose as () => void) : () => {};
      } catch {
        return () => {};
      }
    },
  };
  return runtime;
}

/** Keys present in `a` but not in `b` (and vice versa); empty ⇒ structurally symmetric. */
export function dictionaryShape(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): { readonly missingInA: readonly string[]; readonly missingInB: readonly string[] } {
  const keysA = new Set(Object.keys(a));
  const keysB = new Set(Object.keys(b));
  return {
    missingInA: [...keysB].filter((key) => !keysA.has(key)).sort(),
    missingInB: [...keysA].filter((key) => !keysB.has(key)).sort(),
  };
}
