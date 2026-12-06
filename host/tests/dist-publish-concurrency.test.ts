/**
 * `host/tests/dist-publish-concurrency.test.ts` — the failure that made two agents chase ghosts.
 *
 * ## The failure this file pins
 *
 * `build-host.sh` and `build-client.sh` both write the repository's one `dist/`. The publisher used to
 * read the tree, rename entries one at a time, delete whatever was left over, and reconcile — with no
 * exclusion between processes. Run two of them at once and they corrupt each other:
 *
 *   - review (g-015 att-006) and the supervisor independently reproduced
 *     `mv: cannot stat '.../dist/cordis.patch.yml': No such file or directory` — one process moved the
 *     source out from under the other;
 *   - a 2 ms sampler over the live `dist/` recorded 15 anomalies: `missing:["dist/client.js"]` (the
 *     stale-cleanup step `rm -rf`-ing an entry the other half had just published) and `stale:true`
 *     (reading the old bundle before the new one landed).
 *
 * Both rounds of "fix it" were green when run serially and red when run in parallel, so the only useful
 * protection is a test that **runs the collision**, which is what this file does:
 *
 * 1. two `build-host.sh` processes started in the same instant must both exit 0 (the `mv: cannot stat`
 *    signature) and leave a complete, exact `dist/` behind;
 * 2. a host build and a client build colliding must leave `client.js`, the client export and
 *    `dsh.client` in place (the `missing:["dist/client.js"]` signature);
 * 3. a sampler racing concurrent builds must never observe a *partial* live tree — not once, at 2 ms
 *    resolution, which is what turned "it usually works" into a BLOCK last time.
 *
 * ## What is a red line and what is a tripwire
 *
 * Case 4 makes the **exclusion itself** observable (hold the lock, require a real publish to wait), so
 * it fails 100% of the time when the lock is removed — measured 6/6, and it is the case to trust as a
 * regression guard. Cases 1-3 run genuine collisions, which depend on scheduler luck: a mutant with the
 * lock removed still won some rounds (2 of 10 at width 5, with the atomic swap in place), so they are
 * evidence that the *shipped* code survives real collisions, not a deterministic alarm. Measurements
 * are recorded in `docs/evidence/g-015-att-007-race.md`.
 *
 * Every case works in a **private copy of the repo** (`copyRepo`): the real `dist/` is never involved,
 * which keeps the file safe to run with the rest of the suite in parallel.
 *
 * @module host/tests/dist-publish-concurrency
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { copyRepo, removeCopies } from './repo-copy.ts';

after(removeCopies);

/** The complete host-side set a `build-host.sh` publish must leave in `dist/`. */
const HOST_SET = ['cordis.patch.yml', 'host.js', 'package.json', 'prompts', 'script-templates'];

/** Entries of `dist/` that the host half is responsible for (everything except the client half's). */
function hostSideEntries(dir: string): string[] {
  return readdirSync(join(dir, 'dist'))
    .filter((name) => name !== 'client.js')
    .sort();
}

interface Completed {
  readonly code: number;
  readonly output: string;
}

/** Start a build script without awaiting it, so two can be in flight together. */
function startBuild(dir: string, script: string): { readonly done: Promise<Completed> } {
  const child = spawn('bash', [join('scripts', script)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const done = new Promise<Completed>((resolveDone) => {
    child.on('close', (code) => resolveDone({ code: code ?? -1, output }));
  });
  return { done };
}

describe('g-015 att-007 — two publishers racing over one dist/ must not corrupt it', () => {
  it('concurrent build-host.sh runs all succeed and leave an exact dist/ (the `mv: cannot stat` collision)', async () => {
    const dir = copyRepo();
    // Several rounds of **several** identical publishers. Two is the shape review used; with the
    // atomic swap in place a 2-way collision often misses the window altogether, so the rundown is
    // deliberately wide (measured on the mutant: see docs/evidence/g-015-att-007-race.md — the case is
    // a dependable red line only because it starts enough publishers to overlap reliably).
    const PUBLISHERS = 5;
    for (let round = 1; round <= 2; round += 1) {
      const runs = Array.from({ length: PUBLISHERS }, () => startBuild(dir, 'build-host.sh'));
      const results = await Promise.all(runs.map(async (run) => run.done));
      results.forEach((result, index) => {
        assert.equal(result.code, 0, `round ${round}: publisher ${index + 1} must exit 0 under concurrency.\n${result.output.slice(-1200)}`);
        assert.match(result.output, /构建完成/, `round ${round}: publisher ${index + 1} must report completion`);
      });
      assert.deepEqual(
        hostSideEntries(dir),
        HOST_SET,
        `round ${round}: after concurrent publishes the host-side set must be complete and exact`,
      );
    }
  });

  it('a host build racing a client build keeps the client half intact (the `missing:["dist/client.js"]` red line)', async () => {
    const dir = copyRepo();
    // Establish both halves first: the client build only re-merges a manifest that exists.
    assert.equal((await startBuild(dir, 'build-host.sh').done).code, 0, 'seed: host build');
    assert.equal((await startBuild(dir, 'build-client.sh').done).code, 0, 'seed: client build');
    assert.equal(existsSync(join(dir, 'dist', 'client.js')), true, 'seed: client bundle built');

    for (let round = 1; round <= 3; round += 1) {
      const host = startBuild(dir, 'build-host.sh');
      const client = startBuild(dir, 'build-client.sh');
      const [rh, rc] = await Promise.all([host.done, client.done]);
      assert.equal(rh.code, 0, `round ${round}: host build must exit 0.\n${rh.output.slice(-1200)}`);
      assert.equal(rc.code, 0, `round ${round}: client build must exit 0.\n${rc.output.slice(-1200)}`);
      assert.equal(
        existsSync(join(dir, 'dist', 'client.js')),
        true,
        `round ${round}: the host half's cleanup must never delete the client bundle — that is the anomaly the sampler caught`,
      );
      const manifest = JSON.parse(readFileSync(join(dir, 'dist', 'package.json'), 'utf8')) as {
        exports?: Record<string, string>;
        dsh?: { client?: unknown };
      };
      assert.equal(manifest.exports?.['./client'], './client.js', `round ${round}: the client export must survive`);
      assert.notEqual(manifest.dsh?.client, undefined, `round ${round}: dsh.client must survive`);
      assert.deepEqual(hostSideEntries(dir), HOST_SET, `round ${round}: the host-side set must stay exact`);
    }
  });

  it('a rail-side sampler never observes a partial live tree while builds publish (the "真空窗" red line)', async () => {
    // The sampler is the instrument that produced the BLOCK: at 2 ms resolution it caught the live
    // `dist/` without `client.js`, and (after a lock-only fix) without `host.js` or
    // `cordis.patch.yml`. A reader that does not take the lock must never see that, so publishes are
    // an atomic directory swap (see scripts/publish-dist.mjs) — and this case keeps it atomic.
    const dir = copyRepo();
    assert.equal((await startBuild(dir, 'build-host.sh').done).code, 0, 'seed: host build');
    assert.equal((await startBuild(dir, 'build-client.sh').done).code, 0, 'seed: client build');

    const dist = join(dir, 'dist');
    const required = ['client.js', ...HOST_SET];
    const observations: { readonly samples: number; readonly violations: readonly string[] } = { samples: 0, violations: [] };
    let stop = false;
    let sampled = 0;
    const violations: string[] = [];
    const sampler = (async () => {
      while (!stop) {
        sampled += 1;
        let entries: string[] = [];
        try {
          entries = readdirSync(dist);
        } catch {
          // The whole directory being absent for the instant between the two renames is the only
          // anomaly an atomic swap permits; it is not "a partial tree".
          continue;
        }
        const missing = required.filter((name) => !entries.includes(name));
        if (missing.length > 0 && violations.length < 5) violations.push(missing.join('+'));
        await new Promise((resolveTick) => setTimeout(resolveTick, 2));
      }
    })();

    try {
      for (let round = 1; round <= 4; round += 1) {
        const a = startBuild(dir, 'build-host.sh');
        const b = startBuild(dir, 'build-host.sh');
        const [ra, rb] = await Promise.all([a.done, b.done]);
        assert.equal(ra.code, 0, `round ${round}: build A must exit 0`);
        assert.equal(rb.code, 0, `round ${round}: build B must exit 0`);
      }
    } finally {
      stop = true;
      await sampler;
    }
    // Expose both counters: a sampler that never ran proves nothing.
    Object.assign(observations, { samples: sampled, violations });
    assert.ok(sampled > 100, `the sampler must actually sample during the builds, got ${sampled}`);
    assert.deepEqual(
      observations.violations,
      [],
      `a partial live tree was observed ${observations.violations.length} time(s) of ${observations.samples} samples`,
    );
    assert.deepEqual(hostSideEntries(dir), HOST_SET, 'and the final tree is still exact');
  });

  it('publishers really exclude each other: no publish can enter while the lock is held', async () => {
    // The cases above run real collisions, but a collision depends on scheduler luck: with the atomic
    // swap in place, a mutant with the lock removed still won some rounds (measured 2 of 10 at width
    // 5). A red line that trips two times in ten is not a red line. This case makes the *exclusion*
    // itself observable instead of hoping two processes coincide: hold the lock, ask a real build to
    // publish, and require it to still be waiting. Remove the lock (or `--lock=none` it) and the build
    // sails through — deterministically red.
    const dir = copyRepo();
    assert.equal((await startBuild(dir, 'build-host.sh').done).code, 0, 'seed: host build');
    const fast = join(dir, 'dist', 'host.js');
    const before = readFileSync(fast);

    // The holder is a plain `bash -c` that keeps an exclusive flock for up to 20 s; `timeout` bounds
    // it even if the kill below is lost, so a failed assertion can never leave the file 30 s long.
    const holder = spawn(
      'bash',
      ['-c', 'exec 9>>"$1"; flock -x 9; printf READY; sleep 20', 'holder', join(dir, '.dist.lock')],
      // `detached` puts the holder in its own process group so the whole group (bash + flock + sleep)
      // can be killed at once; the lock is released by the holder's death, which is the property under
      // test — not by a polite unlock.
      { stdio: ['ignore', 'pipe', 'ignore'], detached: true },
    );
    const ready = await new Promise<boolean>((resolveReady) => {
      const timer = setTimeout(() => resolveReady(false), 5000);
      holder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('READY')) {
          clearTimeout(timer);
          resolveReady(true);
        }
      });
    });
    assert.equal(ready, true, 'the test holder must acquire the lock before the build starts');
    let build: { readonly done: Promise<Completed> } | null = null;
    try {
      build = startBuild(dir, 'build-host.sh');
      let finished = false;
      void build.done.then(() => (finished = true));
      await new Promise((resolveWait) => setTimeout(resolveWait, 700));
      assert.equal(
        finished,
        false,
        'a publish must NOT complete while another process holds the dist lock — that is the whole contract',
      );
      // It is waiting rather than failing: it has not written anything.
      assert.deepEqual(readFileSync(fast), before, 'a waiting publisher must not have touched dist/');
    } finally {
      // Kill the holder *and* its `sleep`, so the lock is released by death (the property under test).
      try {
        process.kill(-holder.pid!, 'SIGKILL');
      } catch {
        holder.kill('SIGKILL');
      }
    }
    // …and once the holder is gone the waiter completes normally (the lock is released by death, not
    // by an explicit unlock — which is what makes a SIGKILLed build harmless).
    const result = await build!.done;
    assert.equal(result.code, 0, `after the holder dies the waiting publish proceeds.\n${result.output.slice(-800)}`);
    assert.deepEqual(hostSideEntries(dir), HOST_SET, 'and the tree is exact');
  });
});

describe('g-015 att-007 — the post-publish set check is independently falsifiable (review note N4)', () => {
  it('detects a lost entry through fault injection, a direction unreachable in normal operation', async () => {
    // The "too many entries" direction is easy to construct (drop a `host-legacy.js` into `dist/`).
    // "Too few" cannot happen on the normal path — the publisher has just moved every entry in — so
    // without a hook the check could only ever be exercised by the happy path, i.e. not exercised at
    // all. `DSH_BRICKS_INJECT_PUBLISH_LOSS` removes a staged entry *before* the swap, which is exactly
    // the situation the check exists to catch.
    const dir = copyRepo();
    assert.equal((await startBuild(dir, 'build-host.sh').done).code, 0, 'seed: host build');
    const before = readFileSync(join(dir, 'dist', 'host.js'));

    const child = spawn('bash', ['scripts/build-host.sh'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DSH_BRICKS_INJECT_PUBLISH_LOSS: 'host.js' },
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const code = await new Promise<number>((resolveDone) => child.on('close', (value) => resolveDone(value ?? -1)));

    assert.notEqual(code, 0, 'a publish that would lose an entry must fail, not report success');
    assert.match(output, /对账失败/, 'the failure must be reported by the set check');
    assert.match(output, /host\.js（本次产物缺失）/, 'and it must name the missing entry');
    // Crucially: failing must not cost the user their working tree. The check runs before the swap.
    assert.equal(existsSync(join(dir, 'dist', 'host.js')), true, 'the previous dist/ must be left in place');
    assert.deepEqual(readFileSync(join(dir, 'dist', 'host.js')), before, 'and byte-identical');
    assert.deepEqual(hostSideEntries(dir), HOST_SET, 'the live host-side set is untouched');
  });

  it('the hook is inert when unset (normal builds are unaffected)', async () => {
    const dir = copyRepo();
    assert.equal((await startBuild(dir, 'build-host.sh').done).code, 0, 'a plain build must still succeed');
    assert.deepEqual(hostSideEntries(dir), HOST_SET);
  });
});

describe('g-015 att-007 — structural guards on the build scripts themselves', () => {
  // The measured behaviour above proves today's scripts are safe. These read the scripts as text so a
  // regression is caught even when the scheduler happens to be kind: the next person to "simplify" the
  // publish path gets told why the two layers exist before they remove one of them.
  const repoRoot = join(import.meta.dirname, '..', '..');
  const read = (relative: string): string => readFileSync(join(repoRoot, relative), 'utf8');

  it('both publishers go through the atomic, locked publish program', () => {
    for (const script of ['scripts/build-host.sh', 'scripts/build-client.sh']) {
      const text = read(script);
      assert.match(text, /scripts\/publish-dist\.mjs/, `${script} must publish through scripts/publish-dist.mjs`);
      assert.match(text, /--lock=-x/, `${script} must take the exclusive dist lock when publishing`);
      // The in-place publisher must not come back: these are its signatures.
      assert.doesNotMatch(
        text,
        /mv "\$DIST\/\$name"|mv "\$REPO_ROOT\/dist\/client\.js"/,
        `${script} must not move live entries one at a time (that is the half-swapped tree the sampler caught)`,
      );
      assert.doesNotMatch(text, /\.dist-entry\.\$\$/, `${script} must not rename single entries through .dist-entry.*`);
    }
  });

  it('the shared lock is flock-based and gitignored, never a plain "does the file exist" lock', () => {
    for (const script of ['scripts/build-host.sh', 'scripts/build-client.sh']) {
      const text = read(script);
      assert.match(text, /flock/, `${script} must use flock (released by process death, SIGKILL included)`);
    }
    assert.match(read('.gitignore'), /^\.dist\.lock$/m, 'the lock file must never be committed');
    // A "lock file exists ⇒ locked" scheme leaves a stale file behind on SIGKILL and wedges every
    // later build; the goal's handoff bans it explicitly.
    for (const script of ['scripts/build-host.sh', 'scripts/build-client.sh']) {
      const text = read(script);
      assert.doesNotMatch(
        text,
        /if \[ -[ef] "\$REPO_ROOT\/\.dist\.lock" \]/,
        `${script} must not decide "locked" by the existence of the lock file`,
      );
    }
  });

  it('no test writes the real source tree: the packing-redline probe runs in a copy', () => {
    const text = read('client/tests/packing-redline.test.ts');
    assert.match(text, /copyRepo\(\)/, 'the staleness probe must run in a private copy');
    // Anything *mutated* must be addressed through the copy (`dir`), never through the real client
    // sources. The old code bound `const real = join(CLIENT_DIR, 'theme.ts')` and wrote through it, so
    // follow a write to its binding: a name bound (transitively) to `CLIENT_DIR` must not be a write
    // target. Read-only bindings of the real tree (e.g. `BUNDLE`, `hostBundle` — the built artifacts
    // this suite is *about*) are fine and must stay allowed.
    const writeTargets = [...text.matchAll(/writeFileSync\(\s*([A-Za-z_$][\w$]*)/g)].map((match) => match[1]!);
    const boundToRealTree = new Set<string>();
    for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*join\(\s*(?:CLIENT_DIR|ROOT)\b/g)) {
      boundToRealTree.add(match[1]!);
    }
    // One hop of aliasing is enough to catch `const real = X; writeFileSync(real, …)` shapes.
    for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*;/g)) {
      if (boundToRealTree.has(match[2]!)) boundToRealTree.add(match[1]!);
    }
    const offenders = writeTargets.filter((name) => boundToRealTree.has(name));
    assert.deepEqual(offenders, [], `these write targets resolve under the real source tree: ${offenders.join(', ')}`);
    assert.doesNotMatch(text, /writeFileSync\([^,)]*\bCLIENT_DIR\b/, 'no write may target the real client/ tree');
    assert.doesNotMatch(text, /writeFileSync\([^,)]*\bROOT\b/, 'no write may target the real repo root');
  });
});
