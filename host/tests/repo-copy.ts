/**
 * Scratch copies of the repo for tests that must run the **real build scripts**.
 *
 * `build-host.sh` and `build-client.sh` publish into one repo-root `dist/`. A test that runs them can
 * therefore interfere with any other test doing the same: while a probe asset exists, a concurrent
 * `build-host.sh` publishes it, and a `--check` racing a publish observes a stale artifact. Node runs
 * test *files* in parallel (up to `availableParallelism()`, 20 here), so "it is in another file" is
 * not isolation.
 *
 * The fix is to give each such test its own copy of everything the scripts read, so the real `dist/`
 * is only ever mutated by the one file that deliberately owns it. `copyRepo` builds that copy.
 *
 * @module host/tests/repo-copy
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/** Every copy this module made, so a caller can remove them in one sweep. */
const madeCopies: string[] = [];

/**
 * A copy of the repo with everything the two build scripts need: the scripts, the sources they
 * bundle, the assets they copy, and esbuild (copied, not linked: the scripts resolve it relative to
 * the repo root they run in).
 */
export function copyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bricks-build-'));
  madeCopies.push(dir);
  for (const entry of ['scripts', 'prompts', 'core', 'host', 'client', 'cordis.patch.yml', 'package.json', 'tsconfig.json']) {
    const from = join(REPO_ROOT, entry);
    if (!existsSync(from)) continue;
    cpSync(from, join(dir, entry), { recursive: true });
  }
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  cpSync(join(REPO_ROOT, 'node_modules', '.bin', 'esbuild'), join(dir, 'node_modules', '.bin', 'esbuild'));
  cpSync(join(REPO_ROOT, 'node_modules', 'esbuild'), join(dir, 'node_modules', 'esbuild'), { recursive: true });
  cpSync(join(REPO_ROOT, 'node_modules', '@esbuild'), join(dir, 'node_modules', '@esbuild'), { recursive: true });
  return dir;
}

/** Remove every copy made so far (call from an `after()` hook). */
export function removeCopies(): void {
  for (const dir of madeCopies.splice(0)) rmSync(dir, { recursive: true, force: true });
}
