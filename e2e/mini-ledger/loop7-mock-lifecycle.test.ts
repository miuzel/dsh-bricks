/**
 * Loop ⑦ — the self-contained Sibling Mock lifecycle.
 *
 * The claim being tested is strong and therefore worth testing precisely: `brick_verify_contracts`
 * in `mode=mock` starts `mocks/<id>/` by itself, waits for its declared healthcheck, injects the
 * result into `endpoint_env` (`FX_GATEWAY_URL`), runs the mock's own conformance command against
 * that live endpoint, and then **reaps the process tree** — with no external network and no service
 * the developer must start first.
 *
 * Verified here: the process is really listening during the run, really gone afterwards (checked
 * against the OS, not against the report), `live` mode really does *not* start a mock, a broken mock
 * fails the run rather than passing vacuously, and the mock's hash is recorded so a later contract
 * change can invalidate it.
 *
 * @module e2e/mini-ledger/loop7-mock-lifecycle
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  makeMiniLedgerBlueprint,
  masterFiles,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

async function boot(options: { readonly freeze?: boolean; readonly scenario?: 'with-sibling' | 'internal-only' } = {}): Promise<E2EHost> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint({ ...(options.scenario !== undefined ? { scenario: options.scenario } : {}) });
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');
  if (options.freeze !== false) {
    const ids = host.handle.service.readBlueprint().contracts.map((c) => c.id);
    for (const contractId of ids) {
      asRecord(
        await host.call(MASTER, 'brick_freeze_contract', {
          contract_id: contractId,
          base_revision: host.handle.service.readBlueprint().revision,
        }),
      );
    }
  }
  return host;
}

/** Is a pid still alive? (`EPERM` means it exists but is not ours.) */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface VerifyReportShape {
  ok: boolean;
  mode: string;
  summary: string;
  reportPath: string | null;
  contracts: { contractId: string; status: string; hashOk: boolean }[];
  mocks: {
    siblingId: string;
    strategy: string;
    started: boolean;
    status: string;
    endpointUrl: string | null;
    endpointEnv: string | null;
    mockSha256: string | null;
    pid: number | null;
    exitCode: number | null;
    stdout: string;
  }[];
}

describe('loop 7 — Sibling mock lifecycle', () => {
  it('starts the mock, healthchecks it, injects FX_GATEWAY_URL, verifies conformance, and reaps it', async () => {
    const host = await boot();
    try {
      const report = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(report.ok, true, report.summary);
      assert.equal(report.mode, 'mock');

      assert.equal(report.mocks.length, 1);
      const mock = report.mocks[0]!;
      assert.equal(mock.siblingId, 'fx-gateway');
      assert.equal(mock.strategy, 'local-server');
      assert.equal(mock.started, true);
      assert.equal(mock.status, 'passed');
      assert.equal(mock.endpointEnv, 'FX_GATEWAY_URL');
      // The endpoint is the declared healthcheck, resolved to a concrete ephemeral port.
      assert.match(String(mock.endpointUrl), /^http:\/\/127\.0\.0\.1:\d+\/health$/);
      // The mock's own conformance command ran against that live endpoint and passed.
      assert.equal(mock.exitCode, 0);
      assert.match(mock.stdout, /conforms to fx-gateway\/quote/);
      assert.match(String(mock.mockSha256), /^sha256:[0-9a-f]{64}$/);

      // Every contract — including the Sibling's — verified against its frozen spec hash.
      assert.equal(report.contracts.length, 4);
      for (const contract of report.contracts) {
        assert.equal(contract.status, 'passed', `${contract.contractId} failed: ${contract.status}`);
        assert.equal(contract.hashOk, true);
      }

      // The process is genuinely reaped: asserted against the OS, not against the report.
      assert.ok(mock.pid !== null, 'the mock reported no pid, so reaping cannot be verified');
      assert.equal(pidAlive(mock.pid!), false, `mock pid ${mock.pid} is still alive after verification`);

      // The listening port is closed too (a lingering server would keep the socket bound).
      if (mock.endpointUrl !== null) {
        await assert.rejects(fetch(mock.endpointUrl), 'the mock endpoint must not answer after the run');
      }

      // A report landed on disk for the human/CI trail.
      assert.ok(report.reportPath !== null);
      assert.equal(exists(host.root, report.reportPath!), true);
    } finally {
      host.dispose();
    }
  });

  it('live mode never starts a mock (that is the point of having two modes)', async () => {
    const host = await boot();
    try {
      const report = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'live' })) as unknown as VerifyReportShape;
      assert.equal(report.mode, 'live');
      const mock = report.mocks[0]!;
      assert.equal(mock.started, false);
      assert.equal(mock.status, 'skipped');
      assert.equal(mock.pid, null);
      assert.match(String((mock as unknown as { reason: string }).reason), /live mode/i);

      // Contracts still verify by hash + verify_cmd; only the mock half is skipped.
      assert.equal(report.contracts.filter((c) => c.status === 'passed').length, 4);
    } finally {
      host.dispose();
    }
  });

  it('a mock that fails its own conformance turns the run red instead of passing vacuously', async () => {
    const host = await boot();
    try {
      // Make the mock lie about the contract: it still answers /health, but returns a wrong rate.
      writeTree(host.root, {
        'mocks/fx-gateway/server.mjs': [
          "import { createServer } from 'node:http';",
          'const port = Number(process.env.PORT);',
          'const server = createServer((req, res) => {',
          "  const url = new URL(req.url ?? '/', 'http://127.0.0.1');",
          "  if (url.pathname === '/health') { res.writeHead(200); res.end('ok'); return; }",
          "  res.writeHead(200, { 'content-type': 'application/json' });",
          "  res.end(JSON.stringify({ base: 'USD', quote: 'EUR', rate: 999 }));",
          '});',
          "server.listen(port, '127.0.0.1');",
          "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
          '',
        ].join('\n'),
      });

      const report = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(report.ok, false, 'a non-conforming mock must fail the verification');
      const mock = report.mocks[0]!;
      assert.equal(mock.started, true, 'the mock still started — it is its conformance that fails');
      assert.equal(mock.status, 'failed');
      assert.notEqual(mock.exitCode, 0);
      // And it was still reaped, even on the failure path.
      if (mock.pid !== null) assert.equal(pidAlive(mock.pid), false);
    } finally {
      host.dispose();
    }
  });

  it('a mock whose start_cmd crashes is reported as failed, not as a silent pass', async () => {
    const host = await boot();
    try {
      writeTree(host.root, {
        'mocks/fx-gateway/server.mjs': "process.exit(3);\n",
      });
      const report = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(report.ok, false);
      assert.equal(report.mocks[0]!.started, false);
      assert.equal(report.mocks[0]!.status, 'failed');
      assert.match(String((report.mocks[0] as unknown as { reason: string }).reason), /could not be started|healthcheck/i);
    } finally {
      host.dispose();
    }
  });

  it('records the mock hash in the report so a later contract change can invalidate it', async () => {
    const host = await boot();
    try {
      const first = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(first.ok, true);
      const hashBefore = first.mocks[0]!.mockSha256;

      // Editing the mock changes its hash — the engine must notice, not reuse a stale verdict.
      writeTree(host.root, { 'mocks/fx-gateway/note.md': 'extra fixture\n' });
      const second = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(second.ok, true);
      assert.notEqual(second.mocks[0]!.mockSha256, hashBefore);
    } finally {
      host.dispose();
    }
  });

  it('a zero-sibling structure verifies cleanly with no mock and no mocks/ directory', async () => {
    const host = await boot({ scenario: 'internal-only' });
    try {
      // The internal-only blueprint declares no Sibling at all, so init creates no `mocks/`.
      assert.equal(exists(host.root, 'mocks'), false);

      const report = (await host.call(MASTER, 'brick_verify_contracts', { mode: 'mock' })) as unknown as VerifyReportShape;
      assert.equal(report.ok, true, report.summary);
      assert.deepEqual(report.mocks, []);
      assert.equal(report.contracts.length, 3);
      for (const contract of report.contracts) assert.equal(contract.status, 'passed');
      assert.match(report.summary, /no sibling mock declared/);
    } finally {
      host.dispose();
    }
  });
});
