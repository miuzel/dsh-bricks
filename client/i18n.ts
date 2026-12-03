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

/** Minimal shape of DSH's locale service (`ctx.get('locale')`). */
export interface LocaleServiceLike {
  readonly current?: string;
  readonly locale?: string;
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
  'canvas.selectHint': '点击砖块 / 隔壁建筑查看详情',
  'canvas.boundary': '本建筑边界 | 隔壁建筑',

  'brick.kind.local': '本地砖块',
  'brick.kind.externalPublished': '外部已发布砖块',
  'brick.deliveryMode': '交付模式',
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
  'proposal.note': '说明',
  'proposal.approve': '批准并应用',
  'proposal.reject': '驳回并留言',
  'proposal.rejectComment': '驳回理由（会回传给 Master）',
  'proposal.approved': '提案已批准，蓝图更新至 revision {revision}',
  'proposal.rejected': '提案已驳回',
  'proposal.userOnly': '批准 / 驳回只能由用户在界面完成',
  'proposal.drifted': '将被置为漂移的砖块',
  'proposal.mocks': '需同步更新的 Mock',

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
  'header.master': 'Master',
  'header.brick': 'Brick',

  'error.revisionConflict': '蓝图已被他处修改（revision 冲突），请刷新后重试',
  'error.staleProposal': '该提案已被处理，请刷新',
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
  'canvas.selectHint': 'Click a brick or sibling to inspect it',
  'canvas.boundary': 'This structure | Siblings',

  'brick.kind.local': 'Local brick',
  'brick.kind.externalPublished': 'External published brick',
  'brick.deliveryMode': 'Delivery',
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
  'proposal.note': 'Note',
  'proposal.approve': 'Approve & apply',
  'proposal.reject': 'Reject with comment',
  'proposal.rejectComment': 'Rejection reason (sent back to the Master)',
  'proposal.approved': 'Proposal approved; blueprint now at revision {revision}',
  'proposal.rejected': 'Proposal rejected',
  'proposal.userOnly': 'Only a user can approve or reject in the UI',
  'proposal.drifted': 'Bricks that would become drifted',
  'proposal.mocks': 'Mocks to re-sync',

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
  'header.master': 'Master',
  'header.brick': 'Brick',

  'error.revisionConflict': 'The blueprint changed elsewhere (revision conflict). Refresh and retry.',
  'error.staleProposal': 'This proposal was already decided. Refresh.',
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

/** Read the active language out of a locale service without assuming its exact field name. */
export function languageOf(service: LocaleServiceLike | null): Locale {
  if (service === null) return 'zh';
  try {
    if (typeof service.current === 'string') return normalizeLocale(service.current);
    if (typeof service.locale === 'string') return normalizeLocale(service.locale);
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
 * `translate` is re-created on every locale change by {@link registerI18n}'s caller; a `Thunk`
 * (`() => translate(key)`) is what components receive, so the *latest* function is always used.
 */
export function createI18n(service: LocaleServiceLike | null): I18nBinding {
  const locale = languageOf(service);
  if (service === null) return { translate: createTranslatorFor(locale), locale };
  try {
    const bound = service.bind(I18N_NAMESPACE);
    if (typeof bound === 'function') {
      const translate: TranslateFn = (key, params) => {
        // The bound function applies its own dictionary; if it returns the key unchanged the
        // namespace is not registered (yet), so fall through to the local dictionary.
        const value = (bound as (k: string, p?: unknown) => unknown)(key, params);
        if (typeof value === 'string' && value !== key) return formatMessage(value, params);
        return createTranslatorFor(locale)(key, params);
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
}

export function createI18nRuntime(
  resolveService: () => LocaleServiceLike | null,
  onChange?: () => void,
): I18nRuntime {
  let binding = createI18n(resolveService());
  const runtime: I18nRuntime = {
    t: (key, params) => binding.translate(key, params),
    get locale() {
      return binding.locale;
    },
    refresh() {
      binding = createI18n(resolveService());
      runtime.t = (key, params) => binding.translate(key, params);
      onChange?.();
      return binding.locale;
    },
  };
  // Register the dictionaries on the service when it supports it. A duplicate registration throws
  // ("already has locale") — that is the *expected* outcome on a re-apply, so it is swallowed.
  const service = resolveService();
  if (service !== null && typeof service.register === 'function') {
    try {
      service.register(I18N_NAMESPACE, { zh, en });
    } catch {
      // already registered on this service instance
    }
  }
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
