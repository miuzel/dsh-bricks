/**
 * Loop ⑨ — cross-project reuse: publish `money-core` from one Structure, import it into a second.
 *
 * This is the Phase-4 acceptance story (DESIGN.md §8.2) end to end, with **two real projects** and a
 * **temp-only registry**:
 *
 * ```
 *   producer (mini-ledger)                           consumer (ledger-reports)
 *     brick_pack money-core        ── local artifact
 *     brick_publish money-core     ── PENDING request only (nothing pushed)
 *     POST .../publish/approve     ── USER-ONLY route → pushes to the registry
 *     brick_integrate              ── the published snapshot still integrates
 *
 *   consumer (fresh Structure, same registry dir)
 *     brick_import_brick money-core @1.0.0  ── SHA256SUMS verified, contracts imported frozen,
 *                                              payload mounted, kind=external-published node
 *     brick_upsert_brick (rewrite source)   ── REFUSED: the node is read-only
 *     brick_integrate                       ── reports engine + imported money-core, integrated
 * ```
 *
 * Every negative control is paired with the positive one it protects, and the whole thing runs with
 * zero external network: the only "remote" is a directory under the test's own temp root.
 *
 * @module e2e/mini-ledger/loop9-cross-project
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readEvents } from '../../core/events.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  git,
  initRepo,
  makeTempRoot,
  outcomeOf,
  readJson,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

/** The producer's blueprint, trimmed to what this loop needs: `money-core` alone, publishable. */
function producerBlueprint() {
  return {
    schema_version: 1 as const,
    revision: 1,
    structure: { id: 'mini-ledger', title: 'Mini Ledger', version: '0.2.0' },
    // L0 = `foundation` and L1 = `core`, matching `makeMiniLedgerBlueprint`'s layer ids.
    layers: [
      { id: 'foundation', level: 0, title: 'L0 Foundation — money' },
      { id: 'core', level: 1, title: 'L1 Core — ledger engine' },
    ],
    bricks: [
      {
        id: 'money-core',
        title: 'Money Core',
        layer: 'foundation',
        kind: 'local' as const,
        path: 'L0-l0-foundation-money/L0-1-l0-foundation-money-money-core',
        version: '1.0.0',
        status: 'ready' as const,
        delivery: { mode: 'git-archive' as const, mount_to: 'integration/vendor/money-core' },
      },
    ],
    siblings: [],
    contracts: [
      {
        id: 'money-core/money',
        provider: 'money-core',
        version: '1.0.0',
        kind: 'ts-api' as const,
        spec_path: 'contracts/money-core__money.md',
        verify_cmd: 'node contract-verify.mjs',
        status: 'draft' as const,
      },
    ],
    edges: [],
    integration: { entry: 'integration/', verify_cmd: 'node verify-integration.mjs', scripts_dir: 'scripts/' },
  };
}

/** `money-core` source: the real library the consumer will depend on. */
const MONEY_CORE_FILES = {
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
};

const CONTRACT_VERIFY = `import { readFileSync } from 'node:fs';
const spec = readFileSync(process.env.BRICK_SPEC || 'contracts/money-core__money.md', 'utf8');
if (!spec.includes('Contract spec for')) process.exit(1);
console.log('contract ok');
`;

/** Producer integration check: the mounted brick still behaves. */
const PRODUCER_VERIFY = `const fail = (m) => { console.error(m); process.exit(1); };
const money = await import('./integration/vendor/money-core/index.mjs');
if (money.toMinorUnits('12.34', 'USD') !== 1234) fail('money-core toMinorUnits broken');
if (money.fromMinorUnits(1200, 'JPY') !== 1200) fail('money-core JPY exponent broken');
console.log('producer integration ok');
process.exit(0);
`;

/** The consumer: one local brick that CONSUMES the imported `money-core`. */
function consumerBlueprint() {
  return {
    schema_version: 1 as const,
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
        kind: 'local' as const,
        path: 'L1-l1-core/L1-1-l1-core-reports-engine',
        version: '0.1.0',
        status: 'ready' as const,
        delivery: {
          mode: 'dist-extract' as const,
          build_cmd: 'node build.mjs',
          extract_from: 'dist/**',
          mount_to: 'integration/vendor/ledger-engine',
        },
      },
    ],
    siblings: [],
    contracts: [
      {
        id: 'ledger-engine/report',
        provider: 'ledger-engine',
        version: '0.1.0',
        kind: 'ts-api' as const,
        spec_path: 'contracts/ledger-engine__report.md',
        verify_cmd: 'node contract-verify.mjs',
        status: 'draft' as const,
      },
    ],
    edges: [],
    integration: { entry: 'integration/', verify_cmd: 'node verify-integration.mjs', scripts_dir: 'scripts/' },
  };
}

const CONSUMER_BRICK_FILES = {
  'build.mjs': `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`,
  'src/index.mjs': `import { toMinorUnits, fromMinorUnits } from '../money-core/index.mjs';

export function total(amounts, currency) {
  let minor = 0;
  for (const amount of amounts) minor += toMinorUnits(amount, currency);
  return { currency, minor, major: fromMinorUnits(minor, currency) };
}
`,
  'package.json': '{ "name": "ledger-engine", "version": "0.1.0", "type": "module" }\n',
};

/** Consumer integration check: proves the IMPORTED payload is real, usable code. */
const CONSUMER_VERIFY = `const fail = (m) => { console.error(m); process.exit(1); };
const money = await import('./integration/vendor/money-core/index.mjs');
const reports = await import('./integration/vendor/ledger-engine/index.mjs');

if (money.toMinorUnits('12.34', 'USD') !== 1234) fail('imported money-core toMinorUnits broken');
const totalled = reports.total(['10.10', '20.20', '0.05'], 'USD');
if (totalled.minor !== 3035) fail('consumer total expected 3035 minor units, got ' + totalled.minor);
if (totalled.major !== 30.35) fail('consumer total expected 30.35 major, got ' + totalled.major);
console.log('consumer integration ok: total=' + totalled.major + ' ' + totalled.currency);
process.exit(0);
`;

interface Booted {
  readonly host: E2EHost;
  readonly registry: string;
}

/** Point a project's `registry.local_dir` at the isolated registry — as a user would in config.yaml. */
function useRegistry(host: E2EHost, registry: string): void {
  const configPath = join(host.root, '.dsh-bricks/.dsh-brick/config.yaml');
  const text = readFileSync(configPath, 'utf8');
  writeFileSync(configPath, text.replace(/local_dir:.*$/m, `local_dir: "${registry}"`));
  assert.equal(readText(host.root, '.dsh-bricks/.dsh-brick/config.yaml').includes(registry), true);
}

async function bootProducer(): Promise<Booted> {
  const host = createE2EHost();
  const registry = join(makeTempRoot('dsh-bricks-registry-'), 'registry');
  mkdirSync(registry, { recursive: true });

  const blueprint = producerBlueprint();
  writeTree(host.root, {
    'contracts/money-core__money.md': '# money-core/money\n\nContract spec for `money-core/money` @ 1.0.0.\n',
    'contract-verify.mjs': CONTRACT_VERIFY,
    'verify-integration.mjs': PRODUCER_VERIFY,
  });
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');
  useRegistry(host, registry);

  initRepo(join(host.root, 'L0-l0-foundation-money/L0-1-l0-foundation-money-money-core'), MONEY_CORE_FILES);
  const frozen = asRecord(
    await host.call(MASTER, 'brick_freeze_contract', {
      contract_id: 'money-core/money',
      base_revision: host.handle.service.readBlueprint().revision,
    }),
  );
  assert.equal(typeof frozen['revision'], 'number');
  return { host, registry };
}

async function bootConsumer(registry: string): Promise<E2EHost> {
  const host = createE2EHost();
  writeTree(host.root, {
    'contracts/ledger-engine__report.md': '# ledger-engine/report\n\nContract spec for `ledger-engine/report` @ 0.1.0.\n',
    'contract-verify.mjs': CONTRACT_VERIFY,
    'verify-integration.mjs': CONSUMER_VERIFY,
  });
  await host.call(MASTER, 'brick_init', { blueprint: consumerBlueprint() });
  await host.call(MASTER, 'brick_claim_master');
  useRegistry(host, registry);

  initRepo(join(host.root, 'L1-l1-core/L1-1-l1-core-reports-engine'), CONSUMER_BRICK_FILES);
  await host.call(MASTER, 'brick_freeze_contract', {
    contract_id: 'ledger-engine/report',
    base_revision: host.handle.service.readBlueprint().revision,
  });
  return host;
}

/** List every file under `dir` (POSIX relative paths, sorted). */
function walk(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

describe('loop 9 — cross-project reuse (pack → approve → publish → import → integrate)', () => {
  it('publishes money-core from one Structure and consumes it read-only from a second', async () => {
    const producer = await bootProducer();
    const producerHost = producer.host;
    const registry = producer.registry;
    let consumerHost: E2EHost | null = null;
    try {
      // ---- 1. pack: a local artifact, and no lifecycle change -------------------------------
      const revisionBeforePack = producerHost.handle.service.readBlueprint().revision;
      const packed = asRecord(await producerHost.call(MASTER, 'brick_pack', { brick_id: 'money-core' }));
      assert.equal(packed['ok'], true, JSON.stringify(packed).slice(0, 400));
      assert.match(String(packed['artifactPath']), /money-core-1\.0\.0\.brick\.tgz$/);
      assert.equal(producerHost.handle.service.readBlueprint().revision, revisionBeforePack);

      // ---- 2. publish is a REQUEST: nothing pushed, nothing promoted -------------------------
      const requested = asRecord(asRecord(await producerHost.call(MASTER, 'brick_publish', { brick_id: 'money-core' }))['request']);
      assert.equal(requested['status'], 'pending');
      assert.equal(exists(registry, 'money-core/1.0.0'), false, 'a request must not push');
      assert.equal(producerHost.handle.service.readBlueprint().bricks.find((b) => b.id === 'money-core')!.status, 'ready');

      // ---- 3. the user approves over the User-Only route ------------------------------------
      const res = await producerHost.http('POST', `/bricks/money-core/publish/approve`, { request_id: requested['id'] });
      const approved = res.json() as Record<string, unknown>;
      assert.equal(approved['ok'], true, JSON.stringify(approved).slice(0, 400));
      assert.equal(approved['ref'], 'money-core@1.0.0');
      assert.equal(approved['registry'], 'local-registry');

      // The registry now holds exactly the artifact the request named, with an index.
      assert.ok(exists(registry, 'money-core/1.0.0/money-core-1.0.0.brick.tgz'));
      assert.ok(exists(registry, 'money-core/1.0.0/brick.yaml'));
      assert.ok(exists(registry, 'money-core/1.0.0/contracts/money-core__money__spec.md'));
      const index = readJson<{ versions: Record<string, { tarball_sha256: string }> }>(registry, 'money-core/index.json');
      // The index stores the bare hex digest; the result reports both shapes so neither caller has
      // to guess how to strip or add the `sha256:` prefix.
      assert.equal(index.versions['1.0.0']!.tarball_sha256, String(approved['tarballSha256']));
      assert.equal(approved['integrity'], approved['artifactSha256']);
      // `published` is terminal, so the producer really left `ready`.
      assert.equal(producerHost.handle.service.readBlueprint().bricks.find((b) => b.id === 'money-core')!.status, 'published');

      // ---- 4. the producer still integrates its published snapshot ---------------------------
      const producerIntegration = asRecord(await producerHost.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' }));
      assert.equal(producerIntegration['ok'], true, JSON.stringify(producerIntegration['failures'] ?? {}).slice(0, 400));
      assert.equal(exists(producerHost.root, 'integration/vendor/money-core/index.mjs'), true);

      // ---- 5. a second, independent Structure imports it ------------------------------------
      consumerHost = await bootConsumer(registry);
      // `published` is the honest status for a node that mounts an already-released artifact, and
      // it is also what `brick_integrate` accepts (§ gates: ready | integrated | published).
      const imported = asRecord(
        await consumerHost.call(MASTER, 'brick_import_brick', {
          brick_id: 'money-core',
          layer: 'foundation',
          initial_status: 'published',
        }),
      );
      assert.equal(imported['readOnly'], true, JSON.stringify(imported).slice(0, 400));
      assert.equal(imported['ref'], 'money-core@1.0.0');

      const consumerBlueprintNow = consumerHost.handle.service.readBlueprint();
      const node = consumerBlueprintNow.bricks.find((b) => b.id === 'money-core')!;
      assert.equal(node.kind, 'external-published');
      assert.equal(node.layer, 'foundation');
      assert.equal(node.status, 'published');
      assert.equal(node.source!.registry, 'local-registry');
      assert.equal(node.source!.ref, 'money-core@1.0.0');
      // The frozen contract travelled byte-for-byte: its hash equals the producer's.
      const consumerContract = consumerBlueprintNow.contracts.find((c) => c.id === 'money-core/money')!;
      const producerContract = producerHost.handle.service.readBlueprint().contracts.find((c) => c.id === 'money-core/money')!;
      assert.equal(consumerContract.status, 'frozen');
      assert.equal(consumerContract.spec_hash, producerContract.spec_hash);
      assert.equal(
        readText(consumerHost.root, consumerContract.spec_path).replace(/\r\n/g, '\n'),
        readText(producerHost.root, producerContract.spec_path).replace(/\r\n/g, '\n'),
      );
      // The payload is materialized exactly where `brick_integrate` will look for it.
      assert.deepEqual(walk(join(consumerHost.root, 'integration/vendor/money-core')), ['index.mjs', 'package.json']);

      // ---- 6. the node is READ-ONLY through both callers ------------------------------------
      const rewrite = outcomeOf(
        await consumerHost.call(MASTER, 'brick_upsert_brick', {
          brick: { ...node, source: { ...node.source!, ref: 'money-core@9.9.9' } },
          base_revision: consumerHost.handle.service.readBlueprint().revision,
        }),
      );
      assert.equal(rewrite.kind, 'refused');
      assert.equal(rewrite.result['code'], 'WRITE_GUARD_DENIED');
      const rewriteHttp = (await consumerHost.http('POST', '/blueprint/bricks', {
        brick: { ...node, source: { ...node.source!, integrity: `sha256:${'0'.repeat(64)}` } },
        base_revision: consumerHost.handle.service.readBlueprint().revision,
      })).json() as Record<string, unknown>;
      assert.equal(rewriteHttp['code'], 'WRITE_GUARD_DENIED');
      // Positive control: the node is still usable — a presentation tweak is allowed.
      const renamed = outcomeOf(
        await consumerHost.call(MASTER, 'brick_upsert_brick', {
          brick: { ...node, title: 'Money Core (imported)' },
          base_revision: consumerHost.handle.service.readBlueprint().revision,
        }),
      );
      assert.equal(renamed.kind, 'applied', JSON.stringify(renamed.result).slice(0, 400));

      // ---- 7. the consumer integrates the imported brick + its own engine -------------------
      const integrated = asRecord(await consumerHost.call(MASTER, 'brick_integrate', { sibling_mode: 'mock' }));
      assert.equal(integrated['ok'], true, JSON.stringify(integrated['failures'] ?? {}).slice(0, 500));
      assert.equal(integrated['integrationVerifyExitCode'], 0, 'the consumer integration check must pass');
      const bricks = integrated['bricks'] as { brickId: string; mode: string }[];
      assert.deepEqual(bricks.map((b) => `${b.brickId}:${b.mode}`).sort(), [
        'ledger-engine:dist-extract',
        'money-core:git-archive',
      ]);
      // The consumer's lock records the IMPORTED artifact hash, not a local commit.
      const lock = readJson<{ bricks: Record<string, { artifact_sha256: string; commit: string | null }> }>(
        consumerHost.root,
        '.dsh-bricks/bricks.lock.json',
      );
      assert.match(lock.bricks['money-core']!.artifact_sha256, /^sha256:[0-9a-f]{64}$/);
      assert.equal(lock.bricks['ledger-engine']!.commit, git(join(consumerHost.root, 'L1-l1-core/L1-1-l1-core-reports-engine'), ['rev-parse', 'HEAD']).trim());

      // ---- 8. the log tells the whole story -------------------------------------------------
      const producerEvents = readEvents({ file: join(producerHost.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      assert.equal(producerEvents.filter((e) => e.type === 'brick.published').length, 1);
      const consumerEvents = readEvents({ file: join(consumerHost.root, '.dsh-bricks/.dsh-brick/events.jsonl') });
      const importedEvents = consumerEvents.filter((e) => e.type === 'brick.imported');
      assert.equal(importedEvents.length, 1);
      assert.equal(importedEvents[0]!.payload['ref'], 'money-core@1.0.0');
      assert.equal(importedEvents[0]!.payload['registry'], 'local-registry');
    } finally {
      consumerHost?.dispose();
      producerHost.dispose();
    }
  });

  it('refuses a tampered registry artifact at import time, leaving the consumer untouched', async () => {
    const producer = await bootProducer();
    try {
      const requestId = asRecord(
        asRecord(await producer.host.call(MASTER, 'brick_publish', { brick_id: 'money-core' }))['request'],
      )['id'];
      (await producer.host.http('POST', '/bricks/money-core/publish/approve', { request_id: requestId })).json();

      // Corrupt the published tarball in place — the "hostile registry" case.
      const packageFile = join(producer.registry, 'money-core/1.0.0/money-core-1.0.0.brick.tgz');
      const bytes = readFileSync(packageFile);
      const forged = Buffer.from(bytes);
      const middle = Math.floor(forged.length / 2);
      forged[middle] = (forged[middle] ?? 0) ^ 0xff;
      writeFileSync(packageFile, forged);

      const consumer = await bootConsumer(producer.registry);
      try {
        const revisionBefore = consumer.handle.service.readBlueprint().revision;
        const result = asRecord(await consumer.call(MASTER, 'brick_import_brick', { brick_id: 'money-core', layer: 'foundation' }));
        assert.equal(result['ok'], false);
        assert.equal(result['code'], 'CONTRACT_HASH_MISMATCH', JSON.stringify(result).slice(0, 400));

        // Zero side effects on the consumer.
        assert.equal(consumer.handle.service.readBlueprint().revision, revisionBefore);
        assert.equal(consumer.handle.service.readBlueprint().bricks.some((b) => b.id === 'money-core'), false);
        assert.equal(exists(consumer.root, 'contracts/money-core__money.md'), false);
        assert.equal(exists(consumer.root, 'integration/vendor/money-core'), false);
        assert.equal(readEvents({ file: join(consumer.root, '.dsh-bricks/.dsh-brick/events.jsonl') }).filter((e) => e.type === 'brick.imported').length, 0);

        // Positive control: restoring the bytes makes the identical import succeed.
        writeFileSync(packageFile, bytes);
        const ok = asRecord(await consumer.call(MASTER, 'brick_import_brick', { brick_id: 'money-core', layer: 'foundation' }));
        assert.equal(ok['ok'], true, JSON.stringify(ok).slice(0, 400));
      } finally {
        consumer.dispose();
      }
    } finally {
      producer.host.dispose();
    }
  });

  it('an agent cannot publish without a human, and a refused publish leaves the registry empty', async () => {
    const producer = await bootProducer();
    try {
      const requested = asRecord(asRecord(await producer.host.call(MASTER, 'brick_publish', { brick_id: 'money-core' }))['request']);
      // No agent-reachable path performs the push: the service and the engine both refuse a
      // non-user actor, and the HTTP route is the only caller that ever passes `user`.
      for (const actor of [{ kind: 'master' as const }, { kind: 'supervisor' as const }, { kind: 'system' as const }]) {
        assert.throws(() => producer.host.handle.service.approvePublishRequest(String(requested['id']), actor), /human user actor/);
      }
      assert.equal(exists(producer.registry, 'money-core'), false);

      // A rejected request also leaves the registry untouched.
      const rejected = (await producer.host.http('POST', '/bricks/money-core/publish/reject', {
        request_id: requested['id'],
        comment: 'not yet',
      })).json() as Record<string, unknown>;
      assert.equal(asRecord(rejected['request'])['status'], 'rejected');
      assert.equal(exists(producer.registry, 'money-core'), false);
      assert.equal(producer.host.handle.service.readBlueprint().bricks.find((b) => b.id === 'money-core')!.status, 'ready');
    } finally {
      producer.host.dispose();
    }
  });
});
