/**
 * `host/tests/g014-delivery-paths.test.ts` — nothing g-014 delivered may be lost, and that claim is
 * itself **load-bearing**.
 *
 * Two assertions, in two different currencies:
 *
 * ① **Inventory** — every one of g-014's 17 paths still exists and still contains the content its fix
 *    added (not merely "the file is present": a revert leaves the file and removes the fix, which is
 *    exactly how the 5 `client/` files were lost). Plus a closure check: the real g-014 commit range
 *    must deliver *exactly* these paths, so the inventory cannot drift away from reality unnoticed.
 *
 * ② **Mutation** — the inventory is proved to have teeth by deleting a g-014 file *for real* and
 *    requiring the inventory computation to turn RED, then restoring it byte-for-byte. A guard whose
 *    red state has never been observed is decoration; this suite is where that observation is made
 *    reproducible instead of a one-off shell command in a report.
 *
 * **The inventory** runs on the real tree every run (17 rows, unconditional). The **deletion mutation**
 * runs on a temp copy, also every run, because with the copy there is no reason to sample.
 *
 * **The mutation never touches the working tree** (g-015 att-005, review BLOCK). An earlier revision
 * deleted the real `REPO_ROOT` file and restored it, which is only safe if the file is not being read
 * at the same instant. `node --test` runs files in parallel and six suites `import '../http.ts'`, so
 * deleting `host/http.ts` for that window made a *concurrent* test die with `ERR_MODULE_NOT_FOUND`
 * (and the deferred import inside `findLostDeliveries` die with `ENOENT host/http.ts`). That is a real
 * race, not flakiness: it was reproduced 3 times in 25 runs, while repeated full-suite runs looked
 * green because they are slower and the window is narrow.
 *
 * The fix keeps the *detector* identical and moves the *tree*: the 17 inventory rows are copied into a
 * private `mkdtemp` — the only paths the guard ever reads — and the deletion happens there.
 * `findLostDeliveries` is a pure function of a root, so "delete a file in the copy ⇒ the copy goes
 * red" is the same claim as before, minus the hazard. Because the deletion is now free of
 * concurrency, **every run mutates all 17 rows**: the sample only ever existed to keep the deleted
 * window short, and a sample that can no longer buy anything is a weaker claim than the full pass.
 *
 * The workspace is asserted **unmodified** afterwards (git status byte-for-byte what it was before the
 * pass) instead of "restored by us", and the temp copy is removed in `after` so no snapshot survives.
 *
 * @module host/tests/g014-delivery-paths
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import { G014_FIRST_PARENT, G014_MERGE, G014_PATH_NAMES, G014_PATHS } from './g014-delivery-paths.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
/**
 * Kept because the handoff names it: it used to select the full deletion pass. Every run now mutates
 * all 17 rows, so the variable no longer widens anything — it is read only so a caller that exports
 * it does not silently get a *different* mutation set than this comment claims.
 */
export const FULL = process.env['DSH_G014_GUARD_FULL'] === '1';

/** g-014's history is only resolvable in a git checkout; the built artifact has none. */
function gitAvailable(): boolean {
  try {
    execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--git-dir'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function git(args: readonly string[]): string {
  return execFileSync('git', ['-C', REPO_ROOT, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
}

/**
 * The workspace's own uncommitted state, as `git status --porcelain` prints it.
 *
 * The mutation pass must leave this **identical**, which is the assertion that replaced "we wrote the
 * bytes back ourselves": a test that never writes cannot forget to write back.
 */
function workspaceStatus(): string {
  return execFileSync('git', ['-C', REPO_ROOT, 'status', '--porcelain'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
}

/** Roots created by this suite; removed in `after` so no snapshot outlives the run. */
const SCRATCH_ROOTS: string[] = [];

/**
 * Copy every g-014 path — and nothing else that could matter — into a private temp root.
 *
 * `mkdtemp` under the OS temp dir, not `tmp/` inside the repo: the point of the mutation is that it
 * is invisible to the workspace, and a path under `REPO_ROOT` is only *mostly* invisible. Only the 17
 * inventory rows are copied, so the copy is a faithful stand-in for exactly what the guard reads
 * (`findLostDeliveries` touches `join(root, row.path)` and nothing else).
 *
 * Returns the new root, and gives back the files under it for the byte-for-byte assertions.
 */
function copyDeliveryTree(): { root: string; files: Map<string, Buffer> } {
  const root = mkdtempSync(join(tmpdir(), 'dsh-bricks-g014-guard-'));
  SCRATCH_ROOTS.push(root);
  const files = new Map<string, Buffer>();
  for (const row of G014_PATHS) {
    const source = join(REPO_ROOT, row.path);
    assert.ok(existsSync(source), `${row.path} must exist to be copied into the guard fixture`);
    const bytes = readFileSync(source);
    const target = join(root, row.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    files.set(row.path, bytes);
  }
  return { root, files };
}

after(() => {
  for (const root of SCRATCH_ROOTS.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The full inventory verdict: one line per lost g-014 delivery, empty when nothing was lost.
 *
 * This is the whole guard, deliberately a pure function of the tree so the mutation test can compare
 * "before" and "after a deletion" answers without spawning anything.
 */
function findLostDeliveries(root: string): string[] {
  const lost: string[] = [];
  for (const row of G014_PATHS) {
    const absolute = join(root, row.path);
    if (!existsSync(absolute)) {
      lost.push(`${row.path}: MISSING (g-014 delivered: ${row.delivered})`);
      continue;
    }
    if (row.anchor === '') continue;
    const body = readFileSync(absolute, 'utf8');
    if (!body.includes(row.anchor)) {
      lost.push(`${row.path}: fix REVERTED — anchor ${JSON.stringify(row.anchor)} is gone (g-014 delivered: ${row.delivered})`);
    }
  }
  return lost;
}

/**
 * Delete one path **in the copy**, measure, restore. Returns the number of rows that went red because
 * of the deletion (`>= 1` means the guard noticed).
 *
 * No parking copy, no `tmp/` snapshot, no window in which the workspace is missing a file: the only
 * thing that changes is a temp directory this process owns.
 */
function deleteAndMeasure(root: string, files: Map<string, Buffer>, path: string): number {
  const absolute = join(root, path);
  const before = findLostDeliveries(root);
  const bytes = files.get(path);
  assert.ok(bytes !== undefined, `${path} must be present to be deleted by the guard self-test`);
  try {
    rmSync(absolute);
    const after = findLostDeliveries(root);
    return after.length - before.length;
  } finally {
    writeFileSync(absolute, bytes);
  }
}

describe('g-014 delivery: the 17 paths survive', { skip: !gitAvailable() ? 'git unavailable' : false }, () => {
  it('inventory matches the real g-014 commit range exactly (closed list, 17 paths)', () => {
    const delivered = git(['diff', '--name-only', G014_FIRST_PARENT, G014_MERGE])
      .trim()
      .split('\n')
      .filter(Boolean)
      .sort();
    assert.equal(G014_PATHS.length, 17, 'g-014 delivered 17 paths; the inventory must list all of them');
    assert.deepEqual(
      [...G014_PATH_NAMES].sort(),
      delivered,
      'the inventory drifted from what g-014 actually delivered — update host/tests/g014-delivery-paths.ts in the same commit as the change',
    );
  });

  it('no g-014 file was deleted anywhere in history (diff-filter=D is empty)', () => {
    const deleted = git(['diff', '--diff-filter=D', '--name-only', G014_FIRST_PARENT, 'HEAD'])
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(deleted, [], `g-014 paths deleted since ${G014_FIRST_PARENT}: ${deleted.join(', ')}`);
  });

  it('every g-014 path still exists and still carries the fix it added', () => {
    assert.deepEqual(findLostDeliveries(REPO_ROOT), []);
  });
});

describe('g-014 delivery: the guard is load-bearing', { skip: !gitAvailable() ? 'git unavailable' : false }, () => {
  it('deleting each of the 17 g-014 files (in a temp copy) turns the guard RED', () => {
    // The baseline must be green, otherwise "red after deletion" proves nothing about the detector.
    assert.deepEqual(findLostDeliveries(REPO_ROOT), [], 'baseline must be green before the mutation pass');
    const statusBefore = workspaceStatus();

    const { root, files } = copyDeliveryTree();
    // The copy is a faithful stand-in: the same guard, run against it, is green before any deletion.
    assert.deepEqual(findLostDeliveries(root), [], 'the copied tree must be green before the mutation pass');

    const survived: string[] = [];
    for (const path of G014_PATH_NAMES) {
      const delta = deleteAndMeasure(root, files, path);
      if (delta < 1) survived.push(path);
    }
    assert.deepEqual(
      survived,
      [],
      `deleting these g-014 paths did NOT turn the guard red (guard is decorative for them): ${survived.join(', ')}`,
    );

    // Restored in the copy: each row is green again, byte-for-byte.
    assert.deepEqual(findLostDeliveries(root), [], 'the mutation pass must restore every file in the copy');
    for (const [path, bytes] of files) {
      assert.ok(readFileSync(join(root, path)).equals(bytes), `${path} was not restored byte-for-byte in the copy`);
    }

    // ...and the workspace itself was never part of the experiment. This is the review's BLOCK: a
    // concurrent suite must never observe a g-014 file missing, so nothing here may write to REPO_ROOT.
    assert.equal(workspaceStatus(), statusBefore, 'the mutation pass must not modify the workspace');
    for (const [path, bytes] of files) {
      assert.ok(readFileSync(join(REPO_ROOT, path)).equals(bytes), `${path} in the workspace changed during the pass`);
    }
  });

  it('deleting a fix *inside* a file turns the guard RED (anchor, not mere existence)', () => {
    const target = 'client/api.ts';
    const { root } = copyDeliveryTree();
    const absolute = join(root, target);
    const bytes = readFileSync(absolute);
    writeFileSync(absolute, bytes.toString('utf8').replace('candidate.call(globalThis', 'candidate.call(window'));
    const lost = findLostDeliveries(root);
    assert.equal(lost.length, 1, `expected exactly one finding, got: ${lost.join(' | ')}`);
    assert.match(lost[0]!, /client\/api\.ts: fix REVERTED/);
    // The real file was never edited; only the copy carried the mutation.
    assert.ok(readFileSync(join(REPO_ROOT, target)).equals(bytes), `${target} in the workspace must be untouched`);
  });

  it('the mutation pass leaves no temp snapshot behind (workspace tmp/ and the OS copy are both clean)', () => {
    // Where the pre-att-005 revision parked deleted bytes. Nothing writes there now, so its absence is
    // the assertion — a leftover here means the mutation moved back into the workspace.
    assert.equal(existsSync(join(REPO_ROOT, 'tmp', 'g014-guard-snapshot')), false);
    const { root } = copyDeliveryTree();
    assert.ok(root.startsWith(tmpdir()), 'the guard fixture must live outside the workspace');
    assert.equal(root.startsWith(REPO_ROOT), false);
  });
});
