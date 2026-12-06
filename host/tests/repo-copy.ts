/**
 * Scratch copies of the repo for tests that must run the **real build scripts**.
 *
 * `build-host.sh` and `build-client.sh` publish into one repo-root `dist/`. A test that runs them can
 * therefore interfere with any other test doing the same: while a probe asset exists, a concurrent
 * `build-host.sh` publishes it, and a `--check` racing a publish observes a stale artifact. Node runs
 * test *files* in parallel (up to `availableParallelism()`, 20 here), so "it is in another file" is
 * not isolation.
 *
 * g-015 att-007 extended the same rule to the **source tree**: `packing-redline` used to
 * `writeFileSync` the real `client/theme.ts` to force a stale bundle, which permanently poisoned the
 * tree if the process was SIGKILLed mid-test. Any test that must *mutate* sources or *read* build output
 * now works in a copy.
 *
 * The copy is deliberately complete: both build scripts, every source file they bundle
 * (`core/`, `host/`, `client/`), the assets they copy (`prompts/`, `core/script-templates/`), the
 * manifests (`package.json`, `cordis.patch.yml`) and **both** tsconfigs (a client build in a copy is
 * checked against `tsconfig.client.json`).
 *
 * @module host/tests/repo-copy
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

/** Every copy this module made, so a caller can remove them in one sweep. */
const madeCopies: string[] = [];

/** Entries a build (or a build-related assertion) can need, copied verbatim. */
export const COPIED_ENTRIES = [
  'scripts',
  'prompts',
  'core',
  'host',
  'client',
  'cordis.patch.yml',
  'package.json',
  'tsconfig.json',
  // The client half's typecheck config: `client/theme.ts` & co. are compiled under it, and a test in a
  // copy that reasons about "what the client build bundles" must see the same file set.
  'tsconfig.client.json',
] as const;

/**
 * A copy of the repo with everything the two build scripts need: the scripts, the sources they
 * bundle, the assets they copy, and esbuild (copied, not linked: the scripts resolve it relative to
 * the repo root they run in).
 */
export function copyRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bricks-build-'));
  madeCopies.push(dir);
  for (const entry of COPIED_ENTRIES) {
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
