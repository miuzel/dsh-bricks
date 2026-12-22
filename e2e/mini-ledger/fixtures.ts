/**
 * Shared fixtures for the `e2e/mini-ledger/` scenario suite.
 *
 * **Scope, stated honestly.** This suite drives the *real* host stack — the cordis plugin entry
 * (`host/index.ts` → `apply()`), the real tool definitions, the real HTTP route table, the real
 * orchestrator, and the real core engine — against **in-memory host services** (`host/tests/mock-host.ts`).
 * It does not boot a real DSH process; criterion 2–4 of the goal (real installation, real Web UI)
 * are a separate, later phase and are deliberately *not* claimed here.
 *
 * What it therefore *does* prove, which the unit suites cannot: that an agent driving only the
 * documented `brick_*` tools, plus a human driving only the documented HTTP routes, can carry the
 * whole mini-ledger product from `brick_init` to a locked, mock-leak-free integration — with every
 * negative control refused with zero side effects along the way.
 *
 * Everything on disk is real: real Git sub-repositories, real `git archive` / `dist` extraction, a
 * real `local-server` mock child process on an ephemeral port. Zero external network, zero
 * external services.
 *
 * @module e2e/mini-ledger/fixtures
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Blueprint, Brick, Contract, Layer } from '../../core/model.ts';
import { SUPPORTED_SCHEMA_VERSION } from '../../core/model.ts';
import type { BricksPluginHandle } from '../../host/index.ts';
import { apply } from '../../host/index.ts';
import { MockAgentToolRegistry } from '../../host/tests/mock-agent-tools.ts';
import {
  MockAgents,
  MockAgentDefaultModel,
  MockAgentPresets,
  MockSkills,
  MockSystemPrompt,
  MockTools,
  MockWebServer,
  MockWorkspaceRegistry,
  GLOBAL_SCOPE,
  emitSessionEvent,
  emitToolResult,
  makeContext,
  resetMockHost,
  type AgentDefaultModelSelection,
  type ContextParts,
  type MockResponse,
} from '../../host/tests/mock-host.ts';
import type { AgentLike } from '../../host/types.ts';

// ---------------------------------------------------------------------------
// Git helpers (hermetic: immune to the developer's global config)
// ---------------------------------------------------------------------------

/** Git environment pinned so commits are a pure function of content. */
export function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'E2E',
    GIT_AUTHOR_EMAIL: 'e2e@example.invalid',
    GIT_COMMITTER_NAME: 'E2E',
    GIT_COMMITTER_EMAIL: 'e2e@example.invalid',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
  };
}

export function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: gitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Commit every change in `dir` and return the new HEAD sha. */
export function commitAll(dir: string, message = 'e2e'): string {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '--no-gpg-sign', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

/** Create `dir` as a committed Git repository containing `files` (`rel → content`). */
export function initRepo(dir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  writeTree(dir, files);
  return commitAll(dir, 'init');
}

/** Write `rel → content` under `root`, creating parent directories. */
export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/** Does `rel` exist under `root`? */
export function exists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

/** Read a project-relative JSON file. */
export function readJson<T = unknown>(root: string, rel: string): T {
  return JSON.parse(readFileSync(join(root, rel), 'utf8')) as T;
}

/** Read a project-relative text file. */
export function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

// ---------------------------------------------------------------------------
// Temp roots
// ---------------------------------------------------------------------------

const tempRoots: string[] = [];

export function makeTempRoot(prefix = 'dsh-bricks-e2e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

export function cleanupTempRoots(): void {
  for (const dir of tempRoots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// The mini-ledger blueprint
// ---------------------------------------------------------------------------

/**
 * Scenario topology:
 *
 * ```
 * L0 foundation : money-core          ← 金额与币种换算（纯内部，零 Sibling）
 * L1 core       : ledger-engine       ← 记账过账引擎
 * L2 application: ledger-cli ───────→ fx-gateway (Sibling, HTTP, endpoint_env FX_GATEWAY_URL)
 * ```
 *
 * Three frozen contracts — `money-core/money`, `ledger-engine/posting`, `fx-gateway/quote` — plus
 * `ledger-cli/report` (a CLI report contract provided by the top layer, consumed by nobody, so it
 * still exercises "provider owns an interface even without an edge").
 *
 * `scenario: 'internal-only'` drops the Sibling **and** its contract/edge entirely: the same three
 * bricks then prove that Sibling and Mock are both optional rather than a load-bearing assumption.
 */
export type Scenario = 'with-sibling' | 'internal-only';

export interface BlueprintOptions {
  readonly scenario?: Scenario;
  /** Brick statuses are `ready` by default so the integration gate accepts them directly. */
  readonly status?: Brick['status'];
  /** Override the mount root (default `integration/vendor`). */
  readonly mountRoot?: string;
}

export const CONTRACT_MONEY = 'money-core/money';
export const CONTRACT_ENGINE = 'ledger-engine/posting';
export const CONTRACT_CLI = 'ledger-cli/report';
export const CONTRACT_FX = 'fx-gateway/quote';

export const BRICK_MONEY = 'money-core';
export const BRICK_ENGINE = 'ledger-engine';
export const BRICK_CLI = 'ledger-cli';
export const SIBLING_FX = 'fx-gateway';

export function makeMiniLedgerBlueprint(options: BlueprintOptions = {}): Blueprint {
  const scenario = options.scenario ?? 'with-sibling';
  const status = options.status ?? 'ready';
  const mountRoot = options.mountRoot ?? 'integration/vendor';
  const withSibling = scenario === 'with-sibling';

  const layers: Layer[] = [
    { id: 'foundation', level: 0, title: 'L0 Foundation — money' },
    { id: 'core', level: 1, title: 'L1 Core — ledger engine' },
    { id: 'application', level: 2, title: 'L2 Application — ledger CLI' },
  ];

  // g-026: brick directories live at the project root, laid out by blueprint layer
  // (`foundation/l0-foundation-money/...`-style path derived by `deriveBrickPaths`).
  // The three paths below are exactly what `deriveBrickPaths` yields for this fixture:
  // layer id/level/title and brick id/title drive the segments.
  const bricks: Brick[] = [
    {
      id: BRICK_MONEY,
      title: 'Money Core',
      layer: 'foundation',
      kind: 'local',
      path: `L0-l0-foundation-money/L0-1-l0-foundation-money-money-core`,
      version: '1.0.0',
      status,
      // Pure source, mounted whole: exercises the `git-archive` extractor.
      delivery: { mode: 'git-archive', mount_to: `${mountRoot}/${BRICK_MONEY}` },
    },
    {
      id: BRICK_ENGINE,
      title: 'Ledger Engine',
      layer: 'core',
      kind: 'local',
      path: `L1-l1-core-ledger-engine/L1-1-l1-core-ledger-engine-ledger-engine`,
      version: '1.0.0',
      status,
      delivery: {
        mode: 'dist-extract',
        build_cmd: 'node build.mjs',
        extract_from: 'dist/**',
        mount_to: `${mountRoot}/${BRICK_ENGINE}`,
      },
    },
    {
      id: BRICK_CLI,
      title: 'Ledger CLI',
      layer: 'application',
      kind: 'local',
      path: `L2-l2-application-ledger-cli/L2-1-l2-application-ledger-cli-ledger-cli`,
      version: '1.0.0',
      status,
      delivery: {
        mode: 'dist-extract',
        build_cmd: 'node build.mjs',
        extract_from: 'dist/**',
        mount_to: `${mountRoot}/${BRICK_CLI}`,
      },
    },
  ];

  const contracts: Contract[] = [
    {
      id: CONTRACT_MONEY,
      provider: BRICK_MONEY,
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: 'contracts/money-core__money.md',
      verify_cmd: 'node contract-verify.mjs',
      status: 'draft',
    },
    {
      id: CONTRACT_ENGINE,
      provider: BRICK_ENGINE,
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: 'contracts/ledger-engine__posting.md',
      verify_cmd: 'node contract-verify.mjs',
      status: 'draft',
    },
    {
      id: CONTRACT_CLI,
      provider: BRICK_CLI,
      version: '1.0.0',
      kind: 'cli',
      spec_path: 'contracts/ledger-cli__report.md',
      verify_cmd: 'node contract-verify.mjs',
      status: 'draft',
    },
    ...(withSibling
      ? [
          {
            id: CONTRACT_FX,
            provider: SIBLING_FX,
            version: '1.0.0',
            kind: 'http' as const,
            spec_path: 'contracts/fx-gateway__quote.md',
            verify_cmd: 'node contract-verify.mjs',
            status: 'draft' as const,
          },
        ]
      : []),
  ];

  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 1,
    structure: { id: 'mini-ledger', title: 'Mini Ledger', version: '0.2.0' },
    layers,
    bricks,
    siblings: withSibling
      ? [
          {
            id: SIBLING_FX,
            title: 'FX Rate Gateway',
            kind: 'external-system',
            protocol: 'http',
            endpoint_env: 'FX_GATEWAY_URL',
            mock: {
              strategy: 'local-server',
              path: `mocks/${SIBLING_FX}`,
              start_cmd: 'node server.mjs',
              healthcheck: 'http://127.0.0.1:__PORT__/health',
              verify_cmd: 'node verify-mock.mjs',
            },
          },
        ]
      : [],
    contracts,
    edges: [
      {
        id: 'e-engine-money',
        from: BRICK_ENGINE,
        to: BRICK_MONEY,
        contract_id: CONTRACT_MONEY,
        version_range: '^1.0.0',
      },
      {
        id: 'e-cli-engine',
        from: BRICK_CLI,
        to: BRICK_ENGINE,
        contract_id: CONTRACT_ENGINE,
        version_range: '^1.0.0',
      },
      ...(withSibling
        ? [
            {
              id: 'e-cli-fx',
              from: BRICK_CLI,
              to: SIBLING_FX,
              contract_id: CONTRACT_FX,
              version_range: '^1.0.0',
            },
          ]
        : []),
    ],
    integration: {
      entry: 'integration/',
      scripts_dir: 'scripts/',
      // Runs inside `integration/` after the swap: it imports the *mounted* artifacts, so a bad
      // mount, a missing build output or a hard-coded mock URL fails right here.
      verify_cmd: 'node verify-integration.mjs',
    },
  };
}

/** Contract spec bodies, one per contract id (the frozen `spec_hash` hashes these). */
export function specFiles(blueprint: Blueprint): Record<string, string> {
  const out: Record<string, string> = {};
  for (const contract of blueprint.contracts) {
    out[contract.spec_path] = [
      `# ${contract.id}`,
      '',
      `Contract spec for \`${contract.id}\` provided by \`${contract.provider}\` @ ${contract.version}.`,
      `kind: ${contract.kind}`,
      '',
      'This file is the frozen interface definition; both the provider and every consumer verify',
      'against its hash through `spec_hash`.',
      '',
    ].join('\n');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Brick source trees
// ---------------------------------------------------------------------------

/**
 * `money-core` (L0): pure source, mounted whole by `git-archive`. Multi-currency conversion lives
 * here — it is the single source of truth for minor-unit arithmetic across the product.
 */
const MONEY_CORE_FILES: Record<string, string> = {
  'index.mjs': `export const CURRENCIES = ['USD', 'EUR', 'JPY', 'GBP'];

const MINOR_DIGITS = { USD: 2, EUR: 2, GBP: 2, JPY: 0 };

export function assertCurrency(code) {
  if (!CURRENCIES.includes(code)) throw new Error('unknown currency ' + code);
  return code;
}

export function toMinorUnits(amount, currency) {
  const digits = MINOR_DIGITS[assertCurrency(currency)];
  return Math.round(Number(amount) * 10 ** digits);
}

export function fromMinorUnits(minor, currency) {
  const digits = MINOR_DIGITS[assertCurrency(currency)];
  return Number(minor) / 10 ** digits;
}

/** Convert a minor-unit amount using a decimal rate, rounding to the target's minor unit. */
export function convertMinor(minor, rate, from, to) {
  const major = fromMinorUnits(minor, from);
  return toMinorUnits(major * rate, to);
}
`,
  'package.json': '{ "name": "money-core", "version": "1.0.0", "type": "module", "main": "index.mjs" }\n',
};

/**
 * `ledger-engine` (L1): `dist-extract`; `build.mjs` copies `src/` to `dist/`, so there is a real
 * build step that a negative control can make fail.
 */
const ENGINE_FILES: Record<string, string> = {
  'build.mjs': `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`,
  'src/index.mjs': `import { fromMinorUnits, toMinorUnits, convertMinor } from '../money-core/index.mjs';

/** Post a balanced double-entry transaction; returns per-account minor-unit deltas. */
export function post(entries) {
  let debits = 0;
  let credits = 0;
  const byAccount = {};
  for (const entry of entries) {
    const minor = toMinorUnits(entry.amount, entry.currency);
    const signed = entry.side === 'debit' ? minor : -minor;
    if (entry.side === 'debit') debits += minor;
    else credits += minor;
    byAccount[entry.account] = (byAccount[entry.account] ?? 0) + signed;
  }
  if (debits !== credits) throw new Error('unbalanced transaction: debits ' + debits + ' != credits ' + credits);
  return { balanced: true, debits, credits, byAccount, currency: entries[0]?.currency ?? 'USD' };
}

/** Summarise many transactions in ONE currency, converting each with the supplied rates. */
export function summarizeIn(transactions, target, rates) {
  let total = 0;
  for (const tx of transactions) {
    const minor = toMinorUnits(tx.amount, tx.currency);
    const converted = tx.currency === target ? minor : convertMinor(minor, rates[tx.currency + '->' + target], tx.currency, target);
    total += converted;
  }
  return { currency: target, minor: total, major: fromMinorUnits(total, target) };
}
`,
  'package.json': '{ "name": "ledger-engine", "version": "1.0.0", "type": "module", "main": "dist/index.mjs" }\n',
};

/**
 * `ledger-cli` (L2): `dist-extract`; resolves the FX Sibling through `endpoint_env`
 * (`FX_GATEWAY_URL`) and never hard-codes a mock URL — that is what makes the mock-leak audit
 * meaningful rather than vacuous.
 */
const CLI_FILES: Record<string, string> = {
  'build.mjs': `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`,
  'src/index.mjs': `export function fxEndpoint() {
  const url = process.env.FX_GATEWAY_URL;
  if (!url || url.trim() === '') throw new Error('FX_GATEWAY_URL is not set');
  return url.replace(/\\/health$/, '');
}

export async function quote(base, quote) {
  const res = await fetch(fxEndpoint() + '/quote?base=' + base + '&quote=' + quote);
  if (!res.ok) throw new Error('fx quote failed: ' + res.status);
  const body = await res.json();
  if (body.base !== base || body.quote !== quote || typeof body.rate !== 'number') {
    throw new Error('fx gateway returned a non-conforming body: ' + JSON.stringify(body));
  }
  return body.rate;
}

/** Rates for a conversion matrix, fetched from the gateway the caller points us at. */
export async function ratesTo(target, sources) {
  const out = {};
  for (const source of sources) {
    if (source === target) continue;
    out[source + '->' + target] = await quote(source, target);
  }
  return out;
}
`,
  'package.json': '{ "name": "ledger-cli", "version": "1.0.0", "type": "module", "main": "dist/index.mjs" }\n',
};

/** The bricks' own source trees, keyed by brick id. */
export function brickFiles(): Record<string, Record<string, string>> {
  return {
    [BRICK_MONEY]: MONEY_CORE_FILES,
    [BRICK_ENGINE]: ENGINE_FILES,
    [BRICK_CLI]: CLI_FILES,
  };
}

// ---------------------------------------------------------------------------
// Master-repo top-level files (contracts, mock, verifiers)
// ---------------------------------------------------------------------------

/** The `local-server` Sibling mock: two fixed rates, healthcheck, and a conformance self-check. */
const MOCK_SERVER_SOURCE = `import { createServer } from 'node:http';

const port = Number(process.env.PORT);
const RATES = {
  'EUR->USD': 1.09,
  'USD->EUR': 0.92,
  'GBP->USD': 1.27,
  'USD->GBP': 0.79,
  'JPY->USD': 0.0067,
  'USD->JPY': 149.0,
};

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url.pathname === '/quote') {
    const base = url.searchParams.get('base');
    const quote = url.searchParams.get('quote');
    const rate = RATES[base + '->' + quote];
    if (typeof rate !== 'number') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unsupported pair', base, quote }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ base, quote, rate }));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('fx-gateway mock listening on ' + port);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
`;

/** The mock's own conformance check: proves the server above really speaks `fx-gateway/quote`. */
const MOCK_VERIFY_SOURCE = `const base = (process.env.FX_GATEWAY_URL || '').replace(/\\/health$/, '');
if (!base) {
  console.error('FX_GATEWAY_URL was not injected into the mock verify command');
  process.exit(2);
}
const res = await fetch(base + '/quote?base=USD&quote=EUR');
const body = await res.json();
if (body.base !== 'USD' || body.quote !== 'EUR' || body.rate !== 0.92) {
  console.error('mock does not conform to fx-gateway/quote: ' + JSON.stringify(body));
  process.exit(1);
}
const health = await fetch(base + '/health');
if (!health.ok) {
  console.error('mock healthcheck failed');
  process.exit(1);
}
console.log('mock conforms to fx-gateway/quote');
`;

/** Contract verifier shared by every `verify_cmd` (offline, deterministic). */
const CONTRACT_VERIFY_SOURCE = `import { readFileSync } from 'node:fs';
const spec = readFileSync(process.env.BRICK_SPEC || 'contracts/money-core__money.md', 'utf8');
if (!spec.includes('Contract spec for')) {
  console.error('spec body does not look like a dsh-bricks contract spec');
  process.exit(1);
}
console.log('contract ok');
`;

/**
 * `integration.verify_cmd` — the "does the assembled product actually do multi-currency
 * accounting" check. It imports only from `integration/vendor/` (the mounted artifacts), so it
 * fails if any mount, build output or env wiring is wrong.
 *
 * Paths are written **root-relative** (`./integration/vendor/...`) because the engine runs this
 * command with the cwd set to the project root whenever `integration/` has no `package.json`
 * (see `core/integrate.ts: runIntegrationVerifyCommand`), which is this layout.
 */
const INTEGRATION_VERIFY_SOURCE = `const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const money = await import('./integration/vendor/money-core/index.mjs');
const engine = await import('./integration/vendor/ledger-engine/index.mjs');

// --- L0 money-core: minor units across differing currency exponents -------------------------
if (money.toMinorUnits('12.34', 'USD') !== 1234) fail('toMinorUnits(USD) broken');
if (money.toMinorUnits('1200', 'JPY') !== 1200) fail('toMinorUnits(JPY) must not scale');
if (money.fromMinorUnits(1234, 'USD') !== 12.34) fail('fromMinorUnits(USD) broken');
if (money.fromMinorUnits(1200, 'JPY') !== 1200) fail('fromMinorUnits(JPY) broken');

// --- L1 ledger-engine: balanced double-entry posting ---------------------------------------
const posted = engine.post([
  { account: 'cash', side: 'debit', amount: '100.00', currency: 'USD' },
  { account: 'revenue', side: 'credit', amount: '60.50', currency: 'USD' },
  { account: 'equity', side: 'credit', amount: '39.50', currency: 'USD' },
]);
if (posted.balanced !== true) fail('post() did not report a balanced transaction');
if (posted.debits !== 10000 || posted.credits !== 10000) fail('post() minor-unit totals are wrong');
if (posted.byAccount.cash !== 10000) fail('post() per-account delta is wrong');

let rejected = false;
try {
  engine.post([
    { account: 'cash', side: 'debit', amount: '1.00', currency: 'USD' },
    { account: 'revenue', side: 'credit', amount: '2.00', currency: 'USD' },
  ]);
} catch {
  rejected = true;
}
if (!rejected) fail('post() accepted an UNBALANCED transaction');

// --- L2 ledger-cli: the Sibling is addressed ONLY through endpoint_env ----------------------
//
// This is the assertion that pins the fix for the "mock mode never runs the mock" defect: under
// sibling_mode 'mock' the engine must start the FX mock AROUND integration.verify_cmd and
// inject its address as FX_GATEWAY_URL. So an absent endpoint is now a hard failure, not a skip.
// The rates below are the mock's own published figures, so a green run proves the mounted
// ledger-cli really called a live local server and the consolidation really used its rates.
//
// EXPECTS_FX is substituted per structure at generation time: the internal-only scenario declares
// no Sibling at all, and a Structure with no Sibling has no endpoint_env to inject. That case still
// asserts the negative half - no endpoint, and the CLI refuses to invent a rate.
const cli = await import('./integration/vendor/ledger-cli/index.mjs');
const fxUrl = process.env.FX_GATEWAY_URL;

if (EXPECTS_FX && (!fxUrl || fxUrl.trim() === '')) {
  fail('FX_GATEWAY_URL was not injected into integration.verify_cmd (mock mode must start the Sibling mock)');
}
if (!EXPECTS_FX && fxUrl) fail('a Sibling endpoint was injected into a structure that declares no Sibling');

// With no Sibling the CLI must fail loudly rather than silently invent a rate.
if (!EXPECTS_FX) {
  let refused = false;
  try {
    cli.fxEndpoint();
  } catch {
    refused = true;
  }
  if (!refused) fail('ledger-cli resolved an FX endpoint with no FX_GATEWAY_URL');
}

const transactions = [
  { amount: '100.00', currency: 'USD' },
  { amount: '50.00', currency: 'EUR' },
  { amount: '20.00', currency: 'GBP' },
];

let fxSummary = null;
let rates = {};
if (EXPECTS_FX) {
  // Real FX consolidation through the mock: the rates come back over HTTP, not from a fixture.
  rates = await cli.ratesTo('USD', ['EUR', 'GBP']);
  if (rates['EUR->USD'] !== 1.09) fail('EUR->USD rate mismatch: ' + rates['EUR->USD']);
  if (rates['GBP->USD'] !== 1.27) fail('GBP->USD rate mismatch: ' + rates['GBP->USD']);
  fxSummary = engine.summarizeIn(transactions, 'USD', rates);
  // 100.00 + 50.00*1.09 (=54.50) + 20.00*1.27 (=25.40) = 179.90
  if (fxSummary.minor !== 17990) fail('consolidated total expected 17990 minor units, got ' + fxSummary.minor);
  if (fxSummary.major !== 179.9) fail('consolidated major total expected 179.9, got ' + fxSummary.major);

  // The wiring stays env-based: the address the artifact resolved IS the injected one, so no
  // hard-coded mock URL is being used.
  if (cli.fxEndpoint() !== fxUrl.replace(/\\/health$/, '')) {
    fail('ledger-cli resolved an endpoint other than the injected FX_GATEWAY_URL: ' + cli.fxEndpoint());
  }
}

// --- single-currency consolidation is still a real end-to-end check here --------------------
const single = engine.summarizeIn(
  [
    { amount: '100.00', currency: 'USD' },
    { amount: '25.50', currency: 'USD' },
  ],
  'USD',
  {},
);
if (single.minor !== 12550) fail('single-currency total expected 12550, got ' + single.minor);

// --- production artifacts must not be able to reach a mock ---------------------------------
if (typeof cli.fxEndpoint !== 'function') fail('ledger-cli does not expose fxEndpoint()');

// Leave a durable trace of the FX work for the E2E assertions: the rates actually fetched over
// HTTP and the consolidation computed from them. Written OUTSIDE integration/ on purpose — that
// tree is the shipped mount and must stay free of any local endpoint, so the leak audit would
// rightly reject a beacon placed there.
import { writeFileSync } from 'node:fs';
if (EXPECTS_FX) {
  writeFileSync(
    'fx-beacon.json',
    JSON.stringify({ fxUrl: fxUrl, rates: rates, minor: fxSummary.minor, major: fxSummary.major }, null, 2) + '\\n',
  );
}

console.log(
  'integration ok: total=' + single.major + ' ' + single.currency +
  '; fx=' + (fxSummary ? fxSummary.major + ' USD' : 'n/a (no sibling)'),
);
process.exit(0);
`;

export interface MasterFileOptions {
  readonly scenario?: Scenario;
  readonly integrationVerify?: boolean;
  readonly specOverrides?: Readonly<Record<string, string>>;
}

/** Every top-level (non-brick) file of a complete mini-ledger master repo. */
export function masterFiles(blueprint: Blueprint, options: MasterFileOptions = {}): Record<string, string> {
  const files: Record<string, string> = specFiles(blueprint);
  if (options.specOverrides !== undefined) Object.assign(files, options.specOverrides);
  files['contract-verify.mjs'] = CONTRACT_VERIFY_SOURCE;
  if (options.integrationVerify !== false) {
    // The verifier knows whether this structure owes an FX check, so the internal-only scenario
    // asserts the negative half (no endpoint, CLI refuses) instead of demanding an endpoint that
    // nothing could possibly have injected.
    const expectsFx = blueprint.siblings.some((sibling) => sibling.id === SIBLING_FX && sibling.mock !== undefined);
    files['verify-integration.mjs'] = INTEGRATION_VERIFY_SOURCE.replaceAll('EXPECTS_FX', expectsFx ? 'true' : 'false');
  }
  // Mock files follow the BLUEPRINT, not an independent flag: a structure that declares no Sibling
  // must not be handed a `mocks/` tree, or the "zero-Sibling is genuinely optional" case would be
  // tested against a fixture that silently reintroduced one.
  const declaresMock = blueprint.siblings.some((sibling) => sibling.id === SIBLING_FX && sibling.mock !== undefined);
  if (declaresMock) {
    files[`mocks/${SIBLING_FX}/server.mjs`] = MOCK_SERVER_SOURCE;
    files[`mocks/${SIBLING_FX}/verify-mock.mjs`] = MOCK_VERIFY_SOURCE;
  }
  return files;
}

// ---------------------------------------------------------------------------
// The wired E2E host
// ---------------------------------------------------------------------------

export interface E2EHost {
  readonly root: string;
  readonly handle: BricksPluginHandle;
  readonly tools: MockTools;
  readonly agents: MockAgents;
  readonly workspaces: MockWorkspaceRegistry;
  readonly systemPrompt: MockSystemPrompt;
  readonly skills: MockSkills;
  readonly webServer: MockWebServer;
  /** The preset registry the supervisor's setup composes from (g-018); records mounts per scope. */
  readonly agentPresets: MockAgentPresets;
  /** Run one `brick_*` tool as the given session (the agent path). */
  call(sessionId: string, name: string, args?: unknown): Promise<unknown>;
  /**
   * Run a tool in the session's **own scope**.
   *
   * Needed for agent-scoped tooling such as `brick_report_brick`, which is registered on the
   * supervisor's `agent:<id>` context and is deliberately absent from the plugin scope. This is how
   * the host actually dispatches for a session, so it is the honest path for session-exclusive tools.
   */
  callScoped(sessionId: string, name: string, args?: unknown): Promise<unknown>;
  /** Run one tool while *not* identified as any session (plugin-scope, e.g. a stray call). */
  callUnbound(name: string, args?: unknown): Promise<unknown>;
  /** Whether a tool name is visible in a session's own scope. */
  visible(sessionId: string, name: string): boolean;
  /** Whether a tool name is visible in the plugin/global scope. */
  visibleGlobal(name: string): boolean;
  /**
   * Make `sessionId` a bricks-master, the way the host does when the `dsh-bricks-master` skill loads.
   *
   * Target §A: no skill load, no `brick_*` tools. The e2e suite acts as the Master, so it activates
   * the session explicitly instead of getting the tools for free.
   */
  activate(sessionId: string): void;
  /** Issue one HTTP request against the real `/api/dsh-bricks` handler. */
  http(method: string, path: string, body?: unknown): Promise<MockResponse>;
  /** Deliver a `session/event` exactly as the host does after a turn commits. */
  emitSessionEvent(sessionId: string, event: { type: string; data?: Record<string, unknown> }): void;
  /** Agent stand-in for a session the plugin did not create (e.g. the Master). */
  standIn(sessionId: string, cwd?: string): AgentLike;
  dispose(): void;
}

export interface E2EHostOptions {
  /** Reuse an existing root (default: a fresh temp dir). */
  readonly root?: string;
  /** Project name inside the root; the plugin resolves `<root>/<project>`. */
  readonly project?: string;
  readonly headless?: boolean;
  /**
   * Default model selection exposed as `ctx.agentDefaultModel`, as every real profile has via
   * `dsh-base`. Defaults to a valid route; a test for the fail-loud path passes a blank selection
   * (g-015: an unnameable route must refuse *before* a doomed session is created).
   */
  readonly agentDefaultModel?: AgentDefaultModelSelection;
}

/** A stable stand-in agent so repeated `call()`s share one identity object. */
export function makeStandIn(sessionId: string, cwd: string): AgentLike {
  return {
    id: sessionId as never,
    session: { id: sessionId as never, header: { cwd } },
    followup: () => {
      /* sessions the host did not create are not addressable; followups are recorded elsewhere */
    },
  };
}

/**
 * Boot the real plugin against in-memory host services.
 *
 * `sandboxPolicy.workspaceRoot` is set to the temp root so `apply()` resolves
 * `<root>/.dsh-brick-project` without depending on `process.cwd()`.
 */
export function createE2EHost(options: E2EHostOptions = {}): E2EHost {
  resetMockHost();
  const baseRoot = options.root ?? makeTempRoot();
  const project = options.project ?? 'ledger';
  mkdirSync(baseRoot, { recursive: true });

  const tools = new MockTools();
  const agents = new MockAgents();
  const workspaces = new MockWorkspaceRegistry();
  const systemPrompt = new MockSystemPrompt();
  const skills = new MockSkills();
  const webServer = new MockWebServer();

  agents.toolsFor = () => tools;
  // g-018: an Agent ctx is a *child* of the plugin ctx in a real host, so the supervisor's setup
  // callback sees the same preset registry and can mount into its own scope.
  agents.sharedFor = () => ({ systemPrompt, skills, agentPresets });

  // The per-Agent tool registry (target §A): the plugin fills it, and each session joins only after
  // loading dsh-bricks-master. Without it the e2e host cannot observe the activation gate at all.
  const registry = new MockAgentToolRegistry();
  // Every real profile composes `@deepseek-ai/dsh-agent-default-model` (it ships in `dsh-base`), and
  // `brick_bind_supervisor` reads it to give the supervisor session a provider/model (g-015). The e2e
  // host must do the same, otherwise it would be simulating a deployment that cannot run any Agent.
  const agentDefaultModel = new MockAgentDefaultModel(
    options.agentDefaultModel === undefined
      ? { provider: 'deepseek-official', model: 'deepseek-flash' }
      : options.agentDefaultModel,
  );
  // Every real profile composes `@deepseek-ai/dsh-agent-preset-registry` (g-018): without a preset the
  // supervisor session gets no standard tools, and `brick_bind_supervisor` now refuses rather than
  // create it. The e2e host therefore provides a working registry, like `agentDefaultModel` above.
  const agentPresets = new MockAgentPresets();
  const parts: ContextParts = {
    tools,
    agents,
    agentDefaultModel,
    agentPresets,
    workspaceRegistry: workspaces,
    systemPrompt,
    skills,
    ...(options.headless === true ? {} : { webServer }),
    services: {
      sandboxPolicy: { workspaceRoot: baseRoot },
      agentToolRegistryFactory: (defs: readonly import('../../host/types.ts').ToolDefinition[]) => {
        for (const definition of defs) registry.register(definition);
        return registry;
      },
    },
  };
  const ctx = makeContext(parts);
  const root = join(baseRoot, project);
  // Absolute root: the e2e project IS the repo. A *relative* root would be joined onto each
  // session's cwd (which is already `<base>/<project>`), producing `<base>/<project>/<project>`.
  const handle = apply(ctx, { root });

  const standIns = new Map<string, AgentLike>();
  const standIn = (sessionId: string, cwd = root): AgentLike => {
    let agent = standIns.get(sessionId);
    if (agent === undefined) {
      agent = makeStandIn(sessionId, cwd);
      standIns.set(sessionId, agent);
    }
    // Let the agent-scoped tool view resolve `agent:<id>` to this identity (grants are per Agent).
    tools.bindScope(`agent:${sessionId}`, agent);
    return agent;
  };

  return {
    root,
    handle,
    tools,
    agents,
    workspaces,
    systemPrompt,
    skills,
    webServer,
    agentPresets,
    // The Master session usually does not exist as a host-created agent: `standIn` gives it an
    // identity, which is exactly what the tool layer reads (`agent.session.id`).
    // Target §A: a session reaches the brick tools only after loading dsh-bricks-master, so the
    // e2e suite activates the acting session first — exactly the host signal a real master emits.
    call: (sessionId, name, args) => {
      const agent = agents.get(sessionId as never) ?? standIn(sessionId);
      emitToolResult(
        { callId: 'e2e-activate', name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent },
        { name: 'dsh-bricks-master', content: '' },
      );
      return tools.execute(`agent:${sessionId}`, name, args ?? {}, { agent });
    },
    callScoped: (sessionId, name, args) => {
      const agent = agents.get(sessionId as never) ?? standIn(sessionId);
      emitToolResult(
        { callId: 'e2e-activate', name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent },
        { name: 'dsh-bricks-master', content: '' },
      );
      return tools.execute(`agent:${sessionId}`, name, args ?? {}, { agent });
    },
    callUnbound: (name, args) => tools.execute(GLOBAL_SCOPE, name, args ?? {}, {}),
    visible: (sessionId, name) => tools.get(`agent:${sessionId}`, name) !== undefined,
    visibleGlobal: (name) => tools.get(GLOBAL_SCOPE, name) !== undefined,
    activate: (sessionId) => {
      // Drive the real host signal: a successful `skill` tool result for dsh-bricks-master.
      emitToolResult(
        { callId: 'e2e-activate', name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent: standIn(sessionId) },
        { name: 'dsh-bricks-master', content: '' },
      );
    },
    // The real client always appends `?workspace=` (see `client/api.ts#buildUrl`); a request
    // without one has no workspace and is refused by design (defect D). Mirror the client here.
    http: (method, path, body) => {
      const sep = path.includes('?') ? '&' : '?';
      const withWorkspace = path.includes('workspace=')
        ? path
        : `${path}${sep}workspace=${encodeURIComponent(root)}`;
      return webServer.request(method, `/api/dsh-bricks${withWorkspace}`, body);
    },
    emitSessionEvent: (sessionId, event) => emitSessionEvent({ id: sessionId }, event),
    standIn,
    dispose: () => {
      handle.dispose();
      if (options.root === undefined) {
        try {
          rmSync(baseRoot, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Small assertion helpers
// ---------------------------------------------------------------------------

/** Narrow a tool result to its JSON-object shape without `any`. */
export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(`expected an object, got ${typeof value}`);
  return value as Record<string, unknown>;
}

/** Read a boolean field from a tool result, failing loudly when absent. */
export function boolField(value: unknown, key: string): boolean {
  const record = asRecord(value);
  if (typeof record[key] !== 'boolean') throw new Error(`expected boolean field "${key}"`);
  return record[key] as boolean;
}

/** Read a string field from a tool result, failing loudly when absent. */
export function strField(value: unknown, key: string): string {
  const record = asRecord(value);
  if (typeof record[key] !== 'string') throw new Error(`expected string field "${key}" in ${JSON.stringify(record).slice(0, 300)}`);
  return record[key] as string;
}

/** Deep-sorted list of keys, for stable comparisons. */
export function sortedKeys(record: Record<string, unknown>): string[] {
  return Object.keys(record).sort();
}

/**
 * Interpret a blueprint-mutating tool result.
 *
 * Mutators (`brick_upsert_*`, `brick_set_edge`, ...) answer `{ outcome: { kind }, revision }` on
 * success and `{ ok: false, code, message }` on refusal — two different shapes, because "refused"
 * and "became a proposal" are different facts. This normalizer keeps every test reading the same
 * way regardless of which one came back.
 */
export function outcomeOf(value: unknown): { kind: 'applied' | 'proposal' | 'refused'; revision: number; result: Record<string, unknown> } {
  const record = asRecord(value);
  if (record['ok'] === false) {
    return { kind: 'refused', revision: -1, result: record };
  }
  const outcome = asRecord(record['outcome']);
  const kind = outcome['kind'];
  if (kind !== 'applied' && kind !== 'proposal') {
    throw new Error(`unexpected outcome kind "${String(kind)}" in ${JSON.stringify(record).slice(0, 300)}`);
  }
  return { kind, revision: Number(record['revision']), result: record };
}
