import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { integrate, verifyContracts } from '../integrate.ts';
import { readBlueprintYaml } from '../storage.ts';
import { readEvents } from '../events.ts';
import type { Blueprint } from '../model.ts';
import {
  buildLedgerProject,
  cleanupTempRoots,
  exists,
  gitAvailable,
  initAndFreeze,
  readJson,
} from './integrate-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable() ? 'git unavailable' : false;

interface LockJson {
  readonly schema_version: number;
  readonly blueprint_revision: number;
  readonly release: boolean;
  readonly bricks: Record<
    string,
    {
      readonly commit: string | null;
      readonly delivery_mode: string;
      readonly mount_to: string;
      readonly artifact_sha256: string;
      readonly contracts: Record<string, { readonly spec_hash: string; readonly verified_exit_code: number | null }>;
    }
  >;
  readonly siblings: Record<
    string,
    {
      readonly mock_strategy: string | null;
      readonly mock_sha256: string | null;
      readonly mock_verified_exit_code: number | null;
      readonly contracts: Record<string, { readonly verified_mode: string; readonly spec_hash: string }>;
    }
  >;
  readonly integration_verify: { readonly command: string | null; readonly sibling_mode: string; readonly exit_code: number | null };
}

function prepare(
  options: { scenario?: 'no-siblings' | 'mockless' | 'with-mock'; verifyCmd?: string } = {},
): { root: string; blueprint: Blueprint } {
  const { root, blueprint } = buildLedgerProject({
    scenario: options.scenario ?? 'with-mock',
    ...(options.verifyCmd !== undefined ? { verifyCmd: options.verifyCmd } : {}),
  });
  initAndFreeze(root, blueprint);
  return { root, blueprint: readBlueprintYaml(root) };
}

describe('core/integrate: mini-ledger end-to-end (temp dir)', { skip: SKIP_NO_GIT }, () => {
  it('integrates all three bricks, both extraction modes, and the FX mock — producing a real lock', async () => {
    const { root } = prepare();
    const result = await integrate({ rootDir: root, actor: { kind: 'master' } });

    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.release, false);
    assert.equal(result.siblingMode, 'mock');
    assert.equal(result.bricks.length, 3);
    assert.deepEqual(
      result.bricks.map((b) => b.brickId).sort(),
      ['ledger-cli', 'ledger-engine', 'money-core'],
    );

    // Both extraction modes actually ran.
    const modes = Object.fromEntries(result.bricks.map((b) => [b.brickId, b.mode]));
    assert.equal(modes['money-core'], 'git-archive');
    assert.equal(modes['ledger-engine'], 'dist-extract');
    assert.equal(modes['ledger-cli'], 'dist-extract');

    // The mount points contain the built artifacts (dist/ was stripped, source was archived).
    assert.equal(exists(root, 'integration/vendor/money-core/index.mjs'), true);
    assert.equal(exists(root, 'integration/vendor/ledger-engine/index.mjs'), true);
    assert.equal(exists(root, 'integration/vendor/ledger-cli/index.mjs'), true);
    assert.equal(exists(root, 'integration/vendor/money-core/.git'), false, 'git-archive must strip .git');

    // integration.verify_cmd ran against the mounted artifacts and computed the right total.
    assert.equal(result.integrationVerifyExitCode, 0);

    // The lock captures bricks + sibling/mock snapshot.
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;
    assert.equal(lock.schema_version, 1);
    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.match(lock.bricks[id]!.artifact_sha256, /^sha256:[0-9a-f]{64}$/);
      assert.match(lock.bricks[id]!.commit ?? '', /^[0-9a-f]{40}$/);
    }
    const sibling = lock.siblings['fx-gateway']!;
    assert.equal(sibling.mock_strategy, 'local-server');
    assert.match(sibling.mock_sha256 ?? '', /^sha256:[0-9a-f]{64}$/);
    assert.equal(sibling.mock_verified_exit_code, 0);
    // N2 positive control: in `mock` mode the mock WAS verified, so the digest is attested.
    assert.equal((sibling as unknown as { mock_verified: boolean }).mock_verified, true);
    assert.equal(sibling.contracts['fx-gateway/quote']!.verified_mode, 'mock');
    assert.equal(lock.integration_verify.sibling_mode, 'mock');
    assert.equal(lock.integration_verify.exit_code, 0);

    // Exactly one integration.executed event, carrying the blueprint revision.
    const events = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
    const executed = events.filter((e) => e.type === 'integration.executed');
    assert.equal(executed.length, 1);
    assert.equal(typeof executed[0]!.payload['revision'], 'number');
    assert.equal(executed[0]!.payload['sibling_mode'], 'mock');

    // Report landed under .dsh-brick/reports/.
    assert.ok(result.reportPath !== null);
    assert.ok(exists(root, result.reportPath!));
  });

  it('is deterministic: a second integration yields identical artifact_sha256 and mock_sha256', async () => {
    const { root } = prepare();
    const first = await integrate({ rootDir: root });
    assert.equal(first.ok, true, JSON.stringify(first.failures));
    const lock1 = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;

    const second = await integrate({ rootDir: root });
    assert.equal(second.ok, true, JSON.stringify(second.failures));
    const lock2 = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;

    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.equal(lock2.bricks[id]!.artifact_sha256, lock1.bricks[id]!.artifact_sha256, `artifact_sha256 of ${id} drifted`);
    }
    assert.equal(lock2.siblings['fx-gateway']!.mock_sha256, lock1.siblings['fx-gateway']!.mock_sha256);
  });

  it('reaps the mock process: no listening process survives the integration', async () => {
    const { root } = prepare();
    const verify = await verifyContracts({ rootDir: root, mode: 'mock' });
    const mock = verify.mocks.find((m) => m.siblingId === 'fx-gateway')!;
    assert.ok(mock.pid !== null);
    let alive = true;
    try {
      process.kill(mock.pid!, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, 'the FX mock must not outlive the verification');
  });

  it('starts the Sibling mock around integration.verify_cmd (not only around contract verification)', async () => {
    const { root } = prepare();
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));

    // The verify command's FX half is mandatory in this fixture, so exit 0 already proves the
    // endpoint was injected. The records below say WHO supplied it and whether it was reaped.
    assert.equal(result.integrationMocks.length, 1);
    const mock = result.integrationMocks[0]!;
    assert.equal(mock.siblingId, 'fx-gateway');
    assert.equal(mock.endpointEnv, 'FX_GATEWAY_URL');
    assert.match(String(mock.endpointUrl), /^http:\/\/127\.0\.0\.1:\d+\/health$/);
    assert.ok(mock.pid !== null);
    // g-010 N-2: `alive` must be sampled **after** `close()`, so the success path reports `false`.
    // It used to be the pre-close snapshot, which always said `true` here and read as a leak.
    assert.equal(mock.alive, false, 'integrationMocks[].alive must be a post-reap sample, not a pre-close one');

    // Reaped on the success path: asserted against the OS, not against the engine's bookkeeping.
    let alive = true;
    try {
      process.kill(mock.pid!, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `integration mock pid ${mock.pid} outlived the integration`);
  });

  it('reports no integration mocks when the Sibling declares none', async () => {
    // A mock-less Sibling must not acquire a process just because the mode is 'mock'.
    const { root } = prepare({ scenario: 'mockless' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.integrationMocks, []);
  });

  it('a formal release integrates the same way and records release:true', async () => {
    const { root } = prepare();
    const result = await integrate({ rootDir: root, release: true });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;
    assert.equal(lock.release, true);
    // No mock leakage in the shipped production artifacts.
    assert.deepEqual(result.mockLeakFindings, []);
  });

  it('runs with zero siblings and still verifies + integrates', async () => {
    const { root } = prepare({ scenario: 'no-siblings' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    // The integration verifier skips the FX call when FX_GATEWAY_URL is absent.
    assert.equal(result.integrationVerifyExitCode, 0);
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;
    assert.deepEqual(lock.siblings, {});
  });

  it('runs with a mock-less sibling and integrates fine', async () => {
    const { root } = prepare({ scenario: 'mockless' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;
    assert.equal(lock.siblings['fx-gateway']!.mock_strategy, null);
  });

  it('fails the whole run when integration.verify_cmd fails, leaving the lock untouched', async () => {
    const { root } = prepare();
    // Seed a lock first: without a declared commit the HEAD gate fires before verify_cmd ever runs.
    const ok = await integrate({ rootDir: root });
    assert.equal(ok.ok, true, JSON.stringify(ok.failures));
    // Break the assembled product: the engine's summarize() is now wrong.
    execFileSync('sh', ['-c', 'printf "%s" "export function summarize(){return {total:0,count:0}}" > bricks/ledger-engine/src/index.mjs'], {
      cwd: root,
    });
    const { git } = await import('./integrate-fixtures.ts');
    git(join(root, 'bricks/ledger-engine'), ['add', '-A']);
    git(join(root, 'bricks/ledger-engine'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'break']);
    // Re-lock the engine so the HEAD gate passes and integration.verify_cmd is what fails.
    const head = git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim();
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as unknown as { bricks: Record<string, { commit: string }> };
    lock.bricks['ledger-engine']!.commit = head;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, '.dsh-bricks/bricks.lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
    const before = readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');

    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((f) => f.code === 'INTEGRATION_VERIFY_FAILED'),
      JSON.stringify(result.failures),
    );
    assert.notEqual(result.integrationVerifyExitCode, 0);
    // The lock file was not rewritten after the failed verify.
    assert.equal(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8'), before);
  });

  it('produces a mount tree that contains no mocks/ reference in any shipped file', async () => {
    const { root } = prepare();
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, name.name);
        if (name.isDirectory()) out.push(...walk(abs));
        else out.push(abs);
      }
      return out;
    };
    const files = walk(join(root, 'integration/vendor'));
    // money-core is archived whole (index.mjs + package.json); the two dist-extract bricks each
    // mount only their built dist/index.mjs (the dist/ prefix is stripped).
    assert.equal(files.length, 4, `unexpected mount file set: ${files.join(', ')}`);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      assert.equal(/mocks\//.test(text), false, `${file} references mocks/`);
    }
  });
});

/**
 * N5 / g-010 N-1 — the **`live` positive control**.
 *
 * Before this, `sibling_mode: 'live'` was only ever exercised at the `verifyContracts` level; the
 * `integrate` path had no test at all, so "live starts no mock and injects no endpoint" rested on
 * reading the code. These tests pin the observable contract instead:
 *
 * - no mock process is started anywhere in the run (`integrationMocks === []`),
 * - `integration.verify_cmd` runs **without** the Sibling's `endpoint_env` (proved from inside the
 *   child process, not from the engine's own bookkeeping),
 * - the lock records `sibling_mode: 'live'`, withholds `mock_sha256` and sets `mock_verified: false`.
 */
describe('core/integrate: sibling_mode live is a real positive control', { skip: SKIP_NO_GIT }, () => {
  /** A verify_cmd that records what the child process actually saw, then succeeds. */
  const PROBE_CMD = `node -e "const fs=require('node:fs');fs.writeFileSync('.live-probe.json', JSON.stringify({ fx: process.env.FX_GATEWAY_URL ?? null }));"`;

  it('starts no mock, injects no endpoint, and records an unverified mock in the lock', async () => {
    // The default fixture verifier *demands* FX_GATEWAY_URL, which is exactly how mock mode proves
    // injection. Under live nothing may be injected, so this run uses a probe command that records
    // what the child really saw instead of asserting the mock-mode contract.
    const { root } = prepare({ verifyCmd: PROBE_CMD });
    const result = await integrate({ rootDir: root, siblingMode: 'live' });
    assert.equal(result.ok, true, JSON.stringify(result.failures));

    // 1. No mock process was started for the integration command.
    assert.deepEqual(result.integrationMocks, [], 'live mode must not start any Sibling mock');
    assert.equal(result.siblingMode, 'live');

    // 2. The child process genuinely saw no endpoint.
    const probe = JSON.parse(readFileSync(join(root, '.live-probe.json'), 'utf8')) as { fx: string | null };
    assert.equal(probe.fx, null, 'live mode must not inject the Sibling endpoint_env');

    // 3. The contract gate also skipped the mock (it never started), and the lock says so.
    assert.equal(result.verify?.mode, 'live');
    const mock = result.verify?.mocks.find((m) => m.siblingId === 'fx-gateway');
    assert.equal(mock?.status, 'skipped');
    assert.equal(mock?.started, false);

    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as LockJson;
    const sibling = lock.siblings['fx-gateway']! as unknown as { mock_sha256: string | null; mock_verified: boolean };
    assert.equal(lock.integration_verify.sibling_mode, 'live');
    assert.equal(sibling.mock_sha256, null, 'an unverified mock must not publish a digest');
    assert.equal(sibling.mock_verified, false);
  });

  it('live mode mounts the bricks exactly like mock mode (live is not a degraded run)', async () => {
    const { root } = prepare({ verifyCmd: PROBE_CMD });
    const result = await integrate({ rootDir: root, siblingMode: 'live' });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.bricks.length, 3);
    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.equal(exists(root, `integration/vendor/${id}`), true, `${id} must be mounted in live mode`);
    }
    const modes = Object.fromEntries(result.bricks.map((b) => [b.brickId, b.mode]));
    assert.equal(modes['money-core'], 'git-archive');
    assert.equal(modes['ledger-engine'], 'dist-extract');
  });
});

/**
 * g-010 N-3 — the "integration environment could not be prepared" refusal.
 *
 * The review found this `catch` reachable only through `integrate({verify:false})` (with the
 * contract gate on, a broken mock is refused one gate earlier) and, more importantly, **untested**.
 * A mock that dies at its second start is the honest way to reach it: the gate's own mock start
 * succeeded, so only `runIntegrationVerifyCommand` can fail.
 */
describe('core/integrate: a Sibling mock that cannot start leaves an explicit record', { skip: SKIP_NO_GIT }, () => {
  /** A local-server mock that dies immediately — its healthcheck can never pass. */
  const DEAD_MOCK = `
process.exit(7);
`;

  it('with verify:false + a dead mock, refuses with MOCK_NOT_VERIFIED and says the verify never ran', async () => {
    const { root } = prepare();
    // `verify:false` skips the contract gate entirely, so this broken mock is not caught one gate
    // earlier — `runIntegrationVerifyCommand` is the only thing that can notice it.
    writeFileSync(join(root, 'mocks/fx-gateway/server.mjs'), DEAD_MOCK);

    const result = await integrate({ rootDir: root, verify: false, readyTimeoutMs: 2_000 });

    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'MOCK_NOT_VERIFIED');
    assert.ok(failure, `expected MOCK_NOT_VERIFIED, got ${JSON.stringify(result.failures)}`);
    assert.equal(failure.subject, 'integration.verify_cmd');
    assert.match(failure.message, /could not prepare the integration environment/);
    assert.match(failure.message, /healthcheck/);

    // `verify:false` means the contract gate never ran, so no verification report may be invented.
    assert.equal(result.verify, null);
    // N-3: `exit_code: null` alone is ambiguous (no command / not run / could not prepare).
    // `integrationVerifyRan` is the unambiguous "it never ran" signal, and no lock was written.
    assert.equal(result.integrationVerifyRan, false);
    assert.equal(result.integrationVerifyExitCode, null);
    assert.equal(result.lock, null);
    assert.equal(exists(root, '.dsh-bricks/bricks.lock.json'), false, 'a refused integration must not write a lock');

    // The mocks that did start were still reaped by the `finally`.
    assert.deepEqual(result.integrationMocks, [], 'a mock that never became healthy has nothing to report');
    const reportsDir = join(root, '.dsh-bricks/.dsh-brick/reports');
    const reports = existsSync(reportsDir) ? readdirSync(reportsDir).filter((n) => n.startsWith('integration-')) : [];
    assert.deepEqual(reports, [], 'a refused integration must not write an integration report');
  });

  it('records integrationVerifyRan:true when the command really ran and failed', async () => {
    const { root } = prepare({ verifyCmd: 'node -e "process.exit(9)"' });
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.code === 'INTEGRATION_VERIFY_FAILED'), JSON.stringify(result.failures));
    assert.equal(result.integrationVerifyRan, true, 'a real exit code means the command ran');
    assert.equal(result.integrationVerifyExitCode, 9);
  });
});
