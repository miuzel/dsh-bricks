/**
 * Phase-4 cross-project reuse: `.brick.tgz` packaging, `SHA256SUMS`, the `local-registry` adapter
 * and `brick_import_brick` (DESIGN.md §8.2).
 *
 * Everything runs against two **real** Structures on disk with **real** Git sub-repositories and a
 * **temp-only** registry root; `assertIsolatedRegistry` refuses any path under `~/.dsh-bricks`, so
 * the developer's machine-wide registry cannot be touched by a green or a red run.
 *
 * The negative controls are paired with positive ones that must stay green, because a refusal is
 * only meaningful next to the thing it refuses:
 *
 * | tampered tarball | refused | the untouched tarball | imports |
 * | sums-do-not-cover-member | refused | regenerate sums properly | imports |
 * | wrong `source.integrity` | refused | the right integrity | imports |
 * | author (non-user) publish | refused | `assertUserActor` on the engine gate | pushes |
 * | `source`/`version` rewrite | refused | `title`/`delivery` edit | allowed |
 * | real `~/.dsh-bricks` | refused by the fixture | a temp registry | used |
 *
 * @module core/tests/pack
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  BRICK_PACKAGE_EXTENSION,
  PACKAGE_ENTRIES,
  approvePublish,
  assertImportReadOnly,
  findReadOnlyViolations,
  importBrick,
  listRegistry,
  packBrick,
  parseSums,
  publishBrick,
  readRegistryIndex,
  renderSums,
  resolveRegistryRoot,
  verifyBrickPackage,
} from '../pack.ts';
import { readTarGz, encodeTarGz, crc32, normalizeMemberPath } from '../archive.ts';
import { BricksError } from '../errors.ts';
import { readEvents } from '../events.ts';
import { initStructure, parseConfig, readBlueprintYaml, writeBlueprint } from '../storage.ts';
import type { Blueprint } from '../model.ts';
import {
  assertIsolatedRegistry,
  buildConsumer,
  buildProducer,
  cleanupTempRoots,
  exists,
  git,
  gitAvailable,
  makeTempRoot,
  initRepo,
  isolatedConfig,
  masterFiles,
  producerBlueprint,
  producerBrickFiles,
  readJson,
  readText,
  specHashOf,
  writeTree,
} from './pack-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable();
const skip = SKIP_NO_GIT ? 'git is not available' : false;

/** Rewrite a brick's `version` in the producer's blueprint (the only hop the release needs). */
function bumpVersion(producerRoot: string, version: string): void {
  const current = readBlueprintYaml(producerRoot);
  writeBlueprint({
    rootDir: producerRoot,
    baseRevision: current.revision,
    next: {
      ...current,
      // Only the version moves: the status stays `published` (its legal next hop is `drifted`).
      bricks: current.bricks.map((b) => (b.id === 'money-core' ? { ...b, version } : b)),
    },
    actor: { kind: 'master' },
    type: 'blueprint.brick_upserted',
  });
}

function makeWorkspace(): { project: string; registry: string } {
  const tempRoot = makeTempRoot();
  const registry = join(tempRoot, 'registry');
  mkdirSync(registry, { recursive: true });
  assertIsolatedRegistry(registry);
  return { project: tempRoot, registry };
}

function eventsOf(rootDir: string) {
  return readEvents({ file: join(rootDir, '.dsh-bricks/.dsh-brick/events.jsonl') });
}

function expectCode(fn: () => unknown, code: string, why: string): BricksError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BricksError, `${why}: expected a BricksError, got ${String(error)}`);
    assert.equal((error as BricksError).code, code, `${why}: ${(error as BricksError).message}`);
    return error as BricksError;
  }
  assert.fail(`${why}: expected ${code}, but the call succeeded`);
}

// ---------------------------------------------------------------------------
// The archive codec
// ---------------------------------------------------------------------------

describe('core/archive: deterministic tar.gz codec', () => {
  it('round-trips members byte-for-byte and preserves the executable bit', () => {
    const members = [
      { path: 'payload/index.mjs', data: Buffer.from('export const a = 1;\n') },
      { path: 'payload/bin/tool', data: Buffer.from('#!/bin/sh\necho hi\n'), executable: true },
      { path: 'brick.yaml', data: Buffer.from('{"schema_version":1}\n') },
    ];
    const decoded = readTarGz(encodeTarGz(members));
    assert.deepEqual(
      decoded.files.map((f) => f.path),
      ['brick.yaml', 'payload/bin/tool', 'payload/index.mjs'],
    );
    assert.equal(decoded.files.find((f) => f.path === 'payload/index.mjs')!.data.toString(), 'export const a = 1;\n');
    assert.equal(decoded.files.find((f) => f.path === 'payload/bin/tool')!.executable, true);
    assert.equal(decoded.files.find((f) => f.path === 'brick.yaml')!.executable, undefined);
    assert.deepEqual(decoded.directories, ['payload', 'payload/bin']);
  });

  it('is byte-identical across encodes, and member order stays the caller\'s contract', () => {
    const sorted = [
      { path: 'a.txt', data: Buffer.from('a') },
      { path: 'b.txt', data: Buffer.from('b') },
    ];
    assert.ok(encodeTarGz(sorted).equals(encodeTarGz(sorted)), 'identical input must encode identically');
    // `encodeTarGz` does not sort: `packBrick` sorts before calling. Silently reordering here would
    // hide a determinism bug in the caller, so order is explicitly the caller's responsibility.
    assert.equal(encodeTarGz(sorted).equals(encodeTarGz([...sorted].reverse())), false);
    assert.deepEqual(readTarGz(encodeTarGz([...sorted].reverse())).files.map((f) => f.path), ['a.txt', 'b.txt']);
  });

  it('gzip header carries no timestamp, name or OS-dependent byte', () => {
    const out = encodeTarGz([{ path: 'x.txt', data: Buffer.from('x') }]);
    assert.equal(out[0], 0x1f, 'gzip magic 1');
    assert.equal(out[1], 0x8b, 'gzip magic 2');
    assert.equal(out.readUInt32LE(4), 0, 'gzip MTIME must be zero (no wall clock in the artifact)');
    assert.equal(out[9], 0xff, 'gzip OS byte must be pinned to "unknown"');
    // Trailer carries the uncompressed length: one 512B header + 1B + 511B pad + 1024B terminator.
    assert.equal(out.readUInt32LE(out.length - 4), 2048);
    const tar = gunzipSync(out);
    assert.equal(tar.length, 2048);
    assert.equal(crc32(tar), out.readUInt32LE(out.length - 8));
  });

  it('computes the standard CRC-32 check value', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });

  it('refuses traversal, absolute and backslash paths at the codec boundary', () => {
    assert.equal(normalizeMemberPath('../etc/passwd'), null);
    assert.equal(normalizeMemberPath('/etc/passwd'), null);
    assert.equal(normalizeMemberPath('C:/Windows'), null);
    assert.equal(normalizeMemberPath('a\\..\\b'), null);
    assert.equal(normalizeMemberPath('a//b'), null);
    assert.equal(normalizeMemberPath('./a'), null);
    assert.equal(normalizeMemberPath('a/b'), 'a/b');
    expectCode(
      () => encodeTarGz([{ path: '../escape.txt', data: Buffer.from('x') }]),
      'INVALID_INPUT',
      'encoding an escaping member',
    );
  });

  it('refuses a hand-edited traversal tarball (member path outside the package root)', () => {
    // Build a legal archive, then patch one name in the header and fix its checksum: this is exactly
    // what a malicious registry would ship, so the reader must catch the path even when the tar is
    // structurally valid.
    const members = [{ path: 'aaa.txt', data: Buffer.from('x') }];
    const tar = gunzipSync(encodeTarGz(members));
    const forgedName = '../evil.txt';
    tar.fill(0, 0, 100);
    tar.write(forgedName, 0, 'utf8');
    // Recompute the header checksum so the forged header validates structurally.
    tar.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += tar[i] ?? 0;
    tar.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 8, 'ascii');
    expectCode(() => readTarGz(gzipSync(tar)), 'INVALID_INPUT', 'traversal member');
  });

  it('refuses a corrupted gzip stream', () => {
    const good = encodeTarGz([{ path: 'a.txt', data: Buffer.from('a') }]);
    const broken = Buffer.from(good);
    broken[broken.length - 6] = (broken[broken.length - 6] ?? 0) ^ 0xff; // flip a byte in the deflate stream
    expectCode(() => readTarGz(broken), 'INVALID_INPUT', 'corrupt gzip');
  });
});

// ---------------------------------------------------------------------------
// SHA256SUMS
// ---------------------------------------------------------------------------

describe('core/pack: SHA256SUMS', () => {
  it('renders and parses GNU-format sums losslessly', () => {
    const entries = [
      { sha256: 'a'.repeat(64), path: 'brick.yaml' },
      { sha256: 'b'.repeat(64), path: 'payload/index.mjs' },
    ];
    const text = renderSums(entries);
    assert.equal(text, `${'a'.repeat(64)}  brick.yaml\n${'b'.repeat(64)}  payload/index.mjs\n`);
    assert.deepEqual(parseSums(text), entries);
  });

  it('refuses malformed, unsafe and duplicated lines instead of skipping them', () => {
    expectCode(() => parseSums('deadbeef  a.txt\n'), 'INVALID_INPUT', 'short digest');
    expectCode(() => parseSums(`${'a'.repeat(64)}  ../x\n`), 'INVALID_INPUT', 'unsafe path');
    expectCode(() => parseSums(`${'a'.repeat(64)}  a.txt\n${'b'.repeat(64)}  a.txt\n`), 'INVALID_INPUT', 'duplicate');
  });
});

// ---------------------------------------------------------------------------
// packBrick
// ---------------------------------------------------------------------------

describe('core/pack: packBrick', { skip }, () => {
  it('packages a brick with exactly the §8.2 members and covers every one in SHA256SUMS', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const result = packBrick({ rootDir: producer.root, brickId: 'money-core' });

    // The five mandated entries, no more and no less.
    assert.equal(PACKAGE_ENTRIES.manifest, 'brick.yaml');
    // Members are the archive's write *order*: sorted POSIX order, with `SHA256SUMS` last because it
    // covers every other member and therefore cannot be hashed into itself.
    assert.deepEqual(
      [...result.members],
      ['BRICK_GUIDE.md', 'brick.yaml', 'contracts/money-core__money__spec.md', 'payload/README.md', 'payload/index.mjs', 'payload/package.json', 'SHA256SUMS'],
    );
    assert.ok(result.artifactPath.endsWith(`money-core-1.0.0${BRICK_PACKAGE_EXTENSION}`));

    // `SHA256SUMS` covers every member but itself, and each digest is the normalized one.
    const covered = result.sums.map((entry) => entry.path).sort();
    assert.deepEqual(covered, result.members.filter((m) => m !== 'SHA256SUMS'));
    const tar = readTarGz(readFileSync(result.artifactPath));
    for (const entry of result.sums) {
      const data = tar.files.find((f) => f.path === entry.path)!.data;
      assert.equal(`${createHash('sha256').update(data).digest('hex')}`, entry.sha256);
    }
    assert.match(result.artifactSha256, /^sha256:[0-9a-f]{64}$/);
  });

  it('packs byte-identically twice (a published integrity must not churn)', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const first = packBrick({ rootDir: producer.root, brickId: 'money-core' });
    const firstBytes = readFileSync(first.artifactPath);
    const second = packBrick({ rootDir: producer.root, brickId: 'money-core' });
    const secondBytes = readFileSync(second.artifactPath);
    assert.equal(first.artifactSha256, second.artifactSha256);
    assert.ok(firstBytes.equals(secondBytes), 'two packs of unchanged sources must be byte-identical');
  });

  it('packages a dist-extract brick by building and mounting only extract_from matches', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const result = packBrick({ rootDir: producer.root, brickId: 'ledger-engine' });
    const payload = result.members.filter((m) => m.startsWith('payload/'));
    // `dist/**` is stripped to its base, so the payload is the build output, not `dist/dist`.
    assert.deepEqual(payload, ['payload/index.mjs']);
    const tar = readTarGz(readFileSync(result.artifactPath));
    assert.match(tar.files.find((f) => f.path === 'payload/index.mjs')!.data.toString(), /export function post/);
  });

  it('records the clean commit for a git-archive payload', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const head = git(join(producer.root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim();
    const result = packBrick({ rootDir: producer.root, brickId: 'money-core' });
    assert.equal(result.manifest.payload.source, 'git-archive');
    assert.equal(result.manifest.payload.commit, head);
  });

  it('refuses to pack an unfrozen contract (CONTRACT_NOT_FROZEN)', () => {
    const { project, registry } = makeWorkspace();
    // A structure whose contracts were initialized `draft` and never frozen: publishing it would
    // ship an interface consumers cannot verify against anything.
    const root = join(project, 'draft-ledger');
    const blueprint = producerBlueprint();
    writeTree(root, masterFiles(blueprint));
    initStructure({
      rootDir: root,
      blueprint,
      config: parseConfig(isolatedConfig(registry)),
      actor: { kind: 'master' },
      ensureMocksDir: false,
    });
    for (const [id, files] of Object.entries(producerBrickFiles())) initRepo(join(root, 'bricks', id), files);

    const error = expectCode(
      () => packBrick({ rootDir: root, brickId: 'money-core' }),
      'CONTRACT_NOT_FROZEN',
      'unfrozen contract',
    );
    assert.match(error.message, /freeze it before packaging/);
    assert.equal(exists(root, '.dsh-bricks/.dsh-brick/packages/money-core-1.0.0.brick.tgz'), false);
  });

  it('refuses a brick whose status forbids publishing, and an already published external node', () => {
    const { registry } = makeWorkspace();
    const tempRoot = makeTempRoot();
    const producer = buildProducer(tempRoot, registry);

    // `active` is a legal status but not a publishable one.
    const activeRoot = join(tempRoot, 'active-ledger');
    writeTree(activeRoot, masterFiles(producerBlueprint()));
    initStructure({
      rootDir: activeRoot,
      blueprint: producerBlueprint(),
      config: parseConfig(isolatedConfig(registry)),
      actor: { kind: 'master' },
      ensureMocksDir: false,
    });
    for (const [id, files] of Object.entries(producerBrickFiles())) initRepo(join(activeRoot, 'bricks', id), files);
    const active = expectCode(
      () => packBrick({ rootDir: activeRoot, brickId: 'money-core' }),
      'CONTRACT_NOT_FROZEN',
      'unfrozen contract is caught first',
    );
    assert.match(active.message, /freeze/);

    // Published local bricks stay packable (that is how a republish works)...
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    assert.equal(readBlueprintYaml(producer.root).bricks.find((b) => b.id === 'money-core')!.status, 'published');
    assert.equal(packBrick({ rootDir: producer.root, brickId: 'money-core' }).ok, true);

    // ...but an *imported* node is never ours to publish, whatever its status.
    const consumer = buildConsumer(tempRoot, registry);
    importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    const importedError = expectCode(
      () => packBrick({ rootDir: consumer.root, brickId: 'money-core' }),
      'INVALID_TRANSITION',
      'publishing an imported node',
    );
    assert.match(importedError.message, /external-published/);
    expectCode(() => packBrick({ rootDir: producer.root, brickId: 'nope' }), 'INVALID_INPUT', 'unknown brick');
  });

  it('writes nothing to the blueprint: packing is not a lifecycle step', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const before = readBlueprintYaml(producer.root);
    const eventsBefore = eventsOf(producer.root).length;
    packBrick({ rootDir: producer.root, brickId: 'money-core' });
    assert.equal(readBlueprintYaml(producer.root).revision, before.revision);
    assert.equal(eventsOf(producer.root).length, eventsBefore);
  });
});

// ---------------------------------------------------------------------------
// Publish adapter
// ---------------------------------------------------------------------------

describe('core/pack: local-registry publish', { skip }, () => {
  it('lays out <registry>/<id>/<version>/ with the tgz, unpacked brick.yaml, contracts and index.json', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const published = publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });

    const versionDir = join(registry, 'money-core', '1.0.0');
    assert.equal(published.versionDir, versionDir);
    assert.ok(existsSync(join(versionDir, `money-core-1.0.0${BRICK_PACKAGE_EXTENSION}`)));
    assert.ok(existsSync(join(versionDir, 'brick.yaml')));
    assert.ok(existsSync(join(versionDir, 'contracts/money-core__money__spec.md')));

    const index = readJson<{ schema_version: number; registry: string; brick_id: string; versions: Record<string, { tarball_sha256: string; contracts: { id: string }[] }> }>(
      registry,
      'money-core/index.json',
    );
    assert.equal(index.schema_version, 1);
    assert.equal(index.registry, 'local-registry');
    assert.equal(index.brick_id, 'money-core');
    assert.deepEqual(Object.keys(index.versions), ['1.0.0']);
    assert.equal(index.versions['1.0.0']!.tarball_sha256, published.artifactSha256.slice('sha256:'.length));
    assert.deepEqual(index.versions['1.0.0']!.contracts.map((c) => c.id), ['money-core/money']);

    // The registry copy is byte-identical to the local artifact: that is what `integrity` pins.
    const registryTgz = readFileSync(join(versionDir, `money-core-1.0.0${BRICK_PACKAGE_EXTENSION}`));
    assert.equal(createHash('sha256').update(registryTgz).digest('hex'), published.artifactSha256.slice('sha256:'.length));
  });

  it('promotes the brick to the terminal published status and records brick.published', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const published = publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    assert.equal(published.revision, producer.revision + 1);
    const brick = readBlueprintYaml(producer.root).bricks.find((b) => b.id === 'money-core')!;
    assert.equal(brick.status, 'published');
    const event = eventsOf(producer.root).filter((e) => e.type === 'brick.published');
    assert.equal(event.length, 1);
    assert.equal(event[0]!.payload['integrity'], published.artifactSha256);
    assert.equal(event[0]!.payload['ref'], 'money-core@1.0.0');
  });

  it('refuses a non-user actor at the engine gate (User-Only), leaving no trace', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    expectCode(
      () => approvePublish({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'master' }, localDir: registry }),
      'UNAUTHORIZED_ACTOR',
      'an agent publishing',
    );
    expectCode(
      () => approvePublish({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'supervisor', session_id: 's1' }, localDir: registry }),
      'UNAUTHORIZED_ACTOR',
      'a supervisor publishing',
    );
    // A refused publish must not have touched the registry at all.
    assert.equal(exists(registry, 'money-core/1.0.0'), false);
    assert.equal(exists(registry, 'money-core/index.json'), false);
    assert.equal(readBlueprintYaml(producer.root).bricks.find((b) => b.id === 'money-core')!.status, 'ready');
    assert.equal(eventsOf(producer.root).filter((e) => e.type === 'brick.published').length, 0);
    // Positive control: the user actor gets through.
    assert.ok(approvePublish({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry }).ok);
  });

  it('refuses the reserved git-release / npm adapters with a stable error', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    for (const adapter of ['git-release', 'npm'] as const) {
      const error = expectCode(
        () => publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry, registry: adapter }),
        'INVALID_INPUT',
        `publishing through ${adapter}`,
      );
      assert.match(error.message, /extension point/);
    }
  });

  it('re-publishing the same version replaces it atomically and keeps the index consistent', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    // Re-publish must work even though the brick is now `published` (an external brick, not a
    // local one) — the adapter's job is the registry side.
    const before = readBlueprintYaml(producer.root).revision;
    const beforeStatus = readBlueprintYaml(producer.root).bricks.find((b) => b.id === 'money-core')!.status;
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    // A republish is still a recorded action: the blueprint revision advances and a second
    // `brick.published` lands, but the status is already terminal (`published -> published` is not a
    // transition, so no `brick.transition` event is invented).
    const after = readBlueprintYaml(producer.root);
    assert.equal(beforeStatus, 'published');
    assert.equal(after.bricks.find((b) => b.id === 'money-core')!.status, 'published');
    assert.equal(after.revision, before + 1);
    assert.equal(eventsOf(producer.root).filter((e) => e.type === 'brick.published').length, 2);
    assert.equal(eventsOf(producer.root).filter((e) => e.type === 'brick.transition' && e.payload['brick_id'] === 'money-core').length, 1);
    const index = readRegistryIndex(registry, 'money-core');
    assert.deepEqual(Object.keys(index!.versions), ['1.0.0']);
    const dirs = readdirSync(join(registry, 'money-core'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    assert.ok(!dirs.some((d) => d.startsWith('.staging-')), 'no staging directory may survive a successful publish');
  });

  it('lists every published brick@version', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    publishBrick({ rootDir: producer.root, brickId: 'ledger-cli', actor: { kind: 'user' }, localDir: registry });
    const listing = listRegistry(registry);
    assert.deepEqual(
      listing.bricks.map((b) => `${b.brickId}@${b.versions.join(',')}`),
      ['ledger-cli@0.1.0', 'money-core@1.0.0'],
    );
  });

  it('resolves registry.local_dir from config, `~`-expanded, and never silently to the real home', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    assert.equal(resolveRegistryRoot(producer.root), resolve(registry));
    // No override = the project config; the config was written by the fixture, not by default.
    assert.equal(readText(producer.root, '.dsh-bricks/.dsh-brick/config.yaml').includes(registry), true);
  });
});

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

describe('core/pack: brick_import_brick', { skip }, () => {
  function publishedWorkspace() {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const consumer = buildConsumer(project, registry);
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    return { project, registry, producer, consumer };
  }

  it('imports a published brick as a read-only external-published node with frozen contracts', () => {
    const { registry, producer, consumer } = publishedWorkspace();
    const imported = importBrick({
      rootDir: consumer.root,
      brickId: 'money-core',
      layer: 'foundation',
      actor: { kind: 'master' },
      localDir: registry,
    });

    const blueprint = readBlueprintYaml(consumer.root);
    const brick = blueprint.bricks.find((b) => b.id === 'money-core')!;
    assert.equal(brick.kind, 'external-published');
    assert.equal(brick.layer, 'foundation');
    assert.equal(brick.status, 'active');
    assert.equal(brick.version, '1.0.0');
    assert.equal(brick.source!.registry, 'local-registry');
    assert.equal(brick.source!.ref, 'money-core@1.0.0');
    assert.match(brick.source!.integrity!, /^sha256:[0-9a-f]{64}$/);

    // The frozen contract landed byte-identically, so its hash still equals the producer's.
    assert.equal(specHashOf(consumer.root, 'money-core/money'), specHashOf(producer.root, 'money-core/money'));
    const contract = blueprint.contracts.find((c) => c.id === 'money-core/money')!;
    assert.equal(contract.status, 'frozen');
    assert.equal(contract.provider, 'money-core');

    // The payload is materialized where brick_integrate expects it.
    assert.ok(exists(consumer.root, 'integration/vendor/money-core/index.mjs'));
    assert.ok(exists(consumer.root, 'integration/vendor/money-core/package.json'));
    assert.equal(exists(consumer.root, 'integration/vendor/money-core/.git'), false);
    assert.equal(imported.readOnly, true);
    assert.equal(blueprint.revision, consumer.revision + 1);
  });

  /**
   * g-007: `highestVersion` must order by SemVer, not by a homegrown numeric-segment walk.
   *
   * The registry index can legitimately hold `1.0.0-rc.1` next to `1.0.0`. SemVer 2.0.0 §11 says a
   * release outranks its own prereleases, so "latest" must be `1.0.0`. The old comparator split on
   * `[.-+]` and compared segment by segment, which ranked `1.0.0-rc.1` (4 segments) *above*
   * `1.0.0` (3 segments) — an unreleased candidate silently becoming the default import.
   */
  it('picks the release over its prerelease when no version is given (SemVer precedence)', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);

    // Publish the prerelease first, then the release: index insertion order must not decide it.
    bumpVersion(producer.root, '1.0.0-rc.1');
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    bumpVersion(producer.root, '1.0.0');
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });

    const index = readRegistryIndex(registry, 'money-core')!;
    assert.deepEqual(Object.keys(index.versions).sort(), ['1.0.0', '1.0.0-rc.1']);

    // No `version` -> the release wins.
    const consumer = buildConsumer(project, registry);
    const imported = importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    assert.equal(imported.version, '1.0.0', 'a release must outrank its own prerelease');
    assert.equal(imported.ref, 'money-core@1.0.0');

    // ...and an explicit prerelease is still importable by name (nothing was "hidden").
    const consumer2 = buildConsumer(join(project, 'second'), registry);
    const prerelease = importBrick({
      rootDir: consumer2.root,
      brickId: 'money-core',
      version: '1.0.0-rc.1',
      layer: 'foundation',
      actor: { kind: 'master' },
      localDir: registry,
    });
    assert.equal(prerelease.version, '1.0.0-rc.1');
  });

  it('records a single brick.imported event with the integrity it verified', () => {
    const { registry, consumer } = publishedWorkspace();
    const imported = importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    const events = eventsOf(consumer.root).filter((e) => e.type === 'brick.imported');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.payload['integrity'], imported.integrity);
    assert.equal(events[0]!.payload['mount_to'], 'integration/vendor/money-core');
  });

  /**
   * g-007: the payload used to be materialized with `rmSync(mount)` followed by a stream of
   * `writeFileSync`, so a crash (or a full disk) between the two left a mount the freshly committed
   * blueprint already references, and any concurrent reader could see a partial payload. It is now
   * staged in a sibling temp directory and swapped in by rename.
   *
   * The observable guarantees that pins:
   * - a stale payload file from a *previous* mount is gone (the swap replaced the tree, it did not
   *   merge into it) — the old code's `rmSync` also did this, so it is a regression guard for the
   *   rename path;
   * - no `.import-*` / `.previous-*` staging sibling survives the call (success or failure);
   * - the parent directory has nothing but the mount itself in it.
   */
  it('replaces the payload tree atomically and leaves no staging residue', () => {
    const { registry, consumer } = publishedWorkspace();
    const mountParent = join(consumer.root, 'integration/vendor');
    const mount = join(mountParent, 'money-core');
    // A stale file an earlier mount could have left behind: the swap must not preserve it.
    writeTree(consumer.root, { 'integration/vendor/money-core/stale-from-an-older-import.txt': 'old\n' });
    assert.ok(existsSync(join(mount, 'stale-from-an-older-import.txt')));

    importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });

    // The new tree is in place...
    assert.ok(existsSync(join(mount, 'index.mjs')));
    // ...the stale file is gone (a replacement, not a merge)...
    assert.equal(existsSync(join(mount, 'stale-from-an-older-import.txt')), false, 'the mount must be replaced wholesale');
    // ...and `integration/vendor` holds the mount and nothing else (no temp/previous siblings).
    assert.deepEqual(readdirSync(mountParent).sort(), ['money-core'], 'no staging directory may survive the swap');
  });

  /**
   * The *point* of staging-then-rename: a failure while materializing must not destroy the mount
   * that is already there. The old `rmSync(mount)` + `writeFileSync` loop deleted the previous tree
   * before writing a byte, so any failure left the consumer with a blueprint pointing at a mount
   * that no longer exists (or exists half-populated). Here the parent directory is made read-only,
   * which makes the swap itself fail — the previous mount must survive intact and the import must
   * fail loudly rather than silently leaving a broken mount.
   */
  it('leaves the previous mount intact when the swap cannot be completed', () => {
    const { registry, consumer } = publishedWorkspace();
    const mountParent = join(consumer.root, 'integration/vendor');
    const mount = join(mountParent, 'money-core');
    mkdirSync(mount, { recursive: true });
    writeFileSync(join(mount, 'previous-payload.txt'), 'the consumer is still using this\n');

    chmodSync(mountParent, 0o555); // no creating/renaming inside the parent directory
    let failure: unknown = null;
    try {
      importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    } catch (error) {
      failure = error;
    } finally {
      chmodSync(mountParent, 0o755);
    }

    assert.ok(failure !== null, 'an unwritable parent must make the import fail, not silently half-succeed');
    // The old payload is still there, byte-identical: nothing was deleted before the swap.
    assert.equal(readFileSync(join(mount, 'previous-payload.txt'), 'utf8'), 'the consumer is still using this\n');
    // And no staging litter was left behind.
    assert.deepEqual(readdirSync(mountParent).sort(), ['money-core'], 'a failed swap must clean up its staging directory');
  });

  it('refuses a tarball whose bytes were tampered with after packaging (CONTRACT_HASH_MISMATCH)', () => {
    const { registry, consumer } = publishedWorkspace();
    const versionDir = join(registry, 'money-core', '1.0.0');
    const packageFile = join(versionDir, 'money-core-1.0.0.brick.tgz');
    const original = readFileSync(packageFile);
    // Flip a byte inside the payload region of the compressed stream.
    const forged = Buffer.from(original);
    const middle = Math.floor(forged.length / 2);
    forged[middle] = (forged[middle] ?? 0) ^ 0xff;
    writeFileSync(packageFile, forged);

    const error = expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }),
      'CONTRACT_HASH_MISMATCH',
      'a tampered tarball',
    );
    assert.ok(error.message.length > 0);
    // Zero side effects: no node, no contract, no payload, no event.
    assert.equal(readBlueprintYaml(consumer.root).revision, consumer.revision);
    assert.equal(readBlueprintYaml(consumer.root).bricks.some((b) => b.id === 'money-core'), false);
    assert.equal(exists(consumer.root, 'contracts/money-core__money.md'), false);
    assert.equal(exists(consumer.root, 'integration/vendor/money-core'), false);
    assert.equal(eventsOf(consumer.root).filter((e) => e.type === 'brick.imported').length, 0);

    // Positive control: restoring the original bytes makes the identical import succeed.
    writeFileSync(packageFile, original);
    assert.ok(importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }).ok);
  });

  it('refuses a payload member edited while SHA256SUMS still lists its OLD digest', () => {
    // The gap the other tamper controls leave open: a package whose member list and SHA256SUMS agree
    // structurally, but whose bytes no longer match the digest the sums file records. Without this
    // case, deleting the per-entry digest comparison from `verifyBrickPackage` would keep the suite
    // green (verified by mutation), i.e. the "tamper is refused" claim would rest on the coverage
    // check alone.
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const packed = packBrick({ rootDir: producer.root, brickId: 'money-core' });
    const decoded = readTarGz(readFileSync(packed.artifactPath));
    const sumsMember = decoded.files.find((f) => f.path === PACKAGE_ENTRIES.sums)!;
    // Swap the payload's content but keep the original sums member untouched.
    const forged = decoded.files.map((file) =>
      file.path === 'payload/index.mjs'
        ? { ...file, data: Buffer.from('export function toMinorUnits() { return 0; }\n') }
        : file,
    );
    assert.ok(parseSums(sumsMember.data.toString()).some((e) => e.path === 'payload/index.mjs'));

    const error = expectCode(
      () => verifyBrickPackage(encodeTarGz(forged)),
      'CONTRACT_HASH_MISMATCH',
      'a payload whose digest no longer matches SHA256SUMS',
    );
    assert.match(error.message, /SHA256SUMS mismatch for "payload\/index\.mjs"/);
    // Positive control: the untouched archive verifies.
    assert.doesNotThrow(() => verifyBrickPackage(readFileSync(packed.artifactPath)));
  });

  it('refuses a package whose member is not covered by SHA256SUMS (even if every listed hash agrees)', () => {
    // This is the interesting attack: replace a payload file AND regenerate SHA256SUMS for the
    // members that remain listed, leaving one smuggled member unlisted.
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const packed = packBrick({ rootDir: producer.root, brickId: 'money-core' });
    const decoded = readTarGz(readFileSync(packed.artifactPath));
    const members = decoded.files.filter((f) => f.path !== PACKAGE_ENTRIES.sums);
    const sums = parseSums(decoded.files.find((f) => f.path === PACKAGE_ENTRIES.sums)!.data.toString());
    // Smuggle a member that SHA256SUMS does not mention.
    members.push({ path: 'payload/backdoor.mjs', data: Buffer.from('export const pwned = true;\n') });
    const rebuilt = encodeTarGz([...members, { path: PACKAGE_ENTRIES.sums, data: Buffer.from(renderSums(sums)) }]);

    const error = expectCode(() => verifyBrickPackage(rebuilt), 'CONTRACT_HASH_MISMATCH', 'an unlisted member');
    assert.match(error.message, /not covered by SHA256SUMS/);
  });

  it('refuses a registry whose unpacked contract copy disagrees with the packaged spec', () => {
    const { registry, consumer } = publishedWorkspace();
    const unpacked = join(registry, 'money-core', '1.0.0', 'contracts', 'money-core__money__spec.md');
    writeFileSync(unpacked, `${readFileSync(unpacked, 'utf8')}\n## injected clause\n`);
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }),
      'CONTRACT_HASH_MISMATCH',
      'a swapped unpacked contract',
    );
    assert.equal(readBlueprintYaml(consumer.root).revision, consumer.revision);
  });

  it('refuses a mismatched source.integrity before writing anything', () => {
    const { registry, consumer } = publishedWorkspace();
    const wrong = `sha256:${'0'.repeat(64)}`;
    expectCode(
      () => importBrick({
        rootDir: consumer.root,
        brickId: 'money-core',
        version: '1.0.0',
        integrity: wrong,
        layer: 'foundation',
        actor: { kind: 'master' },
        localDir: registry,
      }),
      'CONTRACT_HASH_MISMATCH',
      'wrong integrity',
    );
    assert.equal(exists(consumer.root, 'integration/vendor/money-core'), false);
    // Positive control: the real integrity from the index is accepted.
    const index = readRegistryIndex(registry, 'money-core')!;
    assert.ok(importBrick({
      rootDir: consumer.root,
      brickId: 'money-core',
      version: '1.0.0',
      integrity: `sha256:${index.versions['1.0.0']!.tarball_sha256}`,
      layer: 'foundation',
      actor: { kind: 'master' },
      localDir: registry,
    }).ok);
  });

  it('refuses a duplicate import, a missing version and an unknown layer', () => {
    const { registry, consumer } = publishedWorkspace();
    importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }),
      'INVALID_INPUT',
      'importing twice',
    );
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'money-core', version: '9.9.9', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }),
      'INVALID_INPUT',
      'a missing version',
    );
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'ledger-cli', layer: 'nope', actor: { kind: 'master' }, localDir: registry }),
      'INVALID_INPUT',
      'an unknown layer',
    );
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'not-published', layer: 'foundation', actor: { kind: 'master' }, localDir: registry }),
      'INVALID_INPUT',
      'an unpublished brick',
    );
  });

  it('refuses to import over a local brick with the same id', () => {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const consumer = buildConsumer(project, registry);
    publishBrick({ rootDir: producer.root, brickId: 'ledger-engine', actor: { kind: 'user' }, localDir: registry });
    expectCode(
      () => importBrick({ rootDir: consumer.root, brickId: 'ledger-engine', layer: 'core', actor: { kind: 'master' }, localDir: registry }),
      'INVALID_INPUT',
      'shadowing a local brick',
    );
  });

  it('keeps every frozen spec and payload member exactly recoverable after import', () => {
    const { registry, producer, consumer } = publishedWorkspace();
    importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    // The payload bytes the consumer mounts are identical to the producer's committed source.
    const producerSource = readFileSync(join(producer.root, 'bricks/money-core/index.mjs'), 'utf8');
    const consumerMount = readFileSync(join(consumer.root, 'integration/vendor/money-core/index.mjs'), 'utf8');
    assert.equal(consumerMount.replace(/\r\n/g, '\n'), producerSource.replace(/\r\n/g, '\n'));
    const mode = statSync(join(consumer.root, 'integration/vendor/money-core/index.mjs')).mode & 0o777;
    assert.equal(mode & 0o111, 0, 'a source file must not gain the executable bit on import');
  });
});

// ---------------------------------------------------------------------------
// Read-only protection
// ---------------------------------------------------------------------------

describe('core/pack: external-published nodes are read-only', { skip }, () => {
  function importedBlueprint(): { rootDir: string; registry: string; blueprint: Blueprint } {
    const { project, registry } = makeWorkspace();
    const producer = buildProducer(project, registry);
    const consumer = buildConsumer(project, registry);
    publishBrick({ rootDir: producer.root, brickId: 'money-core', actor: { kind: 'user' }, localDir: registry });
    importBrick({ rootDir: consumer.root, brickId: 'money-core', layer: 'foundation', actor: { kind: 'master' }, localDir: registry });
    return { rootDir: consumer.root, registry, blueprint: readBlueprintYaml(consumer.root) };
  }

  it('flags a change to source, version, kind and removal, and allows the mutable fields', () => {
    const { blueprint } = importedBlueprint();
    const node = blueprint.bricks.find((b) => b.id === 'money-core')!;
    const mutate = (patch: Partial<typeof node>): Blueprint => ({
      ...blueprint,
      bricks: blueprint.bricks.map((b) => (b.id === node.id ? { ...b, ...patch } : b)),
    });

    // Frozen: repointing the registry reference is exactly the "silently change the dependency"
    // attack the rule exists for.
    assert.deepEqual(findReadOnlyViolations(node, { ...node, source: { ...node.source!, ref: 'money-core@2.0.0' } }).map((v) => v.field), ['source']);
    assert.deepEqual(findReadOnlyViolations(node, { ...node, version: '2.0.0' }).map((v) => v.field), ['version']);
    assert.deepEqual(findReadOnlyViolations(node, { ...node, kind: 'local' }).map((v) => v.field), ['kind']);

    // Mutable: presentation and placement are the consumer's business.
    assert.deepEqual(findReadOnlyViolations(node, { ...node, title: 'Money (imported)', layer: 'core' }), []);
    assert.deepEqual(findReadOnlyViolations(node, { ...node, delivery: { mode: 'dist-extract', mount_to: 'integration/vendor/mc' } }), []);

    // The whole-blueprint guard refuses both the field rewrite and a removal.
    expectCode(
      () => assertImportReadOnly(blueprint, mutate({ source: { ...node.source!, integrity: 'sha256:' + '0'.repeat(64) } })),
      'WRITE_GUARD_DENIED',
      'rewriting source',
    );
    expectCode(
      () => assertImportReadOnly(blueprint, { ...blueprint, bricks: blueprint.bricks.filter((b) => b.id !== node.id) }),
      'WRITE_GUARD_DENIED',
      'removing the node',
    );
    // Positive control: a title edit passes.
    assert.doesNotThrow(() => assertImportReadOnly(blueprint, mutate({ title: 'Renamed' })));
  });

  it('leaves local bricks untouched by the read-only guard', () => {
    const { blueprint } = importedBlueprint();
    const local = blueprint.bricks.find((b) => b.id === 'ledger-engine')!;
    assert.deepEqual(findReadOnlyViolations(local, { ...local, version: '9.9.9' }), []);
  });
});
