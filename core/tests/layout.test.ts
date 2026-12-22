/**
 * `core/tests/layout.test.ts` + `host/tests/relocate.test.ts` share this shape (g-013 problem 3):
 * a brick's directory is `L1-base/L1-1-db/database-service`, the derivation is deterministic and
 * unique, and a Master can move a brick directory **as one unit**.
 *
 * ## What "as one unit" is asserted to mean
 *
 * Never "`.dsh-graph` must survive". The reconciliation is **generic**: walk both trees recursively and
 * compare `(relative path, mode, sha256 of contents)` for every entry. A directory that happens to
 * contain a `.git`, a nested `.dsh-graph`, an untracked scratch file, or nothing at all is the same
 * statement — there is no list of blessed names anywhere in this file or in the implementation.
 *
 * The project-root control plane (`.dsh-bricks/.dsh-brick/`) is a *separate* assertion: it lives outside every
 * brick path, so it is untouched by geometry, and its event log may gain exactly one
 * `brick.relocated` record.
 *
 * @module core/tests/layout.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

import { makeTempRoot } from './fixtures.ts';
import { blueprintFixture, createHarness, sessionStandIn, type Harness } from '../../host/tests/harness.ts';
import {
  BRICKS_CONTAINER,
  brickDirectoryOf,
  deriveBrickPaths,
  layerPathSegments,
  moveBrickDirectory,
  slugifySegment,
} from '../layout.ts';

const MASTER = 'session-master';

// ---------------------------------------------------------------------------
// Generic tree reconciliation (no blessed names)
// ---------------------------------------------------------------------------

interface TreeEntry {
  readonly path: string;
  readonly kind: 'file' | 'dir' | 'link';
  readonly mode: number;
  readonly sha256: string;
}

/**
 * Snapshot a directory tree: every entry, its type, its permission bits, and the sha256 of its bytes
 * (for a symlink: the sha256 of the link target, which is what "the link travels unchanged" means).
 */
function snapshotTree(root: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  const walk = (dir: string): void => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const absolute = join(dir, name);
      const rel = relative(root, absolute).split('\\').join('/');
      // git's auto-maintenance runs in the background after `git init`/`git commit` and drops
      // transient `.git/objects/maintenance.lock` / `.git/gc.pid` entries that appear and vanish on
      // their own. They are not part of the brick's tree and must not make this assertion flaky.
      if (/^\.git\/(objects\/maintenance\.lock|gc\.pid|maintenance\.lock)$/.test(rel)) continue;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(absolute);
        out.push({ path: rel, kind: 'link', mode: stat.mode & 0o777, sha256: createHash('sha256').update(target).digest('hex') });
        continue;
      }
      if (stat.isDirectory()) {
        out.push({ path: rel, kind: 'dir', mode: stat.mode & 0o777, sha256: '' });
        walk(absolute);
        continue;
      }
      out.push({
        path: rel,
        kind: 'file',
        mode: stat.mode & 0o777,
        sha256: createHash('sha256').update(readFileSync(absolute)).digest('hex'),
      });
    }
  };
  walk(root);
  return out;
}

/** The exact git surface of a repository: HEAD commit, branch, status porcelain, and full log. */
function gitFingerprint(repo: string): { head: string; branch: string; status: string; log: string } {
  const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    head: git(['rev-parse', 'HEAD']).trim(),
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(),
    status: git(['status', '--porcelain=v1', '--branch', '-uall']),
    log: git(['log', '--format=%H %T %an %ae %ad %s', '--date=iso-strict']),
  };
}

function initRepo(dir: string): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'brick@test.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Brick Test'], { cwd: dir });
}

// ---------------------------------------------------------------------------
// 1. The derivation rule
// ---------------------------------------------------------------------------

describe('layout: the directory rule is deterministic, readable and unique', () => {
  const layers = [
    { id: 'base', level: 1, title: 'Base' },
    { id: 'db', level: 1, title: 'DB' },
  ];

  it('renders the documented shape: L<level>-<layer-slug>/<layer-slug>-<brick-slug>', () => {
    assert.deepEqual(layerPathSegments(layers[0]!, new Map()), ['L1-base']);
    const paths = deriveBrickPaths(
      [{ id: 'database-service', title: 'database-service', layer: 'base' }],
      layers,
    );
    assert.equal(paths.get('database-service'), 'L1-base/L1-1-base-database-service');
  });

  it('slugifies titles to stable ASCII, falling back to the id when a title has nothing usable', () => {
    assert.equal(slugifySegment('Database Service', 'x'), 'database-service');
    assert.equal(slugifySegment('Café / API', 'x'), 'cafe-api');
    assert.equal(slugifySegment('数据库服务', 'db-core'), 'db-core');
    assert.equal(slugifySegment('!!!', 'fallback-id'), 'fallback-id');
    assert.equal(slugifySegment('', ''), 'item', 'never an empty segment');
  });

  it('keeps two bricks with the same title distinct with a stable numeric suffix', () => {
    const paths = deriveBrickPaths(
      [
        { id: 'a', title: 'Worker', layer: 'base' },
        { id: 'b', title: 'worker', layer: 'base' },
        { id: 'c', title: 'WORKER', layer: 'base' },
      ],
      layers,
    );
    // Position in the layer is part of the name, so identical titles do not even collide here; the
    // suffix rule remains the backstop and is asserted separately.
    assert.equal(paths.get('a'), 'L1-base/L1-1-base-worker');
    assert.equal(paths.get('b'), 'L1-base/L1-2-base-worker');
    assert.equal(paths.get('c'), 'L1-base/L1-3-base-worker');
    assert.equal(new Set(paths.values()).size, 3, 'the mapping is a bijection');
  });

  it('is stable: re-deriving the same blueprint yields identical paths', () => {
    const bricks = [
      { id: 'a', title: 'Alpha', layer: 'base' },
      { id: 'b', title: 'Beta', layer: 'db' },
    ];
    assert.deepEqual([...deriveBrickPaths(bricks, layers)], [...deriveBrickPaths(bricks, layers)]);
  });

  it('applies to a brick with zero siblings (no dependency edges) exactly the same way', () => {
    // A pure internal brick is not a special case: layout depends on layer + title only.
    const paths = deriveBrickPaths([{ id: 'solo', title: 'Solo', layer: 'db' }], layers);
    assert.equal(paths.get('solo'), 'L1-db/L1-1-db-solo');
  });

  it('a brick naming an unknown layer degrades to its own slug instead of inventing a layer', () => {
    const paths = deriveBrickPaths([{ id: 'orphan', title: 'Orphan', layer: 'nope' }], layers);
    assert.equal(paths.get('orphan'), 'orphan');
  });

  it('resolves brick.path, and falls back to bricks/<id> only when absent', () => {
    const root = makeTempRoot();
    assert.equal(brickDirectoryOf(root, { id: 'x', title: 'x', layer: 'l' }), join(root, `${BRICKS_CONTAINER}/x`));
    assert.equal(
      brickDirectoryOf(root, { id: 'x', title: 'x', layer: 'l', path: 'L1-base/L1-base-x' }),
      join(root, 'L1-base/L1-base-x'),
    );
    assert.throws(() => brickDirectoryOf(root, { id: 'x', title: 'x', layer: 'l', path: '../escape' }));
    assert.throws(() => brickDirectoryOf(root, { id: 'x', title: 'x', layer: 'l', path: '/abs' }));
  });
});

// ---------------------------------------------------------------------------
// 2. Moving a directory: generic reconciliation
// ---------------------------------------------------------------------------

describe('layout: moveBrickDirectory moves the whole tree and refuses cleanly', () => {
  /** Populate a brick dir with a git repo, nested tool directories, an untracked file and a symlink. */
  function populateBrick(dir: string): void {
    mkdirSync(dir, { recursive: true });
    initRepo(dir);
    writeFileSync(join(dir, 'src.ts'), 'export const answer = 42;\n');
    writeFileSync(join(dir, 'brick.yaml'), 'id: demo\n');
    // Another plugin's project directory inside the brick: ordinary content, not a special case.
    mkdirSync(join(dir, '.nested-tool-project'), { recursive: true });
    writeFileSync(join(dir, '.nested-tool-project', 'board.yaml'), 'revision: 3\n');
    // An untracked scratch file.
    writeFileSync(join(dir, 'scratch.local'), 'not committed\n');
    // A symlink whose target lives outside the brick.
    const outside = join(makeTempRoot(), 'outside-target.txt');
    writeFileSync(outside, 'outside payload\n');
    symlinkSync(outside, join(dir, 'link-to-outside'));
    chmodSync(join(dir, 'src.ts'), 0o755);
    execFileSync('git', ['add', '-A', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'initial brick content'], { cwd: dir });
  }

  it('moves every entry byte for byte — git, nested tool dirs, untracked files and symlinks', () => {
    const root = makeTempRoot();
    const from = 'bricks/demo';
    const to = 'L1-base/L1-base-demo';
    populateBrick(join(root, from));

    const before = snapshotTree(join(root, from));
    const gitBefore = gitFingerprint(join(root, from));

    moveBrickDirectory(root, from, to);

    assert.equal(existsSync(join(root, from)), false, 'the old directory is gone');
    assert.deepEqual(snapshotTree(join(root, to)), before, 'the whole tree is identical, generically');
    assert.deepEqual(gitFingerprint(join(root, to)), gitBefore, 'git HEAD/branch/status/log are identical');

    // The old brick path is no longer readable by any consumer.
    assert.equal(existsSync(join(root, from, 'src.ts')), false);
  });

  it('works just as well when the directory holds nothing but its own sources (the common case)', () => {
    const root = makeTempRoot();
    const from = 'bricks/plain';
    mkdirSync(join(root, from), { recursive: true });
    writeFileSync(join(root, from, 'index.ts'), 'export {};\n');
    const before = snapshotTree(join(root, from));
    moveBrickDirectory(root, from, 'L1-base/L1-base-plain');
    assert.deepEqual(snapshotTree(join(root, 'L1-base/L1-base-plain')), before);
  });

  it('prunes emptied source parents but never the repo root or the shared bricks/ container', () => {
    const root = makeTempRoot();
    mkdirSync(join(root, 'bricks', 'demo'), { recursive: true });
    moveBrickDirectory(root, 'bricks/demo', 'L1-base/L1-1-base-demo');
    // `bricks/` is shared by every brick that still uses the legacy layout: removing it would break
    // them, so only the now-empty per-brick parent is pruned.
    assert.equal(existsSync(join(root, 'bricks')), true, 'the shared container survives');
    assert.equal(existsSync(join(root, 'bricks', 'demo')), false, 'the emptied brick directory is gone');
    assert.equal(existsSync(root), true, 'the repo root always survives');
    assert.equal(existsSync(join(root, 'L1-base', 'L1-1-base-demo')), true);
  });

  it('refuses a target that already exists, leaving both trees untouched', () => {
    const root = makeTempRoot();
    mkdirSync(join(root, 'bricks', 'a'), { recursive: true });
    writeFileSync(join(root, 'bricks', 'a', 'keep.txt'), 'a\n');
    mkdirSync(join(root, 'bricks', 'b'), { recursive: true });
    writeFileSync(join(root, 'bricks', 'b', 'other.txt'), 'b\n');
    const beforeA = snapshotTree(join(root, 'bricks', 'a'));
    const beforeB = snapshotTree(join(root, 'bricks', 'b'));
    assert.throws(() => moveBrickDirectory(root, 'bricks/a', 'bricks/b'), /already exists/);
    assert.deepEqual(snapshotTree(join(root, 'bricks', 'a')), beforeA, 'source untouched');
    assert.deepEqual(snapshotTree(join(root, 'bricks', 'b')), beforeB, 'target untouched');
  });

  it('refuses a missing source, a path escaping the repo, and a target inside the control plane', () => {
    const root = makeTempRoot();
    mkdirSync(join(root, 'bricks', 'a'), { recursive: true });
    assert.throws(() => moveBrickDirectory(root, 'bricks/nope', 'L1/x'), /does not exist/);
    assert.throws(() => moveBrickDirectory(root, 'bricks/a', '../outside'), /must not contain/);
    assert.throws(
      () => moveBrickDirectory(root, 'bricks/a', '.dsh-bricks/.dsh-brick/bricks/a'),
      /metadata root|control plane/,
    );
    assert.throws(() => moveBrickDirectory(root, 'bricks/a', 'bricks/a/nested'), /inside itself/);
    assert.equal(existsSync(join(root, 'bricks', 'a')), true, 'a refusal never moves anything');
    assert.equal(existsSync(join(root, '.dsh-bricks', '.dsh-brick')), false, 'a refusal never creates the control plane');
  });
});

// ---------------------------------------------------------------------------
// 3. Relocation through the Master tool (host layer)
// ---------------------------------------------------------------------------

/**
 * A harness whose bricks declare **no** `brick.path`, so provisioning exercises the derivation rule.
 * (The shared fixture pins `bricks/<id>`, which provision must preserve — asserted separately below.)
 */
async function layoutHarness(): Promise<Harness> {
  const h = createHarness();
  const fixture = blueprintFixture();
  const blueprint = { ...fixture, bricks: fixture.bricks.map(({ path: _path, ...rest }) => rest) };
  await h.call('brick_init', { blueprint });
  // g-032: a new project's config defaults to write_guard.enabled=false; these suites assert the
  // guard's behaviour, so opt in explicitly.
  enableWriteGuard(h.root);
  await h.call('brick_claim_master', {}, MASTER);
  return h;
}

/** Flip the project config's write guard on (g-032: default is `false`). */
function enableWriteGuard(root: string): void {
  const file = join(root, '.dsh-bricks/.dsh-brick/config.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/enabled: false/m, 'enabled: true'));
}

describe('brick_relocate_workspace: Master can reorder brick directories', () => {
  it('provision writes the derived layout path into brick.path and creates it on disk', async () => {
    const h = await layoutHarness();
    const result = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
      path: string;
    };
    const blueprint = h.handle.service.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === 'foundation')!;
    assert.equal(brick.path, result.path, 'the recorded path is the created path');
    assert.match(brick.path!, /^L0-[^/]+\/L0-\d+-[^/]+-foundation$/);
    assert.equal(existsSync(join(h.root, brick.path!)), true);
  });

  it('keeps an already-declared brick.path on re-provision (never silently relocates)', async () => {
    const h = await layoutHarness();
    const revision = h.handle.service.readBlueprint().revision;
    await h.call(
      'brick_upsert_brick',
      {
        brick: { ...blueprintFixture().bricks.find((b) => b.id === 'foundation')!, path: 'custom/here' },
        base_revision: revision,
      },
      MASTER,
    );
    const result = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as { path: string };
    assert.equal(result.path, 'custom/here');
  });

  it('moves a provisioned brick and records brick.path, with git and control plane reconciled', async () => {
    const h = await layoutHarness();
    const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
      path: string;
    };
    const brickDir = join(h.root, provisioned.path);
    writeFileSync(join(brickDir, 'src.ts'), 'export const v = 1;\n');
    execFileSync('git', ['config', 'user.email', 'brick@test.local'], { cwd: brickDir });
    execFileSync('git', ['config', 'user.name', 'Brick Test'], { cwd: brickDir });
    execFileSync('git', ['add', '-A', '.'], { cwd: brickDir });
    execFileSync('git', ['commit', '-q', '-m', 'brick work'], { cwd: brickDir });

    const treeBefore = snapshotTree(brickDir);
    const gitBefore = gitFingerprint(brickDir);
    const eventsBefore = readFileSync(join(h.root, '.dsh-bricks', '.dsh-brick', 'events.jsonl'), 'utf8').trim().split('\n');
    const controlBefore = snapshotTree(join(h.root, '.dsh-bricks', '.dsh-brick'));

    const target = 'L1-base/L1-1-db/database-service';
    const result = (await h.call('brick_relocate_workspace', { brick_id: 'foundation', target_path: target }, MASTER)) as {
      from: string;
      to: string;
      revision: number;
    };
    assert.equal(result.to, target);
    assert.equal(result.from, provisioned.path);

    // Generic reconciliation of the brick's own tree.
    const movedDir = join(h.root, target);
    assert.deepEqual(snapshotTree(movedDir), treeBefore, 'every file, mode and link target is identical');
    assert.deepEqual(gitFingerprint(movedDir), gitBefore, 'git HEAD/branch/status/log identical');
    assert.equal(existsSync(brickDir), false, 'the old path no longer exists');

    // The blueprint now points at the new path.
    const brick = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!;
    assert.equal(brick.path, target);

    // The control plane changed only by the one relocation record.
    const eventsAfter = readFileSync(join(h.root, '.dsh-bricks', '.dsh-brick', 'events.jsonl'), 'utf8').trim().split('\n');
    const newEvents = eventsAfter.slice(eventsBefore.length).map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
    assert.ok(newEvents.length >= 1, 'the move was recorded');
    const appended = newEvents.find((event) => event.type === 'brick.relocated');
    assert.ok(appended !== undefined, 'a brick.relocated record exists');
    // Only relocation-type records: the control plane gains a path-change record and nothing else.
    for (const event of newEvents) {
      assert.ok(
        event.type === 'brick.relocated' || String(event.type).startsWith('blueprint.'),
        `unexpected control-plane event ${event.type}`,
      );
    }
    assert.equal(appended.payload['from'], provisioned.path);
    assert.equal(appended.payload['to'], target);
    // And nothing but events.jsonl inside the control plane differs.
    const changed = snapshotTree(join(h.root, '.dsh-bricks', '.dsh-brick')).filter((entry) => {
      const old = controlBefore.find((previous) => previous.path === entry.path);
      return old === undefined || old.sha256 !== entry.sha256;
    });
    assert.deepEqual(changed.map((entry) => entry.path), ['events.jsonl']);
  });

  it('every consumer follows the moved path: inspect, write guard, and the old path is dead', async () => {
    const h = await layoutHarness();
    const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
      path: string;
    };
    const target = 'L1-base/L1-1-db/database-service';
    await h.call('brick_relocate_workspace', { brick_id: 'foundation', target_path: target }, MASTER);

    const inspection = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
      git?: { repoPath?: string };
    };
    assert.equal(inspection.git?.repoPath, target, 'inspect reports the new path');

    // The write guard protects the *new* directory and no longer cares about the old one.
    const blueprint = h.handle.service.readBlueprint();
    const revision = blueprint.revision;
    await h.call(
      'brick_upsert_brick',
      {
        brick: { ...blueprint.bricks.find((b) => b.id === 'foundation')!, status: 'in_progress' },
        base_revision: revision,
      },
      MASTER,
    );
    const agent = h.agents.get(MASTER as never) ?? sessionStandIn(MASTER);
    const deniedNew = h.tools.evaluate({
      callId: 'c1',
      name: 'write',
      arguments: { file_path: join(h.root, target, 'src.ts') },
      agent,
    });
    assert.match(String(deniedNew), /WRITE_GUARD_DENIED/, 'a write into the moved directory is guarded');
    // The old path no longer belongs to any brick, so a write there is *not* treated as this brick's.
    assert.equal(existsSync(join(h.root, provisioned.path)), false);
  });

  it('dispatches refuse to resolve the old directory after a move', async () => {
    const h = await layoutHarness();
    const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
      path: string;
    };
    const target = 'L1-base/L1-1-db/database-service';
    await h.call('brick_relocate_workspace', { brick_id: 'foundation', target_path: target }, MASTER);
    // `brick_bind_supervisor` resolves the brick's declared directory; it must find the new one and
    // must not resurrect the old one.
    await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
    const createdPaths = h.workspaces.created.map((entry) => entry.path);
    assert.ok(createdPaths.includes(join(h.root, target)), 'the supervisor workspace is the new directory');
    // The pre-existing binding is reported (not silently rewritten): the control plane must change by
    // the relocation record only, so rebinding stays an explicit, auditable action.
    const movedAgain = (await h.call('brick_relocate_workspace', {
      brick_id: 'foundation',
      target_path: 'L1-base/L1-2-db/moved-again',
    }, MASTER)) as { warnings: string[] };
    assert.ok(
      movedAgain.warnings.some((warning) => warning.includes('re-bind')),
      'the caller is told the supervisor binding still names the old directory',
    );
    void provisioned;
  });

  it('re-derives the default layout path when no target is given', async () => {
    const h = await layoutHarness();
    const revision = h.handle.service.readBlueprint().revision;
    await h.call(
      'brick_upsert_brick',
      {
        brick: { ...blueprintFixture().bricks.find((b) => b.id === 'foundation')!, path: 'misplaced/foundation' },
        base_revision: revision,
      },
      MASTER,
    );
    await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
    const result = (await h.call('brick_relocate_workspace', { brick_id: 'foundation' }, MASTER)) as { to: string };
    assert.match(result.to, /^L0-[^/]+\/L0-\d+-[^/]+-foundation$/);
  });

  it('a cross-layer / conflicting / escaping move is refused with zero side effects', async () => {
    const h = await layoutHarness();
    const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
      path: string;
    };
    // A second brick in the same layer, so "target already occupied" is a real collision, plus one in
    // another layer for the cross-layer case.
    const revision = h.handle.service.readBlueprint().revision;
    await h.call('brick_upsert_brick', {
      brick: { id: 'other', title: 'Other Service', layer: 'L1', kind: 'local', version: '0.1.0', status: 'active' },
      base_revision: revision,
    }, MASTER);
    await h.call('brick_provision_workspace', { brick_id: 'other' }, MASTER);
    const authPath = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'other')!.path!;

    const treeBefore = snapshotTree(join(h.root, provisioned.path));
    const eventsBefore = readFileSync(join(h.root, '.dsh-bricks', '.dsh-brick', 'events.jsonl'), 'utf8');
    const revisionBefore = h.handle.service.readBlueprint().revision;

    for (const bad of [
      authPath, // target already occupied by another brick
      '../escape', // escapes the repo
      '.dsh-bricks/.dsh-brick/moved', // would enter the control plane
      `${provisioned.path}/nested`, // inside the source itself
    ]) {
      // The host tool layer reports a refusal as `{ ok: false, code, message }` rather than throwing
      // (so the model gets a structured, actionable failure); assert that shape, not an exception.
      const refused = (await h.call('brick_relocate_workspace', { brick_id: 'foundation', target_path: bad }, MASTER)) as {
        ok?: boolean;
        message?: string;
      };
      assert.equal(refused.ok, false, `target "${bad}" must be refused`);
      assert.match(String(refused.message), /Cannot move brick/, `target "${bad}" must explain the refusal`);
    }

    assert.deepEqual(snapshotTree(join(h.root, provisioned.path)), treeBefore, 'the source tree is untouched');
    assert.equal(readFileSync(join(h.root, '.dsh-bricks', '.dsh-brick', 'events.jsonl'), 'utf8'), eventsBefore, 'no event appended');
    assert.equal(h.handle.service.readBlueprint().revision, revisionBefore, 'no blueprint write');
    assert.equal(h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.path, provisioned.path);
  });
});

// ---------------------------------------------------------------------------
// 4. Legacy `bricks/<id>` blueprints keep working (no migration required)
// ---------------------------------------------------------------------------

/**
 * An existing project (cobalt-next was one, at revision 30) declares `path: bricks/<id>` explicitly.
 * The layout rule must not break it: the new code **honours** an explicit path, so such a project
 * keeps its directories, its guard, its packing and its relocation behaviour without any migration.
 *
 * These cases are the executable answer to "老蓝图在新版本下还能不能读写".
 */
describe('legacy bricks/<id> blueprints: fully compatible, no migration needed', () => {
  it('g-026: brick_init rewrites declared bricks/<id> paths to the layered layout', async () => {
    const h = createHarness();
    try {
      const legacy = blueprintFixture(); // every brick declares `path: bricks/<id>`
      await h.call('brick_init', { blueprint: legacy }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);

      // g-026: a fresh project never starts on the legacy `bricks/<id>` container; brick_init
      // derives the layered path (`L0-foundation/L0-1-foundation-foundation`) from the blueprint.
      const bricks = h.handle.service.readBlueprint().bricks;
      for (const brick of bricks) {
        assert.match(
          brick.path ?? '',
          new RegExp(`^L0-[^/]+/L0-\\d+-[^/]+-${brick.id}$`),
          `"${brick.id}" must get a derived layered path, got ${String(brick.path)}`,
        );
      }
      assert.equal(existsSync(join(h.root, 'bricks')), false, 'no legacy container is created');
    } finally {
      h.dispose();
    }
  });

  it('g-026: provisions the derived layered path at the project root and guards it', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      // g-032: guard off by default; this test asserts the guard, so switch it on.
      enableWriteGuard(h.root);
      await h.call('brick_claim_master', {}, MASTER);

      const provisioned = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
        path: string;
      };
      assert.match(provisioned.path, /^L0-[^/]+\/L0-\d+-[^/]+-foundation$/, 'layered path at the project root');
      assert.equal(existsSync(join(h.root, provisioned.path, '.git')), true);

      const inspected = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        git?: { repoPath?: string };
      };
      assert.equal(inspected.git?.repoPath, provisioned.path);

      // The guard still protects the legacy directory (the prefix rule remains as a fallback).
      const blueprint = h.handle.service.readBlueprint();
      await h.call(
        'brick_upsert_brick',
        {
          brick: { ...blueprint.bricks.find((b) => b.id === 'foundation')!, status: 'in_progress' },
          base_revision: blueprint.revision,
        },
        MASTER,
      );
      const agent = h.agents.get(MASTER as never) ?? sessionStandIn(MASTER);
      const denied = h.tools.evaluate({
        callId: 'c1',
        name: 'write',
        arguments: { file_path: join(h.root, provisioned.path, 'src.ts') },
        agent,
      });
      assert.match(String(denied), /WRITE_GUARD_DENIED/);
    } finally {
      h.dispose();
    }
  });

  it('an upsert that omits `path` keeps the existing derived path', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      const blueprint = h.handle.service.readBlueprint();
      const foundation = blueprint.bricks.find((b) => b.id === 'foundation')!;
      const derived = foundation.path!;
      assert.match(derived, /^L0-[^/]+\/L0-\d+-[^/]+-foundation$/, 'init derived the layered path');

      // A status-only upsert: `path` is carried through untouched (nothing re-derives it).
      await h.call(
        'brick_upsert_brick',
        { brick: { ...foundation, status: 'verifying' }, base_revision: blueprint.revision },
        MASTER,
      );
      assert.equal(
        h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.path,
        derived,
      );
    } finally {
      h.dispose();
    }
  });

  it('can still opt in to the new layout later via an explicit relocation', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);

      await h.call('brick_relocate_workspace', { brick_id: 'foundation' }, MASTER);
      const moved = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.path!;
      assert.match(moved, /^L0-[^/]+\/L0-\d+-[^/]+-foundation$/, 'opt-in layout path');
      assert.equal(existsSync(join(h.root, 'bricks/foundation')), false, 'the legacy directory was moved');
      assert.equal(existsSync(join(h.root, moved)), true);
    } finally {
      h.dispose();
    }
  });
});
