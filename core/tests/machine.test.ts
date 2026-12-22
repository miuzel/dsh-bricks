import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCKABLE_BRICK_STATUSES,
  BRICK_TRANSITIONS,
  CONTRACT_TRANSITIONS,
  DRIFTABLE_BRICK_STATUSES,
  POST_SCAFFOLD_BRICK_STATUSES,
  assertBrickTransition,
  assertContractTransition,
  assertContractsFrozenForDispatch,
  canTransitionBrick,
  canTransitionContract,
  evaluateContractDispatch,
  legalRecoveryTargets,
} from '../machine.ts';
import { BricksError } from '../errors.ts';
import {
  BRICK_STATUSES,
  CONTRACT_STATUSES,
  type Blueprint,
  type BrickStatus,
  type ContractStatus,
} from '../model.ts';
import { makeBlueprint } from './fixtures.ts';

function expectBricksError(fn: () => unknown, code: string): BricksError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BricksError, `expected BricksError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected a BricksError to be thrown');
}

describe('core/machine: Brick lifecycle closed set', () => {
  it('covers exactly the model BRICK_STATUSES closed set', () => {
    assert.deepEqual(Object.keys(BRICK_TRANSITIONS).sort(), [...BRICK_STATUSES].sort());
    // No transition ever points outside the closed set.
    for (const [from, targets] of Object.entries(BRICK_TRANSITIONS)) {
      for (const to of targets) {
        assert.ok(
          (BRICK_STATUSES as readonly string[]).includes(to),
          `${from} -> ${to} is outside the closed set`,
        );
      }
    }
  });

  it('accepts every declared legal transition', () => {
    for (const [from, targets] of Object.entries(BRICK_TRANSITIONS)) {
      for (const to of targets) {
        const result = assertBrickTransition({
          from: from as BrickStatus,
          to,
          ...(to === 'blocked' ? { reason: 'blocked for test' } : {}),
        });
        assert.equal(result.from, from);
        assert.equal(result.to, to);
        if (to === 'blocked') {
          assert.equal(result.blockedFrom, from, 'entering blocked records blocked_from');
          assert.equal(result.reason, 'blocked for test');
        }
      }
    }
  });

  it('encodes the DESIGN §3.1 edges exactly — the whole closed table, edge for edge', () => {
    // Transcribed verbatim from DESIGN.md §3.1; any drift from the design document fails here.
    const designEdges: Record<BrickStatus, readonly BrickStatus[]> = {
      proposed: ['scaffolded', 'archived'],
      scaffolded: ['active', 'blocked'],
      active: ['verifying', 'drifted', 'blocked'],
      verifying: ['ready', 'active', 'blocked'],
      ready: ['integrated', 'published', 'drifted', 'archived'],
      integrated: ['published', 'drifted'],
      published: [],
      drifted: ['active'],
      archived: [],
      blocked: [],
    };
    for (const status of BRICK_STATUSES) {
      assert.deepEqual([...BRICK_TRANSITIONS[status]].sort(), [...designEdges[status]].sort(), `edges out of "${status}"`);
    }
    assert.deepEqual(Object.keys(BRICK_TRANSITIONS).sort(), Object.keys(designEdges).sort());
  });

  it('B1: rejects edges DESIGN §3.1 does not draw (published->drifted, ->blocked from non-blockable states)', () => {
    // Review rev-att-001-01 measured these as wrongly accepted before the fix.
    const rejected: [BrickStatus, BrickStatus][] = [
      ['published', 'drifted'],
      ['published', 'active'],
      ['proposed', 'blocked'],
      ['ready', 'blocked'],
      ['integrated', 'blocked'],
      ['drifted', 'blocked'],
    ];
    for (const [from, to] of rejected) {
      // A non-empty reason is supplied so the rejection can only come from the closed table,
      // never from the "blocked requires a reason" precondition.
      const err = expectBricksError(
        () => assertBrickTransition({ from, to, reason: 'attempted' }),
        'INVALID_TRANSITION',
      );
      assert.equal(err.details['from'], from);
      assert.equal(err.details['to'], to);
      assert.equal(canTransitionBrick({ from, to, reason: 'attempted' }), false);
    }
    // Only scaffolded / active / verifying are blockable, and abbreviated design edges are gone.
    assert.deepEqual([...BLOCKABLE_BRICK_STATUSES].sort(), ['active', 'scaffolded', 'verifying']);
  });

  it('accepts exactly the §3.1 positive edges and nothing more', () => {
    const positive: [BrickStatus, BrickStatus][] = [
      ['proposed', 'scaffolded'],
      ['proposed', 'archived'],
      ['scaffolded', 'active'],
      ['scaffolded', 'blocked'],
      ['active', 'verifying'],
      ['active', 'drifted'],
      ['active', 'blocked'],
      ['verifying', 'ready'],
      ['verifying', 'active'],
      ['verifying', 'blocked'],
      ['ready', 'integrated'],
      ['ready', 'published'],
      ['ready', 'drifted'],
      ['ready', 'archived'],
      ['integrated', 'published'],
      ['integrated', 'drifted'],
      ['drifted', 'active'],
    ];
    for (const [from, to] of positive) {
      assert.ok(canTransitionBrick({ from, to, reason: 'r' }), `${from} -> ${to} must be legal`);
    }
    // Exhaustive: every (from, to) pair outside §3.1 (and outside blocked-recovery) is rejected.
    const allowed = new Set(positive.map(([f, t]) => `${f}->${t}`));
    for (const from of BRICK_STATUSES) {
      if (from === 'blocked') continue;
      for (const to of BRICK_STATUSES) {
        if (from === to) continue;
        const expected = allowed.has(`${from}->${to}`);
        assert.equal(
          canTransitionBrick({ from, to, reason: 'r' }),
          expected,
          `${from} -> ${to} should be ${expected ? 'legal' : 'illegal'}`,
        );
      }
    }
  });

  it('rejects illegal transitions with INVALID_TRANSITION and zero side effects', () => {
    const illegal: [BrickStatus, BrickStatus][] = [
      ['proposed', 'active'],
      ['proposed', 'ready'],
      ['scaffolded', 'verifying'],
      ['active', 'ready'],
      ['verifying', 'published'],
      ['integrated', 'archived'],
      ['published', 'active'],
      ['drifted', 'verifying'],
      ['archived', 'active'],
    ];
    for (const [from, to] of illegal) {
      const input = { from, to } as const;
      const snapshot = JSON.stringify(input);
      const err = expectBricksError(() => assertBrickTransition(input), 'INVALID_TRANSITION');
      assert.equal(err.details['from'], from);
      assert.equal(err.details['to'], to);
      assert.equal(JSON.stringify(input), snapshot, 'input must not be mutated');
      assert.equal(canTransitionBrick(input), false);
    }
  });

  it('forbids self-transitions and unknown statuses', () => {
    expectBricksError(() => assertBrickTransition({ from: 'active', to: 'active' }), 'INVALID_TRANSITION');
    expectBricksError(
      () => assertBrickTransition({ from: 'nope' as BrickStatus, to: 'active' }),
      'INVALID_INPUT',
    );
    expectBricksError(
      () => assertBrickTransition({ from: 'active', to: 'nope' as BrickStatus }),
      'INVALID_INPUT',
    );
  });

  it('requires a non-empty reason to enter blocked and records blocked_from', () => {
    for (const missing of [undefined, '', '   ']) {
      const err = expectBricksError(
        () => assertBrickTransition({ from: 'active', to: 'blocked', reason: missing }),
        'INVALID_TRANSITION',
      );
      assert.match(err.message, /reason/);
    }
    const ok = assertBrickTransition({ from: 'verifying', to: 'blocked', reason: '  blocked on upstream  ' });
    assert.equal(ok.blockedFrom, 'verifying');
    assert.equal(ok.reason, 'blocked on upstream');
  });

  it('recovers blocked -> recorded blocked_from only', () => {
    assert.deepEqual(legalRecoveryTargets('active'), ['active']);
    // Fail closed: without a recorded origin any recovery is refused.
    assert.deepEqual(legalRecoveryTargets(null), []);
    assert.deepEqual(legalRecoveryTargets(undefined), []);
    // An origin that can never block is not a legal recovery target.
    assert.deepEqual(legalRecoveryTargets('archived'), []);
    const ok = assertBrickTransition({ from: 'blocked', to: 'active', blockedFrom: 'active' });
    assert.equal(ok.resumedFrom, 'blocked');
    assert.equal(ok.blockedFrom, null);

    expectBricksError(
      () => assertBrickTransition({ from: 'blocked', to: 'ready', blockedFrom: 'active' }),
      'INVALID_TRANSITION',
    );
    // Without a recorded origin we cannot prove legality => reject.
    expectBricksError(
      () => assertBrickTransition({ from: 'blocked', to: 'active' }),
      'INVALID_TRANSITION',
    );
    for (const target of ['proposed', 'scaffolded', 'verifying', 'integrated', 'drifted'] as const) {
      expectBricksError(
        () => assertBrickTransition({ from: 'blocked', to: target }),
        'INVALID_TRANSITION',
      );
    }
  });

  it('classifies post-scaffold statuses and driftable consumers', () => {
    assert.deepEqual(POST_SCAFFOLD_BRICK_STATUSES, [
      'scaffolded',
      'active',
      'verifying',
      'ready',
      'integrated',
      'published',
      'drifted',
      'blocked',
    ]);
    assert.deepEqual(DRIFTABLE_BRICK_STATUSES, ['active', 'ready', 'integrated']);
    assert.ok(!POST_SCAFFOLD_BRICK_STATUSES.includes('proposed'));
    assert.ok(!POST_SCAFFOLD_BRICK_STATUSES.includes('archived'));
  });
});

describe('core/machine: Contract state machine', () => {
  it('covers exactly the model CONTRACT_STATUSES closed set', () => {
    assert.deepEqual(Object.keys(CONTRACT_TRANSITIONS).sort(), [...CONTRACT_STATUSES].sort());
    for (const [from, targets] of Object.entries(CONTRACT_TRANSITIONS)) {
      for (const to of targets) {
        assert.ok((CONTRACT_STATUSES as readonly string[]).includes(to), `${from} -> ${to}`);
      }
    }
  });

  it('encodes DESIGN §3.2 transitions', () => {
    assert.deepEqual(CONTRACT_TRANSITIONS.draft, ['frozen', 'deprecated']);
    assert.deepEqual(CONTRACT_TRANSITIONS.frozen, ['breaking', 'deprecated']);
    assert.deepEqual(CONTRACT_TRANSITIONS.breaking, ['frozen', 'deprecated']);
  });

  it('accepts legal and rejects illegal contract transitions', () => {
    const legal: [ContractStatus, ContractStatus][] = [
      ['draft', 'frozen'],
      ['draft', 'deprecated'],
      ['frozen', 'breaking'],
      ['frozen', 'deprecated'],
      ['breaking', 'frozen'],
    ];
    for (const [from, to] of legal) assert.ok(canTransitionContract({ from, to }), `${from}->${to}`);

    const illegal: [ContractStatus, ContractStatus][] = [
      ['draft', 'breaking'],
      ['frozen', 'draft'],
      ['breaking', 'draft'],
      ['deprecated', 'breaking'],
      ['frozen', 'frozen'],
    ];
    for (const [from, to] of illegal) {
      expectBricksError(() => assertContractTransition({ from, to }), 'INVALID_TRANSITION');
      assert.equal(canTransitionContract({ from, to }), false);
    }
  });
});

describe('core/machine: Contract-Before-Dispatch', () => {
  function withContract(
    blueprint: Blueprint,
    id: string,
    patch: Partial<Blueprint['contracts'][number]>,
  ): Blueprint {
    return {
      ...blueprint,
      contracts: blueprint.contracts.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    };
  }

  it('allows dispatch when every related contract is frozen with a spec_hash', () => {
    const report = evaluateContractDispatch(makeBlueprint(), 'billing');
    assert.equal(report.dispatchable, true);
    assert.deepEqual(report.blocks, []);
    assert.deepEqual([...report.readyContractIds].sort(), ['auth/token', 'billing/invoice', 'payment/checkout']);
    assert.ok(!expectThrows(() => assertContractsFrozenForDispatch(makeBlueprint(), 'billing')));
  });

  function expectThrows(fn: () => unknown): boolean {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  }

  it('rejects a draft contract as provider or consumer (CONTRACT_NOT_FROZEN)', () => {
    const draftConsumer = withContract(makeBlueprint(), 'auth/token', { status: 'draft' });
    // `billing` consumes auth/token.
    const err = expectBricksError(() => assertContractsFrozenForDispatch(draftConsumer, 'billing'), 'CONTRACT_NOT_FROZEN');
    const blocks = err.details['blocks'] as { contractId: string; reason: string; role: string }[];
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.contractId, 'auth/token');
    assert.equal(blocks[0]!.reason, 'not-frozen');
    assert.equal(blocks[0]!.role, 'consumer');

    // Same contract blocks the *provider* brick too.
    const providerErr = expectBricksError(
      () => assertContractsFrozenForDispatch(draftConsumer, 'auth'),
      'CONTRACT_NOT_FROZEN',
    );
    assert.equal((providerErr.details['blocks'] as { role: string }[])[0]!.role, 'provider');
  });

  it('rejects breaking and deprecated contracts', () => {
    for (const status of ['breaking', 'deprecated'] as const) {
      const bp = withContract(makeBlueprint(), 'billing/invoice', { status });
      expectBricksError(() => assertContractsFrozenForDispatch(bp, 'gateway'), 'CONTRACT_NOT_FROZEN');
    }
  });

  it('rejects a frozen contract that is missing spec_hash', () => {
    const bp = makeBlueprint();
    const withoutHash = {
      ...bp,
      contracts: bp.contracts.map((c) => (c.id === 'auth/token' ? { id: c.id, provider: c.provider, version: c.version, kind: c.kind, spec_path: c.spec_path, status: c.status } : c)),
    } as unknown as Blueprint;
    const report = evaluateContractDispatch(withoutHash, 'billing');
    assert.equal(report.dispatchable, false);
    assert.equal(report.blocks[0]!.reason, 'missing-spec-hash');
  });

  it('rejects spec file drift through readSpecHash hook', () => {
    const report = evaluateContractDispatch(makeBlueprint(), 'billing', {
      readSpecHash: (c) => (c.id === 'auth/token' ? 'sha256:changed' : c.spec_hash ?? null),
    });
    assert.equal(report.dispatchable, false);
    assert.deepEqual(report.blocks.map((b) => b.reason), ['spec-hash-mismatch']);
  });

  it('reports a missing spec file through readSpecHash hook', () => {
    const report = evaluateContractDispatch(makeBlueprint(), 'billing', {
      readSpecHash: (c) => (c.id === 'auth/token' ? null : c.spec_hash ?? null),
    });
    assert.equal(report.dispatchable, false);
    assert.deepEqual(report.blocks.map((b) => b.reason), ['spec-file-missing']);
  });

  it('pure evaluation is side-effect free on the blueprint object', () => {
    const bp = makeBlueprint();
    const snapshot = JSON.stringify(bp);
    evaluateContractDispatch(withContract(bp, 'auth/token', { status: 'draft' }), 'billing');
    assert.equal(JSON.stringify(bp), snapshot);
  });

  it('throws INVALID_INPUT for an unknown brick', () => {
    expectBricksError(() => evaluateContractDispatch(makeBlueprint(), 'ghost'), 'INVALID_INPUT');
  });

  // --- Sibling / mock optionality -----------------------------------------
  it('zero siblings: dispatch works and yields no mock reminders', () => {
    const bp = makeBlueprint({ scenario: 'no-siblings' });
    assert.deepEqual(bp.siblings, []);
    const report = evaluateContractDispatch(bp, 'billing');
    assert.equal(report.dispatchable, true);
    assert.deepEqual(report.mockReminders, []);
  });

  it('mockless sibling: dependency on its contract is allowed, with no reminder', () => {
    const bp = makeBlueprint({ scenario: 'mockless' });
    assert.equal(bp.siblings[0]!.mock, undefined);
    const report = evaluateContractDispatch(bp, 'billing');
    assert.equal(report.dispatchable, true);
    assert.deepEqual(report.mockReminders, []);
  });

  it('sibling WITH mock: dispatch allowed and a mock-alignment reminder is attached', () => {
    const report = evaluateContractDispatch(makeBlueprint({ scenario: 'with-mock' }), 'billing');
    assert.equal(report.dispatchable, true);
    assert.equal(report.mockReminders.length, 1);
    const reminder = report.mockReminders[0]!;
    assert.equal(reminder.siblingId, 'payment-gw');
    assert.equal(reminder.mockPath, 'mocks/payment-gw');
    assert.equal(reminder.verifyCmd, 'pnpm test:mock:payment-gw');
    assert.deepEqual(reminder.contractIds, ['payment/checkout']);
  });

  it('sibling WITH mock whose contract is draft: blocked, reproduction includes reminder', () => {
    const bp = withContract(makeBlueprint({ scenario: 'with-mock' }), 'payment/checkout', { status: 'draft' });
    const err = expectBricksError(() => assertContractsFrozenForDispatch(bp, 'billing'), 'CONTRACT_NOT_FROZEN');
    const reminders = err.details['mockReminders'] as { siblingId: string }[];
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0]!.siblingId, 'payment-gw');
  });

  it('brick without related edges is trivially dispatchable', () => {
    const bp = makeBlueprint();
    const lonely: Blueprint = {
      ...bp,
      bricks: [
        ...bp.bricks,
        { id: 'loner', title: 'Loner', layer: 'foundation', kind: 'local', path: 'bricks/loner', version: '1.0.0', status: 'proposed' },
      ],
    };
    const report = evaluateContractDispatch(lonely, 'loner');
    assert.equal(report.dispatchable, true);
    assert.deepEqual(report.readyContractIds, []);
  });
});
