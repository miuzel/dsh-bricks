/**
 * Fixtures for the Phase-4 integration-engine tests.
 *
 * The helpers here build **real** artifacts on disk rather than stubbing the filesystem: real Git
 * sub-repositories (so `git status`/`git archive` exercise the actual binary), real contract spec
 * files, real `scripts` executed by a real shell, and a real `local-server` mock. The engine's whole
 * job is to make decisions about a real repository, so faking that would only test the fake.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { SUPPORTED_SCHEMA_VERSION, type Blueprint } from '../model.ts';
import { computeSpecHash } from '../sync.ts';
import { initStructure, readBlueprintYaml, writeBlueprint } from '../storage.ts';

/** Git environment that is immune to the developer's global config (signing, hooks, identity). */
export function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
  };
}

export function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
}

export function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Turn `dir` into a committed Git repository with `files` (`rel → content`).
 * Deterministic dates + no signing ⇒ the commit sha is a function of the content only.
 */
export function initRepo(dir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '--no-gpg-sign', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

const cleanupRoots: string[] = [];

export function makeTempRoot(prefix = 'dsh-bricks-integrate-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupRoots.push(dir);
  return dir;
}

export function cleanupTempRoots(): void {
  for (const dir of cleanupRoots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

/** Write `rel → content` under `root`. */
export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export function exists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

// ---------------------------------------------------------------------------
// Minimal local-server mock (Node only, no dependencies)
// ---------------------------------------------------------------------------

/** A tiny dependency-free HTTP server: `/health` → 200, `/quote` → a fixed JSON body. */
export const MOCK_SERVER_SOURCE = `
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const server = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.url === '/quote') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ base: 'USD', quote: 'EUR', rate: 0.92 }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
`;

// ---------------------------------------------------------------------------
// Blueprint builders
// ---------------------------------------------------------------------------

export type IntegrationScenario = 'no-siblings' | 'mockless' | 'with-mock';

export interface StructureOptions {
  readonly scenario?: IntegrationScenario;
  /** `dist-extract` (default) or `git-archive` for the local bricks. */
  readonly mode?: 'dist-extract' | 'git-archive';
  readonly mountRoot?: string;
  readonly verifyCmd?: string;
}

/**
 * The mini-ledger structure:
 *
 * ```
 * money-core (L0) ← ledger-engine (L1) ← ledger-cli (L2)
 *                                           └─→ fx-gateway (Sibling, optional local-server mock)
 * ```
 *
 * `money-core` is `git-archive` (pure source), the other two are `dist-extract` — so one structure
 * exercises both extraction modes.
 */
export function makeLedgerBlueprint(options: StructureOptions = {}): Blueprint {
  const scenario = options.scenario ?? 'with-mock';
  const mode = options.mode ?? 'dist-extract';
  // money-core is always git-archive in this fixture; the option applies to the other two.
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 1,
    structure: { id: 'mini-ledger', title: 'Mini Ledger', version: '0.2.0' },
    layers: [
      { id: 'foundation', level: 0, title: 'L0 Foundation' },
      { id: 'core', level: 1, title: 'L1 Core' },
      { id: 'application', level: 2, title: 'L2 Application' },
    ],
    bricks: [
      {
        id: 'money-core',
        title: 'Money Core',
        layer: 'foundation',
        kind: 'local',
        path: 'bricks/money-core',
        version: '1.0.0',
        status: 'ready',
        delivery: { mode: 'git-archive', mount_to: `${options.mountRoot ?? 'integration/vendor'}/money-core` },
      },
      {
        id: 'ledger-engine',
        title: 'Ledger Engine',
        layer: 'core',
        kind: 'local',
        path: 'bricks/ledger-engine',
        version: '0.4.0',
        status: 'ready',
        delivery: {
          mode,
          build_cmd: 'node build.mjs',
          extract_from: 'dist/**',
          mount_to: `${options.mountRoot ?? 'integration/vendor'}/ledger-engine`,
        },
      },
      {
        id: 'ledger-cli',
        title: 'Ledger CLI',
        layer: 'application',
        kind: 'local',
        path: 'bricks/ledger-cli',
        version: '0.1.0',
        status: 'ready',
        delivery: {
          mode,
          build_cmd: 'node build.mjs',
          extract_from: 'dist/**',
          mount_to: `${options.mountRoot ?? 'integration/vendor'}/ledger-cli`,
        },
      },
    ],
    siblings:
      scenario === 'no-siblings'
        ? []
        : [
            {
              id: 'fx-gateway',
              title: 'FX Rate Gateway',
              kind: 'external-system',
              protocol: 'http',
              endpoint_env: 'FX_GATEWAY_URL',
              ...(scenario === 'with-mock'
                ? {
                    mock: {
                      strategy: 'local-server' as const,
                      path: 'mocks/fx-gateway',
                      start_cmd: 'node server.mjs',
                      healthcheck: 'http://127.0.0.1:__PORT__/health',
                      verify_cmd: 'node verify-mock.mjs',
                    },
                  }
                : {}),
            },
          ],
    contracts: [
      { id: 'money-core/money', provider: 'money-core', version: '1.0.0', kind: 'ts-api', spec_path: 'contracts/money-core__money.md', status: 'frozen', spec_hash: 'sha256:placeholder' },
      { id: 'ledger-engine/posting', provider: 'ledger-engine', version: '0.4.0', kind: 'ts-api', spec_path: 'contracts/ledger-engine__posting.md', status: 'frozen', spec_hash: 'sha256:placeholder' },
      { id: 'ledger-cli/report', provider: 'ledger-cli', version: '0.1.0', kind: 'cli', spec_path: 'contracts/ledger-cli__report.md', status: 'frozen', spec_hash: 'sha256:placeholder' },
      ...(scenario === 'no-siblings'
        ? []
        : [
            {
              id: 'fx-gateway/quote',
              provider: 'fx-gateway',
              version: '1.0.0',
              kind: 'http' as const,
              spec_path: 'contracts/fx-gateway__quote.md',
              status: 'frozen' as const,
              spec_hash: 'sha256:placeholder',
            },
          ]),
    ],
    edges: [
      { id: 'e-engine-money', from: 'ledger-engine', to: 'money-core', contract_id: 'money-core/money', version_range: '^1.0.0' },
      { id: 'e-cli-engine', from: 'ledger-cli', to: 'ledger-engine', contract_id: 'ledger-engine/posting', version_range: '^0.4.0' },
      ...(scenario === 'no-siblings'
        ? []
        : [
            {
              id: 'e-cli-fx',
              from: 'ledger-cli',
              to: 'fx-gateway',
              contract_id: 'fx-gateway/quote',
              version_range: '^1.0.0',
            },
          ]),
    ],
    integration: {
      entry: 'integration/',
      verify_cmd: options.verifyCmd ?? 'node verify-integration.mjs',
      scripts_dir: 'scripts/',
    },
  };
}

/** Spec-file bodies, one per contract id. */
export function ledgerSpecFiles(blueprint: Blueprint): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of blueprint.contracts) out[c.spec_path] = `# ${c.id}\n\nContract spec for ${c.id} @ ${c.version}.\n`;
  return out;
}
// ---------------------------------------------------------------------------
// The mini-ledger structure on disk
// ---------------------------------------------------------------------------

/** `money-core`: pure source, integrated with `git-archive` (no build step). */
const MONEY_CORE_FILES: Record<string, string> = {
  'index.mjs': `export const CURRENCIES = ['USD', 'EUR', 'GBP'];
export function toMinorUnits(amount, currency) {
  const digits = currency === 'JPY' ? 0 : 2;
  const factor = 10 ** digits;
  return Math.round(Number(amount) * factor);
}
export function fromMinorUnits(minor, currency) {
  const digits = currency === 'JPY' ? 0 : 2;
  return Number(minor) / 10 ** digits;
}
export function assertCurrency(code) {
  if (!CURRENCIES.includes(code)) throw new Error('unknown currency ' + code);
  return code;
}
`,
  'package.json': `{ "name": "money-core", "version": "1.0.0", "type": "module", "main": "index.mjs" }\n`,
};

/**
 * `ledger-engine`: `dist-extract`; `build.mjs` copies `src/` into `dist/` so the engine has a real
 * build artifact to mount (and a build step that can be made to fail in a negative control).
 */
const ENGINE_FILES: Record<string, string> = {
  'build.mjs': `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`,
  'src/index.mjs': `export function summarize(postings, currency) {
  let total = 0;
  for (const p of postings) total += Math.round(p.amount * 100);
  return { currency, total: total / 100, count: postings.length };
}
`,
  'package.json': `{ "name": "ledger-engine", "version": "0.4.0", "type": "module", "main": "dist/index.mjs" }\n`,
};

/** `ledger-cli`: `dist-extract`; the CLI resolves the FX sibling through `endpoint_env`. */
const CLI_FILES: Record<string, string> = {
  'build.mjs': `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`,
  'src/index.mjs': `export async function quote(base, quote) {
  const url = process.env.FX_GATEWAY_URL;
  if (!url) throw new Error('FX_GATEWAY_URL is not set');
  const res = await fetch(url.replace(/\\/health$/, '/quote'));
  if (!res.ok) throw new Error('fx quote failed: ' + res.status);
  const body = await res.json();
  return body.rate;
}
`,
  'package.json': `{ "name": "ledger-cli", "version": "0.1.0", "type": "module", "main": "dist/index.mjs" }\n`,
};

/** Mock self-check: proves the server really speaks the contract shape. */
const MOCK_VERIFY_SOURCE = `
const url = (process.env.FX_GATEWAY_URL || '').replace(/\\/health$/, '/quote');
if (!url) { console.error('FX_GATEWAY_URL not injected'); process.exit(2); }
const res = await fetch(url);
const body = await res.json();
if (body.base !== 'USD' || body.quote !== 'EUR' || typeof body.rate !== 'number') {
  console.error('mock does not satisfy fx-gateway/quote', body);
  process.exit(1);
}
console.log('mock conforms to fx-gateway/quote');
`;

/** Contract verifier used by every `verify_cmd` in the fixture (deterministic, offline). */
const CONTRACT_VERIFY_SOURCE = `
import { readFileSync } from 'node:fs';
const spec = readFileSync(process.env.BRICK_SPEC || 'contracts/money-core__money.md', 'utf8');
if (!spec.includes('Contract spec')) process.exit(1);
console.log('contract ok');
`;

/**
 * The end-to-end integration verifier run by `integration.verify_cmd`.
 *
 * It is the "does the assembled product actually work" check, and it is deliberately strict: it
 * imports the *mounted* artifacts from `integration/vendor/`, computes a ledger summary through
 * `money-core` + `ledger-engine`, and calls the FX sibling through the injected `endpoint_env`. Any
 * wrong mount, missing build output or hard-coded mock URL fails here.
 */
const INTEGRATION_VERIFY_SOURCE = `
const fail = (msg) => { console.error(msg); process.exit(1); };
const { toMinorUnits, fromMinorUnits } = await import('./integration/vendor/money-core/index.mjs');
const { summarize } = await import('./integration/vendor/ledger-engine/index.mjs');

if (toMinorUnits('12.34', 'USD') !== 1234) fail('money-core toMinorUnits broken');
if (fromMinorUnits(1234, 'USD') !== 12.34) fail('money-core fromMinorUnits broken');

const postings = [
  { account: 'cash', amount: 10.00 },
  { account: 'revenue', amount: 5.25 },
  { account: 'fees', amount: 0.75 },
];
const summary = summarize(postings, 'USD');
if (summary.total !== 16.00) fail('ledger-engine summarize expected 16.00, got ' + summary.total);
if (summary.count !== 3) fail('ledger-engine count expected 3, got ' + summary.count);

const fxUrl = process.env.FX_GATEWAY_URL;
// When this structure declares a Sibling WITH a local-server mock, sibling_mode 'mock' means the
// engine must have started that mock AROUND this command and injected its address. A missing
// endpoint is then a hard failure - this pins the mock-lifecycle fix (the defect was that mock mode
// never started the mock here, so the FX half was always silently skipped).
let fx = 'skipped';
if (EXPECTS_FX) {
  if (!fxUrl) fail('FX_GATEWAY_URL was not injected into integration.verify_cmd (mock mode must start the Sibling mock)');
  const { quote } = await import('./integration/vendor/ledger-cli/index.mjs');
  const rate = await quote('USD', 'EUR');
  if (rate !== 0.92) fail('ledger-cli fx quote expected 0.92, got ' + rate);
  fx = 'checked ' + rate;
}
console.log('integration ok: total=' + summary.total + ' fx=' + fx);
`;

/** Every file that belongs in the Master Repo top level (not the per-brick sub-repos). */
export function ledgerMasterFiles(
  blueprint: Blueprint,
  options: { readonly integrationVerify?: boolean } = {},
): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [rel, content] of Object.entries(ledgerSpecFiles(blueprint))) files[rel] = content;
  files['contract-verify.mjs'] = CONTRACT_VERIFY_SOURCE;
  if (options.integrationVerify !== false) {
    // Zero-Sibling / mock-less-Sibling structures genuinely have no endpoint_env to inject, so
    // they assert the negative half instead of demanding an address nothing could have supplied.
    const expectsFx = blueprint.siblings.some((s) => s.mock !== undefined);
    files['verify-integration.mjs'] = INTEGRATION_VERIFY_SOURCE.replaceAll('EXPECTS_FX', expectsFx ? 'true' : 'false');
  }
  return files;
}

export interface BuiltLedger {
  readonly root: string;
  readonly blueprint: Blueprint;
}

/**
 * Materialize a complete mini-ledger project under a fresh temp root:
 * sub-repos (committed), mocks, contracts, the integration verifier.
 *
 * Contract `spec_hash` values are **not** filled here — the caller freezes them, because several
 * tests need to watch an unfrozen/mismatched contract fail the gate.
 */
export function buildLedgerProject(
  options: StructureOptions & { readonly integrationVerify?: boolean } = {},
): BuiltLedger {
  const root = makeTempRoot();
  const blueprint = makeLedgerBlueprint(options);
  writeTree(root, ledgerMasterFiles(blueprint, options.integrationVerify === false ? { integrationVerify: false } : {}));

  initRepo(join(root, 'bricks/money-core'), MONEY_CORE_FILES);
  initRepo(join(root, 'bricks/ledger-engine'), ENGINE_FILES);
  initRepo(join(root, 'bricks/ledger-cli'), CLI_FILES);

  if (options.scenario !== 'no-siblings' && options.scenario !== 'mockless') {
    writeTree(root, {
      'mocks/fx-gateway/server.mjs': MOCK_SERVER_SOURCE,
      'mocks/fx-gateway/verify-mock.mjs': MOCK_VERIFY_SOURCE,
    });
  }

  return { root, blueprint };
}

/**
 * Initialize the control plane for a built project and freeze every contract against the real
 * spec file on disk (so `frozen` is truthful and the integration gate can pass).
 */
export function initAndFreeze(root: string, blueprint: Blueprint): Blueprint {
  initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
  const current = readBlueprintYaml(root);
  const contracts = current.contracts.map((c) => ({
    ...c,
    spec_hash: computeSpecHash(join(root, c.spec_path)),
    verify_cmd: c.verify_cmd ?? 'node contract-verify.mjs',
  }));
  writeBlueprint({
    rootDir: root,
    baseRevision: current.revision,
    next: { ...current, contracts },
    actor: { kind: 'system' },
    type: 'contract.frozen',
  });
  return readBlueprintYaml(root);
}

/** Read a project-relative JSON file. */
export function readJson(root: string, rel: string): unknown {
  return JSON.parse(readFileSync(join(root, rel), 'utf8')) as unknown;
}
