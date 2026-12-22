/**
 * Loop ② — strict bottom-up layering and the Sibling boundary, as **hard interception**.
 *
 * Every negative control here asserts the same three things, which together are what "hard
 * interception" means and what a softer "returned an error string" test would miss:
 *
 *   1. the call is refused with the documented stable code;
 *   2. the blueprint file on disk is **byte-identical** afterwards (zero side effects);
 *   3. the event log and the revision are unchanged (no phantom commit, no phantom proposal).
 *
 * The legal half of the loop is asserted in the same run, so a suite that "passes" by refusing
 * everything cannot be green.
 *
 * @module e2e/mini-ledger/loop2-layering
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

import { validateBlueprint } from '../../core/index.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  makeMiniLedgerBlueprint,
  masterFiles,
  outcomeOf,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

interface Booted {
  readonly host: E2EHost;
}

async function boot(): Promise<Booted> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');
  return { host };
}

/** Everything that must not move when a write is refused. */
interface Footprint {
  readonly blueprint: string;
  readonly revision: number;
  readonly events: string;
}

function footprint(host: E2EHost): Footprint {
  return {
    blueprint: readText(host.root, '.dsh-bricks/blueprint.yaml'),
    revision: host.handle.service.readBlueprint().revision,
    events: readText(host.root, '.dsh-bricks/.dsh-brick/events.jsonl'),
  };
}

/** Assert a refused call left no trace, and that it failed for the documented reason. */
function assertRefusedWithNoSideEffects(
  before: Footprint,
  after: Footprint,
  result: Record<string, unknown>,
  code: string,
): void {
  assert.equal(result['ok'], false, `expected refusal, got ${JSON.stringify(result).slice(0, 400)}`);
  assert.equal(result['code'], code);
  assert.equal(after.blueprint, before.blueprint, 'blueprint.yaml changed on a refused write');
  assert.equal(after.revision, before.revision, 'revision moved on a refused write');
  assert.equal(after.events, before.events, 'event log changed on a refused write');
}

describe('loop 2 — layering and boundary hard interception', () => {
  it('accepts the legal mini-ledger graph: strictly downward internal edges + Brick -> Sibling', async () => {
    const { host } = await boot();
    try {
      // Every edge was declared through `brick_init`; the engine's own relation validator must agree
      // it is legal (this is the same `validateBlueprint` the CLI/example entry point uses).
      const bp = host.handle.service.readBlueprint();
      const verdict = validateBlueprint(bp);
      assert.equal(verdict.valid, true, JSON.stringify(verdict.diagnostics));

      // `brick_validate` is the *drift* diagnosis: a freshly initialized repo has nothing to report.
      const diagnosis = asRecord(await host.call(MASTER, 'brick_validate'));
      assert.equal(diagnosis['ok'], true);
      assert.deepEqual(diagnosis['driftedBrickIds'], []);
      assert.deepEqual(diagnosis['invalidatedSiblingMocks'], []);

      const state = asRecord(await host.call(MASTER, 'brick_get_blueprint'));
      const edges = (asRecord(state['blueprint'])['edges'] as { from: string; to: string; id: string }[]).map((e) => e.id);
      assert.deepEqual(edges.sort(), ['e-cli-engine', 'e-cli-fx', 'e-engine-money']);
    } finally {
      host.dispose();
    }
  });

  it('refuses a SAME-LAYER dependency (SAME_LAYER_DEPENDENCY) with zero side effects', async () => {
    const { host } = await boot();
    try {
      // Replace the top brick with a second L2 brick: L2 must not depend on L2.
      const revision = host.handle.service.readBlueprint().revision;
      const sameLayer = await host.call(MASTER, 'brick_upsert_brick', {
          brick: {
            id: 'ledger-cli-peer',
            title: 'Ledger CLI Peer',
            layer: 'application',
            kind: 'local',
            path: 'bricks/ledger-cli-peer',
            version: '1.0.0',
            status: 'ready',
          },
          base_revision: revision,
        },
      );
      assert.equal(outcomeOf(sameLayer).kind, 'applied', 'creating a same-layer brick is legal; only the EDGE is not');

      // The contract must be provided by the TARGET, otherwise `CONTRACT_PROVIDER_MISMATCH` would
      // reject the edge first and the layering rule could not be shown to be doing any work.
      const rev = host.handle.service.readBlueprint().revision;
      const peerContract = outcomeOf(
        await host.call(MASTER, 'brick_define_contract', {
          contract: {
            id: 'ledger-cli-peer/report',
            provider: 'ledger-cli-peer',
            version: '1.0.0',
            kind: 'cli',
            spec_path: 'contracts/ledger-cli-peer__report.md',
            status: 'draft',
          },
          base_revision: rev,
        }),
      );
      assert.equal(peerContract.kind, 'applied');

      const before = footprint(host);
      const result = asRecord(
        await host.call(MASTER, 'brick_set_edge', {
          edge: {
            id: 'e-illegal-same-layer',
            from: 'ledger-cli',
            to: 'ledger-cli-peer',
            contract_id: 'ledger-cli-peer/report',
            version_range: '^1.0.0',
          },
          base_revision: host.handle.service.readBlueprint().revision,
        }),
      );
      assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
      // The precise diagnostic identifies the rule that fired.
      assert.match(String(result['message']), /same-layer/i);
    } finally {
      host.dispose();
    }
  });

  it('refuses an UPWARD (inverted-layer) dependency with zero side effects', async () => {
    const { host } = await boot();
    try {
      const before = footprint(host);
      // money-core is L0; making it depend on L1 ledger-engine inverts the bottom-up direction.
      const result = asRecord(
        await host.call(MASTER, 'brick_set_edge', {
          // `ledger-engine/posting` is provided by the target (ledger-engine), so the upward rule is
          // the only rule that can reject this edge.
          edge: {
            id: 'e-illegal-upward',
            from: 'money-core',
            to: 'ledger-engine',
            contract_id: 'ledger-engine/posting',
            version_range: '^1.0.0',
          },
          base_revision: host.handle.service.readBlueprint().revision,
        }),
      );
      assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
      assert.match(String(result['message']), /higher-layer/i);
    } finally {
      host.dispose();
    }
  });

  it('refuses a SIBLING-AS-SOURCE (reverse boundary) edge with zero side effects', async () => {
    const { host } = await boot();
    try {
      const before = footprint(host);
      // Cross-building edges are unidirectional Brick -> Sibling; the reverse is forbidden.
      const result = asRecord(
        await host.call(MASTER, 'brick_set_edge', {
          edge: {
            id: 'e-illegal-reverse',
            from: 'fx-gateway',
            to: 'ledger-cli',
            contract_id: 'fx-gateway/quote',
            version_range: '^1.0.0',
          },
          base_revision: host.handle.service.readBlueprint().revision,
        }),
      );
      assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
      assert.match(String(result['message']), /sibling/i);
    } finally {
      host.dispose();
    }
  });

  it('refuses a self-loop and an undeclared endpoint, each zero-side-effect', async () => {
    const { host } = await boot();
    try {
      {
        const before = footprint(host);
        const result = asRecord(
          await host.call(MASTER, 'brick_set_edge', {
            edge: { id: 'e-self', from: 'ledger-engine', to: 'ledger-engine', contract_id: 'ledger-engine/posting', version_range: '^1.0.0' },
            base_revision: host.handle.service.readBlueprint().revision,
          }),
        );
        assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
        assert.match(String(result['message']), /self-loop/i);
      }
      {
        const before = footprint(host);
        const result = asRecord(
          await host.call(MASTER, 'brick_set_edge', {
            edge: { id: 'e-ghost', from: 'ledger-cli', to: 'ghost-brick', contract_id: 'ledger-cli/report', version_range: '^1.0.0' },
            base_revision: host.handle.service.readBlueprint().revision,
          }),
        );
        assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
        assert.match(String(result['message']), /undeclared|target/i);
      }
    } finally {
      host.dispose();
    }
  });

  it('refuses a cross-layer move that would break an existing edge, with zero side effects', async () => {
    const { host } = await boot();
    try {
      const before = footprint(host);
      // Moving money-core up to L2 would leave `ledger-engine (L1) -> money-core (L2)` pointing
      // upward; the engine must reject the move, not silently rewrite the edge.
      const result = asRecord(
        await host.call(MASTER, 'brick_upsert_brick', {
          brick: {
            id: 'money-core',
            title: 'Money Core',
            layer: 'application',
            kind: 'local',
            path: 'bricks/money-core',
            version: '1.0.0',
            status: 'ready',
            delivery: { mode: 'git-archive', mount_to: 'integration/vendor/money-core' },
          },
          base_revision: host.handle.service.readBlueprint().revision,
        }),
      );
      assertRefusedWithNoSideEffects(before, footprint(host), result, 'VALIDATION_FAILED');
    } finally {
      host.dispose();
    }
  });

  it('refuses a stale base_revision even for a legal change (CAS guard on the legal path)', async () => {
    const { host } = await boot();
    try {
      const revision = host.handle.service.readBlueprint().revision;
      // The legal change lands first…
      const legal = await host.call(MASTER, 'brick_upsert_brick', {
          brick: {
            id: 'ledger-cli-peer',
            title: 'Ledger CLI Peer',
            layer: 'application',
            kind: 'local',
            path: 'bricks/ledger-cli-peer',
            version: '1.0.0',
            status: 'ready',
          },
          base_revision: revision,
        },
      );
      assert.equal(outcomeOf(legal).kind, 'applied');

      // …so the same base_revision is now stale and must be refused, not applied on top.
      const before = footprint(host);
      const stale = asRecord(
        await host.call(MASTER, 'brick_upsert_brick', {
          brick: {
            id: 'ledger-cli-peer',
            title: 'Ledger CLI Peer v2',
            layer: 'application',
            kind: 'local',
            path: 'bricks/ledger-cli-peer',
            version: '2.0.0',
            status: 'ready',
          },
          base_revision: revision,
        }),
      );
      assertRefusedWithNoSideEffects(before, footprint(host), stale, 'REVISION_CONFLICT');
    } finally {
      host.dispose();
    }
  });
});
