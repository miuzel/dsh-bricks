# g-015 att-007 — the `dist/` race: what was wrong, what was measured, what is now true

Two review rounds blocked on the same class of defect. Both times the fix was green when run serially
and red when two processes collided, and both times the conclusion drawn was "structurally eliminated"
before anyone had run the collision enough times to believe it. This file records the measurements
instead of a claim, so the next reader can decide for themselves.

## What was actually wrong

Not "one test used the wrong fixture". Three separate things:

1. **The publisher was not mutually exclusive.** `build-host.sh` and `build-client.sh` both read
   `dist/`, renamed entries in and out one at a time, `rm -rf`'d leftovers and reconciled — with no
   exclusion between processes. Two runs at once corrupt each other.
2. **The publisher was not atomic per process either.** Even a single publish exposed a half-swapped
   tree to readers (entry-by-entry renames). A live cordis host reads `dist/` on every tool call.
3. **Tests used the real tree as a writable fixture.** `prompt.test.ts` built and read the repository's
   own `dist/host.js`; `packing-redline.test.ts` rewrote the real `client/theme.ts` to force a stale
   bundle. The second one permanently poisons the source tree if the process is SIGKILLed between the
   write and the `finally`.

## Measurements

All runs on the att-007 worktree, `node v26.13.1`, `flock` from util-linux 2.42.4, WSL2.

### The collision, before the fix (baseline `985f1cd`, publisher unlocked and in-place)

`scripts/build-host.sh` twice concurrently, 5 rounds:

```
round 1: A=0 B=1   B: mv: cannot stat '.../dist/cordis.patch.yml'
round 2: A=1 B=0   A: mv: cannot stat '.../dist/prompts'
round 3: A=1 B=0   A: mv: cannot stat '.../dist/prompts'
round 4: A=0 B=1   B: mv: cannot stat '.../dist/cordis.patch.yml'
round 5: A=0 B=0
rounds_with_failure=4 / 5
```

This reproduces review's finding exactly (they saw 5 of 6 processes fail; the supervisor saw 4 of 5).

Sampling the live `dist/` every 2 ms while concurrent builds ran (the review's instrument):
`{"samples":9296,"violations":24}`, with `missing:["host.js"]`, `missing:["cordis.patch.yml"]`,
`missing:["script-templates"]` and — in the review's run — `missing:["client.js"]`.

### Lock only (exclusion without atomicity)

`flock` on `.dist.lock` shared by both scripts removed every *interleaving* failure:

```
host||host   x10 rounds: rounds_with_failure=0 / 10
host||client x10 rounds: rounds_with_failure=0 / 10
client||client x10:      rounds_with_failure=0 / 10
```

…but the sampler still caught the single-writer window:

```
{"samples":10582,"violations":27}   # missing host.js / cordis.patch.yml, one entry at a time
```

That is why the fix does not stop at the lock: a reader that never takes the lock still lands between
two renames. The publisher now stages the next tree completely and swaps the two top-level names with
`renameSync` (`scripts/publish-dist.mjs`), so the only observable anomaly is "the whole directory is
momentarily absent" — a reader *holding* the shared lock never even sees that.

### Atomic swap + lock (current)

```
host||host   x10: rounds_with_failure=0 / 10, dist/ complete each round
host||client x10: rounds_with_failure=0 / 10, client.js + exports["./client"] + dsh.client intact
client||client x10: rounds_with_failure=0 / 10
sampler, 2 ms, over host||host x16 builds: {"samples":5576,"violations":0}
sampler, 2 ms, over host||client x16 builds: {"samples":5570,"violations":0}
```

### Is the new test a red line? (negative controls)

`host/tests/dist-publish-concurrency.test.ts` has four behavioural cases. They are not equally strong,
and pretending otherwise is exactly the mistake this goal exists to fix:

| Mutant | case 1 (collision) | case 2 (client survives) | case 3 (sampler) | case 4 (exclusion) |
|---|---|---|---|---|
| baseline `985f1cd`: unlocked + in-place | red (`mv: cannot stat`) | green (lucky) | red | red |
| atomic swap, lock removed (`--lock=none`) | wins often (2 of 10 rounds at width 5) | green | red | **red 6/6** |

**Case 4 is the guard to trust**: it does not hope two processes coincide, it holds the lock and
requires a real publish to wait, so removing the lock turns it red every time (6/6 red on the mutant,
6/6 green on the shipped code). Cases 1-3 are genuine collisions and depend on scheduler luck; they are
evidence that the shipped code survives real collisions, not deterministic alarms.

Three structural cases back the behavioural ones by reading the scripts as text (both publishers go
through `publish-dist.mjs` with `--lock=-x`; no in-place `mv` of live entries; `flock` rather than a
"lock file exists" scheme; no test binds a write target under the real source tree). Verified red by
mutant: `--lock=-x` → `--lock=none` fails the first, and binding the packing-redline probe's write
target back to `CLIENT_DIR` fails the third with `these write targets resolve under the real source
tree: copiedThemeTs`.

### Structural guards (third layer)

The three `structural guards` cases exist for the same reason: a behavioural case can be won by luck,
so the *shape* is also asserted. A future edit that moves the publish path back in place, drops the
lock flag, or binds a test's write target to the real tree fails immediately and by name.

### Forced verification (this attempt)

```
double-process `node --test host/tests/prompt.test.ts` x5 rounds:
  round 1..5: A=0 B=0, 14 passes each, 0 `cannot stat` lines, dist/ complete after all 5 rounds
test:everything x5 rounds: exit 0 each, core 587 + host 152 + client 71 + e2e 71 = 881 passes, fail 0, skipped 0
tsc --noEmit: exit 0; tsc -p tsconfig.client.json: exit 0
build:check: both halves green
mutation-check-http.sh: killed=10 survived=0
probe-real-machine.sh: PASS
```

## What is intentionally *not* promised

- **A test may still read the real `dist/`** — read-only, and with the shared lock when it needs a
  consistent snapshot. What is banned is *writing* it (or the source tree) from a test that does not
  own it. `repo-copy.ts` remains the fixture for anything that builds, mutates or times a publish.
- **The lock does not make readers safe by itself.** A reader can still observe the instant when the
  directory is absent between the two renames. If a live host must never see that, it has to take the
  shared lock (`--lock=-s`); that is a host-side change and is out of scope here.
- **SIGKILL of a build leaves at most a `.dist-next.*` / `.dist-prev.*` / `.dist.lock` behind**, all
  gitignored, and none of them can wedge the next build: `flock` is released by process death and the
  scratch names are unique per process.

## An unrelated flake, recorded so it is not mistaken for this goal

While stress-testing (two `npm run test:everything` at once, 8 pairs), 2 of 16 runs failed — both in
`core/` (`layout.test.ts:323` and `brick_relocate_workspace`), never in the publish path:

```
AssertionError: every file, mode and link target is identical
  - { kind: 'file', path: '.git/objects/maintenance.lock', sha256: 'e3b0…' }
```

`git` writes `.git/objects/maintenance.lock` for the duration of a background `gc`/`maintenance` run.
The test compares a whole `.git` tree before and after `moveBrickDirectory`, so a maintenance job that
starts in between makes the snapshot differ. `core/` is **untouched by this attempt**
(`git diff 985f1cd HEAD --stat -- core/` is empty), the collision needs two concurrent full suites to
show up, and it is not affected by, nor fixed by, anything here. Recorded rather than silently
retried: the fix (ignore or wait out `*.lock` under `.git/objects`) belongs to that test's owner.
