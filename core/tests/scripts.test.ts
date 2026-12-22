import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { STANDALONE_SCRIPT_NAMES, standaloneScripts, writeStandaloneScripts } from '../scripts.ts';
import {
  buildLedgerProject,
  cleanupTempRoots,
  git,
  gitAvailable,
  initAndFreeze,
  readJson,
  writeTree,
} from './integrate-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable() ? 'git unavailable' : false;

/**
 * Run a generated script in the project root with a **stripped environment**: only PATH and HOME.
 * Any accidental reliance on a `dsh-bricks`-specific variable would show up here.
 */
function runScript(root: string, name: string, args: readonly string[] = []): { code: number; output: string } {
  try {
    const out = execFileSync(process.execPath, [join(root, 'scripts', name), ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      timeout: 120_000,
    });
    return { code: 0, output: String(out) };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

/** Seed a lock whose commits match the sub-repos (the scripts read it for HEAD comparison). */
function seedLock(root: string): void {
  const commits: Record<string, { commit: string }> = {};
  for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
    commits[id] = { commit: git(join(root, 'bricks', id), ['rev-parse', 'HEAD']).trim() };
  }
  writeTree(root, { '.dsh-bricks/bricks.lock.json': `${JSON.stringify({ schema_version: 1, bricks: commits }, null, 2)}\n` });
}

describe('core/scripts: generation', () => {
  it('emits exactly the documented script set', () => {
    const scripts = standaloneScripts();
    assert.deepEqual(
      scripts.map((s) => s.name),
      [...STANDALONE_SCRIPT_NAMES],
    );
    for (const s of scripts) {
      assert.ok(s.content.startsWith('#!/usr/bin/env node'), `${s.name} must start with a node shebang`);
      assert.equal(s.mode, 0o755);
    }
  });

  it('generated scripts import nothing outside node: builtins', () => {
    for (const script of standaloneScripts()) {
      const imports = [...script.content.matchAll(/^\s*import\s[^\n]*?from\s+['"]([^'"]+)['"]/gmu)].map((m) => m[1]!);
      for (const specifier of imports) {
        assert.match(specifier, /^node:/, `${script.name} imports non-builtin "${specifier}"`);
      }
    }
  });

  it('generated scripts never reference the dsh-bricks core/ package', () => {
    for (const script of standaloneScripts()) {
      assert.equal(/from\s+['"][^'"]*core\//.test(script.content), false, `${script.name} imports core/`);
      assert.equal(/require\(['"]\.\.?\//.test(script.content), false, `${script.name} requires a relative module`);
    }
  });

  it('defines ROOT before using it (no temporal-dead-zone crash at startup)', () => {
    for (const script of standaloneScripts()) {
      const decl = script.content.indexOf('const ROOT =');
      assert.ok(decl > 0, `${script.name} must declare ROOT`);
      const firstUse = script.content.indexOf('loadProject()');
      if (firstUse === -1) continue;
      assert.ok(decl < firstUse, `${script.name}: ROOT must be declared before loadProject() runs`);
    }
  });

  it('writeStandaloneScripts is idempotent and keeps existing files unless forced', () => {
    const root = buildLedgerProject({ scenario: 'no-siblings' }).root;
    const first = writeStandaloneScripts(root);
    assert.equal(first.length, STANDALONE_SCRIPT_NAMES.length);
    const second = writeStandaloneScripts(root);
    assert.deepEqual(second, [], 'a second write must not touch existing scripts');
    const forced = writeStandaloneScripts(root, { force: true });
    assert.equal(forced.length, STANDALONE_SCRIPT_NAMES.length);
  });
});

describe('core/scripts: standalone execution (no dsh-bricks runtime)', { skip: SKIP_NO_GIT }, () => {
  it('verify.mjs runs green on a clean project', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    assert.equal(existsSync(join(root, 'node_modules')), false, 'the project must have no node_modules');

    const result = runScript(root, 'verify.mjs');
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /verify: OK/);
  });

  it('verify.mjs fails with a clear reason on a dirty sub-repo', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    writeTree(join(root, 'bricks/ledger-engine'), { 'dirty.txt': 'x\n' });
    const result = runScript(root, 'verify.mjs');
    assert.equal(result.code, 1);
    assert.match(result.output, /dirty working tree/);
    assert.match(result.output, /ledger-engine/);
  });

  it('verify.mjs fails on a contract spec_hash mismatch', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    writeTree(root, { 'contracts/money-core__money.md': '# tampered\n' });
    const result = runScript(root, 'verify.mjs');
    assert.equal(result.code, 1);
    assert.match(result.output, /spec_hash mismatch/);
  });

  it('integrate.mjs mounts both extraction modes and rewrites the lock', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);

    const result = runScript(root, 'integrate.mjs');
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /integrate: OK/);

    assert.ok(existsSync(join(root, 'integration/vendor/money-core/index.mjs')));
    assert.ok(existsSync(join(root, 'integration/vendor/ledger-engine/index.mjs')));
    assert.equal(existsSync(join(root, 'integration/vendor/money-core/.git')), false);

    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      bricks: Record<string, { artifact_sha256: string; delivery_mode: string }>;
      siblings: Record<string, { mock_sha256: string | null }>;
    };
    assert.equal(lock.bricks['money-core']!.delivery_mode, 'git-archive');
    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.match(lock.bricks[id]!.artifact_sha256, /^sha256:[0-9a-f]{64}$/);
    }
    // A mock is declared but never started by the standalone integrator: only its hash is recorded.
    assert.match(lock.siblings['fx-gateway']!.mock_sha256 ?? '', /^sha256:[0-9a-f]{64}$/);
  });

  it('integrate.mjs produces the same artifact_sha256 as the in-process engine', async () => {
    const { integrate } = await import('../integrate.ts');
    const standalone = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(standalone.root, standalone.blueprint);
    writeStandaloneScripts(standalone.root);
    seedLock(standalone.root);
    const ran = runScript(standalone.root, 'integrate.mjs');
    assert.equal(ran.code, 0, ran.output);
    const scriptLock = readJson(standalone.root, '.dsh-bricks/bricks.lock.json') as {
      bricks: Record<string, { artifact_sha256: string }>;
    };

    const engine = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(engine.root, engine.blueprint);
    seedLock(engine.root);
    const integrated = await integrate({ rootDir: engine.root });
    assert.equal(integrated.ok, true, JSON.stringify(integrated.failures));

    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.equal(
        scriptLock.bricks[id]!.artifact_sha256,
        integrated.lock!.bricks[id]!.artifact_sha256,
        `${id}: standalone and engine must agree on artifact_sha256`,
      );
    }
  });

  it('integrate.mjs refuses (with reasons, zero changes) when a sub-repo is dirty', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    const lockBefore = readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');
    writeTree(join(root, 'bricks/money-core'), { 'dirty.txt': 'x\n' });

    const result = runScript(root, 'integrate.mjs');
    assert.equal(result.code, 1);
    assert.match(result.output, /REFUSED/);
    assert.match(result.output, /dirty working tree/);
    assert.equal(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8'), lockBefore);
    assert.equal(existsSync(join(root, 'integration/vendor')), false);
  });

  it('integrate.mjs refuses a formal release with workspace-link', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    // Swap ledger-cli to workspace-link (a hand-edited blueprint, as the plugin would forbid otherwise).
    initAndFreeze(root, {
      ...blueprint,
      bricks: blueprint.bricks.map((b) =>
        b.id === 'ledger-cli'
          ? { ...b, delivery: { mode: 'workspace-link' as const, mount_to: 'integration/vendor/ledger-cli' } }
          : b,
      ),
    });
    writeStandaloneScripts(root);
    seedLock(root);
    const result = runScript(root, 'integrate.mjs', ['--release']);
    assert.equal(result.code, 1);
    assert.match(result.output, /workspace-link is forbidden in a release/);
  });

  it('install-git-hooks.mjs installs an executable pre-commit hook', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    // The fixture root is not itself a git repo; `git init` makes the hook install meaningful.
    git(root, ['init', '--quiet']);
    const result = runScript(root, 'install-git-hooks.mjs');
    assert.equal(result.code, 0, result.output);
    assert.ok(existsSync(join(root, '.git/hooks/pre-commit')));
  });

  it('scripts work on a project that never saw the plugin (blueprint + brics only)', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    // Deliberately skip initStructure: only the files a clone would have.
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    const verify = runScript(root, 'verify.mjs');
    assert.equal(verify.code, 0, verify.output);
  });
});

/**
 * N3: the standalone integrator used to ship **without** the Mock-leakage audit that
 * `core/integrate.ts` performs, so a project built without the plugin could mount a production
 * artifact with a baked-in Mock that the plugin would have refused. These tests pin the audit into
 * the generated script and prove it refuses for the same reason (no `integration/` residue).
 */
describe('core/scripts: standalone integrator runs the Mock-leak audit', { skip: SKIP_NO_GIT }, () => {
  it('refuses when a staged artifact bakes in mock data, leaving integration/ untouched', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    // ledger-engine's build emits a file that hard-codes the local Mock endpoint.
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
    // Re-seed so the HEAD gate cannot fire first: the leak gate must be the one under test.
    seedLock(root);
    writeStandaloneScripts(root);
    const lockBefore = readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');

    const result = runScript(root, 'integrate.mjs');
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /REFUSED/);
    assert.match(result.output, /leaks mock data \(hardcoded-mock-endpoint\)/);
    assert.match(result.output, /config\.mjs/);
    // Zero side effects: no mount, lock byte-identical, staging cleaned up.
    assert.equal(existsSync(join(root, 'integration/vendor')), false);
    assert.equal(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8'), lockBefore);
    assert.equal(existsSync(join(root, '.dsh-bricks/.dsh-brick/runtime/scripts-staging')), false);
  });

  it('--live withholds mock_sha256 and marks mock_verified false (N2 parity)', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);

    const result = runScript(root, 'integrate.mjs', ['--live']);
    assert.equal(result.code, 0, result.output);
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      siblings: Record<string, { mock_sha256: string | null; mock_verified: boolean; mock_strategy: string | null }>;
      integration_verify: { sibling_mode: string };
    };
    assert.equal(lock.integration_verify.sibling_mode, 'live');
    // No mock was exercised under --live, so no digest may be attested.
    assert.equal(lock.siblings['fx-gateway']!.mock_sha256, null);
    assert.equal(lock.siblings['fx-gateway']!.mock_verified, false);
    assert.equal(lock.siblings['fx-gateway']!.mock_strategy, 'local-server', 'the declared strategy is still recorded');
  });

  it('--live and --mock together are refused', () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    writeStandaloneScripts(root);
    seedLock(root);
    const lockBefore = readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');
    const result = runScript(root, 'integrate.mjs', ['--live', '--mock']);
    assert.equal(result.code, 1);
    assert.match(result.output, /mutually exclusive/);
    assert.equal(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8'), lockBefore);
  });
});
