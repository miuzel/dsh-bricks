/**
 * The **zero-Sibling comparison** — proof that Sibling and Mock are optional, not load-bearing.
 *
 * The brief requires more than "it happens to run without a sibling": the *same* lifecycle must
 * work with no Sibling declared at all, and the artifacts must show the absence honestly rather
 * than fabricating an empty mock. This file runs the identical init → verify → integrate flow as
 * `loop8`, against a structure that declares no `siblings:` and owns no `mocks/` directory, and
 * contrasts the two lock files field by field.
 *
 * @module e2e/mini-ledger/internal-only-comparison
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import {
  asRecord,
  brickFiles,
  cleanupTempRoots,
  createE2EHost,
  exists,
  initRepo,
  makeMiniLedgerBlueprint,
  masterFiles,
  readJson,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

interface LockShape {
  schema_version: number;
  bricks: Record<string, { delivery_mode: string; artifact_sha256: string; contracts: Record<string, unknown> }>;
  siblings: Record<string, unknown>;
  integration_verify: { exit_code: number | null; sibling_mode: string; command: string | null };
}

/** Boot a fully frozen repository for the given scenario. */
async function boot(scenario: 'with-sibling' | 'internal-only'): Promise<E2EHost> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint({ scenario });
  // The master files follow the blueprint: an internal-only structure gets no mocks/ tree.
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');
  // g-026: brick directories live at their blueprint path (layered, at the project root).
  const paths = new Map(host.handle.service.readBlueprint().bricks.map((b) => [b.id, b.path!] as const));
  for (const [id, files] of Object.entries(brickFiles())) initRepo(join(host.root, paths.get(id) ?? id), files);
  for (const contractId of host.handle.service.readBlueprint().contracts.map((c) => c.id)) {
    asRecord(
      await host.call(MASTER, 'brick_freeze_contract', {
        contract_id: contractId,
        base_revision: host.handle.service.readBlueprint().revision,
      }),
    );
  }
  return host;
}

describe('internal-only structure — Sibling and Mock are optional', () => {
  it('initializes with no mocks/ directory and no sibling-driven tooling', async () => {
    const host = await boot('internal-only');
    try {
      const blueprint = host.handle.service.readBlueprint();
      assert.deepEqual(blueprint.siblings, []);
      // No `mocks/` is created because nothing declares a mock: the directory is on demand only.
      assert.equal(exists(host.root, 'mocks'), false);

      // Contract/edge counts are lower by exactly the Sibling's contribution.
      assert.deepEqual(blueprint.contracts.map((c) => c.id).sort(), [
        'ledger-cli/report',
        'ledger-engine/posting',
        'money-core/money',
      ]);
      assert.equal(blueprint.edges.length, 2, 'the Brick -> Sibling edge must not survive');
    } finally {
      host.dispose();
    }
  });

  it('verifies contracts with no mock in play and says so in its summary', async () => {
    const host = await boot('internal-only');
    try {
      const report = asRecord(await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' }));
      assert.equal(report['ok'], true);
      assert.deepEqual(report['mocks'], []);
      assert.match(String(report['summary']), /no sibling mock declared/);
      // Every remaining contract still verified against its real spec file.
      const contracts = report['contracts'] as { status: string; hashOk: boolean }[];
      assert.equal(contracts.length, 3);
      for (const contract of contracts) {
        assert.equal(contract.status, 'passed');
        assert.equal(contract.hashOk, true);
      }
    } finally {
      host.dispose();
    }
  });

  it('integrates and releases to a lock with an empty sibling section', async () => {
    const host = await boot('internal-only');
    try {
      const result = asRecord(await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock', release: true }));
      assert.equal(result['ok'], true, JSON.stringify(result['failures']));
      assert.equal(result['integrationVerifyExitCode'], 0);

      const lock = readJson<LockShape>(host.root, '.dsh-bricks/bricks.lock.json');
      assert.deepEqual(lock.siblings, {}, 'a zero-sibling lock must have an empty siblings map');
      // The bricks themselves are mounted identically — including both extraction modes.
      assert.deepEqual(
        Object.fromEntries(Object.entries(lock.bricks).map(([id, b]) => [id, b.delivery_mode])),
        { 'money-core': 'git-archive', 'ledger-engine': 'dist-extract', 'ledger-cli': 'dist-extract' },
      );
      assert.equal(lock.integration_verify.exit_code, 0);
      // `sibling_mode` is still recorded: the operator's intent is separate from the structure's shape.
      assert.equal(lock.integration_verify.sibling_mode, 'mock');
      assert.equal(exists(host.root, 'integration/vendor/money-core/index.mjs'), true);
    } finally {
      host.dispose();
    }
  });

  it('the top-level scripts run without the plugin here too', async () => {
    const host = await boot('internal-only');
    try {
      const integrated = asRecord(await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' }));
      assert.equal(integrated['ok'], true, JSON.stringify(integrated['failures']));

      const run = (script: string): { code: number; stdout: string; stderr: string } => {
        try {
          const stdout = execFileSync(process.execPath, [join(host.root, script)], {
            cwd: host.root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, NODE_PATH: '' },
          });
          return { code: 0, stdout, stderr: '' };
        } catch (error) {
          const failure = error as { status?: number; stdout?: string; stderr?: string };
          return { code: failure.status ?? -1, stdout: String(failure.stdout ?? ''), stderr: String(failure.stderr ?? '') };
        }
      };

      const verify = run('scripts/verify.mjs');
      assert.equal(verify.code, 0, verify.stderr);
      assert.match(verify.stdout, /3 brick\(s\), 3 contract\(s\), 0 sibling\(s\)/);
      assert.equal(run('scripts/integrate.mjs').code, 0);
    } finally {
      host.dispose();
    }
  });

  it('contrasts the two locks: the sibling section is the ONLY structural difference', async () => {
    const withSibling = await boot('with-sibling');
    const internalOnly = await boot('internal-only');
    try {
      for (const host of [withSibling, internalOnly]) {
        const result = asRecord(await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' }));
        assert.equal(result['ok'], true, JSON.stringify(result['failures']));
      }
      const a = readJson<LockShape>(withSibling.root, '.dsh-bricks/bricks.lock.json');
      const b = readJson<LockShape>(internalOnly.root, '.dsh-bricks/bricks.lock.json');

      // Same schema, same bricks, same delivery modes.
      assert.equal(a.schema_version, b.schema_version);
      assert.deepEqual(Object.keys(a.bricks).sort(), Object.keys(b.bricks).sort());
      for (const id of Object.keys(a.bricks)) {
        assert.equal(a.bricks[id]!.delivery_mode, b.bricks[id]!.delivery_mode);
      }

      // The difference is exactly the Sibling: one populated map vs an empty one.
      assert.deepEqual(Object.keys(a.siblings), ['fx-gateway']);
      assert.deepEqual(Object.keys(b.siblings), []);
      // …plus the Sibling-provided contract, which only the with-sibling structure declares.
      const aContractIds = Object.values(a.bricks).flatMap((brick) => Object.keys(brick.contracts));
      const bContractIds = Object.values(b.bricks).flatMap((brick) => Object.keys(brick.contracts));
      assert.deepEqual(aContractIds.sort(), ['ledger-cli/report', 'ledger-engine/posting', 'money-core/money']);
      assert.deepEqual(bContractIds.sort(), aContractIds.sort(), 'brick-provided contracts must be identical');
    } finally {
      withSibling.dispose();
      internalOnly.dispose();
    }
  });
});
