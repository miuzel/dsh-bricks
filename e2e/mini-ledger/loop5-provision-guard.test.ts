/**
 * Loop ⑤ — nested sub-workspace provisioning + the Master out-of-bounds write guard.
 *
 * Three things are proved against the **live guard hook** registered by `apply()` (not a
 * reimplementation of the decision function):
 *
 * 1. `brick_provision_workspace` creates `bricks/<id>/` as a genuine, independent git repository,
 *    registers it with `workspaceRegistry` as a nested workspace, and records the binding.
 * 2. The bound Master is **blocked** from writing `bricks/<id>/**`, including the two classic
 *    bypasses: a `..`-relative traversal and a parent-directory symlink pointing outside the repo.
 *    A denial is a *monotonic* guard result — no later guard can turn it back into permission.
 * 3. The same guard **allows** the master-repo deliverables the Master is supposed to own
 *    (`contracts/**`, `mocks/**`, `integration/**`, the blueprint itself), so the guard cannot
 *    pass by refusing everything.
 *
 * Every blocked write is also checked for its audit trail (`guard.write_denied` in the event log).
 *
 * @module e2e/mini-ledger/loop5-provision-guard
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { readEvents } from '../../core/events.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  git,
  makeMiniLedgerBlueprint,
  makeTempRoot,
  masterFiles,
  readJson,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';
const SUPERVISOR = 'supervisor-session';

/**
 * g-032: a new project's config defaults to `write_guard.enabled: false` (the guard is an optional
 * hard gate). These loop tests assert the guard itself, so they opt in through the User-Only
 * `PUT /config` route — the same route the workspace settings UI uses.
 */
async function enableWriteGuard(host: E2EHost): Promise<void> {
  const res = await host.http('PUT', '/config', { write_guard: { enabled: true } });
  assert.equal(res.statusCode, 200, res.body);
}

async function boot(): Promise<E2EHost> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await enableWriteGuard(host);
  await host.call(MASTER, 'brick_claim_master');
  return host;
}

/** Invoke a non-brick write tool through the live guard hook; returns the denial reason or undefined. */
function guardCheck(host: E2EHost, sessionId: string, tool: string, args: Record<string, unknown>): string | undefined {
  return host.tools.evaluate({
    callId: `call-${tool}`,
    name: tool,
    arguments: args,
    agent: host.standIn(sessionId),
  });
}

describe('loop 5 — nested provisioning', () => {
  it('provisions bricks/<id>/ as an independent git repo and registers a nested workspace', async () => {
    const host = await boot();
    try {
      const result = asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' }));
      assert.equal(result['brickId'], 'ledger-engine');
      assert.equal(result['path'], 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine');
      assert.equal(result['gitInitialized'], true);
      assert.equal(typeof result['workspaceId'], 'string');
      assert.deepEqual(result['warnings'], []);

      const brickDir = join(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine');
      // A real, independent repository: its own HEAD, not the parent's.
      assert.equal(exists(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/.git'), true);
      assert.equal(git(brickDir, ['rev-parse', '--show-toplevel']).trim(), brickDir);
      // The manifest describes the brick and the structure it belongs to.
      assert.equal(exists(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/brick.yaml'), true);
      const manifest = readFileSync(join(brickDir, 'brick.yaml'), 'utf8');
      assert.match(manifest, /^id: ledger-engine$/m);
      assert.match(manifest, /^structure: mini-ledger$/m);

      // The registry saw a nested workspace rooted at the brick directory.
      const created = host.workspaces.created.find((w) => w.path === brickDir);
      assert.ok(created !== undefined, `workspaceRegistry.create was not called with ${brickDir}`);
      assert.equal(created!.title, 'Ledger Engine');

      // Binding persisted for the UI/state projection, and one audit event was appended.
      const bindings = readJson<{ bricks: Record<string, { workspace_id: string | null }> }>(
        host.root,
        '.dsh-bricks/.dsh-brick/runtime/bindings.json',
      );
      assert.equal(bindings.bricks['ledger-engine']!.workspace_id, result['workspaceId']);

      const events = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      assert.equal(events.filter((e) => e.type === 'workspace.provisioned').length, 1);

      // The parent repo's own cleanliness invariant is untouched: every brick dir is gitignored (g-026).
      const ignoreLines = readFileSync(join(host.root, '.dsh-bricks', '.gitignore'), 'utf8').split('\n');
      assert.ok(
        ignoreLines.includes('L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/'),
        `the brick directory must be gitignored; got ${ignoreLines.join(', ')}`,
      );
    } finally {
      host.dispose();
    }
  });

  it('re-provisioning an existing brick is idempotent (no second git init, same workspace)', async () => {
    const host = await boot();
    try {
      const first = asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'money-core' }));
      const second = asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'money-core' }));
      assert.equal(first['gitInitialized'], true);
      assert.equal(second['alreadyInitialized'], true);
      assert.equal(second['gitInitialized'], false);
      assert.equal(second['workspaceId'], first['workspaceId']);
    } finally {
      host.dispose();
    }
  });

  it('refuses to provision an undeclared brick', async () => {
    const host = await boot();
    try {
      const result = asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ghost-brick' }));
      assert.equal(result['ok'], false);
      assert.equal(result['code'], 'NOT_INITIALIZED');
      assert.equal(exists(host.root, 'L1-l1-core-ledger-engine'), false, 'a refused provision must not create the directory');
    } finally {
      host.dispose();
    }
  });
});

describe('loop 5 — Master write guard', () => {
  it('blocks the Master from writing bricks/<id>/** and records guard.write_denied', async () => {
    const host = await boot();
    try {
      await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' });
      const before = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).length;

      for (const target of [
        'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/src/index.mjs',
        'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/README.md',
        join(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/build.mjs'),
      ]) {
        const reason = guardCheck(host, MASTER, 'write', { path: target, content: 'x' });
        assert.ok(reason !== undefined, `guard allowed a write to ${target}`);
        assert.match(reason!, /WRITE_GUARD_DENIED/);
        assert.match(reason!, /brick_dispatch_directive/, 'the denial must name the remedy');
      }

      const events = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      const denials = events.slice(before).filter((e) => e.type === 'guard.write_denied');
      assert.equal(denials.length, 3);
      assert.equal(denials[0]!.payload['tool'], 'write');
      assert.equal(denials[0]!.payload['brick_status'], 'ready');
    } finally {
      host.dispose();
    }
  });

  it('blocks the two classic bypasses: ..-relative traversal and a parent-directory symlink', async () => {
    const host = await boot();
    try {
      await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' });

      // (a) relative traversal out of `contracts/` into the brick source tree
      const traversal = guardCheck(host, MASTER, 'write', { path: 'contracts/../L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/evil.mjs' });
      assert.ok(traversal !== undefined, 'a `..` traversal into the brick dir was allowed');
      assert.match(traversal!, /WRITE_GUARD_DENIED/);

      // (b) symlink escape: a directory that *looks* writable but redirects into a brick
      mkdirSync(join(host.root, 'tmp-link'), { recursive: true });
      symlinkSync(join(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine'), join(host.root, 'tmp-link/inside'));
      const viaSymlink = guardCheck(host, MASTER, 'write', { path: 'tmp-link/inside/evil.mjs' });
      assert.ok(viaSymlink !== undefined, 'a write through a symlink into the brick dir was allowed');
      assert.match(viaSymlink!, /WRITE_GUARD_DENIED|symlink/i);

      // (c) symlink escaping the repo root entirely
      const outsideDir = makeTempRoot();
      symlinkSync(outsideDir, join(host.root, 'tmp-link/outside'));
      const outside = guardCheck(host, MASTER, 'write', { path: 'tmp-link/outside/escape.txt' });
      // g-032: outside-root is no longer a guard violation (the host sandbox owns the repo boundary;
      // the guard's remit is brick sources only). The same symlink *into* a brick is still denied
      // above via `tmp-link/inside`; a symlink pointing outside the repo is not a brick write.
      assert.equal(outside, undefined, 'a symlink to an outside directory is not a brick write');
      // What stays denied: a symlink that ENTERS a brick source tree from outside it.
      symlinkSync(join(host.root, 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine'), join(outsideDir, 'brick-in'));
      const viaOutsideLink = guardCheck(host, MASTER, 'write', { path: 'tmp-link/outside/brick-in/evil.mjs' });
      assert.ok(viaOutsideLink !== undefined, 'a write through a symlink resolving into a brick dir must be denied');
      assert.match(viaOutsideLink!, /WRITE_GUARD_DENIED/);

      // (d) the bash surface is inspected too (best-effort static analysis)
      const bash = guardCheck(host, MASTER, 'bash', { command: 'echo hacked > L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/src/index.mjs' });
      assert.ok(bash !== undefined, 'a bash redirect into the brick dir was allowed');
      assert.match(bash!, /WRITE_GUARD_DENIED/);

      // …and its denial is recorded with the bash-specific shape.
      const events = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      const bashDenial = events.filter((e) => e.type === 'guard.write_denied' && e.payload['tool'] === 'bash');
      assert.equal(bashDenial.length, 1);
      assert.equal(bashDenial[0]!.payload['detection'], 'best-effort-static');
    } finally {
      host.dispose();
    }
  });

  it('ALLOWS the master-repo deliverables the Master owns (contracts/, mocks/, integration/, blueprint)', async () => {
    const host = await boot();
    try {
      await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' });

      for (const target of [
        '.dsh-bricks/blueprint.yaml',
        'contracts/money-core__money.md',
        'contracts/new-contract.md',
        'mocks/fx-gateway/server.mjs',
        'integration/vendor/ledger-engine/index.mjs',
        'tests/cross-brick.test.mjs',
        'scripts/verify.mjs',
        '.dsh-bricks/.dsh-brick/reports/note.json',
      ]) {
        assert.equal(
          guardCheck(host, MASTER, 'write', { path: target, content: 'x' }),
          undefined,
          `guard wrongly blocked the master deliverable ${target}`,
        );
      }
    } finally {
      host.dispose();
    }
  });

  it('applies only to the bound Master: a supervisor session writes its own brick freely', async () => {
    const host = await boot();
    try {
      await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' });

      // The supervisor's whole job is writing its brick — the guard must not touch it.
      assert.equal(
        guardCheck(host, SUPERVISOR, 'write', { path: 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/src/index.mjs', content: 'x' }),
        undefined,
        'the write guard must not constrain a non-master session',
      );

      // Read-only tools are never inspected, even for the Master.
      assert.equal(guardCheck(host, MASTER, 'read', { path: 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/src/index.mjs' }), undefined);
    } finally {
      host.dispose();
    }
  });

  it('a user-unlocked brick becomes writable by the Master, and re-locking restores the guard', async () => {
    const host = await boot();
    try {
      await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-engine' });
      assert.ok(guardCheck(host, MASTER, 'write', { path: 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/x.mjs' }) !== undefined);

      // The unlock is User-Only: it exists only on the HTTP route.
      const unlock = await host.http('POST', '/bricks/ledger-engine/write-guard', { unlocked: true, minutes: 5 });
      assert.equal(unlock.statusCode, 200, unlock.body);
      assert.equal(guardCheck(host, MASTER, 'write', { path: 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/x.mjs' }), undefined, 'an unlocked brick must be writable');

      const relock = await host.http('POST', '/bricks/ledger-engine/write-guard', { unlocked: false });
      assert.equal(relock.statusCode, 200, relock.body);
      assert.ok(guardCheck(host, MASTER, 'write', { path: 'L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine/x.mjs' }) !== undefined, 're-locking must restore the guard');
    } finally {
      host.dispose();
    }
  });

  it('the guard is inert before any Master is bound (so brick_init and early work are not self-blocked)', async () => {
    const host = createE2EHost();
    try {
      const blueprint = makeMiniLedgerBlueprint();
      writeTree(host.root, masterFiles(blueprint));
      await host.call(MASTER, 'brick_init', { blueprint });
      await enableWriteGuard(host);
      // No claim yet: nothing is guarded.
      assert.equal(guardCheck(host, MASTER, 'write', { path: 'L0-l0-foundation-money/L0-1-l0-foundation-money-money-core/index.mjs', content: 'x' }), undefined);

      // After claiming, the same write is denied.
      await host.call(MASTER, 'brick_claim_master');
      assert.ok(guardCheck(host, MASTER, 'write', { path: 'L0-l0-foundation-money/L0-1-l0-foundation-money-money-core/index.mjs', content: 'x' }) !== undefined);
    } finally {
      host.dispose();
    }
  });
});
