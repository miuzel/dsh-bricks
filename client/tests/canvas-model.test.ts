/**
 * `client/tests/canvas-model.test.ts` — the pure canvas invariants.
 *
 * These are the rules the whole architecture rests on, so they are tested without React at all:
 * bottom-up band order, the strict down-only edge rule, the sibling optionality rule, the
 * "no misleading mock alarm" rule, and determinism of the tidy layout.
 *
 * @module client/tests/canvas-model.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blueprintFixture, blueprintWithoutSiblings } from './harness.ts';
import type { Sibling } from '../types.ts';
import {
  badgeCounts,
  buildLayerBands,
  computeTidyOrder,
  connectableTargets,
  focusSet,
  indexBlueprint,
  isDimmed,
  mockHealth,
  runtimeLight,
  siblingWingState,
  validateConnection,
} from '../canvas-model.ts';

describe('layered canvas: bottom-up bands', () => {
  it('orders bands top-layer-first so L0 (foundation) renders at the bottom', () => {
    const bands = buildLayerBands(blueprintFixture());
    // DOM order is visual order: highest level first, lowest last.
    assert.deepEqual(
      bands.map((band) => band.layer.level),
      [2, 1, 0],
      'bands must be emitted highest-level first so the foundation sits visually last (bottom)',
    );
    assert.equal(bands[bands.length - 1]!.layer.id, 'foundation');
  });

  it('assigns every brick to exactly one band', () => {
    const blueprint = blueprintFixture();
    const bands = buildLayerBands(blueprint);
    const placed = bands.flatMap((band) => band.bricks.map((brick) => brick.id));
    assert.equal(placed.length, blueprint.bricks.length);
    assert.deepEqual([...placed].sort(), blueprint.bricks.map((brick) => brick.id).sort());
  });

  it('applies layout order inside a band but never drops a brick missing from a stale layout', () => {
    const bands = buildLayerBands(blueprintFixture(), [{ layerId: 'foundation', brickIds: ['config-store'] }]);
    const foundation = bands.find((band) => band.layer.id === 'foundation')!;
    assert.equal(foundation.bricks[0]!.id, 'config-store', 'the laid-out brick comes first');
    // audit-logger is absent from the layout but must still render (a stale layout never hides work).
    assert.ok(foundation.bricks.some((brick) => brick.id === 'audit-logger'));
    assert.equal(foundation.bricks.length, 2);
  });
});

describe('connectivity rules (single implementation)', () => {
  const blueprint = blueprintFixture();

  it('allows a strictly downward internal edge', () => {
    assert.equal(
      // api-gateway (L2) → audit-logger (L0): strictly downward and not yet connected.
      validateConnection(blueprint, { from: { kind: 'brick', id: 'api-gateway' }, to: { kind: 'brick', id: 'audit-logger' } }),
      null,
    );
  });

  it('rejects a same-layer edge (no sibling-in-layer dependencies)', () => {
    const sameLayer = blueprintFixture({
      bricks: [
        ...blueprint.bricks,
        { id: 'other-core', title: '另一个核心', layer: 'core', kind: 'local', version: '0.1.0', status: 'active' },
      ],
    });
    assert.equal(
      validateConnection(sameLayer, { from: { kind: 'brick', id: 'auth-core' }, to: { kind: 'brick', id: 'other-core' } }),
      'sameLayer',
    );
  });

  it('rejects an upward edge (a lower layer depending on a higher one)', () => {
    assert.equal(
      // config-store is L0, auth-core is L1: a bottom brick may never depend upward.
      validateConnection(blueprint, { from: { kind: 'brick', id: 'config-store' }, to: { kind: 'brick', id: 'auth-core' } }),
      'upward',
    );
  });

  it('rejects a self-edge', () => {
    assert.equal(
      validateConnection(blueprint, { from: { kind: 'brick', id: 'auth-core' }, to: { kind: 'brick', id: 'auth-core' } }),
      'self',
    );
  });

  it('rejects a duplicate edge', () => {
    // e1 (auth-core → audit-logger) already exists, so re-drawing it is a duplicate.
    assert.equal(
      validateConnection(blueprint, { from: { kind: 'brick', id: 'auth-core' }, to: { kind: 'brick', id: 'audit-logger' } }),
      'duplicate',
    );
    const withEdge = blueprintFixture({
      edges: [...blueprint.edges, { id: 'e9', from: 'api-gateway', to: 'audit-logger', contract_id: 'audit-api', version_range: '^1.0.0' }],
    });
    assert.equal(
      validateConnection(withEdge, { from: { kind: 'brick', id: 'api-gateway' }, to: { kind: 'brick', id: 'audit-logger' } }),
      'duplicate',
    );
  });

  it('allows Brick → Sibling and rejects Sibling → Brick (no reverse cross-boundary edge)', () => {
    assert.equal(
      validateConnection(blueprint, { from: { kind: 'brick', id: 'auth-core' }, to: { kind: 'sibling', id: 'sms-gateway' } }),
      null,
      'a brick may call an as-yet-uncalled sibling',
    );
    assert.equal(
      validateConnection(blueprint, { from: { kind: 'sibling', id: 'billing-system' }, to: { kind: 'brick', id: 'auth-core' } }),
      'siblingReverse',
    );
  });

  it('offers only strictly-lower bricks and siblings as drag targets', () => {
    const targets = connectableTargets(blueprint, { kind: 'brick', id: 'api-gateway' });
    const ids = targets.map((target) => target.id).sort();
    // api-gateway is L2, so every L1/L0 brick and every sibling is *layer*-legal — but auth-core is
    // already connected (e2) and billing-system already has a cross-boundary edge (e3), so both are
    // excluded as duplicates. What remains is exactly the set a drag may draw.
    assert.deepEqual(ids, ['audit-logger', 'config-store', 'sms-gateway'].sort());
    assert.ok(!ids.includes('api-gateway'));
    assert.ok(!ids.includes('auth-core'), 'an existing edge is not offered again');
  });

  it('a sibling has no legal outgoing direction (the wing never drags back into the building)', () => {
    assert.deepEqual(connectableTargets(blueprint, { kind: 'sibling', id: 'billing-system' }), []);
  });
});

describe('focus sets', () => {
  const blueprint = blueprintFixture();
  const index = indexBlueprint(blueprint);
  assert.ok(index.brickById.has('auth-core'));

  it('highlights the downstream chain and upstream dependents of a brick', () => {
    const set = focusSet(blueprint, { kind: 'brick', id: 'auth-core' });
    // auth-core → audit-logger; api-gateway → auth-core.
    assert.ok(set.has('auth-core'));
    assert.ok(set.has('audit-logger'), 'downstream dependency included');
    assert.ok(set.has('api-gateway'), 'upstream dependent included');
    assert.ok(!set.has('config-store'), 'unrelated brick is not in the chain');
  });

  it('dims only nodes outside the focus set', () => {
    const set = focusSet(blueprint, { kind: 'brick', id: 'auth-core' });
    assert.equal(isDimmed(set, 'config-store'), true);
    assert.equal(isDimmed(set, 'auth-core'), false);
    assert.equal(isDimmed(null, 'anything'), false, 'no focus ⇒ nothing is dimmed');
  });

  it('a sibling focus pulls in its callers and their dependencies', () => {
    const set = focusSet(blueprint, { kind: 'sibling', id: 'billing-system' });
    assert.ok(set.has('billing-system'));
    assert.ok(set.has('api-gateway'), 'the caller is highlighted');
    assert.ok(set.has('auth-core'), 'and the caller’s own dependency chain');
  });
});

describe('sibling optionality + mock honesty', () => {
  it('keeps the wing hidden by default when no sibling is declared', () => {
    const state = siblingWingState(blueprintWithoutSiblings(), null);
    assert.equal(state.hasSiblings, false);
    assert.equal(state.expanded, false, 'no siblings ⇒ no wing taking canvas space');
  });

  it('shows the wing by default when siblings exist, and honours an explicit user choice', () => {
    assert.equal(siblingWingState(blueprintFixture(), null).expanded, true);
    assert.equal(siblingWingState(blueprintFixture(), false).expanded, false);
    assert.equal(siblingWingState(blueprintWithoutSiblings(), true).expanded, true);
  });

  it('never reports a sibling without a mock as failing', () => {
    const noMock: Sibling = { id: 'sms', title: 'sms', kind: 'external-system', protocol: 'http' };
    assert.equal(mockHealth(noMock, null), 'none');
    // Even a stale/absent verification must not turn a mock-less sibling red.
    assert.equal(mockHealth(noMock, { ok: false }), 'none');
  });

  it('reports configured mocks by verification outcome, and unverified mocks neutrally', () => {
    const withMock = blueprintFixture().siblings[0]!;
    assert.equal(mockHealth(withMock, null), 'none', 'configured but never verified is not "ready"');
    assert.equal(mockHealth(withMock, { ok: true }), 'ready');
    assert.equal(mockHealth(withMock, { ok: false }), 'failed');
    assert.equal(mockHealth(withMock, { ok: false, reason: 'drifted' }), 'drifted');
  });
});

describe('runtime lights and badge counts', () => {
  it('distinguishes running / idle / offline', () => {
    assert.equal(runtimeLight({ supervisor_session_id: 's1' }, { state: 'running' }), 'running');
    assert.equal(runtimeLight({ supervisor_session_id: 's1' }, { state: 'idle' }), 'idle');
    assert.equal(runtimeLight({ supervisor_session_id: null }, { state: 'running' }), 'offline');
    assert.equal(runtimeLight(null, null), 'offline');
  });

  it('counts pending proposals, approvals, questions and drifted bricks', () => {
    const counts = badgeCounts({
      blueprint: blueprintFixture(),
      proposals: [{ status: 'pending' }, { status: 'approved' }, { status: 'pending' }],
      pendingApprovals: [{}, {}],
      pendingQuestions: [{}],
    });
    assert.deepEqual(counts, { approvals: 2, questions: 1, proposals: 2, drifted: 1 });
  });
});

describe('tidy layout (barycenter)', () => {
  it('is deterministic and idempotent — a second tidy changes nothing', () => {
    const blueprint = blueprintFixture();
    const first = computeTidyOrder(blueprint, []);
    const second = computeTidyOrder(blueprint, first);
    assert.deepEqual(second, first, 'tidy must converge; reshuffling on every click is a bug');
  });

  it('keeps every brick of every layer exactly once', () => {
    const blueprint = blueprintFixture();
    const order = computeTidyOrder(blueprint, []);
    const seen = order.flatMap((entry) => entry.brickIds);
    assert.equal(seen.length, blueprint.bricks.length);
    assert.deepEqual([...seen].sort(), blueprint.bricks.map((brick) => brick.id).sort());
  });

  it('pulls an upper-layer brick toward the horizontal centre of what it depends on', () => {
    // audit-logger set first (rank 0); auth-core depends on it, so auth-core must also be rank 0 in
    // its own band and must be ordered before any brick with no lower neighbour.
    const blueprint = blueprintFixture({
      bricks: [
        ...blueprintFixture().bricks,
        { id: 'loner', title: '孤立砖块', layer: 'core', kind: 'local', version: '0.1.0', status: 'active' },
      ],
    });
    const order = computeTidyOrder(blueprint, []);
    const core = order.find((entry) => entry.layerId === 'core')!;
    assert.equal(core.brickIds[0], 'auth-core', 'the connected brick leads; the neighbour-less one trails');
  });
});
