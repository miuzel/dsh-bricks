/**
 * Loop ⑧ — deterministic integration, end to end, and the "runs without the plugin" guarantee.
 *
 * This is the whole product in one flow:
 *
 *   dirty tree / drifted negative control (refused, nothing written)
 *   → clean commits → gates pass
 *   → extraction (git-archive + dist-extract) → staging → swap into `integration/`
 *   → Sibling mock started around `integration.verify_cmd`, its address injected as
 *     `endpoint_env` → real multi-currency consolidation runs against the **mounted** artifacts
 *   → the mock is reaped (asserted against the OS, not against the report)
 *   → `bricks.lock.json` (commits, artifact hashes, contract hashes, mock hash)
 *   → production-artifact zero-Mock-leak audit
 *   → the generated top-level `scripts/` run with plain Node.js, no plugin at all.
 *
 * Determinism is asserted directly: two consecutive integrations on unchanged sources must produce
 * identical `artifact_sha256` / `mock_sha256`.
 *
 * @module e2e/mini-ledger/loop8-integration
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readEvents } from '../../core/events.ts';
import {
  asRecord,
  brickFiles,
  cleanupTempRoots,
  commitAll,
  createE2EHost,
  exists,
  git,
  initRepo,
  makeMiniLedgerBlueprint,
  masterFiles,
  readJson,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

/** g-026: a brick receives its blueprint path (layered, at the project root); legacy fallback keeps the flat form. */
function brickPathOf(host: E2EHost, id: string): string {
  const brick = host.handle.service.readBlueprint().bricks.find((b) => b.id === id);
  return brick?.path ?? id;
}

interface LockJson {
  schema_version: number;
  blueprint_revision: number;
  release: boolean;
  bricks: Record<
    string,
    { commit: string | null; delivery_mode: string; mount_to: string; artifact_sha256: string; contracts: Record<string, { spec_hash: string }> }
  >;
  siblings: Record<string, { mock_strategy: string | null; mock_sha256: string | null; mock_verified_exit_code: number | null; endpoint_env: string | null }>;
  integration_verify: { command: string | null; sibling_mode: string; exit_code: number | null };
}

interface IntegrateResult {
  ok: boolean;
  release: boolean;
  siblingMode: string;
  bricks: { brickId: string; mode: string; mountTo: string; artifactSha256: string; fileCount: number; commit: string | null }[];
  failures: { code: string; subject: string; message: string }[];
  lock: LockJson | null;
  lockPath: string | null;
  mockLeakFindings: unknown[];
  integrationMocks: {
    siblingId: string;
    strategy: string;
    endpointUrl: string | null;
    endpointEnv: string | null;
    pid: number | null;
    alive: boolean;
  }[];
  integrationVerifyExitCode: number | null;
  summary: string;
  reportPath: string | null;
}

/** `kill(pid, 0)`: does the OS still know this process? (EPERM means "alive, not ours"). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface Booted {
  readonly host: E2EHost;
  /** Commit the mini-ledger brick sources so the clean-tree gate can pass. */
  readonly commitBricks: () => void;
}

/** Boot a frozen, fully committed mini-ledger repository (no provision needed for integration). */
async function boot(options: { readonly scenario?: 'with-sibling' | 'internal-only' } = {}): Promise<Booted> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint({ ...(options.scenario !== undefined ? { scenario: options.scenario } : {}) });
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');

  // g-026: brick directories live at their blueprint `path` (layered, at the project root).
  const commitBricks = (): void => {
    for (const [id, files] of Object.entries(brickFiles())) {
      const dir = join(host.root, brickPathOf(host, id));
      if (!exists(host.root, `${brickPathOf(host, id)}/.git`)) initRepo(dir, files);
    }
  };
  commitBricks();

  const contractIds = host.handle.service.readBlueprint().contracts.map((c) => c.id);
  for (const contractId of contractIds) {
    asRecord(
      await host.call(MASTER, 'brick_freeze_contract', {
        contract_id: contractId,
        base_revision: host.handle.service.readBlueprint().revision,
      }),
    );
  }
  return { host, commitBricks };
}

/** Recursively list files under `dir` (relative POSIX paths). */
function walk(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

describe('loop 8 — deterministic integration', () => {
  it('refuses a dirty sub-repo (SUBREPO_DIRTY) and writes nothing', async () => {
    const { host } = await boot();
    try {
      // Introduce an uncommitted change in a brick: the "integrate from a clean commit" promise.
      writeFileSync(join(host.root, brickPathOf(host, 'ledger-engine'), 'src/index.mjs'), 'export const dirty = true;\n');
      const lockBefore = exists(host.root, '.dsh-bricks/bricks.lock.json') ? readJson(host.root, '.dsh-bricks/bricks.lock.json') : null;
      const eventsBefore = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).length;

      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      assert.ok(result.failures.some((f) => f.code === 'SUBREPO_DIRTY'), JSON.stringify(result.failures));
      assert.match(result.summary, /refused/);

      // Zero side effects: no lock written, no mount produced, no integration event.
      assert.deepEqual(exists(host.root, '.dsh-bricks/bricks.lock.json') ? readJson(host.root, '.dsh-bricks/bricks.lock.json') : null, lockBefore);
      assert.equal(exists(host.root, 'integration/vendor/ledger-engine/index.mjs'), false);
      const events = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      assert.equal(events.length, eventsBefore);
      assert.equal(events.filter((e) => e.type === 'integration.executed').length, 0);
    } finally {
      host.dispose();
    }
  });

  it('refuses a drifted brick (BRICK_DRIFTED) after an upstream contract change', async () => {
    const { host } = await boot();
    try {
      writeTree(host.root, {
        'contracts/money-core__money.md': '# money-core/money\n\nBREAKING: toMinorUnits now returns bigint.\n',
      });
      const drifted = asRecord(await host.call(MASTER, 'brick_validate', { apply: true }));
      assert.deepEqual(drifted['driftedBrickIds'], ['ledger-engine']);

      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      assert.ok(result.failures.some((f) => f.code === 'BRICK_DRIFTED'), JSON.stringify(result.failures));
      assert.equal(exists(host.root, '.dsh-bricks/bricks.lock.json'), false);
    } finally {
      host.dispose();
    }
  });

  it('refuses when a frozen contract hash no longer matches its spec', async () => {
    const { host } = await boot();
    try {
      writeTree(host.root, { 'contracts/ledger-engine__posting.md': '# changed without re-freezing\n' });
      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      const codes = result.failures.map((f) => f.code);
      assert.ok(codes.includes('CONTRACT_HASH_MISMATCH') || codes.includes('CONTRACT_NOT_VERIFIED'), JSON.stringify(codes));
      assert.equal(exists(host.root, '.dsh-bricks/bricks.lock.json'), false);
    } finally {
      host.dispose();
    }
  });

  it('integrates end to end: both extractors, mounted artifacts, lock, leak audit — and is deterministic', async () => {
    const { host } = await boot();
    try {
      const first = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(first.ok, true, JSON.stringify(first.failures));
      assert.equal(first.release, false);
      assert.equal(first.siblingMode, 'mock');
      assert.equal(first.bricks.length, 3);
      assert.equal(first.integrationVerifyExitCode, 0, 'integration.verify_cmd must pass against the mounted tree');
      assert.deepEqual(first.mockLeakFindings, []);

      // ---- the Sibling mock really ran AROUND integration.verify_cmd -----------------------
      // This is the regression pin for the "mock mode never starts the mock" defect: before the
      // fix this array was empty and the verify command saw no FX_GATEWAY_URL at all.
      assert.equal(first.integrationMocks.length, 1);
      const fxMock = first.integrationMocks[0]!;
      assert.equal(fxMock.siblingId, 'fx-gateway');
      assert.equal(fxMock.strategy, 'local-server');
      assert.equal(fxMock.endpointEnv, 'FX_GATEWAY_URL');
      // The address is the declared healthcheck on a concrete ephemeral port, not a placeholder.
      assert.match(String(fxMock.endpointUrl), /^http:\/\/127\.0\.0\.1:\d+\/health$/);
      assert.ok(fxMock.pid !== null, 'the integration mock reported no pid, so reaping cannot be verified');
      // Reaped: asserted against the OS, not against the engine's own bookkeeping.
      assert.equal(pidAlive(fxMock.pid!), false, `integration mock pid ${fxMock.pid} outlived the integration`);
      await assert.rejects(fetch(fxMock.endpointUrl!), 'the integration mock endpoint must not answer after the run');

      // And the FX maths really ran: the verify command leaves a beacon describing the rates it
      // received over HTTP and the consolidation it computed from them. An exit code alone would
      // not distinguish "converted currencies" from "took the single-currency fast path".
      const beacon = readJson<{ fxUrl: string; rates: Record<string, number>; minor: number; major: number }>(
        host.root,
        'fx-beacon.json',
      );
      assert.deepEqual(beacon.rates, { 'EUR->USD': 1.09, 'GBP->USD': 1.27 });
      assert.equal(beacon.minor, 17990);
      assert.equal(beacon.major, 179.9);
      // The beacon records the RAW injected value, so this proves the injection end to end.
      assert.equal(beacon.fxUrl, fxMock.endpointUrl);

      // Both extraction modes really ran.
      const modes = Object.fromEntries(first.bricks.map((b) => [b.brickId, b.mode]));
      assert.deepEqual(modes, {
        'money-core': 'git-archive',
        'ledger-engine': 'dist-extract',
        'ledger-cli': 'dist-extract',
      });

      // The mount tree is exactly the built artifacts, with `dist/` stripped and `.git` removed.
      const mounted = walk(join(host.root, 'integration/vendor'));
      assert.deepEqual(mounted, [
        'ledger-cli/index.mjs',
        'ledger-engine/index.mjs',
        'money-core/index.mjs',
        'money-core/package.json',
      ]);

      // The lock records the exact commits that were extracted.
      const lock = readJson<LockJson>(host.root, '.dsh-bricks/bricks.lock.json');
      assert.equal(lock.schema_version, 1);
      for (const brickId of ['money-core', 'ledger-engine', 'ledger-cli']) {
        const head = git(join(host.root, brickPathOf(host, brickId)), ['rev-parse', 'HEAD']).trim();
        assert.equal(lock.bricks[brickId]!.commit, head, `${brickId} lock commit is not its real HEAD`);
        assert.match(lock.bricks[brickId]!.artifact_sha256, /^sha256:[0-9a-f]{64}$/);
      }
      assert.equal(lock.siblings['fx-gateway']!.mock_strategy, 'local-server');
      assert.match(lock.siblings['fx-gateway']!.mock_sha256 ?? '', /^sha256:[0-9a-f]{64}$/);
      assert.equal(lock.siblings['fx-gateway']!.mock_verified_exit_code, 0);
      assert.equal(lock.integration_verify.exit_code, 0);
      assert.equal(lock.integration_verify.sibling_mode, 'mock');

      // Exactly one integration event, carrying the revision it was built from.
      const executed = readEvents({ file: join(host.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).filter(
        (e) => e.type === 'integration.executed',
      );
      assert.equal(executed.length, 1);
      assert.equal(executed[0]!.payload['sibling_mode'], 'mock');

      // A report landed for the human/CI trail.
      assert.ok(first.reportPath !== null);
      assert.equal(exists(host.root, first.reportPath!), true);

      // ---- determinism: a second run on unchanged sources reproduces every hash -----------------
      const second = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(second.ok, true, JSON.stringify(second.failures));
      const lock2 = readJson<LockJson>(host.root, '.dsh-bricks/bricks.lock.json');
      for (const brickId of ['money-core', 'ledger-engine', 'ledger-cli']) {
        assert.equal(
          lock2.bricks[brickId]!.artifact_sha256,
          lock.bricks[brickId]!.artifact_sha256,
          `${brickId} artifact_sha256 drifted between identical runs`,
        );
      }
      assert.equal(lock2.siblings['fx-gateway']!.mock_sha256, lock.siblings['fx-gateway']!.mock_sha256);
    } finally {
      host.dispose();
    }
  });

  it('a formal release runs the same way, records release:true, and stays leak-free', async () => {
    const { host } = await boot();
    try {
      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock', release: true })) as unknown as IntegrateResult;
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.equal(result.release, true);
      const lock = readJson<LockJson>(host.root, '.dsh-bricks/bricks.lock.json');
      assert.equal(lock.release, true);
      assert.deepEqual(result.mockLeakFindings, []);

      // The audit is not vacuous: no shipped file mentions the mock tree or a localhost mock URL.
      for (const rel of walk(join(host.root, 'integration'))) {
        const text = readFileSync(join(host.root, 'integration', rel), 'utf8');
        assert.equal(/mocks\//.test(text), false, `${rel} references mocks/`);
        assert.equal(/localhost|127\.0\.0\.1/.test(text), false, `${rel} hard-codes a local endpoint`);
      }
    } finally {
      host.dispose();
    }
  });

  it('refuses to ship a production artifact that bakes in the mock (MOCK_LEAK)', async () => {
    const { host } = await boot();
    try {
      // A leak that a real developer could plausibly commit: importing a fixture from mocks/.
      writeTree(host.root, {
        [`${brickPathOf(host, 'ledger-cli')}/src/index.mjs`]: [
          "import { FIXTURE } from '../../mocks/fx-gateway/server.mjs';",
          'export function fxEndpoint() { return FIXTURE; }',
          '',
        ].join('\n'),
      });
      commitAll(join(host.root, brickPathOf(host, 'ledger-cli')), 'leak');

      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      assert.ok(result.failures.some((f) => f.code === 'MOCK_LEAK'), JSON.stringify(result.failures));
      assert.ok(result.mockLeakFindings.length >= 1);
      // Nothing was swapped into place: the audit runs on the staged tree, before the swap.
      assert.equal(exists(host.root, '.dsh-bricks/bricks.lock.json'), false);
    } finally {
      host.dispose();
    }
  });

  it('completes without any Sibling: zero siblings, no mocks/, integration still green', async () => {
    const { host } = await boot({ scenario: 'internal-only' });
    try {
      assert.equal(exists(host.root, 'mocks'), false);
      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      const lock = readJson<LockJson>(host.root, '.dsh-bricks/bricks.lock.json');
      assert.deepEqual(lock.siblings, {});
      assert.equal(lock.integration_verify.exit_code, 0);
      // No Sibling ⇒ no mock is started around the verify command either (the feature is opt-in
      // per Sibling; a Structure with none must not acquire an unrelated process spawn).
      assert.deepEqual(result.integrationMocks, []);
    } finally {
      host.dispose();
    }
  });

  it('reaps the integration mock even when integration.verify_cmd fails', async () => {
    const { host } = await boot();
    try {
      // Break a mounted artifact so the verify command exits non-zero: the mock it was talking to
      // must still be reaped. This is the "no leaked process on the exception path" guarantee.
      writeTree(host.root, { [`${brickPathOf(host, 'ledger-engine')}/src/index.mjs`]: 'export const post = () => ({ balanced: false });\n' });
      commitAll(join(host.root, brickPathOf(host, 'ledger-engine')), 'break the engine');

      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      assert.ok(
        result.failures.some((f) => f.code === 'INTEGRATION_VERIFY_FAILED'),
        JSON.stringify(result.failures),
      );
      // It really did start the mock before failing, otherwise this test would pass vacuously.
      assert.equal(result.integrationMocks.length, 1);
      const pid = result.integrationMocks[0]!.pid;
      assert.ok(pid !== null);
      assert.equal(pidAlive(pid!), false, `integration mock pid ${pid} outlived a failed integration`);
    } finally {
      host.dispose();
    }
  });

  it('the generated top-level scripts/ run with plain Node.js, with no plugin loaded', async () => {
    const { host } = await boot();
    try {
      const integrated = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(integrated.ok, true, JSON.stringify(integrated.failures));

      const run = (script: string, args: string[] = []): { code: number; stdout: string; stderr: string } => {
        try {
          const stdout = execFileSync(process.execPath, [join(host.root, script), ...args], {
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

      // `verify.mjs` re-checks blueprint shape, frozen hashes and sub-repo cleanliness offline.
      const verify = run('scripts/verify.mjs');
      assert.equal(verify.code, 0, verify.stderr);
      assert.match(verify.stdout, /verify: OK — 3 brick\(s\), 4 contract\(s\)/);

      // `integrate.mjs` rebuilds the mount tree and rewrites the lock from a clean HEAD.
      const integrate = run('scripts/integrate.mjs');
      assert.equal(integrate.code, 0, integrate.stderr);
      assert.match(integrate.stdout, /integrate: OK — 3 brick\(s\) mounted/);
      assert.deepEqual(walk(join(host.root, 'integration/vendor')), [
        'ledger-cli/index.mjs',
        'ledger-engine/index.mjs',
        'money-core/index.mjs',
        'money-core/package.json',
      ]);

      // A broken contract is caught by the standalone verifier too (it is a real gate, not a banner).
      writeTree(host.root, { 'contracts/money-core__money.md': '# tampered\n' });
      const broken = run('scripts/verify.mjs');
      assert.equal(broken.code, 1);
      assert.match(broken.stderr, /spec_hash mismatch/);
    } finally {
      host.dispose();
    }
  });

  it('surfaces why integration would be refused without building anything (structural gates only)', async () => {
    const host = createE2EHost();
    try {
      const blueprint = makeMiniLedgerBlueprint({ status: 'proposed' });
      writeTree(host.root, masterFiles(blueprint));
      await host.call(MASTER, 'brick_init', { blueprint });
      await host.call(MASTER, 'brick_claim_master');
      for (const [id, files] of Object.entries(brickFiles())) initRepo(join(host.root, brickPathOf(host, id)), files);

      const result = (await host.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' })) as unknown as IntegrateResult;
      assert.equal(result.ok, false);
      const codes = new Set(result.failures.map((f) => f.code));
      assert.ok(codes.has('BRICK_STATUS_NOT_INTEGRATABLE'), JSON.stringify([...codes]));
      assert.equal(exists(host.root, '.dsh-bricks/bricks.lock.json'), false);
    } finally {
      host.dispose();
    }
  });
});

describe('loop 8 — integration surfaces', () => {
  it('POST /integrate and POST /verify drive the same pipeline as the tools', async () => {
    const { host } = await boot();
    try {
      const verifyResponse = await host.http('POST', '/verify', { mode: 'mock' });
      assert.equal(verifyResponse.statusCode, 200, verifyResponse.body);
      assert.equal(verifyResponse.json<{ ok: boolean }>().ok, true);

      const integrateResponse = await host.http('POST', '/integrate', { sibling_mode: 'mock' });
      assert.equal(integrateResponse.statusCode, 200, integrateResponse.body);
      const body = integrateResponse.json<IntegrateResult>();
      assert.equal(body.ok, true, JSON.stringify(body.failures));
      assert.equal(exists(host.root, '.dsh-bricks/bricks.lock.json'), true);

      // The UI can read the resulting lock through the file it already serves; assert it parses.
      const lock = readJson<LockJson>(host.root, '.dsh-bricks/bricks.lock.json');
      assert.equal(lock.bricks['money-core']!.delivery_mode, 'git-archive');
    } finally {
      host.dispose();
    }
  });
});
