/**
 * Fixtures for the Phase-4 cross-project reuse tests (`core/pack.ts`, DESIGN.md §8.2).
 *
 * Two complete Structures, both real on disk:
 *
 * ```
 * producer (mini-ledger)                    consumer (ledger-reports)
 *   money-core   (L0, git-archive)   publ.→   ledger-engine (L1, local)
 *   ledger-engine(L1, dist-extract)            └─→ money-core (L0, external-published)
 *   ledger-cli   (L2, dist-extract)
 * ```
 *
 * The consumer deliberately names its consumer brick `ledger-engine` **and** imports `money-core`:
 * that is the real cross-project shape (a consumer depends on a capability it did not write), and
 * it gives the integration check something to compute with the imported payload.
 *
 * **Isolation is asserted, not assumed.** Every helper takes the registry root from the caller and
 * `registryRoot(projectRoot)` returns a sibling temp directory; `assertIsolatedRegistry` refuses any
 * path under the real `~/.dsh-bricks`, so a mistaken default cannot quietly publish into the
 * developer's machine-wide registry.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

import { SUPPORTED_SCHEMA_VERSION, type Blueprint } from '../model.ts';
import { parseConfig, initStructure, readBlueprintYaml } from '../storage.ts';
import { freezeContract } from '../sync.ts';
import { computeSpecHash } from '../sync.ts';

// ---------------------------------------------------------------------------
// Hermetic git
// ---------------------------------------------------------------------------

export function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'Pack Test',
    GIT_AUTHOR_EMAIL: 'pack@example.invalid',
    GIT_COMMITTER_NAME: 'Pack Test',
    GIT_COMMITTER_EMAIL: 'pack@example.invalid',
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

export function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export function initRepo(dir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  writeTree(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '--no-gpg-sign', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

// ---------------------------------------------------------------------------
// Temp roots + isolated registry
// ---------------------------------------------------------------------------

const cleanupRoots: string[] = [];

export function makeTempRoot(prefix = 'dsh-bricks-pack-'): string {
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

/** The real user registry — anything under here must never be touched by a test. */
function realRegistryPrefix(): string {
  return resolve(homedir(), '.dsh-bricks');
}

/** Fail loudly rather than write into the developer's machine-wide registry. */
export function assertIsolatedRegistry(registryRoot: string): string {
  const p = resolve(registryRoot);
  const real = realRegistryPrefix();
  if (p === real || p.startsWith(`${real}${sep}`)) {
    throw new Error(`refusing to use the real registry ${real} in a test (got ${p})`);
  }
  // Also refuse when the registry path is not inside a temp root we created.
  if (!cleanupRoots.some((root) => p === root || p.startsWith(`${root}${sep}`))) {
    throw new Error(`registry ${p} is not inside a temp root created by this suite`);
  }
  return p;
}

export function exists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

export function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

export function readJson<T = unknown>(root: string, rel: string): T {
  return JSON.parse(readText(root, rel)) as T;
}

// ---------------------------------------------------------------------------
// Brick sources
// ---------------------------------------------------------------------------

/** `money-core`: pure source, `git-archive` (no build step) — the classic reusable brick. */
const MONEY_CORE_FILES: Record<string, string> = {
  'index.mjs': `export const CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY'];

const DIGITS = { USD: 2, EUR: 2, GBP: 2, JPY: 0 };

export function toMinorUnits(amount, currency) {
  const digits = DIGITS[currency];
  if (digits === undefined) throw new Error('unknown currency ' + currency);
  return Math.round(Number(amount) * 10 ** digits);
}

export function fromMinorUnits(minor, currency) {
  const digits = DIGITS[currency];
  if (digits === undefined) throw new Error('unknown currency ' + currency);
  return Number(minor) / 10 ** digits;
}
`,
  'package.json': '{ "name": "money-core", "version": "1.0.0", "type": "module", "main": "index.mjs" }\n',
  'README.md': '# money-core\n',
};

/** `ledger-engine` (producer side): `dist-extract` with a real build step. */
const ENGINE_BUILD = `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`;

const ENGINE_SRC = `import { toMinorUnits } from '../../money-core/index.mjs';

export function post(entries) {
  let debits = 0;
  let credits = 0;
  for (const entry of entries) {
    const minor = toMinorUnits(entry.amount, entry.currency);
    if (entry.side === 'debit') debits += minor;
    else credits += minor;
  }
  if (debits !== credits) throw new Error('unbalanced');
  return { balanced: true, debits, credits };
}
`;

const CLI_BUILD = ENGINE_BUILD;
const CLI_SRC = `export function reportLine(currency, minor) {
  return currency + ' ' + (Number(minor) / 100).toFixed(2);
}
`;

/** Producer-side brick trees. */
export function producerBrickFiles(): Record<string, Record<string, string>> {
  return {
    'money-core': MONEY_CORE_FILES,
    'ledger-engine': {
      'build.mjs': ENGINE_BUILD,
      'src/index.mjs': ENGINE_SRC,
      'package.json': '{ "name": "ledger-engine", "version": "0.4.0", "type": "module" }\n',
    },
    'ledger-cli': {
      'build.mjs': CLI_BUILD,
      'src/index.mjs': CLI_SRC,
      'package.json': '{ "name": "ledger-cli", "version": "0.1.0", "type": "module" }\n',
    },
  };
}

// ---------------------------------------------------------------------------
// Blueprints
// ---------------------------------------------------------------------------

const SPEC_BODY = (id: string, version: string): string =>
  [`# ${id}`, '', `Contract spec for \`${id}\` @ ${version}.`, '', 'Frozen interface; consumers verify by spec_hash.', ''].join('\n');

/** The producer mini-ledger structure (money-core / ledger-engine / ledger-cli). */
export function producerBlueprint(options: { readonly base?: string; readonly moneyStatus?: Blueprint['bricks'][number]['status'] } = {}): Blueprint {
  const base = options.base ?? 'integration/vendor';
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
        status: options.moneyStatus ?? 'ready',
        delivery: { mode: 'git-archive', mount_to: `${base}/money-core` },
      },
      {
        id: 'ledger-engine',
        title: 'Ledger Engine',
        layer: 'core',
        kind: 'local',
        path: 'bricks/ledger-engine',
        version: '0.4.0',
        status: 'ready',
        delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs', extract_from: 'dist/**', mount_to: `${base}/ledger-engine` },
      },
      {
        id: 'ledger-cli',
        title: 'Ledger CLI',
        layer: 'application',
        kind: 'local',
        path: 'bricks/ledger-cli',
        version: '0.1.0',
        status: 'ready',
        delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs', extract_from: 'dist/**', mount_to: `${base}/ledger-cli` },
      },
    ],
    siblings: [],
    contracts: [
      {
        id: 'money-core/money',
        provider: 'money-core',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: 'contracts/money-core__money.md',
        verify_cmd: 'node contract-verify.mjs',
        status: 'draft',
      },
      {
        id: 'ledger-engine/posting',
        provider: 'ledger-engine',
        version: '0.4.0',
        kind: 'ts-api',
        spec_path: 'contracts/ledger-engine__posting.md',
        verify_cmd: 'node contract-verify.mjs',
        status: 'draft',
      },
    ],
    edges: [{ id: 'e-engine-money', from: 'ledger-engine', to: 'money-core', contract_id: 'money-core/money', version_range: '^1.0.0' }],
    integration: { entry: 'integration/', verify_cmd: 'node verify-integration.mjs', scripts_dir: 'scripts/' },
  };
}

/**
 * The consumer structure: ONE local brick (`ledger-engine`) that consumes `money-core`, which will
 * arrive as an imported `external-published` node. Same ids as the producer on purpose — in the
 * consumer, `ledger-engine` is *their* code and `money-core` is the dependency they do not own.
 */
export function consumerBlueprint(options: { readonly withImported?: boolean } = {}): Blueprint {
  const withImported = options.withImported !== false;
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 1,
    structure: { id: 'ledger-reports', title: 'Ledger Reports', version: '0.1.0' },
    layers: [
      { id: 'foundation', level: 0, title: 'L0 Foundation' },
      { id: 'core', level: 1, title: 'L1 Core' },
    ],
    bricks: [
      {
        id: 'ledger-engine',
        title: 'Reports Engine',
        layer: 'core',
        kind: 'local',
        path: 'bricks/ledger-engine',
        version: '0.1.0',
        status: 'ready',
        delivery: {
          mode: 'dist-extract',
          build_cmd: 'node build.mjs',
          extract_from: 'dist/**',
          mount_to: 'integration/vendor/ledger-engine',
        },
      },
      ...(withImported
        ? [
            {
              id: 'money-core',
              title: 'Money Core',
              layer: 'foundation',
              kind: 'external-published' as const,
              source: { registry: 'local-registry' as const, ref: 'money-core@1.0.0', integrity: 'sha256:placeholder' },
              version: '1.0.0',
              status: 'active' as const,
              delivery: { mode: 'git-archive' as const, mount_to: 'integration/vendor/money-core' },
            },
          ]
        : []),
    ],
    siblings: [],
    contracts: [
      {
        id: 'ledger-engine/report',
        provider: 'ledger-engine',
        version: '0.1.0',
        kind: 'ts-api',
        spec_path: 'contracts/ledger-engine__report.md',
        verify_cmd: 'node contract-verify.mjs',
        status: 'draft',
      },
    ],
    edges: [
      ...(withImported
        ? [{ id: 'e-engine-money', from: 'ledger-engine', to: 'money-core', contract_id: 'money-core/money', version_range: '^1.0.0' }]
        : []),
    ],
    integration: { entry: 'integration/', verify_cmd: 'node verify-integration.mjs', scripts_dir: 'scripts/' },
  };
}

/** Consumer brick source: imports the *mounted* money-core, so integration must mount it. */
export function consumerBrickFiles(): Record<string, string> {
  return {
    'build.mjs': ENGINE_BUILD,
    'src/index.mjs': `import { toMinorUnits, fromMinorUnits } from '../money-core/index.mjs';

/** A report sums minor units and renders majors; it cannot exist without money-core. */
export function total(amounts, currency) {
  let minor = 0;
  for (const amount of amounts) minor += toMinorUnits(amount, currency);
  return { currency, minor, major: fromMinorUnits(minor, currency) };
}
`,
    'package.json': '{ "name": "ledger-engine", "version": "0.1.0", "type": "module" }\n',
  };
}

const CONTRACT_VERIFY = `import { readFileSync } from 'node:fs';
const spec = readFileSync(process.env.BRICK_SPEC || '', 'utf8');
if (!spec.includes('Contract spec for')) {
  console.error('spec body does not look like a contract spec');
  process.exit(1);
}
console.log('contract ok');
`;

/** The consumer's integration verifier: proves the imported payload is usable code. */
const CONSUMER_INTEGRATION_VERIFY = `const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const money = await import('./integration/vendor/money-core/index.mjs');
const reports = await import('./integration/vendor/ledger-engine/index.mjs');

if (money.toMinorUnits('12.34', 'USD') !== 1234) fail('imported money-core toMinorUnits broken');
if (money.toMinorUnits('1200', 'JPY') !== 1200) fail('imported money-core JPY exponent broken');

const totalled = reports.total(['10.10', '20.20', '0.05'], 'USD');
if (totalled.minor !== 3035) fail('consumer total expected 3035 minor units, got ' + totalled.minor);
if (totalled.major !== 30.35) fail('consumer total expected 30.35 major, got ' + totalled.major);

// The consumer must NOT be able to reach the producer's build scratch or .git.
if (typeof money.CURRENCIES === 'undefined') fail('imported payload lost its exported constants');

console.log('consumer integration ok: total=' + totalled.major + ' ' + totalled.currency);
process.exit(0);
`;

/** Master-repo files for either structure (specs + verifiers). */
export function masterFiles(blueprint: Blueprint, options: { readonly integrationVerify?: string } = {}): Record<string, string> {
  const files: Record<string, string> = {};
  for (const contract of blueprint.contracts) files[contract.spec_path] = SPEC_BODY(contract.id, contract.version);
  files['contract-verify.mjs'] = CONTRACT_VERIFY;
  if (options.integrationVerify !== undefined) files['verify-integration.mjs'] = options.integrationVerify;
  return files;
}

// ---------------------------------------------------------------------------
// Structure builders
// ---------------------------------------------------------------------------

/** Config pointing `registry.local_dir` at an explicit temp registry (never the real one). */
export function isolatedConfig(registryRoot: string): string {
  assertIsolatedRegistry(registryRoot);
  return [
    'schema_version: 1',
    'edit_mode: proposal-on-breaking',
    'write_guard:',
    '  enabled: true',
    '  allow_paths: []',
    'supervisor:',
    '  default_agent_preset: null',
    '  auto_init_dsh_graph: false',
    'registry:',
    `  local_dir: "${registryRoot}"`,
    'integration:',
    '  allow_workspace_link_on_release: false',
    '',
  ].join('\n');
}

/** Freeze every contract of an already-initialized structure and return the new revision. */
export function freezeAll(rootDir: string): number {
  let revision = readBlueprintYaml(rootDir).revision;
  for (const contract of readBlueprintYaml(rootDir).contracts) {
    const result = freezeContract({ rootDir, contractId: contract.id, actor: { kind: 'master' }, baseRevision: revision });
    revision = result.revision;
  }
  return revision;
}

export interface BuiltStructure {
  readonly root: string;
  readonly blueprint: Blueprint;
  readonly revision: number;
}

/** Build the producer mini-ledger with committed brick repos and frozen contracts. */
export function buildProducer(tempRoot: string, registryRoot: string): BuiltStructure {
  const root = join(tempRoot, 'mini-ledger');
  const blueprint = producerBlueprint();
  writeTree(root, masterFiles(blueprint));
  initStructure({
    rootDir: root,
    blueprint,
    config: parseConfig(isolatedConfig(registryRoot)),
    actor: { kind: 'master' },
    ensureMocksDir: false,
  });
  for (const [id, files] of Object.entries(producerBrickFiles())) initRepo(join(root, 'bricks', id), files);
  const revision = freezeAll(root);
  return { root, blueprint: readBlueprintYaml(root), revision };
}

/** Build the consumer structure (no imported brick yet; its brick repo is committed). */
export function buildConsumer(tempRoot: string, registryRoot: string): BuiltStructure {
  const root = join(tempRoot, 'ledger-reports');
  const blueprint = consumerBlueprint({ withImported: false });
  writeTree(root, masterFiles(blueprint, { integrationVerify: CONSUMER_INTEGRATION_VERIFY }));
  initStructure({
    rootDir: root,
    blueprint,
    config: parseConfig(isolatedConfig(registryRoot)),
    actor: { kind: 'master' },
    ensureMocksDir: false,
  });
  initRepo(join(root, 'bricks', 'ledger-engine'), consumerBrickFiles());
  const revision = freezeAll(root);
  return { root, blueprint: readBlueprintYaml(root), revision };
}

/** The frozen spec hash of `<id>@<version>` in a structure (what an import must reproduce). */
export function specHashOf(rootDir: string, contractId: string): string {
  const contract = readBlueprintYaml(rootDir).contracts.find((c) => c.id === contractId);
  if (contract === undefined) throw new Error(`no contract ${contractId}`);
  return computeSpecHash(join(rootDir, contract.spec_path));
}
