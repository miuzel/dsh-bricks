/**
 * g-026 att-001 — host-level checks of the split layout and the migration tool.
 *
 * Core already pins the filesystem mechanics (core/tests/layout-migration.test.ts). Here the
 * contract is the *tool surface*: `brick_migrate_layout` exists, is offered to the Master only,
 * migrates a pre-g-026 project, shows up in `GET /state` as a legacy plan before migration, and a
 * second call is a no-op. Provisioning and supervisor binding use the layered path at the project
 * root.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { realpathSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

function canonicalize(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

import { createHarness, blueprintFixture } from './harness.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';
import { MASTER_TOOL_NAMES, MASTER_ONLY_TOOL_NAMES } from '../tools.ts';

const MASTER = 'session-master';

/** Migrate the harness root's legacy project in place (test helper). */
function migrateLegacyLayoutForTest(root: string): Blueprint {
  const result = migrateLegacyLayout({ rootDir: root });
  if (!result.migrated) throw new Error('test setup: migration did not run');
  return readBlueprintYaml(root);
}
import { readBlueprintYaml, serializeBlueprint } from '../../core/storage.ts';
import { migrateLegacyLayout } from '../../core/layout.ts';
import type { Blueprint } from '../../core/model.ts';

after(() => {
  /* harness temp roots are cleaned per-test by the harness itself */
});

/** Layout paths for the harness fixture: foundation is the only brick, layer L0 "Foundation". */
const FOUNDATION_PATH = 'L0-foundation/L0-1-foundation-foundation';

/** A pre-g-026 project on disk: everything mixed under `.dsh-brick-project/`, flat `bricks/<id>`. */
function seedLegacyProject(root: string): Blueprint {
  const legacy = join(root, '.dsh-brick-project');
  mkdirSync(join(legacy, 'bricks', 'foundation', 'src'), { recursive: true });
  mkdirSync(join(legacy, 'contracts'), { recursive: true });
  mkdirSync(join(legacy, 'integration'), { recursive: true });
  mkdirSync(join(legacy, 'docs'), { recursive: true });
  mkdirSync(join(legacy, '.dsh-brick', 'runtime'), { recursive: true });

  const base = blueprintFixture();
  const flat: Blueprint = {
    ...base,
    bricks: base.bricks.map((brick) => ({ ...brick, path: `bricks/${brick.id}` })),
  };
  writeFileSync(join(legacy, 'blueprint.yaml'), serializeBlueprint(flat), 'utf8');
  writeFileSync(join(legacy, 'bricks.lock.json'), JSON.stringify({ schema_version: 1, bricks: {}, siblings: {} }, null, 2));
  writeFileSync(join(legacy, '.gitignore'), 'bricks/\n.dsh-brick/runtime/\n');
  writeFileSync(join(legacy, 'README.md'), '# legacy\n');
  writeFileSync(join(legacy, 'docs', 'arch.md'), '# arch\n');
  writeFileSync(join(legacy, 'contracts', 'foundation__api.md'), '# api\n');
  writeFileSync(join(legacy, '.dsh-brick', 'config.yaml'), 'edit_mode: direct\n');
  writeFileSync(join(legacy, '.dsh-brick', 'events.jsonl'), '');
  writeFileSync(join(legacy, '.dsh-brick', 'runtime', 'bindings.json'), JSON.stringify({ master_session_id: null, bricks: {} }));
  writeFileSync(join(legacy, 'bricks', 'foundation', 'src', 'index.mjs'), 'export const x = 1;\n');
  writeFileSync(join(legacy, 'bricks', 'foundation', 'brick.yaml'), 'id: foundation\n');
  return flat;
}

describe('g-026: brick_migrate_layout tool', () => {
  it('is in MASTER_TOOL_NAMES, Master-only, and offered after activation', async () => {
    assert.ok((MASTER_TOOL_NAMES as readonly string[]).includes('brick_migrate_layout'));
    assert.ok((MASTER_ONLY_TOOL_NAMES as readonly string[]).includes('brick_migrate_layout'));
    const h = createHarness();
    try {
      h.activate('master-mig');
      assert.ok(h.tools.namesIn('agent:master-mig').includes('brick_migrate_layout'));
    } finally {
      h.dispose();
    }
  });

  it('migrates a legacy project via the tool, then is a no-op (idempotent)', async () => {
    const h = createHarness();
    try {
      h.activate(MASTER);
      seedLegacyProject(h.root);

      // GET /state shows the legacy plan for an un-migrated project.
      const before = h.handle.service.getState();
      assert.equal(before.initialized, false);
      assert.ok(before.legacyLayout !== null, 'a legacy project must be reported as such');
      assert.equal(before.legacyLayout!.brickMoves.length, 1);

      const first = (await h.call('brick_migrate_layout', {}, MASTER)) as {
        migrated?: boolean;
        legacyRemoved?: boolean;
        backupDir?: string | null;
      };
      assert.equal(first.migrated, true, JSON.stringify(first).slice(0, 400));
      assert.equal(first.legacyRemoved, true);
      assert.equal(typeof first.backupDir, 'string');
      assert.ok(existsSync(first.backupDir!), 'backup dir exists');

      // After the migration the project is a normal new-layout one.
      assert.equal(existsSync(join(h.root, '.dsh-brick-project')), false);
      assert.ok(existsSync(join(h.root, '.dsh-bricks', 'blueprint.yaml')));
      assert.ok(existsSync(join(h.root, 'docs', 'arch.md')));
      assert.ok(existsSync(join(h.root, FOUNDATION_PATH, 'src', 'index.mjs')));
      const after = h.handle.service.getState();
      assert.equal(after.initialized, true);
      assert.equal(after.legacyLayout, null);
      assert.equal(after.blueprint!.bricks[0]!.path, FOUNDATION_PATH);

      // Second call is a no-op: no event, no backup.
      const second = (await h.call('brick_migrate_layout', {}, MASTER)) as { migrated?: boolean; backupDir?: string | null };
      assert.equal(second.migrated, false);
      assert.equal(second.backupDir, null);
    } finally {
      h.dispose();
    }
  });

  it('provision derives the layered path for a legacy bricks/<id> declaration (no init rewrite in between)', async () => {
    const h = createHarness();
    try {
      // Seed a project whose blueprint declares the pre-g-026 flat path directly (bypassing
      // brick_init's rewrite), so the provisioning path itself must derive the layered path.
      const legacy = seedLegacyProject(h.root);
      // Turn the legacy project into a new-layout one *without* rewriting brick paths: emulate a
      // blueprint that was hand-edited to the new metadata root but kept `bricks/<id>`.
      // (The migration rewrites paths; here we bypass it deliberately for a single brick.)
      const migrated = migrateLegacyLayoutForTest(h.root);
      const withLegacyPath: Blueprint = {
        ...migrated,
        bricks: migrated.bricks.map((b) => ({ ...b, path: `bricks/${b.id}` })),
      };
      writeFileSync(join(h.root, '.dsh-bricks', 'blueprint.yaml'), serializeBlueprint(withLegacyPath), 'utf8');
      mkdirSync(join(h.root, 'bricks'), { recursive: true });

      const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as { path: string };
      assert.equal(provisioned.path, FOUNDATION_PATH, 'provisioning must derive the layered path');
      assert.ok(existsSync(join(h.root, FOUNDATION_PATH, '.git')));
      const brick = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!;
      assert.equal(brick.path, FOUNDATION_PATH, 'the blueprint path is rewritten to the layered path');
      void legacy;
    } finally {
      h.dispose();
    }
  });

  it('provisions the layered brick path at the project root and registers the supervisor there', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as { path: string };
      assert.equal(provisioned.path, FOUNDATION_PATH);
      assert.ok(existsSync(join(h.root, FOUNDATION_PATH, '.git')));
      assert.ok(existsSync(join(h.root, FOUNDATION_PATH, 'brick.yaml')));
      // no legacy container anywhere
      assert.equal(existsSync(join(h.root, 'bricks')), false, 'provisioning must not create bricks/');

      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const created = h.agents.created.find((record) => record.sessionId === bound.sessionId);
      assert.equal(created?.meta.cwd, join(h.root, FOUNDATION_PATH));
      assert.ok(h.tools.namesIn(`agent:${bound.sessionId}`).includes(REPORT_TOOL_NAME));
    } finally {
      h.dispose();
    }
  });

  it('a session cwd nested inside the project (a brick directory) resolves to the project root', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      // A real workspace directory used as the project root (not the harness's own temp root).
      const workspace = mkdtempSync(join(tmpdir(), 'g026-ws-'));
      // `h.call` activates the first session it sees and calling `agentInWorkspace` first would
      // activate the harness stand-in instead. Register the workspace session and drive every
      // call through it (this is the session whose cwd is the project root).
      h.agentInWorkspace('outer-session', workspace);
      await h.call('brick_init', { blueprint: blueprintFixture() }, 'outer-session');
      await h.call('brick_claim_master', {}, 'outer-session');
      const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, 'outer-session')) as { path: string };
      const brickCwd = join(workspace, provisioned.path);
      assert.ok(existsSync(join(workspace, '.dsh-bricks', 'blueprint.yaml')), 'init writes to the session workspace');

      // A session whose cwd is the brick directory (and one a level deeper) resolves to the project root.
      for (const [sid, cwd] of [['brick-session', brickCwd], ['brick-src-session', join(brickCwd, 'src')]] as const) {
        const resolved = h.handle.roots.forSession(h.agentInWorkspace(sid, cwd), 'test');
        assert.equal(resolved.rootDir, canonicalize(workspace), `${sid} resolves to the workspace project root`);
        assert.equal(resolved.workspace, canonicalize(workspace));
      }
      // An unrelated workspace is NOT captured by the ancestor project root.
      const unrelated = mkdtempSync(join(tmpdir(), 'g026-unrelated-'));
      mkdirSync(join(workspace, 'other-dir'), { recursive: true });
      const other = h.handle.roots.forSession(h.agentInWorkspace('other-session', join(workspace, 'other-dir')), 'test');
      assert.equal(other.rootDir, canonicalize(join(workspace, 'other-dir')), 'a non-brick directory is its own project root');
      void unrelated;
      rmSync(workspace, { recursive: true, force: true });
      rmSync(unrelated, { recursive: true, force: true });
    } finally {
      h.dispose();
    }
  });

  it('a project created after init keeps its derived paths and is never re-read from the legacy root', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      // Even if a stray legacy blueprint is dropped beside it, the new metadata root wins.
      mkdirSync(join(h.root, '.dsh-brick-project'), { recursive: true });
      writeFileSync(join(h.root, '.dsh-brick-project', 'blueprint.yaml'), 'not even valid yaml: [');
      const state = h.handle.service.getState();
      assert.equal(state.initialized, true);
      assert.equal(state.legacyLayout, null);
      assert.equal(state.blueprint!.bricks[0]!.path, FOUNDATION_PATH);
    } finally {
      h.dispose();
    }
  });
});
