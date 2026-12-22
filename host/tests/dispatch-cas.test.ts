/**
 * Hard constraints #3 (Contract-Before-Dispatch) and #4 (dual-end CAS).
 *
 * Both are *refusal* properties, so each test first proves the happy path is reachable and then that
 * exactly one thing changes to trigger the gate. Without the happy path a permanently-broken gate
 * would look like a passing test.
 *
 * @module host/tests/dispatch-cas.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Blueprint } from '../../core/model.ts';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';

const MASTER = 'session-master';

async function harnessWithContract(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
  return h;
}

/** Revision discovered from the live blueprint (never hardcoded, which CAS would punish). */
function revisionOf(h: Harness): number {
  return h.handle.service.readBlueprint().revision;
}

describe('hard constraint #3 — Contract-Before-Dispatch', () => {
  it('refuses dispatch while a related contract is still draft', async () => {
    const h = await harnessWithContract();
    try {
      // Define (but do not freeze) the contract and the edge that binds the brick to it.
      const defined = (await h.call(
        'brick_define_contract',
        {
          contract: {
            id: 'foundation-api',
            provider: 'foundation',
            version: '1.0.0',
            kind: 'http',
            spec_path: 'contracts/foundation__api.yaml',
            status: 'draft',
          },
          base_revision: revisionOf(h),
        },
        MASTER,
      )) as { outcome: { kind: string } };
      assert.equal(defined.outcome.kind, 'applied', 'the contract definition itself should apply');

      // A *consumer* brick whose edge binds the draft contract. The gate is edge-based by design:
      // defining an unconsumed contract must not block the provider's own dispatch.
      await h.call('brick_upsert_brick', {
        brick: {
          id: 'gateway',
          title: 'Gateway',
          layer: 'L1',
          kind: 'local',
          path: 'bricks/gateway',
          version: '0.1.0',
          status: 'active',
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_set_edge', {
        edge: { id: 'e1', from: 'gateway', to: 'foundation', contract_id: 'foundation-api', version_range: '^1.0.0' },
        base_revision: revisionOf(h),
      }, MASTER);

      const result = (await h.call(
        'brick_dispatch_directive',
        { brick_id: 'gateway', title: 'Build it', instructions: 'Consume the API.' },
        MASTER,
      )) as { ok?: boolean; code?: string; details?: { blocks?: unknown[] } };

      assert.equal(result.ok, false, 'dispatch must be refused while the contract is draft');
      assert.equal(result.code, 'CONTRACT_NOT_FROZEN');
      assert.ok(Array.isArray(result.details?.blocks) && result.details!.blocks!.length > 0);
    } finally {
      h.dispose();
    }
  });

  it('refuses dispatch when the contract has an edge but was never frozen (no spec_hash)', async () => {
    const h = await harnessWithContract();
    try {
      await h.call('brick_upsert_brick', {
        brick: {
          id: 'gateway',
          title: 'Gateway',
          layer: 'L1',
          kind: 'local',
          path: 'bricks/gateway',
          version: '0.1.0',
          status: 'active',
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_define_contract', {
        contract: {
          id: 'foundation-api',
          provider: 'foundation',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/foundation__api.yaml',
          status: 'frozen',
          // deliberately no spec_hash — a "frozen" label alone must not satisfy the gate
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_set_edge', {
        edge: { id: 'e1', from: 'gateway', to: 'foundation', contract_id: 'foundation-api', version_range: '^1.0.0' },
        base_revision: revisionOf(h),
      }, MASTER);

      const result = (await h.call(
        'brick_dispatch_directive',
        { brick_id: 'gateway', title: 'Build gateway', instructions: 'Implement it.' },
        MASTER,
      )) as { ok?: boolean; code?: string };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'CONTRACT_NOT_FROZEN');
    } finally {
      h.dispose();
    }
  });

  it('allows dispatch once the contract is frozen, and writes the directive artifact', async () => {
    const h = await harnessWithContract();
    try {
      await h.call('brick_define_contract', {
        contract: {
          id: 'foundation-api',
          provider: 'foundation',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/foundation__api.yaml',
          verify_cmd: 'node -e "process.exit(0)"',
          status: 'draft',
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_set_edge', {
        edge: { id: 'e1', from: 'foundation', to: 'foundation', contract_id: 'foundation-api', version_range: '^1.0.0' },
        base_revision: revisionOf(h),
      }, MASTER).catch(() => undefined); // self-edge is illegal; exercise the provider path below instead

      const frozen = (await h.call('brick_freeze_contract', { contract_id: 'foundation-api', base_revision: revisionOf(h) }, MASTER)) as {
        ok?: boolean;
        specHash?: string;
        code?: string;
      };
      assert.equal(frozen.ok, undefined); // success returns the raw shape
      assert.match(String(frozen.specHash), /^sha256:[0-9a-f]{64}$/);

      const result = (await h.call(
        'brick_dispatch_directive',
        { brick_id: 'foundation', title: 'Build it', instructions: 'Implement the API.' },
        MASTER,
      )) as { directPath?: string; directivePath?: string; code?: string; ok?: boolean };

      assert.equal(result.ok, undefined, `expected success, got ${JSON.stringify(result)}`);
      const directivePath = result.directivePath!;
      assert.match(directivePath, /^\.dsh-bricks\/\.dsh-brick\/directives\/dir-\d{4}\.md$/);
      assert.ok(existsSync(join(h.root, directivePath)), 'directive markdown must be written to disk');
      const text = readFileSync(join(h.root, directivePath), 'utf8');
      assert.match(text, /foundation-api/, 'the directive must snapshot the contract list');
      assert.match(text, /Acceptance checklist/);
    } finally {
      h.dispose();
    }
  });

  it('refuses dispatch when the spec file drifts after freezing', async () => {
    const h = await harnessWithContract();
    try {
      await h.call('brick_define_contract', {
        contract: {
          id: 'foundation-api',
          provider: 'foundation',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/foundation__api.yaml',
          status: 'draft',
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_freeze_contract', { contract_id: 'foundation-api', base_revision: revisionOf(h) }, MASTER);

      // Bind a consumer so the contract is actually dispatch-relevant (the gate is edge-based),
      // prove dispatch succeeds, then mutate the spec behind the frozen hash.
      await h.call('brick_upsert_brick', {
        brick: {
          id: 'gateway',
          title: 'Gateway',
          layer: 'L1',
          kind: 'local',
          path: 'bricks/gateway',
          version: '0.1.0',
          status: 'active',
        },
        base_revision: revisionOf(h),
      }, MASTER);
      await h.call('brick_set_edge', {
        edge: { id: 'e1', from: 'gateway', to: 'foundation', contract_id: 'foundation-api', version_range: '^1.0.0' },
        base_revision: revisionOf(h),
      }, MASTER);

      const beforeDrift = (await h.call(
        'brick_dispatch_directive',
        { brick_id: 'gateway', title: 'Build it', instructions: 'Consume the API.' },
        MASTER,
      )) as { ok?: boolean; directivePath?: string };
      assert.equal(beforeDrift.ok, undefined, 'dispatch must succeed while the frozen contract is intact');

      // Now mutate the spec behind the hash: the frozen contract no longer matches the file on disk.
      writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: CHANGED\n');

      const result = (await h.call(
        'brick_dispatch_directive',
        { brick_id: 'gateway', title: 'Build it again', instructions: 'Consume the API.' },
        MASTER,
      )) as { ok?: boolean; code?: string };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'CONTRACT_NOT_FROZEN');
    } finally {
      h.dispose();
    }
  });
});

describe('hard constraint #4 — dual-end CAS', () => {
  it('rejects a stale base_revision with REVISION_CONFLICT and a revision-range summary', async () => {
    const h = await harnessWithContract();
    try {
      const stale = revisionOf(h);
      // Advance the revision behind the caller's back (as a UI canvas edit would).
      await h.call('brick_set_layers', {
        layers: [
          { id: 'L0', level: 0, title: 'Foundation' },
          { id: 'L1', level: 1, title: 'Core' },
          { id: 'L2', level: 2, title: 'Application' },
        ],
        base_revision: stale,
      }, MASTER);

      const result = (await h.call('brick_set_layers', {
        layers: [{ id: 'L0', level: 0, title: 'Renamed' }],
        base_revision: stale,
      }, MASTER)) as { ok?: boolean; code?: string; details?: { expected?: number; actual?: number; changes?: unknown } };

      assert.equal(result.ok, false);
      assert.equal(result.code, 'REVISION_CONFLICT');
      assert.equal(result.details?.expected, stale);
      assert.equal(result.details?.actual, stale + 1);
      assert.ok(result.details?.changes !== undefined, 'the conflict must carry the change summary for re-alignment');
    } finally {
      h.dispose();
    }
  });

  it('leaves the blueprint byte-identical after a CAS rejection (zero side effects)', async () => {
    const h = await harnessWithContract();
    try {
      const file = join(h.root, '.dsh-bricks/blueprint.yaml');
      await h.call('brick_set_layers', {
        layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
        base_revision: revisionOf(h),
      }, MASTER);
      const before = readFileSync(file, 'utf8');

      const stale = revisionOf(h) - 1;
      const result = (await h.call('brick_set_layers', {
        layers: [{ id: 'X', level: 5, title: 'Broken' }],
        base_revision: stale,
      }, MASTER)) as { code?: string };

      assert.equal(result.code, 'REVISION_CONFLICT');
      assert.equal(readFileSync(file, 'utf8'), before, 'a refused write must not touch blueprint.yaml');
    } finally {
      h.dispose();
    }
  });

  it('applies the write when base_revision matches', async () => {
    const h = await harnessWithContract();
    try {
      const before = revisionOf(h);
      const result = (await h.call('brick_set_layers', {
        layers: [
          { id: 'L0', level: 0, title: 'Foundation' },
          { id: 'L1', level: 1, title: 'Core' },
        ],
        base_revision: before,
      }, MASTER)) as { revision?: number; outcome?: { kind: string } };
      assert.equal(result.outcome?.kind, 'applied');
      assert.equal(result.revision, before + 1);
    } finally {
      h.dispose();
    }
  });

  it('routes a destructive change to a proposal instead of writing (edit_mode proposal-on-breaking)', async () => {
    const h = await harnessWithContract();
    try {
      const before = revisionOf(h);
      const result = (await h.call('brick_remove_brick', { brick_id: 'foundation', base_revision: before }, MASTER)) as {
        outcome?: { kind: string; proposal?: { status: string } };
      };
      assert.equal(result.outcome?.kind, 'proposal');
      assert.equal(result.outcome?.proposal?.status, 'pending');
      assert.equal(revisionOf(h), before, 'a destructive change must not bump the revision until approved');
    } finally {
      h.dispose();
    }
  });

  it('keeps the engine as the single validator: an illegal layer topology is refused', async () => {
    const h = await harnessWithContract();
    try {
      const before = revisionOf(h);
      const result = (await h.call('brick_set_layers', {
        // duplicate levels violate strict bottom-up ordering
        layers: [
          { id: 'L0', level: 0, title: 'A' },
          { id: 'L1', level: 0, title: 'B' },
        ],
        base_revision: before,
      }, MASTER)) as { ok?: boolean; code?: string };
      assert.equal(result.ok, false);
      assert.match(String(result.code), /VALIDATION_FAILED|INVALID_INPUT/);
      assert.equal(revisionOf(h), before);
    } finally {
      h.dispose();
    }
  });
});

describe('blueprint shape guards', () => {
  it('zero-sibling structures are first-class (no mocks/ required, no reminder)', async () => {
    const h = await harnessWithContract();
    try {
      const blueprint = h.handle.service.readBlueprint() as Blueprint;
      assert.equal(blueprint.siblings.length, 0);
      assert.equal(existsSync(join(h.root, 'mocks')), false, 'mocks/ must stay optional for a zero-sibling structure');
      const report = h.handle.service.evaluateDispatch('foundation');
      assert.equal(report.dispatchable, true);
      assert.equal(report.mockReminders.length, 0);
    } finally {
      h.dispose();
    }
  });
});
