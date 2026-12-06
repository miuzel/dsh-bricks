/**
 * g-015 att-006 — publishing must be a **set replacement**, not an accumulation.
 *
 * Two halves are built by two scripts into one `dist/`: `build-client.sh` writes `client.js` and
 * `build-host.sh` writes everything else. An earlier revision swapped the whole `dist/` tree, which
 * silently deleted `client.js` (exit 0, invisible to `git status` because `dist/` is ignored). The
 * fix — publish entry by entry — repaired that and broke the other half of the same promise: nothing
 * was ever *removed*, so a stale host-side artifact stayed in `dist/` forever. `dist/package.json`'s
 * `files` allowlist does not protect a user, because DSH reads `dist/` from the filesystem directly.
 *
 * Review reproduced it: drop `dist/host-legacy.js`, run `build-host.sh`, exit 0 and the file is still
 * there. These cases pin both halves of the contract:
 *
 * 1. a stale host-side entry disappears;
 * 2. `client.js` — the other half's product — survives;
 * 3. the `package.json` merge is a blacklist, so a third shared key written by the client half is
 *    not silently dropped (the old whitelist knew only `exports` and `dsh`).
 *
 * Each case works on a **throwaway copy of the repo**, so the real `dist/` is never mutated and the
 * suite stays safe to run concurrently with anything else. The copy is removed afterwards.
 *
 * @module host/tests/build-host-publish
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { copyRepo, removeCopies } from './repo-copy.ts';

after(removeCopies);

function run(dir: string, script: string): { status: number; output: string } {
  try {
    const output = execFileSync('bash', [join('scripts', script)], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

describe('g-015 att-006 — build-host publishes an exact set (stale entries cleaned, client half kept)', () => {
  it('removes a stale host-side entry from dist/ instead of leaving it behind', () => {
    const dir = copyRepo();
    assert.equal(run(dir, 'build-host.sh').status, 0, 'the host half must build first');
    assert.equal(run(dir, 'build-client.sh').status, 0, 'the client half must build next');
    // A leftover from some earlier product (renamed or deleted since): exactly what review planted.
    writeFileSync(join(dir, 'dist', 'host-legacy.js'), '// stale\n', 'utf8');
    mkdirSync(join(dir, 'dist', 'old-prompts'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'old-prompts', 'gone.md'), '# gone\n', 'utf8');

    const built = run(dir, 'build-host.sh');
    assert.equal(built.status, 0, `build-host.sh must succeed; output:\n${built.output}`);
    assert.equal(
      existsSync(join(dir, 'dist', 'host-legacy.js')),
      false,
      'a stale host-side file must be removed — otherwise it is loaded from the user profile forever',
    );
    assert.equal(existsSync(join(dir, 'dist', 'old-prompts')), false, 'a stale host-side directory must be removed too');
  });

  it('keeps client.js and the client-owned manifest entries (the other half is not ours to delete)', () => {
    const dir = copyRepo();
    // Host first: it *creates* dist/package.json, and `build-client.sh` only ever updates it.
    assert.equal(run(dir, 'build-host.sh').status, 0, 'the host half must build first');
    const clientBuild = run(dir, 'build-client.sh');
    assert.equal(clientBuild.status, 0, `the client half must build; output:\n${clientBuild.output}`);
    assert.equal(existsSync(join(dir, 'dist', 'client.js')), true, 'sanity: the client build produced its bundle');

    const built = run(dir, 'build-host.sh');
    assert.equal(built.status, 0, `build-host.sh must succeed; output:\n${built.output}`);
    assert.equal(existsSync(join(dir, 'dist', 'client.js')), true, 'build-host must never delete the client bundle');

    const manifest = JSON.parse(readFileSync(join(dir, 'dist', 'package.json'), 'utf8')) as {
      exports?: Record<string, string>;
      dsh?: { client?: unknown };
    };
    assert.equal(manifest.exports?.['./client'], './client.js', 'the client export survives the host publish');
    assert.equal(manifest.dsh?.client !== undefined, true, 'the client bundle declaration survives');
  });

  it('merges package.json as a blacklist: a third shared key written by the client half is not dropped', () => {
    const dir = copyRepo();
    assert.equal(run(dir, 'build-host.sh').status, 0, 'the host half must build first');
    assert.equal(run(dir, 'build-client.sh').status, 0);
    // A key neither the host nor today's client build knows about, written by the client half — the
    // shape that the old whitelist (`exports`, `dsh` only) silently discarded.
    const live = JSON.parse(readFileSync(join(dir, 'dist', 'package.json'), 'utf8')) as Record<string, unknown>;
    live['clientHalfMetadata'] = { owner: 'client', keep: true };
    writeFileSync(join(dir, 'dist', 'package.json'), JSON.stringify(live, null, 2) + '\n', 'utf8');

    const built = run(dir, 'build-host.sh');
    assert.equal(built.status, 0, `build-host.sh must succeed; output:\n${built.output}`);
    const after = JSON.parse(readFileSync(join(dir, 'dist', 'package.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(after['clientHalfMetadata'], { owner: 'client', keep: true }, 'an unknown shared key must be preserved');
    // The host still owns its own keys.
    assert.deepEqual(after['files'], ['host.js', 'prompts', 'script-templates', 'cordis.patch.yml'], 'the host sets files');
    assert.equal(after['main'], 'host.js', 'the host sets main');
    // …and the client keeps its own.
    assert.equal((after['exports'] as Record<string, string>)['./client'], './client.js', 'the client keeps its export');
  });

  it('--check stays green on a freshly published dist (the cleanup does not disturb freshness)', () => {
    const dir = copyRepo();
    assert.equal(run(dir, 'build-host.sh').status, 0);
    assert.equal(run(dir, 'build-client.sh').status, 0);
    writeFileSync(join(dir, 'dist', 'host-legacy.js'), '// stale\n', 'utf8');
    assert.equal(run(dir, 'build-host.sh').status, 0);
    // `--check` compares the bundle and every asset set, so a leftover file or a missing one shows up.
    const verify = execFileSync('bash', [join('scripts', 'build-host.sh'), '--check'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    assert.match(verify, /新鲜/);
  });
});
