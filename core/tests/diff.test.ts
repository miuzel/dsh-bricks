/**
 * Directed regression coverage for `core/diff.ts` (g-002 review item 5):
 * destructive-change classification must match DESIGN.md §3.2 / §4.2.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { diffBlueprints } from '../diff.ts';
import type { Blueprint } from '../model.ts';
import { makeBlueprint } from './fixtures.ts';

function withContract(bp: Blueprint, id: string, patch: Record<string, unknown>): Blueprint {
  return {
    ...bp,
    contracts: bp.contracts.map((c) => (c.id === id ? ({ ...c, ...patch } as Blueprint['contracts'][number]) : c)),
  };
}

function withBrick(bp: Blueprint, id: string, patch: Record<string, unknown>): Blueprint {
  return {
    ...bp,
    bricks: bp.bricks.map((b) => (b.id === id ? ({ ...b, ...patch } as Blueprint['bricks'][number]) : b)),
  };
}

function withEdge(bp: Blueprint, id: string, patch: Record<string, unknown>): Blueprint {
  return {
    ...bp,
    edges: bp.edges.map((e) => (e.id === id ? ({ ...e, ...patch } as Blueprint['edges'][number]) : e)),
  };
}

/** Flatten the diff into `${kind}:${entityId}` -> destructive, for compact assertions. */
function verdicts(bp: Blueprint, next: Blueprint): Map<string, boolean> {
  const diff = diffBlueprints(bp, next);
  const out = new Map<string, boolean>();
  for (const c of diff.changes) out.set(`${c.kind}:${c.entityId}`, c.destructive);
  return out;
}

describe('core/diff: frozen contract changes are destructive (DESIGN §3.2)', () => {
  const base = makeBlueprint(); // every contract frozen

  it('frozen -> breaking with an UNCHANGED version is destructive', () => {
    const next = withContract(base, 'auth/token', { status: 'breaking' });
    const v = verdicts(base, next);
    assert.equal(v.get('contract_status_changed:auth/token'), true);
    assert.equal(diffBlueprints(base, next).breakingContractIds.includes('auth/token'), true);
  });

  it('every semantic field change on a frozen contract is destructive', () => {
    const patches: Record<string, unknown>[] = [
      { spec_path: 'contracts/other.md' },
      { spec_hash: 'sha256:rotated' },
      { provider: 'gateway' },
      { version: '1.3.0' }, // minor bump, same major
      { kind: 'grpc' },
      { verify_cmd: 'pnpm test:new' },
      { verify_cwd: 'brick' },
    ];
    for (const patch of patches) {
      const field = Object.keys(patch)[0]!;
      const next = withContract(base, 'auth/token', patch);
      const diff = diffBlueprints(base, next);
      assert.equal(diff.destructive, true, `${field} change must be destructive`);
      assert.ok(diff.breakingContractIds.includes('auth/token'), `${field} must break auth/token`);
    }
  });

  it('retiring a frozen contract to deprecated is NOT destructive (sanctioned retirement)', () => {
    const next = withContract(base, 'audit/log', { status: 'deprecated' });
    // Drop the edge that references it, otherwise validation would object elsewhere.
    const also = { ...next, edges: next.edges.filter((e) => e.contract_id !== 'audit/log') };
    const diff = diffBlueprints(base, also);
    assert.equal(diff.breakingContractIds.includes('audit/log'), false);
  });

  it('draft -> frozen is not destructive (nothing has been built against it yet)', () => {
    const fromDraft = withContract(base, 'auth/token', { status: 'draft', spec_hash: undefined });
    const diff = diffBlueprints(fromDraft, base);
    assert.equal(diff.breakingContractIds.includes('auth/token'), false);
  });
});

describe('core/diff: edge topology changes are destructive', () => {
  const base = makeBlueprint();

  it('rewiring from / to / contract_id / version_range is destructive', () => {
    // e-billing-auth is billing -> auth on auth/token ^1.2.0; each patch below really changes it.
    for (const patch of [
      { from: 'gateway' },
      { to: 'audit' },
      { contract_id: 'audit/log' },
      { version_range: '^1.3.0' },
    ]) {
      const field = Object.keys(patch)[0]!;
      const next = withEdge(base, 'e-billing-auth', patch);
      const v = verdicts(base, next);
      assert.equal(v.get('edge_modified:e-billing-auth'), true, `edge ${field} change must be destructive`);
    }
  });

  it('a purely cosmetic edge edit (note) stays non-destructive', () => {
    const next = withEdge(base, 'e-billing-auth', { note: 'doc only' });
    const v = verdicts(base, next);
    assert.equal(v.get('edge_modified:e-billing-auth'), false);
  });
});

describe('core/diff: brick architecture vs. operational status moves', () => {
  const base = makeBlueprint();

  it('changing layer or kind is destructive (architectural boundary)', () => {
    for (const patch of [{ layer: 'core' }, { kind: 'external-published' }]) {
      const field = Object.keys(patch)[0]!;
      const next = withBrick(base, 'billing', patch);
      const v = verdicts(base, next);
      assert.equal(v.get('brick_modified:billing'), true, `brick ${field} change must be destructive`);
    }
  });

  it('legal operational / rework status moves are NOT destructive (state machine gates them)', () => {
    // verifying -> active (send back for fixes), ready -> drifted, active -> blocked.
    const moves: [string, string, string][] = [
      ['gateway', 'scaffolded', 'active'],
      ['auth', 'ready', 'drifted'],
      ['billing', 'active', 'blocked'],
    ];
    for (const [brickId, from, to] of moves) {
      const before = withBrick(base, brickId, { status: from });
      const after = withBrick(base, brickId, { status: to });
      const v = verdicts(before, after);
      assert.equal(v.get(`brick_modified:${brickId}`), false, `${from} -> ${to} must not be destructive`);
    }
    // specifically `verifying -> active`
    const verifying = withBrick(base, 'gateway', { status: 'verifying' });
    const backToActive = withBrick(verifying, 'gateway', { status: 'active' });
    assert.equal(verdicts(verifying, backToActive).get('brick_modified:gateway'), false);
  });

  it('rank was the old (wrong) signal: drifting a low rank brick is not destructive', () => {
    const before = withBrick(base, 'gateway', { status: 'ready' });
    const after = withBrick(before, 'gateway', { status: 'drifted' });
    const diff = diffBlueprints(before, after);
    assert.equal(diff.destructive, false);
    assert.ok(diff.affectedBrickIds.includes('gateway'), 'still recorded as affected for bookkeeping');
  });
});
