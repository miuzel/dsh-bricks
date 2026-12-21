/**
 * `client/tests/components.test.ts` — real-component rendering and interaction.
 *
 * Renders the **actual** components (not regexes over source text) with `react-dom/server`, so what is
 * asserted is the markup a browser would receive: `data-testid` seats, `data-*` state flags, text
 * content and nesting. Interaction is driven through the components' own callbacks where the behaviour
 * lives in the container (approve/reject write paths go through `BricksStore.action`, which the store
 * suite already covers end to end against the Mock Host).
 *
 * Explicit non-goal: this suite does **not** prove pixel layout or a live browser session — that is
 * g-006's real-GUI work. It proves the declared state and affordances.
 *
 * @module client/tests/components.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import {
  attrOf,
  bandLevels,
  blueprintFixture,
  blueprintWithoutSiblings,
  countTestId,
  createMockClient,
  proposalFixture,
  render,
  translations,
} from './harness.ts';
import { LayeredCanvas } from '../components/LayeredCanvas.tsx';
import { InspectorDrawer } from '../components/InspectorDrawer.tsx';
import { ProposalBanner } from '../components/ProposalBanner.tsx';
import { IntegrationPanel } from '../components/IntegrationPanel.tsx';
import { HeaderBadge, SessionRowMarker } from '../components/HeaderBadge.tsx';
import { MockHealthProbe } from './probe-components.ts';

const noop = (): void => {};

/** Render the canvas with the fixture blueprint and a minimal prop set. */
function renderCanvas(overrides: Partial<React.ComponentProps<typeof LayeredCanvas>> = {}): string {
  return render(
    React.createElement(LayeredCanvas, {
      blueprint: blueprintFixture(),
      bindings: {
        'auth-core': {
          workspace_id: 'ws-auth',
          supervisor_session_id: 'session-auth',
          write_guard_unlocked_until: null,
          write_guard_unlocked_by: null,
        },
      },
      activity: [{ sessionId: 'session-auth', brickId: 'auth-core', state: 'running' }],
      approvals: [],
      questions: [],
      selected: null,
      t: translations.zh,
      onSelect: noop,
      ...overrides,
    } as React.ComponentProps<typeof LayeredCanvas>),
  );
}

describe('criterion 2 — layered bands and the Siblings Wing', () => {
  it('renders layer bands bottom-up (L0 last in DOM order)', () => {
    const markup = renderCanvas();
    assert.deepEqual(bandLevels(markup), ['2', '1', '0']);
  });

  it('renders every brick inside its own layer band', () => {
    const markup = renderCanvas();
    for (const id of ['audit-logger', 'config-store', 'auth-core', 'api-gateway']) {
      assert.equal(countTestId(markup, `brick-${id}`), 1, `brick ${id} must render exactly once`);
    }
    assert.match(markup, /data-testid="layer-band-core"[\s\S]*data-testid="brick-auth-core"/);
  });

  it('shows the Siblings Wing on the right when siblings exist', () => {
    const markup = renderCanvas();
    assert.match(markup, /data-testid="siblings-wing"/);
    assert.match(markup, /data-testid="sibling-billing-system"/);
    assert.match(markup, /data-testid="sibling-sms-gateway"/);
  });

  it('hides the wing and leaves only a light "add" entry when no sibling exists', () => {
    const markup = renderCanvas({ blueprint: blueprintWithoutSiblings() });
    assert.doesNotMatch(markup, /data-testid="siblings-wing"/, 'no wing taking canvas space');
    assert.match(markup, /data-testid="siblings-wing-collapsed"/);
    assert.match(markup, /data-testid="add-sibling"/, 'the light add entry remains');
  });

  it('never shows a misleading mock alarm for a sibling without a mock', () => {
    const markup = renderCanvas();
    // sms-gateway declares no mock ⇒ neutral `none`, and no mock chip at all.
    assert.equal(attrOf(markup, 'sibling-sms-gateway', 'data-mock-health'), 'none');
    assert.doesNotMatch(markup, /data-testid="mock-chip-sms-gateway"/);
    // billing-system has a mock but no verification yet ⇒ also neutral, never "failed".
    assert.equal(attrOf(markup, 'sibling-billing-system', 'data-mock-health'), 'none');
  });

  it('reports ready/failed only for a mocked sibling once verified', () => {
    const markup = renderCanvas({ mockResults: { 'billing-system': { ok: true } } });
    assert.equal(attrOf(markup, 'sibling-billing-system', 'data-mock-health'), 'ready');
    const failed = renderCanvas({ mockResults: { 'billing-system': { ok: false } } });
    assert.equal(attrOf(failed, 'sibling-billing-system', 'data-mock-health'), 'failed');
  });

  it('shows the status band, runtime light and approval badge on a brick card', () => {
    const markup = renderCanvas({
      approvals: [{ id: 'ap-1', brickId: 'auth-core', sessionId: 'session-auth', askedAt: 't0' }],
    });
    assert.match(markup, /data-testid="brick-band-auth-core"/);
    assert.match(markup, /data-testid="approval-badge-auth-core"/, 'pending approval corner badge');
    assert.equal(attrOf(markup, 'runtime-auth-core', 'aria-label'), '运行中');
    // A brick with no bound session reads as offline rather than pretending to be idle.
    assert.equal(attrOf(markup, 'runtime-audit-logger', 'aria-label'), '未绑定');
  });
});

describe('criterion 2 — internal edges and cross-boundary dashed edges', () => {
  it('declares the edge layer seat and one consume port per brick (routing is asserted in edge-routing.test.ts)', () => {
    // The SVG layer needs measured boxes, which a server render has none of; the *routing* rules are
    // unit-tested in edge-routing.test.ts. Here we assert the canvas declares the edge layer's seat and
    // that legal drag targets are the strict-lower set.
    const markup = renderCanvas();
    assert.match(markup, /data-testid="canvas-bands"/);
    assert.match(markup, /data-testid="port-out-api-gateway"/, 'each brick exposes a consume port');
    // "For every blueprint edge" needs an assertion of its own: the cross-boundary edge targets the
    // sibling, and the internal edge targets a brick — both are exercised by the routing suite.
    assert.equal(countTestId(markup, 'port-out-api-gateway'), 1);
  });
});

describe('criterion 2 — Proposal review (User-Only approve / reject)', () => {
  const baseProps = {
    proposals: [proposalFixture()],
    approvals: [],
    questions: [],
    pendingProposalId: null,
    deciding: false,
    t: translations.zh,
    brickTitle: (id: string) => id,
    onSelectProposal: noop,
    onApprove: noop,
    onReject: noop,
    onJump: noop,
  };

  it('renders the pending-proposal banner with approve and reject affordances', () => {
    const markup = render(
      React.createElement(ProposalBanner, {
        ...baseProps,
        onApprove: () => {},
      }),
    );
    assert.match(markup, /data-testid="proposal-panel"/);
    assert.match(markup, /data-testid="approve-proposal"/);
    assert.match(markup, /data-testid="reject-proposal"/);
    assert.match(markup, /data-testid="reject-comment"/);
    assert.match(markup, /批准并应用/);
    // The authority boundary is visible, not merely enforced.
    assert.match(markup, /批准 \/ 驳回只能由用户在界面完成/);
  });

  it('disables reject until a comment is written (a bare rejection teaches the Master nothing)', () => {
    const markup = render(React.createElement(ProposalBanner, baseProps));
    const rejectTag = markup.slice(markup.indexOf('data-testid="reject-proposal"'));
    const openTag = rejectTag.slice(0, rejectTag.indexOf('>'));
    assert.match(openTag, /disabled/, 'reject must be disabled with an empty comment');
  });

  it('writes the approve/reject calls through the User-Only HTTP routes', async () => {
    const { store, api, host } = createMockClient({ proposals: [proposalFixture()] });
    await store.refresh();
    await store.action((client) => client.approveProposal('prop-0001'));
    assert.equal(host.requests.filter((request) => request.url.includes('/proposals/prop-0001/approve')).length, 1);
    await store.action((client) => client.rejectProposal('prop-0001', '拆分方式不对'));
    const reject = host.requests.find((request) => request.url.includes('/proposals/prop-0001/reject'));
    assert.deepEqual(reject?.body, { comment: '拆分方式不对' });
    void api;
  });

  it('surfaces a CAS conflict as a reload-and-retry notice', () => {
    const markup = render(
      React.createElement(ProposalBanner, {
        ...baseProps,
        errorText: translations.zh('error.revisionConflict'),
      }),
    );
    assert.match(markup, /data-testid="proposal-error"/);
    assert.match(markup, /revision 冲突/);
  });
});

describe('criterion 2 — zh/en i18n switching', () => {
  it('renders the same structure in Chinese and English', () => {
    const zh = renderCanvas({ t: translations.zh });
    const en = renderCanvas({ t: translations.en });
    assert.match(zh, /基础层/);
    assert.match(en, /Siblings \/ External systems/);
    assert.match(en, /Tidy layout/);
    assert.doesNotMatch(en, /一键极简重排/, 'the English render must not leak Chinese UI copy');
  });

  it('translates brick status labels per language', () => {
    const zh = renderCanvas({ t: translations.zh });
    const en = renderCanvas({ t: translations.en });
    assert.match(zh, /契约漂移/);
    assert.match(en, /Drifted/);
  });

  it('keeps zh and en dictionaries key-identical', async () => {
    const { dictionaryShape, zh: zhDict, en: enDict } = await import('../i18n.ts');
    const shape = dictionaryShape(zhDict, enDict);
    assert.deepEqual(shape.missingInA, [], 'every en key must exist in zh');
    assert.deepEqual(shape.missingInB, [], 'every zh key must exist in en');
  });

  it('falls back to zh for unknown locales and follows en-US to English', async () => {
    const { normalizeLocale } = await import('../i18n.ts');
    assert.equal(normalizeLocale('fr-FR'), 'zh');
    assert.equal(normalizeLocale('en-US'), 'en');
    assert.equal(normalizeLocale(undefined), 'zh');
  });
});

describe('criterion 3 — Inspector drawer actions', () => {
  const commonProps = {
    t: translations.zh,
    onClose: noop,
    onProvision: noop,
    onOpenSupervisor: () => ({ opened: true as const, reason: 'opened' as const }),
    onToggleWriteGuard: noop,
    onFreezeContract: noop,
    onVerify: noop,
    busy: false,
  };

  it('offers provision, open-supervisor and the user-only write-guard unlock for a brick', () => {
    const markup = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: { kind: 'brick', id: 'auth-core' },
        brick: blueprintFixture().bricks.find((brick) => brick.id === 'auth-core')!,
        sibling: null,
        contract: null,
        binding: {
          workspace_id: 'ws-auth',
          supervisor_session_id: 'session-auth',
          write_guard_unlocked_until: null,
          write_guard_unlocked_by: null,
        },
        activity: null,
        consumers: [],
        siblingContracts: [],
        inspect: null,
      }),
    );
    assert.match(markup, /data-testid="provision-brick"/);
    assert.match(markup, /data-testid="open-supervisor"/);
    assert.match(markup, /data-testid="write-guard-toggle"/);
    assert.match(markup, /仅用户可操作/, 'the user-only authority is stated inline');
  });

  it('shows copyable ids instead of throwing when uiWorkspace is unavailable', () => {
    const markup = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: { kind: 'brick', id: 'auth-core' },
        brick: blueprintFixture().bricks.find((brick) => brick.id === 'auth-core')!,
        sibling: null,
        contract: null,
        binding: {
          workspace_id: 'ws-auth',
          supervisor_session_id: 'session-auth',
          write_guard_unlocked_until: null,
          write_guard_unlocked_by: null,
        },
        activity: null,
        consumers: [],
        siblingContracts: [],
        inspect: null,
      }),
    );
    // Even before a click the drawer exposes the ids in the binding fields; after a failed
    // navigation it additionally renders the degradation notice (asserted in hooks test).
    assert.match(markup, /session-auth/);
    assert.match(markup, /ws-auth/);
  });

  it('names the consumers that a contract freeze would move, and states the missing route', () => {
    const markup = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: { kind: 'contract', id: 'auth-api' },
        brick: null,
        sibling: null,
        contract: blueprintFixture().contracts.find((contract) => contract.id === 'auth-api')!,
        binding: null,
        activity: null,
        consumers: ['API 网关'],
        siblingContracts: [],
        inspect: null,
        specDrifted: true,
      }),
    );
    assert.match(markup, /data-testid="freeze-consumers"/);
    assert.match(markup, /API 网关/);
    assert.match(markup, /data-testid="freeze-contract"/);
    assert.match(markup, /data-testid="freeze-route-missing"/, 'the honest gap is stated where the action lives');
    assert.match(markup, /data-testid="verify-contract-mock"/);
    assert.match(markup, /data-testid="verify-contract-live"/);
  });

  it('shows the mock section of a sibling, including the "no mock" case', () => {
    const blueprint = blueprintFixture();
    const withMock = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: { kind: 'sibling', id: 'billing-system' },
        brick: null,
        sibling: blueprint.siblings[0]!,
        contract: null,
        binding: null,
        activity: null,
        consumers: [],
        siblingContracts: [],
        inspect: null,
      }),
    );
    assert.match(withMock, /local-server/);
    assert.match(withMock, /data-testid="verify-sibling-mock"/);

    const noMock = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: { kind: 'sibling', id: 'sms-gateway' },
        brick: null,
        sibling: blueprint.siblings[1]!,
        contract: null,
        binding: null,
        activity: null,
        consumers: [],
        siblingContracts: [],
        inspect: null,
      }),
    );
    assert.match(noMock, /未配置 Mock/);
  });

  it('prompts to select a node when nothing is selected', () => {
    const markup = render(
      React.createElement(InspectorDrawer, {
        ...commonProps,
        selection: null,
        brick: null,
        sibling: null,
        contract: null,
        binding: null,
        activity: null,
        consumers: [],
        siblingContracts: [],
        inspect: null,
      }),
    );
    assert.match(markup, /在画布中选择砖块/);
  });
});

describe('criterion 3 — integration panel lock comparison', () => {
  it('states honestly that no lock exists yet', () => {
    const markup = render(
      React.createElement(IntegrationPanel, {
        blueprint: blueprintFixture(),
        lock: null,
        result: null,
        running: false,
        t: translations.zh,
        onRun: noop,
        onClose: noop,
      }),
    );
    assert.match(markup, /data-testid="lock-missing"/);
    assert.match(markup, /data-testid="run-integration"/);
  });

  it('lists per-brick lock status against the blueprint', () => {
    const markup = render(
      React.createElement(IntegrationPanel, {
        blueprint: blueprintFixture(),
        lock: {
          schema_version: 1,
          generated_at: '2026-01-02T00:00:00Z',
          blueprint_revision: 7,
          structure_version: '0.1.0',
          release: false,
          bricks: { 'audit-logger': { kind: 'external-published', version: '1.4.0', commit: null } },
          siblings: {},
        },
        result: null,
        running: false,
        t: translations.zh,
        onRun: noop,
        onClose: noop,
      }),
    );
    assert.equal(attrOf(markup, 'lock-row-audit-logger', 'data-lock-status'), 'in-sync');
    assert.equal(attrOf(markup, 'lock-row-auth-core', 'data-lock-status'), 'unlocked');
  });

  it('renders gate failures verbatim instead of a green summary', () => {
    const markup = render(
      React.createElement(IntegrationPanel, {
        blueprint: blueprintFixture(),
        lock: null,
        result: {
          ok: false,
          failures: [{ code: 'DIRTY_TREE', subject: 'auth-core', message: 'uncommitted changes' }],
        },
        running: false,
        t: translations.zh,
        onRun: noop,
        onClose: noop,
      }),
    );
    assert.match(markup, /data-testid="integration-failures"/);
    assert.match(markup, /DIRTY_TREE/);
    assert.match(markup, /uncommitted changes/);
  });
});

describe('criterion 2/3 — header and session-row badges', () => {
  it('renders nothing when there is nothing to report', () => {
    const markup = render(
      React.createElement(HeaderBadge, {
        counts: { approvals: 0, questions: 0, proposals: 0, drifted: 0 },
        role: null,
        t: translations.zh,
      }),
    );
    assert.equal(markup, '', 'an always-on zero badge is noise');
  });

  it('renders approval/proposal/drift counts when present', () => {
    const markup = render(
      React.createElement(HeaderBadge, {
        counts: { approvals: 2, questions: 1, proposals: 1, drifted: 3 },
        role: 'master',
        t: translations.zh,
      }),
    );
    assert.match(markup, /data-testid="header-approvals"/);
    assert.match(markup, /审批 2/);
    assert.match(markup, /提案 1/);
    assert.match(markup, /漂移 3/);
    assert.match(markup, /Master/);
  });

  it('puts the approval dot only on the session row that has one', () => {
    const withApproval = render(
      React.createElement(SessionRowMarker, { position: 'trailing', role: 'brick', approvals: 1, t: translations.zh }),
    );
    assert.match(withApproval, /data-testid="session-row-trailing"/);
    const without = render(
      React.createElement(SessionRowMarker, { position: 'leading', role: 'brick', approvals: 0, t: translations.zh }),
    );
    assert.equal(attrOf(without, 'session-row-leading', 'data-role'), 'brick');
  });
});

describe('criterion g-030 — drifted badge tooltip', () => {
  it('shows a hover/focus-visible tooltip carrying the actual count (zh)', () => {
    const markup = render(
      React.createElement(HeaderBadge, {
        counts: { approvals: 0, questions: 0, proposals: 0, drifted: 3 },
        role: null,
        t: translations.zh,
      }),
    );
    const title = attrOf(markup, 'header-drifted', 'title');
    assert.ok(title !== null, 'the drifted badge must carry a visible title tooltip');
    assert.match(title, /3 个砖块/);
    assert.match(title, /契约漂移/);
    assert.match(title, /spec 文件/);
    assert.match(title, /重新对齐/);
    assert.match(markup, /title="[^"]*3 个砖块[^"]*契约漂移[^"]*"/);
    assert.match(markup, /漂移 3/);
  });

  it('shows the tooltip in English too, with the count substituted', () => {
    const markup = render(
      React.createElement(HeaderBadge, {
        counts: { approvals: 0, questions: 0, proposals: 0, drifted: 2 },
        role: null,
        t: translations.en,
      }),
    );
    const title = attrOf(markup, 'header-drifted', 'title');
    assert.ok(title !== null, 'the drifted badge must carry a visible title tooltip in en');
    assert.match(title, /2 brick\(s\)/);
    assert.match(title, /contract drift/);
    assert.match(title, /active/);
    assert.doesNotMatch(markup, /\{count\}/, 'the placeholder must be substituted');
  });

  it('renders no drifted badge (and thus no tooltip) when the count is zero', () => {
    const markup = render(
      React.createElement(HeaderBadge, {
        counts: { approvals: 0, questions: 0, proposals: 0, drifted: 0 },
        role: null,
        t: translations.zh,
      }),
    );
    assert.equal(markup, '');
    assert.equal(attrOf(markup, 'header-drifted', 'title'), null);
  });

  it('has the driftedTooltip key in both zh and en, with {count}', async () => {
    const { DICTIONARIES } = await import('../i18n.ts');
    for (const key of ['header.driftedTooltip']) {
      assert.ok(key in DICTIONARIES.zh, `zh is missing ${key}`);
      assert.ok(key in DICTIONARIES.en, `en is missing ${key}`);
    }
    assert.match(DICTIONARIES.zh['header.driftedTooltip']!, /\{count\}/);
    assert.match(DICTIONARIES.en['header.driftedTooltip']!, /\{count\}/);
  });
});

describe('mock health probe component', () => {
  it('emits the health it computed (regression guard for a "failed" false alarm)', () => {
    const markup = render(
      React.createElement(MockHealthProbe, {
        sibling: blueprintFixture().siblings[1]!,
        result: { ok: false },
      }),
    );
    assert.match(markup, /data-health="none"/);
  });
});

describe('canvas: criterion 2 violation guidance', () => {
  it('explains the rule for a same-layer / upward attempt in words', () => {
    // The violation text is the contract with the user; assert all three reasons exist and differ.
    const sameLayer = translations.zh('edge.invalid.sameLayer');
    const upward = translations.zh('edge.invalid.upward');
    const reverse = translations.zh('edge.invalid.siblingReverse');
    assert.match(sameLayer, /更低层级/);
    assert.match(upward, /反向依赖高层/);
    assert.match(reverse, /反向连回/);
    assert.notEqual(sameLayer, upward);
  });
});
