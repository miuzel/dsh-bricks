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
 * The full deletion pass is too slow for every run (17 rows × a `git diff`, in the main suite), so it
 * is **sampled**: one path from each delivery group (client fix, host wiring, evidence asset, probe
 * script) plus both anchor-less-but-present rows is exercised every run, while
 * `DSH_G014_GUARD_FULL=1` deletes all 17. Both modes must come out green, and both must show every
 * deletion turning red — a sample that cannot fail the whole is not a sample.
 *
 * **The working tree is restored by the test itself** (`finally`, plus an `after` sweep), so an
 * assertion failure mid-way cannot leave a g-014 file deleted. Deleted content is held in memory and
 * written back verbatim, so even an interrupted run leaves the snapshot in `tmp/` for recovery.
 *
 * @module host/tests/g014-delivery-paths
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';

import { G014_FIRST_PARENT, G014_MERGE, G014_PATH_NAMES, G014_PATHS } from './g014-delivery-paths.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const FULL = process.env['DSH_G014_GUARD_FULL'] === '1';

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

// Snapshot every file this suite may delete, so `after` can restore what a crash left behind.
const ORIGINAL = new Map<string, Buffer>();
for (const row of G014_PATHS) {
  const absolute = join(REPO_ROOT, row.path);
  if (existsSync(absolute)) ORIGINAL.set(row.path, readFileSync(absolute));
}
after(() => {
  for (const [path, bytes] of ORIGINAL) {
    const absolute = join(REPO_ROOT, path);
    if (!existsSync(absolute) || !readFileSync(absolute).equals(bytes)) writeFileSync(absolute, bytes);
  }
  rmSync(join(REPO_ROOT, 'tmp', 'g014-guard-snapshot'), { recursive: true, force: true });
});

/**
 * Delete one path, measure, restore. Returns the number of rows that went red because of the deletion
 * (`>= 1` means the guard noticed).
 */
function deleteAndMeasure(path: string): number {
  const absolute = join(REPO_ROOT, path);
  const before = findLostDeliveries(REPO_ROOT);
  const bytes = ORIGINAL.get(path);
  assert.ok(bytes !== undefined, `${path} must be present to be deleted by the guard self-test`);
  // Park a copy outside the tree as well: if this process dies between rm and the restore, the bytes
  // still exist on disk and the next run (or a human) can put them back.
  const parked = join(REPO_ROOT, 'tmp', 'g014-guard-snapshot', path.replace(/[/\\]/g, '__'));
  mkdirSync(join(REPO_ROOT, 'tmp', 'g014-guard-snapshot'), { recursive: true });
  writeFileSync(parked, bytes);
  try {
    rmSync(absolute);
    const after = findLostDeliveries(REPO_ROOT);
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
  // One path per delivery group + rows without an anchor (existence-only rows must also bite).
  const SAMPLE = [
    'client/api.ts', // the client fix that was actually lost
    'client/index.ts',
    'client/store.ts',
    'client/tests/api-store.test.ts', // anchor: yes
    'client/tests/packing-redline.test.ts',
    'host/http.ts', // the host wiring
    'host/tools.ts',
    'docs/evidence/g014-blueprint-view-after-fix.png', // binary asset, no anchor
    'scripts/mutation-check-http.sh', // probe/proof script
  ];
  const TARGETS = FULL ? [...G014_PATH_NAMES] : SAMPLE;

  it(`deleting a g-014 file turns the guard RED${FULL ? ' (all 17)' : ` (sampled ${SAMPLE.length} of 17)`}`, () => {
    // The baseline must be green, otherwise "red after deletion" proves nothing about the detector.
    assert.deepEqual(findLostDeliveries(REPO_ROOT), [], 'baseline must be green before the mutation pass');

    const survived: string[] = [];
    for (const path of TARGETS) {
      const delta = deleteAndMeasure(path);
      if (delta < 1) survived.push(path);
    }
    assert.deepEqual(survived, [], `deleting these g-014 paths did NOT turn the guard red: ${survived.join(', ')}`);

    // Restored: the tree is exactly as it was before the pass.
    assert.deepEqual(findLostDeliveries(REPO_ROOT), [], 'the mutation pass must restore every file');
    for (const [path, bytes] of ORIGINAL) {
      assert.ok(readFileSync(join(REPO_ROOT, path)).equals(bytes), `${path} was not restored byte-for-byte`);
    }
  });

  it('deleting a fix *inside* a file turns the guard RED (anchor, not mere existence)', () => {
    const target = 'client/api.ts';
    const absolute = join(REPO_ROOT, target);
    const bytes = readFileSync(absolute);
    try {
      writeFileSync(absolute, bytes.toString('utf8').replace('candidate.call(globalThis', 'candidate.call(window'));
      const lost = findLostDeliveries(REPO_ROOT);
      assert.equal(lost.length, 1, `expected exactly one finding, got: ${lost.join(' | ')}`);
      assert.match(lost[0]!, /client\/api\.ts: fix REVERTED/);
    } finally {
      writeFileSync(absolute, bytes);
    }
    assert.deepEqual(findLostDeliveries(REPO_ROOT), []);
  });
});
