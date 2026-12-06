/**
 * `host/tests/g014-delivery-paths.ts` — the **structural** inventory of what g-014 delivered.
 *
 * Why this file exists. g-015 branched from a commit **before** g-014 landed and then tried to split
 * its own HTTP-surface work away with `git checkout`. The split silently reverted g-014's client fixes
 * as well: `git diff 4cf0c992 846f86c -- client/` was 5 files, `+7 −134`, and four assertions stopped
 * existing. The report noticed nothing because it compared *the files it remembered changing* instead
 * of the whole deliverable. "I reviewed the files I touched" is not evidence; an inventory checked
 * against the tree is.
 *
 * So: one row per g-014 delivery path, each carrying a *content anchor* — a literal string the file
 * must still contain. Existence alone is too weak (a revert leaves the file in place, just without the
 * fix), so the anchor is what an accidental revert actually trips on. The list is **closed**: the guard
 * also asserts that the real g-014 commit range delivered exactly these 17 paths, so a future g-014
 * follow-up cannot quietly widen the inventory without this file being updated in the same commit.
 *
 * Anchors must be unique enough to be load-bearing: if two paths shared a sentence, deleting one file
 * would still be caught by its own row, but editing the sentence would be caught only once.
 *
 * @module host/tests/g014-delivery-paths
 */

export interface G014Path {
  /** Repo-relative path, exactly as `git diff --name-only` prints it. */
  readonly path: string;
  /** What g-014's change to this file was, in one clause (for the failure message). */
  readonly delivered: string;
  /** A literal substring the *post-g-014* file contains and the pre-g-014 file does not. */
  readonly anchor: string;
}

/** The commit g-014 merged into the integration branch (`Merge g-014: HTTP 面惰性注册 ...`). */
export const G014_MERGE = '4cf0c992';

/** The parent of that merge on the integration branch — where the g-014 range starts. */
export const G014_FIRST_PARENT = '28fb9ec';

export const G014_PATHS: readonly G014Path[] = [
  // ---- client/ : the five files g-015 reverted by accident ----
  {
    path: 'client/api.ts',
    delivered: 'fetch IDL brand-check (call the real global, not the wrapper)',
    anchor: 'candidate.call(globalThis',
  },
  {
    path: 'client/index.ts',
    delivered: '__dshBricks.stores diagnostic table with a fixed-width window',
    anchor: 'DIAGNOSTIC_STORE_LIMIT',
  },
  {
    path: 'client/store.ts',
    delivered: 'a disposed store still finishes its in-flight load',
    anchor: 'private disposedFlag = false;',
  },
  {
    path: 'client/tests/api-store.test.ts',
    delivered: 'assertions for the brand-check and the disposed-store load',
    anchor: "Illegal invocation",
  },
  {
    path: 'client/tests/packing-redline.test.ts',
    delivered: 'assertions for the diagnostic table window',
    anchor: 'keeps the diagnostic store list bounded',
  },
  // ---- host/ : the HTTP surface g-014 registered ----
  {
    path: 'host/http.ts',
    delivered: 'ctx.inject + bounded retry registration',
    anchor: 'ctx.inject',
  },
  {
    path: 'host/index.ts',
    delivered: 'http.status() wired into brick_publish',
    anchor: 'httpRoutes',
  },
  {
    path: 'host/tools.ts',
    delivered: 'honest approval_route (no URL the surface cannot serve)',
    anchor: 'export function describePublishApproval(',
  },
  {
    path: 'host/tests/harness.ts',
    delivered: 'bootPublishable fixture',
    anchor: 'bootPublishable',
  },
  {
    path: 'host/tests/http-registration.test.ts',
    delivered: 'registration-timing suite',
    anchor: 'g-014: the HTTP surface must appear when `webServer`',
  },
  {
    path: 'host/tests/http.test.ts',
    delivered: 'HTTP surface suite',
    anchor: 'describeRoutes, registerHttp, USER_ONLY_ROUTES',
  },
  {
    path: 'host/tests/mock-host.ts',
    delivered: 'MockWebServer + an injectable `ctx.inject` for the timing suite',
    anchor: "options.inject !== undefined ? { inject: options.inject }",
  },
  // ---- evidence + probes ----
  {
    path: 'docs/evidence/g014-blueprint-view-after-fix.png',
    delivered: 'browser screenshot after the fix',
    anchor: '',
  },
  {
    path: 'docs/evidence/g014-browser-network.json',
    delivered: 'captured network trace after the fix',
    anchor: '',
  },
  {
    path: 'docs/g-014-http-registration-evidence.md',
    delivered: 'the probe transcript and root-cause write-up',
    anchor: 'ctx.inject',
  },
  {
    path: 'scripts/mutation-check-http.sh',
    delivered: 'the 10-case mutation proof',
    anchor: 'case_run',
  },
  {
    path: 'scripts/probe-http-registration.mjs',
    delivered: 'the cordis ordering probe',
    anchor: 'the g-014 probes, re-runnable',
  },
];

/** Every g-014 path, in `git diff --name-only` order. */
export const G014_PATH_NAMES: readonly string[] = G014_PATHS.map((p) => p.path);
