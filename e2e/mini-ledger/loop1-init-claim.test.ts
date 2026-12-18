/**
 * Loop ① — `brick_init` + `brick_claim_master`, driven end to end through the plugin.
 *
 * The point of this file is not "init writes files" (unit-tested already). It is that the
 * *observable* entry conditions a Master agent meets are correct: exactly the documented tool
 * surface is exposed, the repo layout a human will inspect is created, the Master binding is
 * readable from both surfaces, and the script surface exists for the future "run without the
 * plugin" step.
 *
 * @module e2e/mini-ledger/loop1-init-claim
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

import { MASTER_TOOL_NAMES, REPORT_TOOL_NAME, USER_ONLY_CAPABILITIES } from '../../host/tools.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  makeMiniLedgerBlueprint,
  masterFiles,
  readJson,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

/** Boot a host whose project already contains the mini-ledger top-level files. */
function bootLedger(): { host: E2EHost; blueprint: ReturnType<typeof makeMiniLedgerBlueprint> } {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  return { host, blueprint };
}

describe('loop 1 — brick_init + brick_claim_master', () => {
  it('exposes exactly the documented Master tools to a bricks-master session, and nothing user-only', () => {
    const host = createE2EHost();
    try {
      // Pinned to the catalogue AND to the Phase-4 count: a tool added without updating
      // MASTER_TOOL_NAMES (or a tool silently dropped) fails here.
      assert.equal(host.handle.tools.length, MASTER_TOOL_NAMES.length);
      assert.equal(host.handle.tools.length, 24);
      assert.deepEqual([...host.handle.tools].sort(), [...MASTER_TOOL_NAMES].sort());

      // Target §A: nothing is visible until the session loads dsh-bricks-master, and the full
      // catalogue appears for that session afterwards. Both sides are asserted so "hidden" cannot
      // pass by accident.
      assert.equal(host.visible(MASTER, 'brick_init'), false, 'no brick tool before the skill loads');
      host.activate(MASTER);
      for (const name of MASTER_TOOL_NAMES) assert.equal(host.visible(MASTER, name), true, `${name} missing`);

      // The supervisor-exclusive report tool is agent-scoped only, and no User-Only capability
      // exists as a tool anywhere.
      assert.equal(host.visible(MASTER, REPORT_TOOL_NAME), false);
      assert.equal(host.visibleGlobal(REPORT_TOOL_NAME), false);
      for (const capability of USER_ONLY_CAPABILITIES) {
        for (const name of [capability, `brick_${capability}`]) {
          assert.equal(host.visible(MASTER, name), false, `${name} must not be an agent tool`);
        }
      }
    } finally {
      host.dispose();
    }
  });

  it('initializes the master repo layout, registers the blueprint at revision 1, and binds the Master', async () => {
    const { host, blueprint } = bootLedger();
    try {
      const init = asRecord(await host.call(MASTER, 'brick_init', { blueprint }));
      assert.equal(typeof init['revision'], 'number');
      assert.equal(init['revision'], 1);

      // Top-level deliverables a human (or CI) will inspect.
      for (const rel of [
        '.dsh-bricks/blueprint.yaml',
        '.dsh-bricks/.gitignore',
        'contracts',
        'integration',
        'tests',
        'scripts',
        'scripts/verify.mjs',
        'scripts/integrate.mjs',
        'scripts/install-git-hooks.mjs',
        '.dsh-bricks/.dsh-brick/config.yaml',
        '.dsh-bricks/.dsh-brick/events.jsonl',
      ]) {
        assert.equal(exists(host.root, rel), true, `missing ${rel}`);
      }
      // A mock-bearing sibling ⇒ `mocks/<id>/` is materialized by init.
      assert.equal(exists(host.root, 'mocks/fx-gateway'), true);

      // The generated scripts are self-contained ESM with a shebang (criterion 8's "run without
      // the plugin" prerequisite) — assert the shape now so a regression fails here, not there.
      const verifyScript = readText(host.root, 'scripts/verify.mjs');
      assert.match(verifyScript, /^#!\/usr\/bin\/env node/);
      assert.match(verifyScript, /import \{ createHash \} from 'node:crypto'/);
      assert.equal(/from ['"]\.\.?\/(?:core|host)\//.test(verifyScript), false, 'scripts must not import the plugin');

      // Claiming binds the session and is persisted where the guard and the UI look for it.
      const claim = asRecord(await host.call(MASTER, 'brick_claim_master'));
      assert.equal(claim['ok'], true);
      assert.equal(claim['master_session_id'], MASTER);

      const bindings = readJson<{ master_session_id: string | null }>(host.root, '.dsh-bricks/.dsh-brick/runtime/bindings.json');
      assert.equal(bindings.master_session_id, MASTER);

      // The same facts are visible through the HTTP surface (one operation, two callers).
      const state = (await host.http('GET', '/state')).json<{
        initialized: boolean;
        blueprint: { revision: number; structure: { id: string } };
        bindings: { master_session_id: string | null };
        proposals: unknown[];
      }>();
      assert.equal(state.initialized, true);
      assert.equal(state.blueprint.revision, 1);
      assert.equal(state.blueprint.structure.id, 'mini-ledger');
      assert.equal(state.bindings.master_session_id, MASTER);
      assert.deepEqual(state.proposals, []);
    } finally {
      host.dispose();
    }
  });

  it('reports the graph over brick_get_blueprint: 3 layers, 3 bricks, 1 sibling, 4 contracts, 3 edges', async () => {
    const { host, blueprint } = bootLedger();
    try {
      await host.call(MASTER, 'brick_init', { blueprint });
      const state = asRecord(await host.call(MASTER, 'brick_get_blueprint'));
      const bp = asRecord(state['blueprint']);

      assert.deepEqual(
        (bp['layers'] as { level: number; id: string }[]).map((l) => `${l.level}:${l.id}`),
        ['0:foundation', '1:core', '2:application'],
      );
      assert.deepEqual((bp['bricks'] as { id: string }[]).map((b) => b.id).sort(), [
        'ledger-cli',
        'ledger-engine',
        'money-core',
      ]);
      assert.deepEqual((bp['siblings'] as { id: string }[]).map((s) => s.id), ['fx-gateway']);
      assert.deepEqual((bp['contracts'] as { id: string }[]).map((c) => c.id).sort(), [
        'fx-gateway/quote',
        'ledger-cli/report',
        'ledger-engine/posting',
        'money-core/money',
      ]);
      assert.equal((bp['edges'] as unknown[]).length, 3);
    } finally {
      host.dispose();
    }
  });

  it('is idempotent-or-explicit: a second init no-ops by default and fails when fail_if_exists is set', async () => {
    const { host, blueprint } = bootLedger();
    try {
      await host.call(MASTER, 'brick_init', { blueprint });

      // Default: a second init is a no-op, not a destructive rewrite.
      const again = asRecord(await host.call(MASTER, 'brick_init', { blueprint }));
      assert.equal(again['revision'], 1, 'a repeated init must not bump the revision');

      // Explicit opt-in to failure surfaces the documented error, not a crash.
      const strict = asRecord(await host.call(MASTER, 'brick_init', { blueprint, fail_if_exists: true }));
      assert.equal(strict['ok'], false);
      assert.equal(structuredClone(strict['code']), 'INVALID_INPUT');
    } finally {
      host.dispose();
    }
  });

  it('fails closed before init: reads report "not initialized" instead of throwing nonsense', async () => {
    const host = createE2EHost();
    try {
      // No blueprint.yaml yet: the state projection says so rather than erroring.
      const state = (await host.http('GET', '/state')).json<{ initialized: boolean; blueprint: null }>();
      assert.equal(state.initialized, false);
      assert.equal(state.blueprint, null);

      // A mutating call on an uninitialized repo is a structured refusal.
      const upsert = asRecord(
        await host.call(MASTER, 'brick_set_layers', {
          layers: [{ id: 'foundation', level: 0, title: 'L0' }],
          base_revision: 1,
        }),
      );
      assert.equal(upsert['ok'], false);
      assert.equal(upsert['code'], 'NOT_INITIALIZED');
    } finally {
      host.dispose();
    }
  });
});
