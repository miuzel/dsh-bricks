#!/usr/bin/env node
/**
 * `scripts/publish-dist.mjs` — atomic publication of a staged half into `dist/`.
 *
 * ## Why a separate program (and why the swap, not entry-by-entry renames)
 *
 * `dist/` is read by a **live** cordis host on every tool call, and that reader never coordinates with
 * the build. The previous publisher walked the tree entry by entry (`mv dist/x …; mv staged/x dist/x`
 * per entry, then `rm -rf` the leftovers), so the reader could observe a *half-swapped* tree. Measured
 * in g-015 att-007 with a 2 ms sampler over concurrent builds: `missing:["host.js"]`,
 * `missing:["cordis.patch.yml"]`, and review's `missing:["dist/client.js"]`. Adding the repo-level lock
 * (see below) removed every *interleaving* failure, but the sampler still caught those transient
 * absent entries, because a single in-place publisher is not atomic **by itself**: a reader that does
 * not take the lock still lands between two renames. The window is microseconds, and it is a
 * correctness window, not a scheduling accident.
 *
 * So publication is now a directory swap: the next tree is materialised completely in `.dist-next.*`,
 * then two consecutive `renameSync` calls move `dist` aside and the new tree into place. POSIX rename
 * is atomic, so the only observable anomaly is "the whole directory is momentarily absent" — never
 * "some entries are absent". A reader holding a shared `flock` on `.dist.lock` never sees even that.
 *
 * ## The two layers
 *
 * - **Writers serialise**: `--lock=-x` takes an exclusive `flock` on `.dist.lock`, so two builds never
 *   interleave their read-modify-write of `dist/` (review's `mv: cannot stat 'dist/cordis.patch.yml'`).
 * - **Readers see a consistent tree**: `--lock=-s` takes it shared. A reader that does take the lock
 *   waits out a publish and then reads the fully swapped tree; a reader that does not is still safe
 *   because of the atomic swap.
 *
 * `flock` is crash-safe by construction: the lock lives on an open fd, so the kernel drops it when the
 * holder dies — SIGKILL included. A leftover `.dist.lock` file is inert and `.gitignore`d.
 *
 * ## What the swap must preserve (these are contracts, not conveniences)
 *
 * - `--keep` names entries this caller does **not** own (`client.js`, `package.json`): they are carried
 *   into the new tree via hard links, never copied and never dropped. That is how the two halves share
 *   one `dist/` without stepping on each other.
 * - `--expect` is the caller's complete host-side set. After the swap the live host-side set must equal
 *   it exactly: a missing entry means this publish lost something, an extra one means stale residue
 *   survived. Either is a hard failure (exit 2) — the live tree is the user profile's, so it fails loud.
 * - Stale host-side residue of the previous product is *not* carried over (it is not in the new tree),
 *   which is the "set replacement" half of the promise.
 * - `--inject-loss` is a test-only fault-injection hook: it deletes named staged entries **before** the
 *   swap, so the post-publish set check can be proven to fail on the "too few" direction independently
 *   (review note N4: that direction is unreachable in normal operation).
 *
 * Usage:
 *   node scripts/publish-dist.mjs --dist=dist --stage=.dist-stage.XXXX [--lock=-x|-s|none] \
 *        [--keep=client.js,package.json] [--expect=host.js,prompts,…] [--inject-loss=host.js]
 *
 * Exit codes: 0 published · 1 error (live tree left/restored intact) · 2 post-publish set mismatch.
 */

import { cpSync, existsSync, linkSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const argv = process.argv.slice(2);
function arg(name, fallback = '') {
  const prefix = `--${name}=`;
  const hit = argv.find((value) => value.startsWith(prefix));
  return hit === undefined ? fallback : hit.slice(prefix.length);
}

const DIST = resolve(arg('dist', 'dist'));
const STAGE = resolve(arg('stage'));
const REPO_ROOT = dirname(DIST);
const LOCK_PATH = join(REPO_ROOT, '.dist.lock');
const LOCK_MODE = arg('lock', '-x');
// Default `--keep` is the union of both halves: the half that is not being published must survive
// untouched. `build-host.sh` narrows it to `client.js,package.json` on purpose — for the host half,
// dropping the client half's stale residue is part of the set-replacement contract.
//
// `host.js` is in the default because a client publish in a **fresh** tree (host half not built yet)
// carries nothing over, and the client model load needs `host.js` — the same guarantee the old
// in-place publisher gave by simply never touching it.
const DEFAULT_KEEP = 'client.js,package.json,host.js,prompts,script-templates,cordis.patch.yml';
const keep = new Set(arg('keep', DEFAULT_KEEP).split(',').filter(Boolean));
const expect = new Set(arg('expect').split(',').filter(Boolean));
const injectLoss = arg('inject-loss').split(',').filter(Boolean);
const nonce = `${process.pid}.${Date.now()}`;
const NEXT = join(REPO_ROOT, `.dist-next.${nonce}`);
const PREV = join(REPO_ROOT, `.dist-prev.${nonce}`);

/** Sorted names in `dir` (empty when it does not exist). */
function entriesOf(dir) {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

// ── flock(2) via flock(1) ─────────────────────────────────────────────────────────────────────────
// Node has no flock binding, and the build scripts already require `flock` (util-linux). We spawn one
// helper that takes the lock and then blocks in `cat`; the lock is released the moment we close its
// stdin or it dies. Acquisition is communicated by a 5-byte token the helper writes **after** flock
// returns, so it can only appear once the lock is really held (a token written unconditionally would
// be indistinguishable from a leftover one).
const ACQUIRED_TOKEN = 'LOCKED';
// `flock -w 120` bounds the wait: a wedged holder cannot hang a build forever. The fd is inherited by
// the `cat` that keeps the helper alive, which is exactly what holds the lock.
const LOCK_HELPER = String.raw`
  exec 9>>"$1" || exit 3
  flock -w 120 "$2" 9 || exit 1
  printf 'LOCKED\n'
  cat >/dev/null
`;

async function withLock(mode, body) {
  if (mode === 'none' || mode === '') return body();
  const { spawn } = await import('node:child_process');
  const child = spawn('bash', ['-c', LOCK_HELPER, 'flock-helper', LOCK_PATH, mode], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let seen = '';
  const token = await new Promise((done) => {
    child.stdout.on('data', (chunk) => {
      seen += chunk.toString();
      if (seen.includes(ACQUIRED_TOKEN)) done(true);
    });
    child.on('exit', () => done(false));
  });
  if (!token) {
    child.stdin.destroy();
    throw new Error(`无法获取 dist 发布锁（${LOCK_PATH}）`);
  }
  try {
    return await body();
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
  }
}

// ── staging and swapping ─────────────────────────────────────────────────────────────────────────
function stageNextTree(stagedNames) {
  rmSync(NEXT, { recursive: true, force: true });
  cpSync(STAGE, NEXT, { recursive: true, verbatimSymlinks: true });
  for (const name of entriesOf(DIST)) {
    if (stagedNames.has(name) || !keep.has(name)) continue;
    try {
      // Hard link: the carried-over entry is the same inode, so the new tree is complete instantly and
      // an untouched `client.js` costs nothing to keep.
      linkSync(join(DIST, name), join(NEXT, name));
    } catch {
      cpSync(join(DIST, name), join(NEXT, name), { recursive: true, verbatimSymlinks: true });
    }
  }
  for (const lost of injectLoss) {
    if (existsSync(join(NEXT, lost))) {
      process.stderr.write(`⚠️  故障注入：发布前删除 dist/${lost}（模拟条目丢失）\n`);
      rmSync(join(NEXT, lost), { recursive: true, force: true });
    }
  }
}

/**
 * Swap the staged tree in, **always** preserving whatever was live.
 *
 * The previous tree is renamed — not copied — and then discarded by the caller. Discarding it is the
 * part that can run long (it is a whole tree), so it happens after the new tree is already live.
 * Returns whether a previous `dist/` existed.
 */
function swap() {
  rmSync(PREV, { recursive: true, force: true });
  const hadLive = existsSync(DIST);
  if (hadLive) renameSync(DIST, PREV);
  try {
    renameSync(NEXT, DIST);
  } catch (error) {
    if (hadLive) renameSync(PREV, DIST);
    throw error;
  }
  return hadLive;
}

/**
 * Delete the previous tree **after** the swap. This is the long tail of a publish and it must not sit
 * inside the critical section: on a fresh tree (`.dist-next` filled with hard links) removal is cheap,
 * but a run that turns hard links into copies would make it an O(tree) unlink storm during which every
 * other build is blocked — and, worse, `dist.next` carries the **union** of both halves, so a caller
 * that publishes without `--expect` would briefly expose entries it did not produce. Callers that need
 * an exact set pass `--expect` and are validated *before* the swap.
 */
function discardPrevious(hadLive) {
  if (!hadLive) return;
  awaitableDefer(() => rmSync(PREV, { recursive: true, force: true }));
}

/** Run `fn` after the current microtask queue, without pulling in a timer. */
function awaitableDefer(fn) {
  queueMicrotask(() => {
    try {
      fn();
    } catch {
      // Best effort: a leftover `.dist-prev.*` is gitignored and harmless.
    }
  });
}

async function main() {
  if (!existsSync(STAGE) || !statSync(STAGE).isDirectory()) {
    process.stderr.write(`❌ 发布失败：暂存目录不存在 ${STAGE}\n`);
    return 1;
  }
  const staged = new Set(readdirSync(STAGE));
  // Stale host-side residue: present now, owned by us (not `keep`), and not in this release's set.
  // Stale host-side residue actually dropped: present before, owned by us (not carried over), and
  // absent from this release's staged set. Carried-over keep entries are not "cleaned".
  const stale = entriesOf(DIST).filter((name) => !keep.has(name) && !staged.has(name));

  const outcome = await withLock(LOCK_MODE, () => {
    stageNextTree(staged);
    const nextNames = entriesOf(NEXT);
    // Validate the **staged tree itself** against the caller's set assertion before the swap. A
    // set defect is knowable without touching the live tree, so it must never cost the user a publish:
    // the previous tree is left exactly as it was, and the failure is reported against the staged set
    // (with the same "too few / too many" split the post-swap check uses).
    if (expect.size > 0) {
      const expected = [...expect].sort();
      // `--expect` is the caller's own set: entries that round-tripped through `--keep` (the other
      // half's product, which is *supposed* to be there) are not this publish's business to authorise,
      // and are not "extra". Both check points apply the same rule.
      const owned = (name) => !keep.has(name);
      const missing = expected.filter((name) => !nextNames.includes(name));
      const extra = nextNames.filter((name) => owned(name) && !expected.includes(name));
      if (missing.length > 0 || extra.length > 0) {
        process.stderr.write('❌ 发布前对账失败：待发布条目集合与本次产物集合不相等（dist/ 未改动）。\n');
        for (const name of missing) process.stderr.write(`   - ${name}（本次产物缺失）\n`);
        for (const name of extra) process.stderr.write(`   + ${name}（不属于本次产物）\n`);
        rmSync(NEXT, { recursive: true, force: true });
        return 2;
      }
    }
    const hadLive = swap();
    // Release the lock first: the previous tree is off the live path and may be deleted at leisure.
    return hadLive;
  });
  if (outcome === 2) return 2;
  discardPrevious(outcome);

  // Reconciliation runs **after** the atomic swap: the live tree is already consistent, so a failure
  // here reports a real set defect rather than leaving the user with half a profile. `--keep` only says
  // "do not overwrite this entry"; `--expect` is what must be present, kept entries included, so the
  // caller can assert both halves of the release together.
  const live = entriesOf(DIST);
  if (stale.length > 0) process.stderr.write(`cleaned: ${stale.join(',')}\n`);
  if (expect.size > 0) {
    const expected = [...expect].sort();
    const owned = (name) => !keep.has(name);
    const missing = expected.filter((name) => !live.includes(name));
    const extra = live.filter((name) => owned(name) && !expected.includes(name));
    if (missing.length > 0 || extra.length > 0) {
      process.stderr.write('❌ 发布后对账失败：dist/ 的宿主侧条目与本次产物集合不相等。\n');
      for (const name of missing) process.stderr.write(`   - ${name}（本次产物缺失）\n`);
      for (const name of extra) process.stderr.write(`   + ${name}（陈旧残留未被清理）\n`);
      return 2;
    }
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  process.stderr.write(`❌ 发布失败：${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  // The staged tree has been moved; NEXT is normally gone already.
  rmSync(NEXT, { recursive: true, force: true });
}
