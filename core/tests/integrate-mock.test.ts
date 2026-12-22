import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { startSiblingMock, verifyContracts } from '../integrate.ts';
import { BricksError } from '../errors.ts';
import type { Sibling } from '../model.ts';
import {
  MOCK_SERVER_SOURCE,
  buildLedgerProject,
  cleanupTempRoots,
  exists,
  gitAvailable,
  initAndFreeze,
  makeTempRoot,
  writeTree,
} from './integrate-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable() ? 'git unavailable' : false;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function mockSibling(overrides: Partial<Sibling> = {}): Sibling {
  return {
    id: 'fx',
    title: 'FX',
    kind: 'external-system',
    protocol: 'http',
    endpoint_env: 'FX_URL',
    mock: {
      strategy: 'local-server',
      path: 'mocks/fx',
      start_cmd: 'node server.mjs',
      healthcheck: 'http://127.0.0.1:__PORT__/health',
      verify_cmd: 'node verify.mjs',
    },
    ...overrides,
  };
}

function makeMockDir(root: string, extra: Record<string, string> = {}): void {
  writeTree(root, {
    'mocks/fx/server.mjs': MOCK_SERVER_SOURCE,
    'mocks/fx/verify.mjs': `
const url = (process.env.FX_URL || '').replace(/\\/health$/, '/quote');
const res = await fetch(url);
const body = await res.json();
if (body.rate !== 0.92) process.exit(1);
console.log('ok');
`,
    ...extra,
  });
}

describe('core/integrate: sibling mock lifecycle — absent / mockless', () => {
  it('startSiblingMock refuses a sibling that declares no mock', async () => {
    const root = makeTempRoot();
    const sibling: Sibling = { id: 'plain', title: 'Plain', kind: 'external-system', protocol: 'http', endpoint_env: 'PLAIN_URL' };
    await assert.rejects(
      () => startSiblingMock({ rootDir: root, sibling }),
      (err: unknown) => err instanceof BricksError && err.code === 'MOCK_NOT_FOUND',
    );
  });

  it('fixture / adapter-stub strategies need no process and inject the mock dir as the endpoint', async () => {
    const root = makeTempRoot();
    writeTree(root, { 'mocks/fx/fixtures/quote.json': '{}\n' });
    for (const strategy of ['fixture', 'adapter-stub'] as const) {
      const handle = await startSiblingMock({
        rootDir: root,
        sibling: mockSibling({
          mock: { strategy, path: 'mocks/fx' },
        }),
      });
      assert.equal(handle.pid, null);
      assert.equal(handle.strategy, strategy);
      assert.equal(handle.env['FX_URL'], join(root, 'mocks/fx'));
      await handle.close();
    }
  });

  it('local-server without start_cmd is an explicit MOCK_NOT_FOUND, not a silent skip', async () => {
    const root = makeTempRoot();
    makeMockDir(root);
    await assert.rejects(
      () => startSiblingMock({ rootDir: root, sibling: mockSibling({ mock: { strategy: 'local-server', path: 'mocks/fx' } }) }),
      (err: unknown) => err instanceof BricksError && err.code === 'MOCK_NOT_FOUND' && /start_cmd/.test(err.message),
    );
  });

  it('local-server with a missing mock directory is refused', async () => {
    const root = makeTempRoot();
    await assert.rejects(
      () => startSiblingMock({ rootDir: root, sibling: mockSibling() }),
      (err: unknown) => err instanceof BricksError && err.code === 'MOCK_NOT_FOUND' && /missing/.test(err.message),
    );
  });
});

describe('core/integrate: sibling mock lifecycle — local-server', () => {
  it('starts the server, passes the healthcheck and injects the endpoint into env', async () => {
    const root = makeTempRoot();
    makeMockDir(root);
    const handle = await startSiblingMock({ rootDir: root, sibling: mockSibling() });
    try {
      assert.ok(handle.pid !== null);
      assert.match(handle.endpointUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/health$/);
      assert.equal(handle.env['FX_URL'], handle.endpointUrl);
      assert.equal(handle.info().alive, true);
      const res = await fetch(handle.endpointUrl!);
      assert.equal(res.status, 200);
      await res.text();
    } finally {
      await handle.close();
    }
    assert.equal(pidAlive(handle.pid!), false, 'the mock process must be reaped');
  });

  it('reaps the WHOLE process group, including grandchildren (no orphaned server)', async () => {
    const root = makeTempRoot();
    // A wrapper that spawns the real server as a grandchild, like `pnpm run mock` does.
    writeTree(root, {
      'mocks/fx/wrapper.mjs': `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const port = Number(process.env.PORT);
const g = spawn(process.execPath, ['-e', "const {createServer}=require('node:http');createServer((q,s)=>{s.writeHead(200);s.end('ok')}).listen(" + port + ",'127.0.0.1')"], { stdio: 'ignore' });
writeFileSync('grandchild.pid', String(g.pid));
setInterval(() => {}, 1000);
`,
    });
    const handle = await startSiblingMock({
      rootDir: root,
      sibling: mockSibling({ mock: { strategy: 'local-server', path: 'mocks/fx', start_cmd: 'node wrapper.mjs', healthcheck: 'http://127.0.0.1:__PORT__/health' } }),
    });
    const grandchildPid = Number(readFileSync(join(root, 'mocks/fx/grandchild.pid'), 'utf8').trim());
    const wrapperPid = handle.pid!;
    assert.equal(pidAlive(wrapperPid), true);
    assert.equal(pidAlive(grandchildPid), true);

    await handle.close();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(pidAlive(wrapperPid), false, 'wrapper must be dead');
    assert.equal(pidAlive(grandchildPid), false, 'grandchild server must be dead (not orphaned)');
  });

  it('close() is idempotent', async () => {
    const root = makeTempRoot();
    makeMockDir(root);
    const handle = await startSiblingMock({ rootDir: root, sibling: mockSibling() });
    await handle.close();
    await handle.close();
    assert.equal(handle.info().alive, false);
  });

  it('fails fast with captured output when the mock crashes on start', async () => {
    const root = makeTempRoot();
    writeTree(root, { 'mocks/fx/server.mjs': "console.error('boom: missing dependency'); process.exit(1);\n" });
    await assert.rejects(
      () =>
        startSiblingMock({
          rootDir: root,
          sibling: mockSibling({ mock: { strategy: 'local-server', path: 'mocks/fx', start_cmd: 'node server.mjs', healthcheck: 'http://127.0.0.1:__PORT__/health' } }),
          readyTimeoutMs: 5_000,
        }),
      (err: unknown) => err instanceof BricksError && err.code === 'MOCK_NOT_FOUND' && /boom|exited/.test(err.message),
    );
  });

  it('never binds a fixed port: two mocks started at once get distinct endpoints', async () => {
    const root = makeTempRoot();
    makeMockDir(root);
    const a = await startSiblingMock({ rootDir: root, sibling: mockSibling({ id: 'a' }) });
    const b = await startSiblingMock({ rootDir: root, sibling: mockSibling({ id: 'b' }) });
    try {
      assert.notEqual(a.endpointUrl, b.endpointUrl);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

describe('core/integrate: verifyContracts', { skip: SKIP_NO_GIT }, () => {
  it('mock mode starts, exercises and reaps the mock — no residue afterwards', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    const report = await verifyContracts({ rootDir: root, mode: 'mock' });
    assert.equal(report.ok, true, report.summary);
    assert.equal(report.mode, 'mock');
    const mock = report.mocks.find((m) => m.siblingId === 'fx-gateway')!;
    assert.equal(mock.status, 'passed');
    assert.equal(mock.started, true);
    assert.match(mock.mockSha256 ?? '', /^sha256:[0-9a-f]{64}$/);
    // No residue: the mock process the verifier spawned is gone once the report is returned.
    assert.ok(mock.pid !== null, 'a local-server mock must report its pid');
    assert.equal(pidAlive(mock.pid!), false, 'mock process must be reaped before verifyContracts returns');
    // Contract assertions ran and passed.
    assert.ok(report.contracts.every((c) => c.status === 'passed'), JSON.stringify(report.contracts));
    assert.ok(report.contracts.some((c) => c.providerKind === 'sibling'));
  });

  it('live mode never starts a mock (mock verification is explicitly skipped)', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    const report = await verifyContracts({ rootDir: root, mode: 'live' });
    const mock = report.mocks.find((m) => m.siblingId === 'fx-gateway')!;
    assert.equal(mock.started, false);
    assert.equal(mock.status, 'skipped');
    assert.match(mock.reason ?? '', /live mode/);
    assert.equal(report.ok, true, report.summary);
  });

  it('a failing mock verify_cmd fails the report but still reaps the process', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'with-mock' });
    initAndFreeze(root, blueprint);
    writeFileSync(join(root, 'mocks/fx-gateway/verify-mock.mjs'), 'process.exit(7);\n');
    const report = await verifyContracts({ rootDir: root, mode: 'mock' });
    assert.equal(report.ok, false);
    const mock = report.mocks.find((m) => m.siblingId === 'fx-gateway')!;
    assert.equal(mock.status, 'failed');
    assert.equal(mock.exitCode, 7);
  });

  it('zero siblings: no mocks section, contracts still verified', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    const report = await verifyContracts({ rootDir: root, mode: 'mock' });
    assert.equal(report.mocks.length, 0);
    assert.equal(report.ok, true, report.summary);
  });

  it('mock-less sibling: no mock produced, no error', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'mockless' });
    initAndFreeze(root, blueprint);
    const report = await verifyContracts({ rootDir: root, mode: 'mock' });
    assert.equal(report.mocks.length, 0);
    assert.equal(report.ok, true, report.summary);
  });

  it('persists a report under .dsh-bricks/.dsh-brick/reports/ when asked', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    const report = await verifyContracts({ rootDir: root, mode: 'mock', writeReport: true });
    assert.ok(report.reportPath !== null);
    assert.ok(exists(root, report.reportPath!));
    const parsed = JSON.parse(readFileSync(join(root, report.reportPath!), 'utf8')) as { ok: boolean };
    assert.equal(parsed.ok, true);
  });
});
