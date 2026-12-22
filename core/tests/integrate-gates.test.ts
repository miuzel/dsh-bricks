import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { evaluateIntegrationGates, integrate } from '../integrate.ts';
import { readBlueprintYaml, writeBlueprint } from '../storage.ts';
import { readEvents } from '../events.ts';
import type { Blueprint } from '../model.ts';
import {
  buildLedgerProject,
  cleanupTempRoots,
  exists,
  git,
  gitAvailable,
  initAndFreeze,
  readJson,
  writeTree,
} from './integrate-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable() ? 'git unavailable' : false;

/** The events log as an array of typed records (for "no event was appended" assertions). */
function eventsOf(root: string): { type: string }[] {
  const file = join(root, '.dsh-bricks/.dsh-brick/events.jsonl');
  if (!existsSync(file)) return [];
  return readEvents({ file }) as unknown as { type: string }[];
}

/**
 * Everything a rejected integration must leave untouched.
 *
 * `bricks.lock.json` legitimately *pre-exists* here: the HEAD gate needs a declared commit to
 * compare against. "Zero side effects" therefore means the lock bytes are unchanged and no mount,
 * event or staging residue appears — not that the file is absent.
 */
function assertNoSideEffects(root: string, label: string, lockBefore?: string): void {
  const lockNow = existsSync(join(root, '.dsh-bricks/bricks.lock.json')) ? readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8') : null;
  if (lockBefore === undefined) {
    assert.equal(lockNow, null, `${label}: bricks.lock.json must not be written`);
  } else {
    assert.equal(lockNow, lockBefore, `${label}: bricks.lock.json must be byte-identical`);
  }
  assert.equal(
    existsSync(join(root, 'integration/vendor')),
    false,
    `${label}: integration/vendor must not be created`,
  );
  const types = eventsOf(root).map((e) => e.type);
  assert.equal(types.includes('integration.executed'), false, `${label}: no integration.executed event may be written`);
  assert.equal(
    existsSync(join(root, '.dsh-bricks/.dsh-brick/runtime/integration-staging')),
    false,
    `${label}: staging dir must be cleaned up`,
  );
  // N1: the contract/mock gate runs *before* anything is mounted, so a refused integration must
  // not leave a diagnostics report behind either. `verifyContracts({writeReport:'on-success'})` is
  // what enforces this; before the fix the gate wrote `verify-contracts-*.json` on every refusal.
  const reportsDir = join(root, '.dsh-bricks/.dsh-brick/reports');
  const reports = existsSync(reportsDir) ? readdirSync(reportsDir) : [];
  assert.deepEqual(
    reports.filter((name) => name.startsWith('verify-contracts-')),
    [],
    `${label}: a refused integration must not write a verification report (${reports.join(', ')})`,
  );
  assert.equal(
    reports.filter((name) => name.startsWith('integration-')).length,
    0,
    `${label}: a refused integration must not write an integration report (${reports.join(', ')})`,
  );
}

/** Snapshot the lock before a rejected run, for {@link assertNoSideEffects}. */
function lockSnapshot(root: string): string {
  return readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');
}

/**
 * A fully valid project (3 clean committed sub-repos, frozen contracts, lock matching HEAD), used as
 * the negative-control baseline: every test below breaks exactly one input and asserts the gate fires
 * with zero side effects.
 */
function validProject(options: { scenario?: 'no-siblings' | 'mockless' | 'with-mock' } = {}): {
  root: string;
  blueprint: Blueprint;
  commits: Record<string, string>;
  lockBaseline: string;
} {
  const { root, blueprint } = buildLedgerProject({ scenario: options.scenario ?? 'no-siblings' });
  initAndFreeze(root, blueprint);
  const commits = {
    'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
    'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
    'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
  };
  writeFileSync(
    join(root, '.dsh-bricks/bricks.lock.json'),
    `${JSON.stringify({ schema_version: 1, bricks: Object.fromEntries(Object.entries(commits).map(([id, commit]) => [id, { commit }])) }, null, 2)}\n`,
  );
  return { root, blueprint: readBlueprintYaml(root), commits, lockBaseline: lockSnapshot(root) };
}

describe('core/integrate: gate — sub-repo cleanliness', { skip: SKIP_NO_GIT }, () => {
  it('refuses a dirty sub-repo and names the offending file, with zero side effects', async () => {
    const { root, lockBaseline } = validProject();
    writeFileSync(join(root, 'bricks/ledger-engine/src/index.mjs'), 'export const tampered = true;\n');
    const result = await integrate({ rootDir: root, actor: { kind: 'master' } });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'SUBREPO_DIRTY');
    assert.ok(failure, `expected SUBREPO_DIRTY, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.subject, 'ledger-engine');
    assert.match(failure.message, /uncommitted/);
    assertNoSideEffects(root, 'dirty sub-repo', lockBaseline);
  });

  it('refuses an untracked file in a sub-repo', async () => {
    const { root, lockBaseline } = validProject();
    writeFileSync(join(root, 'bricks/ledger-cli/stray.txt'), 'untracked\n');
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.code === 'SUBREPO_DIRTY' && f.subject === 'ledger-cli'));
    assertNoSideEffects(root, 'untracked file', lockBaseline);
  });
});

describe('core/integrate: gate — drifted / illegal status', { skip: SKIP_NO_GIT }, () => {
  it('refuses a drifted brick', async () => {
    const { root, blueprint, lockBaseline } = validProject();
    const current = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: current.revision,
      next: {
        ...current,
        bricks: current.bricks.map((b) => (b.id === 'ledger-engine' ? { ...b, status: 'drifted' as const } : b)),
      },
      actor: { kind: 'system' },
      // `brick.transition`-style writes are not needed here: we only need the on-disk status.
      type: 'blueprint.external_sync',
      payload: { cause: 'test' },
    });
    void blueprint;
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'BRICK_DRIFTED');
    assert.ok(failure, `expected BRICK_DRIFTED, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.subject, 'ledger-engine');
    assertNoSideEffects(root, 'drifted brick', lockBaseline);
  });

  it('refuses a brick whose status is not integratable (e.g. verifying)', () => {
    const { root } = validProject();
    const blueprint = readBlueprintYaml(root);
    // `ready -> verifying` is not a legal transition, so the on-disk state is produced by a
    // hand-edited blueprint.yaml (exactly what a human editing YAML can do); the pure gate decides.
    const tampered: Blueprint = {
      ...blueprint,
      bricks: blueprint.bricks.map((b) => (b.id === 'ledger-cli' ? { ...b, status: 'verifying' as const } : b)),
    };
    const failures = evaluateIntegrationGates({ rootDir: root, blueprint: tampered, release: false });
    assert.ok(
      failures.some((f) => f.code === 'BRICK_STATUS_NOT_INTEGRATABLE' && f.subject === 'ledger-cli'),
      JSON.stringify(failures),
    );
  });
});

describe('core/integrate: gate — HEAD vs declared commit', { skip: SKIP_NO_GIT }, () => {
  it('refuses when the sub-repo HEAD no longer matches the lock', async () => {
    const { root, lockBaseline } = validProject();
    // Advance the repo: commit a change so HEAD differs from the locked commit.
    writeTree(join(root, 'bricks/money-core'), { 'extra.txt': 'extra\n' });
    git(join(root, 'bricks/money-core'), ['add', '-A']);
    git(join(root, 'bricks/money-core'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'advance']);
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'SUBREPO_HEAD_MISMATCH');
    assert.ok(failure, `expected SUBREPO_HEAD_MISMATCH, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.subject, 'money-core');
    assertNoSideEffects(root, 'HEAD mismatch', lockBaseline);
  });

  it('acceptHead upgrades the lock to the new HEAD after a member delivers a commit (g-036)', async () => {
    const { root, commits, lockBaseline } = validProject();
    // A member brick delivered a new commit on top of the locked one.
    writeTree(join(root, 'bricks/money-core'), { 'extra.txt': 'extra\n' });
    git(join(root, 'bricks/money-core'), ['add', '-A']);
    git(join(root, 'bricks/money-core'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'advance']);
    const newHead = git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim();
    assert.notEqual(newHead, commits['money-core']);

    const result = await integrate({ rootDir: root, acceptHead: true });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.failures.length, 0);
    assert.deepEqual(
      result.lockRebased.map((r) => ({ ...r })),
      [{ brickId: 'money-core', from: commits['money-core'], to: newHead }],
    );
    assert.match(result.summary, /1 lock commit\(s\) rebased/);

    // The new lock records the delivered commit, and only that entry moved.
    const lock = result.lock!;
    assert.equal(lock.bricks['money-core']!.commit, newHead);
    assert.equal(lock.bricks['ledger-engine']!.commit, commits['ledger-engine']);
    assert.equal(lock.bricks['ledger-cli']!.commit, commits['ledger-cli']);
    assert.notEqual(lockBaseline, readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8'));
    assert.deepEqual(readJson(root, '.dsh-bricks/bricks.lock.json'), lock);
    assert.notEqual(result.lockPath, null);

    // The audit event carries the rebase facts and the accepted parameters.
    const executed = eventsOf(root).filter((e) => e.type === 'integration.executed') as {
      type: string;
      payload?: Record<string, unknown>;
    }[];
    assert.equal(executed.length, 1);
    assert.equal(executed[0]!.payload?.['accept_head'], true);
    assert.deepEqual(executed[0]!.payload?.['lock_rebased'], [{ brick_id: 'money-core', from: commits['money-core'], to: newHead }]);

    // A second run without the opt-in no longer needs the upgrade: the lock matches HEAD.
    const rerun = await integrate({ rootDir: root });
    assert.equal(rerun.ok, true, JSON.stringify(rerun.failures));
    assert.deepEqual(rerun.lockRebased, []);
    // acceptHead with nothing to rebase reports an empty list, never a fabricated entry.
    const noop = await integrate({ rootDir: root, acceptHead: true });
    assert.equal(noop.ok, true);
    assert.deepEqual(noop.lockRebased, []);
  });

  it('acceptHead does not bypass the other gates, and a failed upgrade leaves the lock untouched (g-036)', async () => {
    const { root, commits, lockBaseline } = validProject();
    // Advance the sub-repo, then break a *different* gate: a dirty tree.
    writeTree(join(root, 'bricks/money-core'), { 'extra.txt': 'extra\n' });
    git(join(root, 'bricks/money-core'), ['add', '-A']);
    git(join(root, 'bricks/money-core'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'advance']);
    writeFileSync(join(root, 'bricks/ledger-engine/src/index.mjs'), 'export const tampered = true;\n');

    const dirty = await integrate({ rootDir: root, acceptHead: true });
    assert.equal(dirty.ok, false);
    assert.ok(dirty.failures.some((f) => f.code === 'SUBREPO_DIRTY' && f.subject === 'ledger-engine'), JSON.stringify(dirty.failures));
    assert.equal(dirty.failures.some((f) => f.code === 'SUBREPO_HEAD_MISMATCH'), false, 'accepted HEAD must not be reported as a mismatch');
    assertNoSideEffects(root, 'acceptHead + dirty tree', lockBaseline);

    // Clean the dirty file and break the contract-hash gate instead: still refused, still no writes.
    git(join(root, 'bricks/ledger-engine'), ['checkout', '--', 'src/index.mjs']);
    writeFileSync(join(root, 'contracts/money-core__money.md'), 'tampered spec\n');
    const tampered = await integrate({ rootDir: root, acceptHead: true });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.failures.some((f) => f.code === 'CONTRACT_HASH_MISMATCH'), JSON.stringify(tampered.failures));
    assertNoSideEffects(root, 'acceptHead + contract hash mismatch', lockBaseline);
    // The pre-acceptance lock is byte-identical: the new HEAD was not written anywhere.
    assert.deepEqual(readJson(root, '.dsh-bricks/bricks.lock.json'), JSON.parse(lockBaseline));
    assert.equal((readJson(root, '.dsh-bricks/bricks.lock.json') as { bricks: Record<string, { commit: string }> }).bricks['money-core']!.commit, commits['money-core']);

    // Without the opt-in the HEAD gate still wins (the default stays a refusal).
    const dflt = await integrate({ rootDir: root });
    assert.equal(dflt.ok, false);
    assert.ok(dflt.failures.some((f) => f.code === 'SUBREPO_HEAD_MISMATCH' && f.subject === 'money-core'), JSON.stringify(dflt.failures));
    assert.match(dflt.failures.find((f) => f.code === 'SUBREPO_HEAD_MISMATCH')!.message, /accept_head: true/);
  });

  it('evaluateIntegrationGates only drops SUBREPO_HEAD_MISMATCH when acceptHead is set', () => {
    const { root, blueprint } = validProject();
    writeTree(join(root, 'bricks/money-core'), { 'extra.txt': 'extra\n' });
    git(join(root, 'bricks/money-core'), ['add', '-A']);
    git(join(root, 'bricks/money-core'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'advance']);

    const strict = evaluateIntegrationGates({ rootDir: root, blueprint, release: false });
    assert.ok(strict.some((f) => f.code === 'SUBREPO_HEAD_MISMATCH' && f.subject === 'money-core'));
    const relaxed = evaluateIntegrationGates({ rootDir: root, blueprint, release: false, acceptHead: true });
    assert.equal(relaxed.some((f) => f.code === 'SUBREPO_HEAD_MISMATCH'), false, JSON.stringify(relaxed));
    assert.equal(relaxed.length, 0, JSON.stringify(relaxed));

    // A dirty sub-repo is still refused even with acceptHead.
    writeFileSync(join(root, 'bricks/money-core/stray.txt'), 'stray\n');
    const dirty = evaluateIntegrationGates({ rootDir: root, blueprint, release: false, acceptHead: true });
    assert.ok(dirty.some((f) => f.code === 'SUBREPO_DIRTY' && f.subject === 'money-core'), JSON.stringify(dirty));
  });
});

describe('core/integrate: gate — contracts', { skip: SKIP_NO_GIT }, () => {
  it('refuses a consumed contract that is not frozen', () => {
    const { root } = validProject();
    const blueprint = readBlueprintYaml(root);
    // Exercise the pure gate directly: `frozen -> draft` is an illegal *transition* in the state
    // machine, so it can never be reached through writeBlueprint — but a hand-edited
    // blueprint.yaml can contain it, which is exactly the case the gate must catch.
    const tampered: Blueprint = {
      ...blueprint,
      contracts: blueprint.contracts.map((c) =>
        c.id === 'ledger-engine/posting' ? { ...c, status: 'draft' as const } : c,
      ),
    };
    const failures = evaluateIntegrationGates({ rootDir: root, blueprint: tampered, release: false });
    assert.ok(
      failures.some((f) => f.code === 'CONTRACT_UNFROZEN' && f.subject === 'ledger-engine/posting'),
      JSON.stringify(failures),
    );
  });

  it('refuses when a contract spec file changed after freezing (spec_hash mismatch)', async () => {
    const { root, lockBaseline } = validProject();
    // Edit the spec on disk without re-freezing: the declared hash is now a lie.
    writeFileSync(join(root, 'contracts/money-core__money.md'), '# money-core/money\n\nTOTALLY DIFFERENT\n');
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((f) => f.code === 'CONTRACT_HASH_MISMATCH' && f.subject === 'money-core/money'),
      JSON.stringify(result.failures),
    );
    assertNoSideEffects(root, 'spec hash mismatch', lockBaseline);
  });

  it('refuses a missing spec file', async () => {
    const { root, lockBaseline } = validProject();
    writeFileSync(join(root, 'contracts/ledger-cli__report.md'), '# ledger-cli/report\n\nspec\n');
    // Re-freeze so the gate reaches the "spec hash" stage rather than the frozen-status stage.
    const current = readBlueprintYaml(root);
    const { computeSpecHash } = await import('../sync.ts');
    writeBlueprint({
      rootDir: root,
      baseRevision: current.revision,
      next: {
        ...current,
        contracts: current.contracts.map((c) => ({
          ...c,
          spec_hash: computeSpecHash(join(root, c.spec_path)),
        })),
      },
      actor: { kind: 'system' },
      type: 'blueprint.external_sync',
      payload: { cause: 'test' },
    });
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'contracts/ledger-cli__report.md'));
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    // A missing spec is caught twice over: the verify stage reports CONTRACT_NOT_VERIFIED and the
    // static gate would report CONTRACT_HASH_MISMATCH. Either is a correct, explicit refusal.
    assert.ok(
      result.failures.some(
        (f) =>
          f.subject === 'ledger-cli/report' &&
          (f.code === 'CONTRACT_HASH_MISMATCH' || f.code === 'CONTRACT_NOT_VERIFIED'),
      ),
      JSON.stringify(result.failures),
    );
    assertNoSideEffects(root, 'missing spec', lockBaseline);
  });
});

describe('core/integrate: gate — release restrictions', { skip: SKIP_NO_GIT }, () => {
  it('refuses workspace-link on a formal release (and allows it otherwise)', async () => {
    const { root, lockBaseline } = validProject();
    const current = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: current.revision,
      next: {
        ...current,
        bricks: current.bricks.map((b) =>
          b.id === 'ledger-cli'
            ? { ...b, delivery: { mode: 'workspace-link' as const, mount_to: 'integration/vendor/ledger-cli' } }
            : b,
        ),
      },
      actor: { kind: 'system' },
      type: 'blueprint.external_sync',
      payload: { cause: 'test' },
    });

    const releaseFailed = await integrate({ rootDir: root, release: true });
    assert.equal(releaseFailed.ok, false);
    assert.ok(
      releaseFailed.failures.some((f) => f.code === 'WORKSPACE_LINK_FORBIDDEN' && f.subject === 'ledger-cli'),
      JSON.stringify(releaseFailed.failures),
    );
    assertNoSideEffects(root, 'workspace-link release', lockBaseline);
  });

  it('refuses pack-tarball (reserved, not implemented) rather than silently skipping it', async () => {
    const { root, lockBaseline } = validProject();
    const current = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: current.revision,
      next: {
        ...current,
        bricks: current.bricks.map((b) =>
          b.id === 'ledger-engine'
            ? { ...b, delivery: { mode: 'pack-tarball' as const, mount_to: 'integration/vendor/ledger-engine' } }
            : b,
        ),
      },
      actor: { kind: 'system' },
      type: 'blueprint.external_sync',
      payload: { cause: 'test' },
    });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.code === 'PACK_TARBALL_UNSUPPORTED'));
    assertNoSideEffects(root, 'pack-tarball', lockBaseline);
  });
});

describe('core/integrate: gate — mock leakage in production artifacts', { skip: SKIP_NO_GIT }, () => {
  it('refuses when a built artifact bakes in mock data, leaving integration/ untouched', async () => {
    const { root } = validProject();
    // Make ledger-engine's build emit a file that imports the local mock.
    writeTree(join(root, 'bricks/ledger-engine'), {
      'build.mjs': [
        "import { cpSync, mkdirSync, writeFileSync } from 'node:fs';",
        "mkdirSync('dist', { recursive: true });",
        "cpSync('src/index.mjs', 'dist/index.mjs');",
        "writeFileSync('dist/config.mjs', 'export const FX = \"http://127.0.0.1:4101/mock/quote\";');",
        '',
      ].join('\n'),
    });
    git(join(root, 'bricks/ledger-engine'), ['add', '-A']);
    git(join(root, 'bricks/ledger-engine'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'leak']);
    // Re-lock so the HEAD gate does not fire first: we want the leak gate to be the one under test.
    const head = git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim();
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as { bricks: Record<string, { commit: string }> };
    lock.bricks['ledger-engine']!.commit = head;
    writeFileSync(join(root, '.dsh-bricks/bricks.lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
    const lockBeforeRun = lockSnapshot(root);

    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'MOCK_LEAK');
    assert.ok(failure, `expected MOCK_LEAK, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.match(failure.message, /leaks mock data/);
    assert.ok(result.mockLeakFindings.length > 0);
    assertNoSideEffects(root, 'mock leak', lockBeforeRun);
  });
});

describe('core/integrate: gate — mock verification', { skip: SKIP_NO_GIT }, () => {
  it('refuses when a declared local-server mock fails its verify_cmd', async () => {
    const { root, lockBaseline } = validProject({ scenario: 'with-mock' });
    // Break the mock's self-check: it must no longer conform to the contract.
    writeTree(join(root, 'mocks/fx-gateway'), { 'verify-mock.mjs': 'process.exit(1);\n' });
    const result = await integrate({ rootDir: root, readyTimeoutMs: 5_000 });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((f) => f.code === 'MOCK_NOT_VERIFIED' && f.subject === 'fx-gateway'),
      JSON.stringify(result.failures),
    );
    assert.equal(result.verify?.mode, 'mock');
    assertNoSideEffects(root, 'mock verify failure', lockBaseline);
  });

  it('refuses when a declared mock directory is missing', async () => {
    const { root, lockBaseline } = validProject({ scenario: 'with-mock' });
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'mocks/fx-gateway'), { recursive: true, force: true });
    const result = await integrate({ rootDir: root, readyTimeoutMs: 3_000 });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.code === 'MOCK_NOT_VERIFIED' && f.subject === 'fx-gateway'));
    assertNoSideEffects(root, 'missing mock dir', lockBaseline);
  });
});

describe('core/integrate: gate — read-only evaluator', { skip: SKIP_NO_GIT }, () => {
  it('reports every problem at once and writes nothing', () => {
    const { root } = validProject();
    writeFileSync(join(root, 'bricks/money-core/dirty.txt'), 'x\n');
    const before = readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8');
    const failures = evaluateIntegrationGates({
      rootDir: root,
      blueprint: readBlueprintYaml(root),
      release: true,
    });
    assert.ok(failures.some((f) => f.code === 'SUBREPO_DIRTY'));
    assert.equal(readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8'), before);
    assert.equal(exists(root, '.dsh-bricks/bricks.lock.json'), true, 'the pre-existing lock is untouched (not rewritten)');
  });
});

describe('core/integrate: sibling optionality', { skip: SKIP_NO_GIT }, () => {
  it('accepts a structure with zero siblings', async () => {
    const { root } = validProject({ scenario: 'no-siblings' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.verify?.mocks.length, 0);
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as { siblings: Record<string, unknown> };
    assert.deepEqual(lock.siblings, {});
  });

  it('accepts a sibling that declares no mock (mock fields stay null, no error)', async () => {
    const { root } = validProject({ scenario: 'mockless' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      siblings: Record<string, { mock_strategy: string | null; mock_sha256: string | null }>;
    };
    assert.equal(lock.siblings['fx-gateway']!.mock_strategy, null);
    assert.equal(lock.siblings['fx-gateway']!.mock_sha256, null);
  });
});
