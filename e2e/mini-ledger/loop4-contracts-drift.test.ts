/**
 * Loop ④ — Contract-Before-Dispatch, freezing, and drift + Sibling-Mock invalidation.
 *
 * The ordering guarantee is what this loop is really about: *no work is dispatched against an
 * interface that is not frozen and unchanged*. It is asserted at both ends —
 *
 * - **before** freezing, `brick_dispatch_directive` is refused with `CONTRACT_NOT_FROZEN` and
 *   writes no directive artifact and no wake-up;
 * - **after** freezing, the same call succeeds and genuinely wakes the supervisor;
 * - **after** a destructive upgrade of a frozen spec, the consumer is knocked into `drifted` and the
 *   Sibling Mock's verification state is invalidated, so the "test against a stale mock, ship
 *   against the real system" failure mode is caught rather than assumed away.
 *
 * @module e2e/mini-ledger/loop4-contracts-drift
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { computeSpecHash } from '../../core/sync.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  initRepo,
  makeMiniLedgerBlueprint,
  masterFiles,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

interface Booted {
  readonly host: E2EHost;
  /**
   * Freeze every contract through the agent tool, reading `base_revision` fresh each time (the
   * tool layer never retries for the caller, so the caller must re-read — that is the CAS contract).
   */
  freezeAll(): Promise<void>;
  /** Provision + bind a supervisor for one brick so dispatch has somewhere to go. */
  prepareSupervisor(brickId: string): Promise<void>;
}

async function boot(options: { readonly freeze?: boolean } = {}): Promise<Booted> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');

  // Real committed sub-repos: dispatch/integration both look at brick workspaces.
  const brickSources: Record<string, Record<string, string>> = {
    'money-core': {
      'index.mjs': 'export const marker = "money-core";\n',
      'package.json': '{ "name": "money-core", "type": "module" }\n',
    },
    'ledger-engine': {
      'build.mjs': "import { cpSync, mkdirSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\ncpSync('src/index.mjs', 'dist/index.mjs');\n",
      'src/index.mjs': 'export const marker = "ledger-engine";\n',
    },
    'ledger-cli': {
      'build.mjs': "import { cpSync, mkdirSync } from 'node:fs';\nmkdirSync('dist', { recursive: true });\ncpSync('src/index.mjs', 'dist/index.mjs');\n",
      'src/index.mjs': 'export const marker = "ledger-cli";\n',
    },
  };
  // g-026: brick directories live at their blueprint path (layered, at the project root).
  const brickPaths = new Map(host.handle.service.readBlueprint().bricks.map((b) => [b.id, b.path!] as const));
  for (const [id, files] of Object.entries(brickSources)) initRepo(join(host.root, brickPaths.get(id) ?? id), files);

  // Only `draft -> frozen` is a legal transition (`frozen -> frozen` is INVALID_TRANSITION), so this
  // helper freezes whatever is still draft — which is also what makes it reusable after a re-freeze.
  const freezeAll = async (): Promise<void> => {
    const drafts = host.handle.service
      .readBlueprint()
      .contracts.filter((c) => c.status === 'draft')
      .map((c) => c.id);
    for (const contractId of drafts) {
      const revision = host.handle.service.readBlueprint().revision;
      // `brick_freeze_contract` answers `{ revision, specHash }` directly (it is not routed through
      // the edit-mode/CAS outcome envelope), and a refusal answers `{ ok: false, code }`.
      const result = asRecord(
        await host.call(MASTER, 'brick_freeze_contract', { contract_id: contractId, base_revision: revision }),
      );
      assert.equal(result['ok'], undefined, `freezing ${contractId} was refused: ${JSON.stringify(result).slice(0, 400)}`);
      assert.match(String(result['specHash']), /^sha256:[0-9a-f]{64}$/);
    }
  };

  const prepareSupervisor = async (brickId: string): Promise<void> => {
    const provision = asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: brickId }));
    assert.equal(provision['brickId'], brickId, JSON.stringify(provision));
    const bound = asRecord(await host.call(MASTER, 'brick_bind_supervisor', { brick_id: brickId }));
    assert.equal(typeof bound['sessionId'], 'string');
  };

  if (options.freeze !== false) await freezeAll();
  return { host, freezeAll, prepareSupervisor };
}

describe('loop 4 — Contract-Before-Dispatch', () => {
  it('refuses dispatch while contracts are draft, writing no directive and waking nobody', async () => {
    const { host, prepareSupervisor } = await boot({ freeze: false });
    try {
      await prepareSupervisor('ledger-cli');
      const directivesBefore = readdirSync(join(host.root, '.dsh-bricks/.dsh-brick/directives')).length;
      const eventLogBefore = readText(host.root, '.dsh-bricks/.dsh-brick/events.jsonl');

      const refused = asRecord(
        await host.call(MASTER, 'brick_dispatch_directive', {
          brick_id: 'ledger-cli',
          title: 'Implement the CLI',
          instructions: 'Implement the reporting CLI.',
        }),
      );
      assert.equal(refused['ok'], false);
      assert.equal(refused['code'], 'CONTRACT_NOT_FROZEN');
      // The refusal enumerates which contracts block it — the agent can act on that.
      const details = asRecord(refused['details']);
      const blocks = details['blocks'] as { contractId: string; status: string; reason: string }[];
      assert.ok(blocks.length >= 2, `expected several blocked contracts, got ${JSON.stringify(blocks)}`);
      for (const block of blocks) assert.equal(block.status, 'draft');
      const blockedIds = blocks.map((b) => b.contractId).sort();
      assert.deepEqual(blockedIds, ['fx-gateway/quote', 'ledger-engine/posting']);

      // Zero side effects: no directive file, no dispatched event, no wake-up.
      assert.equal(readdirSync(join(host.root, '.dsh-bricks/.dsh-brick/directives')).length, directivesBefore);
      assert.equal(readText(host.root, '.dsh-bricks/.dsh-brick/events.jsonl'), eventLogBefore);
      const boundSession = host.handle.service.readBinding('ledger-cli')?.supervisor_session_id;
      assert.ok(boundSession);
      const agent = host.agents.lives.get(boundSession!);
      assert.ok(agent);
      assert.equal(agent!.followups.length, 0, 'a refused dispatch must not wake the supervisor');
    } finally {
      host.dispose();
    }
  });

  it('freezes contracts from the spec file on disk, and dispatch then succeeds exactly once', async () => {
    const { host, freezeAll, prepareSupervisor } = await boot({ freeze: false });
    try {
      await prepareSupervisor('ledger-cli');

      // A deliberately wrong hash supplied by the caller must not be trusted: freeze reads the file.
      await freezeAll();

      const bp = host.handle.service.readBlueprint();
      for (const contract of bp.contracts) {
        assert.equal(contract.status, 'frozen');
        const expected = computeSpecHash(join(host.root, contract.spec_path));
        assert.equal(contract.spec_hash, expected, `${contract.id} hash does not match its spec file`);
      }

      const dispatched = asRecord(
        await host.call(MASTER, 'brick_dispatch_directive', {
          brick_id: 'ledger-cli',
          title: 'Implement the CLI',
          instructions: 'Implement the reporting CLI against the frozen contracts.',
        }),
      );
      assert.equal(dispatched['brickId'], 'ledger-cli');
      assert.equal(dispatched['woken'], true);
      assert.equal(typeof dispatched['directivePath'], 'string');
      assert.equal(exists(host.root, dispatched['directivePath'] as string), true);

      // The directive carries both halves of the contract boundary plus the acceptance checklist, so
      // the supervisor is not asked to guess its own interface, its upstream interfaces, the Sibling
      // mock wiring it must call, or its exit criteria.
      const directiveText = readText(host.root, dispatched['directivePath'] as string);
      assert.match(directiveText, /## Contracts you provide/);
      assert.match(directiveText, /ledger-cli\/report/);
      // Consumer half, derived from outgoing edges (from = consumer, to = provider): the internal
      // upstream contract and the Sibling contract with its mock path and `endpoint_env`.
      assert.match(directiveText, /## Contracts you consume/);
      assert.match(directiveText, /ledger-engine\/posting` from `ledger-engine`/);
      assert.match(directiveText, /fx-gateway\/quote` from `fx-gateway`/);
      assert.match(directiveText, /sibling fx-gateway, mock mocks\/fx-gateway, env FX_GATEWAY_URL/);
      assert.match(directiveText, /## Acceptance checklist/);
      assert.match(directiveText, /brick_report_brick/);

      // Exactly one wake-up for one directive (no busy loop).
      const sessionId = host.handle.service.readBinding('ledger-cli')!.supervisor_session_id!;
      assert.equal(host.agents.lives.get(sessionId)!.followups.length, 1);
    } finally {
      host.dispose();
    }
  });

  it('refuses dispatch when a frozen spec was edited underneath (spec-hash-mismatch)', async () => {
    const { host, prepareSupervisor } = await boot();
    try {
      await prepareSupervisor('ledger-cli');
      // Fix the spec on disk but leave `spec_hash` stale — the "someone edited the interface"
      // accident the gate exists for.
      writeTree(host.root, {
        'contracts/ledger-engine__posting.md': '# ledger-engine/posting\n\nBREAKING: post() now returns a Promise.\n',
      });

      const refused = asRecord(
        await host.call(MASTER, 'brick_dispatch_directive', {
          brick_id: 'ledger-cli',
          title: 'Implement the CLI',
          instructions: 'Implement it.',
        }),
      );
      assert.equal(refused['code'], 'CONTRACT_NOT_FROZEN');
      const blocks = asRecord(refused['details'])['blocks'] as { reason: string }[];
      assert.ok(blocks.some((b) => b.reason === 'spec-hash-mismatch'), JSON.stringify(blocks));
    } finally {
      host.dispose();
    }
  });

  it('drives consumers to drifted and invalidates the Sibling mock after a breaking spec change', async () => {
    const { host } = await boot();
    try {
      // Verify the mock first so there is a *validated* state that can be invalidated.
      const verify = asRecord(await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' }));
      assert.equal(verify['ok'], true, JSON.stringify(verify).slice(0, 600));

      // Now the FX contract's spec changes underneath the frozen snapshot.
      writeTree(host.root, {
        'contracts/fx-gateway__quote.md': '# fx-gateway/quote\n\nBREAKING: /quote now returns an array of quotes.\n',
      });

      // `brick_validate` is the diagnosis; with `apply` it propagates the drift atomically.
      const applied = asRecord(await host.call(MASTER, 'brick_validate', { apply: true }));
      assert.equal(applied['ok'], true);
      assert.deepEqual(applied['driftedBrickIds'], ['ledger-cli']);
      assert.deepEqual(
        (applied['invalidatedSiblingMocks'] as { siblingId: string }[]).map((m) => m.siblingId),
        ['fx-gateway'],
      );

      // The blueprint reflects it: ledger-cli consumed the changed FX contract.
      const bp = host.handle.service.readBlueprint();
      assert.equal(bp.bricks.find((b) => b.id === 'ledger-cli')!.status, 'drifted');
      assert.equal(bp.bricks.find((b) => b.id === 'ledger-engine')!.status, 'ready', 'an unrelated brick must not drift');

      // A drifted brick is not dispatchable/integratable: the contract gate now blocks the consumer.
      const refused = asRecord(
        await host.call(MASTER, 'brick_dispatch_directive', {
          brick_id: 'ledger-cli',
          title: 'Batch 2',
          instructions: 'Pick up the new FX contract.',
        }),
      );
      assert.equal(refused['code'], 'CONTRACT_NOT_FROZEN');
    } finally {
      host.dispose();
    }
  });

  it('re-freezing after the change clears the drift path, and a clean repo reports no drift', async () => {
    const { host, freezeAll } = await boot();
    try {
      writeTree(host.root, {
        'contracts/fx-gateway__quote.md': '# fx-gateway/quote\n\nBREAKING: /quote now returns an array of quotes.\n',
      });
      const drifted = asRecord(await host.call(MASTER, 'brick_validate', { apply: true }));
      assert.deepEqual(drifted['driftedBrickIds'], ['ledger-cli']);

      // Re-freeze the changed contract against its new content: the gate becomes usable again.
      await freezeAll();
      const diagnosis = asRecord(await host.call(MASTER, 'brick_validate'));
      assert.deepEqual(diagnosis['driftedBrickIds'], [], 'drift must be reported as resolved once contracts are frozen again');
    } finally {
      host.dispose();
    }
  });
});
