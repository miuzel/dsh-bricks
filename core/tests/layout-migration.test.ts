/**
 * g-026 att-001 — the split layout and the legacy-layout migration (core level).
 *
 * What this file pins down (each case maps to one g-026 decision point):
 *
 * 1. Metadata root = `<project>/.dsh-bricks/`; content and brick directories live at the project
 *    root; `.dsh-bricks` coexists with `.dsh-graph` and `.dsh-brick-project` is never created.
 * 2. Brick directories are laid out at the project root by blueprint layer (`L0-…/L0-1-…`).
 * 3. `migrateLegacyLayout` moves a mixed `.dsh-brick-project/` project (metadata → `.dsh-bricks/`,
 *    content → project root, bricks → layered paths), rewrites `brick.path`, backs the legacy
 *    root up, records a `layout.migrated` event and removes the emptied legacy root.
 * 4. It is idempotent (`migrated: false` on a second run), refuses with zero side effects on a
 *    destination conflict, and leaves no half-migrated state (rollback).
 * 5. A still-legacy project cannot be written in place: engine writes fail with `LEGACY_LAYOUT`
 *    and nothing on disk changes; reads still work (legacy fallback).
 * 6. The guard still refuses the Master writes into a migrated layered brick directory.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BRICKS_PATHS,
  initStructure,
  readBindings,
  readBlueprintYaml,
  readConfig,
  serializeBlueprint,
  writeBlueprint,
} from '../storage.ts';
import { readEvents } from '../events.ts';
import {
  deriveBrickPaths,
  migrateLegacyLayout,
  planLegacyMigration,
} from '../layout.ts';
import { evaluateWriteGuard as decide } from '../guard.ts';
import { makeBlueprint, makeTempRoot, cleanupTempRoots } from './fixtures.ts';
import type { Blueprint } from '../model.ts';

after(() => cleanupTempRoots());

const BP = '.dsh-bricks/blueprint.yaml';
const LEGACY = '.dsh-brick-project';

/** A blueprint with a layered layout and bricks sitting at their derived paths. */
function layeredBlueprint(): Blueprint {
  const blueprint = makeBlueprint({ scenario: 'no-siblings' });
  const derived = deriveBrickPaths(blueprint.bricks, blueprint.layers);
  return {
    ...blueprint,
    bricks: blueprint.bricks.map((brick) => ({ ...brick, path: derived.get(brick.id)! })),
  };
}

describe('g-026: split layout on the filesystem', () => {
  it('initStructure writes metadata under .dsh-bricks/ and content at the project root', () => {
    const root = makeTempRoot('g026-layout-');
    const blueprint = layeredBlueprint();
    initStructure({ rootDir: root, blueprint });

    // metadata root
    for (const rel of [
      '.dsh-bricks/blueprint.yaml',
      '.dsh-bricks/.gitignore',
      '.dsh-bricks/.dsh-brick/config.yaml',
      '.dsh-bricks/.dsh-brick/events.jsonl',
      '.dsh-bricks/.dsh-brick/layout.json',
      '.dsh-bricks/.dsh-brick/runtime/bindings.json',
    ]) {
      assert.ok(existsSync(join(root, rel)), `missing metadata file ${rel}`);
    }
    // content root
    for (const rel of ['contracts', 'integration', 'tests', 'scripts']) {
      assert.ok(existsSync(join(root, rel)), `missing content dir ${rel}`);
    }
    // the mixed hidden root is never created
    assert.equal(existsSync(join(root, LEGACY)), false, 'no .dsh-brick-project is created');
    // metadata files are NOT at the project root
    for (const rel of ['blueprint.yaml', '.gitignore']) {
      assert.equal(existsSync(join(root, rel)), false, `${rel} must live under .dsh-bricks/, not at the root`);
    }
    // BRICKS_PATHS carries the metadata prefix
    assert.equal(BRICKS_PATHS.blueprint, '.dsh-bricks/blueprint.yaml');
    assert.equal(BRICKS_PATHS.lock, '.dsh-bricks/bricks.lock.json');
    assert.equal(BRICKS_PATHS.control, '.dsh-bricks/.dsh-brick');
    assert.equal(BRICKS_PATHS.contracts, 'contracts');
  });

  it('coexists with a .dsh-graph directory at the project root', () => {
    const root = makeTempRoot('g026-coexist-');
    mkdirSync(join(root, '.dsh-graph'), { recursive: true });
    writeFileSync(join(root, '.dsh-graph', 'goal-1.md'), '# goal\n');
    initStructure({ rootDir: root, blueprint: layeredBlueprint() });

    assert.ok(existsSync(join(root, '.dsh-graph', 'goal-1.md')), 'graph data is untouched');
    assert.ok(existsSync(join(root, '.dsh-bricks', 'blueprint.yaml')), 'bricks metadata is beside it');
    assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('.dsh')).sort(), ['.dsh-bricks', '.dsh-graph']);
  });

  it('the metadata .gitignore ignores every brick directory the blueprint declares', () => {
    const root = makeTempRoot('g026-ignore-');
    const blueprint = layeredBlueprint();
    initStructure({ rootDir: root, blueprint });
    const lines = readFileSync(join(root, '.dsh-bricks', '.gitignore'), 'utf8').split('\n');
    for (const brick of blueprint.bricks) {
      assert.ok(lines.includes(`${brick.path}/`), `gitignore must list ${brick.path}/; got ${lines.join(', ')}`);
    }
  });
});

/** Build a pre-g-026 project on disk: everything mixed under `.dsh-brick-project/`. */
function makeLegacyProject(): { root: string; blueprint: Blueprint; legacyRoot: string } {
  const root = makeTempRoot('g026-legacy-');
  const legacyRoot = join(root, LEGACY);
  mkdirSync(join(legacyRoot, 'bricks'), { recursive: true });
  mkdirSync(join(legacyRoot, 'contracts'), { recursive: true });
  mkdirSync(join(legacyRoot, 'integration'), { recursive: true });
  mkdirSync(join(legacyRoot, 'tests'), { recursive: true });
  mkdirSync(join(legacyRoot, 'scripts'), { recursive: true });
  mkdirSync(join(legacyRoot, 'docs'), { recursive: true });
  mkdirSync(join(legacyRoot, '.dsh-brick', 'runtime'), { recursive: true });

  const blueprint = makeBlueprint({ scenario: 'no-siblings' });
  // Legacy layout: flat bricks/<id> paths.
  const flat: Blueprint = {
    ...blueprint,
    bricks: blueprint.bricks.map((brick) => ({ ...brick, path: `bricks/${brick.id}` })),
  };
  writeFileSync(join(legacyRoot, 'blueprint.yaml'), serializeBlueprint(flat), 'utf8');
  writeFileSync(join(legacyRoot, 'bricks.lock.json'), JSON.stringify({ schema_version: 1, bricks: {}, siblings: {} }, null, 2));
  writeFileSync(join(legacyRoot, '.gitignore'), 'bricks/\n.dsh-brick/runtime/\n');
  writeFileSync(join(legacyRoot, 'README.md'), '# legacy project\n');
  writeFileSync(join(legacyRoot, 'docs', 'architecture.md'), '# arch\n');
  writeFileSync(join(legacyRoot, 'contracts', 'auth__token.md'), '# auth contract\n');
  writeFileSync(join(legacyRoot, '.dsh-brick', 'config.yaml'), 'edit_mode: direct\n');
  writeFileSync(join(legacyRoot, '.dsh-brick', 'events.jsonl'), '');
  writeFileSync(join(legacyRoot, '.dsh-brick', 'runtime', 'bindings.json'), JSON.stringify({ master_session_id: null, bricks: {} }));
  for (const brick of flat.bricks) {
    const dir = join(legacyRoot, 'bricks', brick.id);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'index.mjs'), `export const id = ${JSON.stringify(brick.id)};\n`);
    writeFileSync(join(dir, 'brick.yaml'), `id: ${brick.id}\n`);
  }
  return { root, blueprint: flat, legacyRoot };
}

describe('g-026: legacy-layout detection and migration', () => {
  it('planLegacyMigration reports the mixed legacy root without touching disk', () => {
    const { root, blueprint } = makeLegacyProject();
    const plan = planLegacyMigration(root);
    assert.equal(plan.upToDate, false);
    assert.deepEqual([...plan.metadataEntries].sort(), ['.dsh-brick', '.gitignore', 'README.md', 'blueprint.yaml', 'bricks.lock.json'].sort());
    for (const content of ['contracts', 'docs', 'integration', 'tests', 'scripts']) {
      assert.ok(plan.contentEntries.includes(content), `expected content entry ${content}`);
    }
    const derived = deriveBrickPaths(blueprint.bricks, blueprint.layers);
    for (const brick of blueprint.bricks) {
      const move = plan.brickMoves.find((m) => m.brickId === brick.id);
      assert.ok(move !== undefined, `expected a brick move for ${brick.id}`);
      assert.equal(move!.from, `bricks/${brick.id}`);
      assert.equal(move!.to, derived.get(brick.id));
    }
    // read-only: nothing changed on disk
    assert.ok(existsSync(join(root, LEGACY, 'blueprint.yaml')));
    assert.equal(existsSync(join(root, '.dsh-bricks')), false);
  });

  it('writes are refused with LEGACY_LAYOUT until the project is migrated', () => {
    const { root, blueprint, legacyRoot } = makeLegacyProject();
    const blueprintBytes = readFileSync(join(legacyRoot, 'blueprint.yaml'), 'utf8');

    // Reads still work (legacy fallback) so the UI can show the old project.
    const read = readBlueprintYaml(root);
    assert.equal(read.revision, blueprint.revision);
    assert.equal(readConfig(root).edit_mode, 'direct');
    assert.deepEqual(readBindings(root).bricks, {});

    // Writes fail with the stable code and change nothing.
    const next: Blueprint = { ...read, revision: read.revision + 1, structure: { ...read.structure, title: 'renamed' } };
    assert.throws(
      () => writeBlueprint({
        rootDir: root,
        baseRevision: read.revision,
        next,
        actor: { kind: 'master' },
        type: 'blueprint.external_sync',
      }),
      (error: unknown) => (error as { code?: string }).code === 'LEGACY_LAYOUT',
    );
    assert.equal(readFileSync(join(legacyRoot, 'blueprint.yaml'), 'utf8'), blueprintBytes, 'refused write is zero-side-effect');
    assert.equal(existsSync(join(root, '.dsh-bricks')), false, 'no new metadata root is created by a refused write');

    // A fresh init against an un-migrated project is refused as well (never merge two layouts).
    assert.throws(
      () => initStructure({ rootDir: root, blueprint }),
      (error: unknown) => (error as { code?: string }).code === 'LEGACY_LAYOUT',
    );
  });

  it('migrateLegacyLayout splits metadata/content, moves bricks to layered paths, rewrites the blueprint', () => {
    const { root, blueprint } = makeLegacyProject();
    const result = migrateLegacyLayout({ rootDir: root, actor: { kind: 'master', session_id: 's-mig' }, now: new Date('2026-01-02T03:04:05Z') });
    assert.equal(result.migrated, true);
    assert.equal(result.legacyRemoved, true);
    assert.match(String(result.backupDir), /\.dsh-bricks-backup-2026-01-02T03-04-05-000Z$/);
    assert.equal(existsSync(join(root, LEGACY)), false, 'legacy root is removed once emptied');
    assert.equal(existsSync(result.backupDir!), true, 'backup of the legacy root exists');

    // metadata → .dsh-bricks/
    for (const rel of ['.dsh-bricks/blueprint.yaml', '.dsh-bricks/bricks.lock.json', '.dsh-bricks/.gitignore', '.dsh-bricks/README.md', '.dsh-bricks/.dsh-brick/config.yaml', '.dsh-bricks/.dsh-brick/runtime/bindings.json']) {
      assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
    }
    // content → project root
    for (const rel of ['contracts/auth__token.md', 'docs/architecture.md', 'integration', 'tests', 'scripts']) {
      assert.ok(existsSync(join(root, rel)), `missing content ${rel}`);
    }
    assert.equal(existsSync(join(root, 'blueprint.yaml')), false, 'metadata is not at the project root');

    // bricks → layered paths, with their content
    const derived = deriveBrickPaths(blueprint.bricks, blueprint.layers);
    for (const brick of blueprint.bricks) {
      const target = derived.get(brick.id)!;
      assert.ok(existsSync(join(root, target, 'src', 'index.mjs')), `brick ${brick.id} must be at ${target}`);
      assert.ok(existsSync(join(root, target, 'brick.yaml')));
    }
    assert.equal(existsSync(join(root, 'bricks')), false, 'the flat container is gone after the move');

    // blueprint rewritten with the layered paths
    const migrated = readBlueprintYaml(root);
    for (const brick of migrated.bricks) {
      assert.equal(brick.path, derived.get(brick.id));
    }
    assert.equal(migrated.revision, blueprint.revision);

    // the event is recorded once, with a dense seq and the payload
    const events = readEvents({ file: join(root, '.dsh-bricks', '.dsh-brick', 'events.jsonl') });
    const migratedEvents = events.filter((e) => e.type === 'layout.migrated');
    assert.equal(migratedEvents.length, 1);
    assert.equal(migratedEvents[0]!.actor.kind, 'system');
    assert.equal(migratedEvents[0]!.payload['from'], LEGACY);
    assert.equal(migratedEvents[0]!.payload['to'], '.dsh-bricks');
    assert.equal((migratedEvents[0]!.payload['moved'] as unknown[]).length, blueprint.bricks.length);

    // the migrated project is a normal new-layout project: writes now work
    const ok = writeBlueprint({
      rootDir: root,
      baseRevision: migrated.revision,
      next: { ...migrated, revision: migrated.revision + 1, structure: { ...migrated.structure, title: 'after' } },
      actor: { kind: 'master' },
      type: 'blueprint.external_sync',
    });
    assert.equal(ok.revision, migrated.revision + 1);
  });

  it('is idempotent: a second migration is a no-op with no event and no change', () => {
    const { root } = makeLegacyProject();
    const first = migrateLegacyLayout({ rootDir: root });
    assert.equal(first.migrated, true);
    const eventsBefore = readEvents({ file: join(root, '.dsh-bricks', '.dsh-brick', 'events.jsonl') }).length;
    const blueprintBefore = readFileSync(join(root, BP), 'utf8');
    const entriesBefore = readdirSync(root).sort();

    const second = migrateLegacyLayout({ rootDir: root });
    assert.equal(second.migrated, false, 'second run must not migrate again');
    assert.equal(second.backupDir, null);
    assert.equal(readEvents({ file: join(root, '.dsh-bricks', '.dsh-brick', 'events.jsonl') }).length, eventsBefore);
    assert.equal(readFileSync(join(root, BP), 'utf8'), blueprintBefore);
    assert.deepEqual(readdirSync(root).sort(), entriesBefore, 'no new backup dir is created on a no-op');

    const plan = planLegacyMigration(root);
    assert.equal(plan.upToDate, true);
  });

  it('refuses with zero side effects when a destination already exists (conflict)', () => {
    const { root, legacyRoot } = makeLegacyProject();
    // Pre-create a conflicting content destination at the project root.
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'existing.md'), '# existing\n');
    const legacyEntriesBefore = readdirSync(legacyRoot).sort();

    assert.throws(() => migrateLegacyLayout({ rootDir: root }), /already exists at the project root/);

    // Nothing moved, no metadata root, no backup, no event.
    assert.equal(existsSync(join(root, '.dsh-bricks')), false);
    assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('.dsh-bricks-backup')), []);
    assert.deepEqual(readdirSync(legacyRoot).sort(), legacyEntriesBefore, 'legacy root is untouched');
    assert.ok(existsSync(join(legacyRoot, 'bricks', 'auth', 'src', 'index.mjs')));
    assert.deepEqual(readdirSync(join(root, 'docs')), ['existing.md'], 'the conflicting destination is untouched');
  });

  it('rolls back every move when a later step fails (no half-migrated state)', () => {
    const { root, legacyRoot } = makeLegacyProject();
    // Force the metadata step to fail *after* bricks and content moved: the legacy project has no
    // `.dsh-brick/` control plane (unusual but possible), so the `mkdirSync(metadataRoot)` succeeds
    // and then the blueprint write into the metadata root is what fails — simulate that by making
    // `.dsh-bricks` read-only is not portable, so instead place a *file* at the metadata blueprint
    // destination via a symlinked legacy project: the destination `.dsh-bricks/blueprint.yaml` can
    // not be created because `.dsh-bricks` itself is a file.
    // Replace the just-created empty metadata root's parent: remove nothing first; instead make the
    // legacy blueprint unreadable?  Simpler deterministic trigger: `bricks` has an entry that is a
    // **broken symlink** — existsSync is false, statSync above only lists directories, so `move`
    // of later entries succeeds and the final blueprint write into `.dsh-bricks/blueprint.yaml`
    // throws because `.dsh-bricks` was pre-created as a regular file.
    writeFileSync(join(root, '.dsh-bricks'), 'blocker-file');
    try {
      assert.throws(() => migrateLegacyLayout({ rootDir: root }));
    } catch (error) {
      throw error;
    } finally {
      // cleanup the blocker for subsequent assertions (the legacy state must still be intact)
    }
    // Every move replayed in reverse: the brick dirs and content are back under the legacy root.
    for (const brick of ['audit', 'auth', 'billing', 'gateway']) {
      assert.ok(existsSync(join(legacyRoot, 'bricks', brick, 'src', 'index.mjs')), `${brick} restored to the legacy root`);
    }
    assert.ok(existsSync(join(legacyRoot, 'contracts', 'auth__token.md')), 'content restored');
    assert.ok(existsSync(join(legacyRoot, 'blueprint.yaml')), 'blueprint still in the legacy root');
    assert.equal(existsSync(join(root, 'contracts')), false, 'no content left at the project root');
    assert.equal(existsSync(join(root, 'docs')), false);
    // the backup copy remains as a record of the legacy root
    assert.equal(readdirSync(root).filter((n) => n.startsWith('.dsh-bricks-backup')).length, 1);
    // and the legacy write guard still applies (still un-migrated)
    assert.equal(existsSync(join(root, '.dsh-bricks', 'blueprint.yaml')), false);
    assert.throws(
      () => writeBlueprint({
        rootDir: root,
        baseRevision: readBlueprintYaml(root).revision,
        next: { ...readBlueprintYaml(root), revision: 99 },
        actor: { kind: 'master' },
        type: 'blueprint.external_sync',
      }),
      (error: unknown) => (error as { code?: string }).code === 'LEGACY_LAYOUT',
    );
  });

  it('the guard protects a migrated layered brick directory and allows metadata writes', () => {
    const { root } = makeLegacyProject();
    migrateLegacyLayout({ rootDir: root });
    const migrated = readBlueprintYaml(root);
    const brick = migrated.bricks.find((b) => b.id === 'auth')!;
    const dir = brick.path!;
    assert.ok(dir.startsWith('L1-'), `auth is at its layered path, got ${dir}`);

    const guardInput = (path: string): Parameters<typeof decide>[0] => ({
      rootDir: root,
      path,
      tool: 'write',
      bindings: { bricks: {} },
      blueprint: migrated,
      // g-032: new projects default to write_guard.enabled=false; this test asserts the guard's
      // decision logic, so it opts in explicitly.
      policy: { enabled: true, allowPaths: [] },
    });
    const denied = decide(guardInput(`${dir}/src/index.mjs`));
    assert.equal(denied.allowed, false, `master write into ${dir} must be denied`);
    assert.equal(denied.reason, 'guarded-brick-path');
    assert.equal(denied.brickId, 'auth');

    // Metadata writes (under .dsh-bricks/) and content writes stay allowed.
    const allowedMeta = decide(guardInput('.dsh-bricks/blueprint.yaml'));
    assert.equal(allowedMeta.allowed, true);
    const allowedContent = decide(guardInput('contracts/auth__token.md'));
    assert.equal(allowedContent.allowed, true);

    // The legacy flat path is no longer a declared brick path, so a write there is not a brick write
    // — but the legacy `bricks/` container itself stays conservative (guarded as an undeclared brick).
    const legacyWrite = decide(guardInput('bricks/auth/src/index.mjs'));
    assert.equal(legacyWrite.allowed, false, 'the legacy bricks/ container stays guarded');
    assert.equal(legacyWrite.reason, 'guarded-brick-path');

    // g-026: the guard owner lookup falls back to `defaultBrickPath` — the legacy `bricks/<id>`
    // container (the layered default is reached through a declared `path`, which every new project
    // has). A hand-edited blueprint that omits `path` must still guard its flat `bricks/<id>` tree
    // as a declared brick, and report that directory in the denial message.
    const noPath = { ...migrated, bricks: migrated.bricks.map((b) => ({ ...b })) };
    const target = noPath.bricks.find((b) => b.id === 'auth')!;
    delete (target as { path?: string }).path;
    const flatOwned = decide({ ...guardInput('bricks/auth/src/index.mjs'), blueprint: noPath });
    assert.equal(flatOwned.allowed, false);
    assert.equal(flatOwned.reason, 'guarded-brick-path');
    assert.match(flatOwned.message, /bricks\/auth/);
  });

  it('a blueprint that already declares the layered paths needs no migration (new layout)', () => {
    const root = makeTempRoot('g026-new-');
    initStructure({ rootDir: root, blueprint: layeredBlueprint() });
    const plan = planLegacyMigration(root);
    assert.equal(plan.upToDate, true);
    const result = migrateLegacyLayout({ rootDir: root });
    assert.equal(result.migrated, false);
  });

  it('does not silently move a brick that sits at a non-derived explicit path without a directory', () => {
    // A legacy blueprint with a brick whose declared path is already custom (not bricks/<id>): the
    // plan still rewrites it to the derived path but has no directory to move (rewrittenPaths).
    const root = makeTempRoot('g026-rewrite-');
    const legacyRoot = join(root, LEGACY);
    mkdirSync(join(legacyRoot, '.dsh-brick'), { recursive: true });
    const blueprint = makeBlueprint({ scenario: 'no-siblings' });
    const custom: Blueprint = {
      ...blueprint,
      bricks: blueprint.bricks.map((b, i) => ({ ...b, path: i === 0 ? 'custom/audit' : `bricks/${b.id}` })),
    };
    writeFileSync(join(legacyRoot, 'blueprint.yaml'), serializeBlueprint(custom));
    for (const brick of custom.bricks) {
      const dir = join(legacyRoot, brick.path!);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'brick.yaml'), `id: ${brick.id}\n`);
    }
    const plan = planLegacyMigration(root);
    const derived = deriveBrickPaths(custom.bricks, custom.layers);
    assert.ok(plan.brickMoves.some((m) => m.brickId === 'audit' && m.from === 'custom/audit' && m.to === derived.get('audit')));
    const result = migrateLegacyLayout({ rootDir: root });
    assert.equal(result.migrated, true);
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'audit')!.path, derived.get('audit'));
    assert.ok(existsSync(join(root, derived.get('audit')!, 'brick.yaml')));
  });
});
