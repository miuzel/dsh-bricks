/**
 * Regression: cross-process `seq` allocation and CAS consistency (g-002 / att-003 rework).
 *
 * The defect this file pins down: every event producer used to do
 * `lastEventSeq(readEvents()) + 1` and then append. With 16 real OS processes doing that at once,
 * several observed the same `lastSeq`, appended duplicate `seq` values, and `readEvents` then
 * threw `EVENT_LOG_CORRUPT` forever — blocking every later blueprint write. A `toggle` could even
 * change the binding and *then* die on the log append.
 *
 * These tests spawn actual child processes (not promises), because the race is between processes;
 * an in-process test cannot reproduce it and would pass on the broken code.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { initStructure, readBindings, readBlueprintYaml, writeBlueprint } from '../storage.ts';
import { readEvents } from '../events.ts';
import { cleanupTempRoots, makeBlueprint, makeTempRoot, specFilesFor } from './fixtures.ts';

const CORE = resolve(import.meta.dirname, '..');

after(() => cleanupTempRoots());

interface ChildResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runChild(script: string, args: readonly string[] = []): Promise<ChildResult> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => res({ code, stdout, stderr }));
  });
}

/** Write a throwaway worker script and return its path. */
function workerScript(root: string, name: string, body: string): string {
  const file = join(root, `.worker-${name}.mjs`);
  writeFileSync(
    file,
    `import * as guard from ${JSON.stringify(join(CORE, 'guard.ts'))};\n` +
      `import * as storage from ${JSON.stringify(join(CORE, 'storage.ts'))};\n` +
      `import * as sync from ${JSON.stringify(join(CORE, 'sync.ts'))};\n` +
      `import { readdirSync as __readdir, writeFileSync as __write } from 'node:fs';\n` +
      `const ROOT = ${JSON.stringify(root)};\n` +
      `const fail = (e) => { console.error(String(e && e.stack ? e.stack : e)); process.exit(1); };\n` +
      `try {\n${body}\n} catch (e) { fail(e); }\n`,
  );
  return file;
}

function eventsFile(root: string): string {
  return join(root, '.dsh-bricks/.dsh-brick/events.jsonl');
}

/** A denial decision good enough for `recordGuardDenial`. */
function denial(name: string) {
  return {
    allowed: false,
    reason: 'guarded-brick-path',
    brickId: 'auth',
    brickStatus: 'ready',
    repoPath: `bricks/auth/${name}`,
    canonicalPath: `/nowhere/bricks/auth/${name}`,
    message: 'blocked',
    guidance: null,
    parentBrickIds: ['auth'],
  } as never;
}

function initRepo(scenario: 'no-siblings' | 'with-mock' = 'no-siblings'): string {
  const root = makeTempRoot('dsh-bricks-conc-');
  const blueprint = makeBlueprint({ scenario });
  for (const [path, content] of Object.entries(specFilesFor(blueprint))) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  mkdirSync(join(root, 'contracts'), { recursive: true });
  initStructure({ rootDir: root, blueprint, actor: { kind: 'user' } });
  return root;
}

describe('core/concurrency: seq allocation is monotonic across real processes', () => {
  it('16 processes x 20 guard denials => 320 dense, unique seq values and a readable log', async () => {
    const root = initRepo();
    const script = workerScript(
      root,
      'denials',
      `
      const seqs = [];
      for (let i = 0; i < 20; i++) seqs.push(guard.recordGuardDenial(ROOT, { path: 'bricks/auth/f' + i + '.ts', tool: 'write', decision: (${JSON.stringify(denial('f0.ts'))}) }));
      console.log(JSON.stringify(seqs));
      `,
    );

    const results = await Promise.all(Array.from({ length: 16 }, () => runChild(script)));
    for (const r of results) assert.equal(r.code, 0, `worker failed: ${r.stderr.slice(0, 600)}`);

    const all = results.flatMap((r) => JSON.parse(r.stdout.trim().split('\n').pop() ?? '[]') as number[]);
    assert.equal(all.length, 320);

    // The whole point: the log must still be readable, with dense 1..321 seq (seq 1 = structure.init).
    const events = readEvents({ file: eventsFile(root) });
    assert.equal(events.length, 321);
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: 321 }, (_, i) => i + 1),
    );
    assert.equal(new Set(all).size, 320, 'no worker may report a seq another worker also got');
  });

  it('reports LOCK_TIMEOUT (not corruption) when the lock is genuinely held', async () => {
    const root = initRepo();
    const { acquireLock } = await import('../lock.ts');
    // Hold the events lock in this process, then ask a child to record one denial with a tiny budget.
    const lockDir = join(root, '.dsh-bricks/.dsh-brick/.events.lock');
    // A live local pid is never stolen, however long it holds the lock.
    const release = acquireLock({ dir: lockDir });
    try {
      const script = workerScript(
        root,
        'blocked',
        `
        const { appendNextEvents } = await import(${JSON.stringify(join(CORE, 'events.ts'))});
        try {
          appendNextEvents(${JSON.stringify(eventsFile(root))}, [{ actor: { kind: 'master' }, type: 'guard.write_denied', payload: { revision: 1, path: 'bricks/auth/x.ts' } }], 60);
          console.log('APPENDED');
        } catch (e) { console.log(String(e.code)); }
        `,
      );
      const r = await runChild(script);
      assert.equal(r.code, 0, r.stderr.slice(0, 400));
      assert.equal(r.stdout.trim(), 'LOCK_TIMEOUT');
    } finally {
      release();
    }
    assert.equal(existsSync(lockDir), false, 'lock released after a failed acquisition attempt');
    // Nothing was appended by the timed-out caller.
    assert.equal(readEvents({ file: eventsFile(root) }).length, 1);
  });
});

describe('core/concurrency: blueprint CAS under real processes', () => {
  it('16 concurrent writers on the same base_revision => exactly one commit, rest REVISION_CONFLICT', async () => {
    const root = initRepo();
    const TOTAL = 16;
    const script = workerScript(
      root,
      'cas',
      `
      const cur = storage.readBlueprintYaml(ROOT);
      // Hard barrier (not a sleep): every worker reads the SAME base revision, then announces
      // itself and waits until all ${TOTAL} have arrived, so the storm really is simultaneous.
      const id = process.pid;
      __write(ROOT + '/.barrier-' + id, '');
      const deadline = Date.now() + 20000;
      while (__readdir(ROOT).filter((f) => f.startsWith('.barrier-')).length < ${TOTAL}) {
        if (Date.now() > deadline) throw new Error('barrier timeout');
        await new Promise((r) => setTimeout(r, 5));
      }
      try {
        storage.writeBlueprint({ rootDir: ROOT, baseRevision: cur.revision, next: cur, actor: { kind: 'user' }, type: 'blueprint.brick_upserted', payload: { brick_id: 'auth' } });
        console.log('COMMITTED');
      } catch (e) {
        console.log('ERR ' + (e && e.code));
      }
      `,
    );

    const results = await Promise.all(Array.from({ length: TOTAL }, () => runChild(script)));
    const outcomes = results.map((r) => r.stdout.trim().split('\n').pop() ?? '');
    for (const r of results) assert.equal(r.code, 0, r.stderr.slice(0, 400));

    assert.equal(outcomes.filter((o) => o === 'COMMITTED').length, 1, `outcomes: ${outcomes.join(',')}`);
    assert.equal(outcomes.filter((o) => o === 'ERR REVISION_CONFLICT').length, TOTAL - 1);

    // Revision advanced by exactly one and the log is intact (no interleaved seq).
    assert.equal(readBlueprintYaml(root).revision, 2);
    const events = readEvents({ file: eventsFile(root) });
    assert.deepEqual(events.map((e) => e.seq), [1, 2]);
  });

  it('mixed traffic: denials + blueprint writes + mock verifications keep the log readable', async () => {
    const root = initRepo('with-mock');
    const writers = workerScript(
      root,
      'blueprint',
      `
      for (let i = 0; i < 6; i++) {
        const cur = storage.readBlueprintYaml(ROOT);
        try {
          storage.writeBlueprint({ rootDir: ROOT, baseRevision: cur.revision, next: cur, actor: { kind: 'user' }, type: 'blueprint.brick_upserted', payload: { brick_id: 'auth', n: i } });
        } catch (e) { if (!e || e.code !== 'REVISION_CONFLICT') throw e; }
      }
      console.log('DONE');
      `,
    );
    const deniers = workerScript(
      root,
      'denials2',
      `
      for (let i = 0; i < 15; i++) guard.recordGuardDenial(ROOT, { path: 'bricks/auth/d' + i + '.ts', tool: 'write', decision: (${JSON.stringify(denial('d0.ts'))}) });
      console.log('DONE');
      `,
    );
    const mockers = workerScript(
      root,
      'mocks',
      `
      for (let i = 0; i < 8; i++) sync.recordMockVerified({ rootDir: ROOT, siblingId: 'payment-gw', actor: { kind: 'system' }, contractIds: ['payment/checkout'] });
      console.log('DONE');
      `,
    );

    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => runChild(writers)),
      ...Array.from({ length: 6 }, () => runChild(deniers)),
      ...Array.from({ length: 3 }, () => runChild(mockers)),
    ]);
    for (const r of results) assert.equal(r.code, 0, `worker failed: ${r.stderr.slice(0, 600)}`);

    const events = readEvents({ file: eventsFile(root) });
    // Dense, strictly increasing, no gaps or duplicates.
    assert.deepEqual(
      events.map((e) => e.seq),
      Array.from({ length: events.length }, (_, i) => i + 1),
    );
    // Every event that a producer emitted actually landed.
    const denied = events.filter((e) => e.type === 'guard.write_denied').length;
    const mocked = events.filter((e) => e.type === 'sibling.mock_verified').length;
    assert.equal(denied, 90, '6 workers x 15 denials');
    assert.equal(mocked, 24, '3 workers x 8 verifications');
    // Every side event carries the revision it belongs to (never a bogus seq-derived one).
    for (const e of events) {
      if (e.type === 'guard.write_denied' || e.type === 'sibling.mock_verified') {
        assert.equal(typeof e.payload['revision'], 'number', `${e.type} @seq ${e.seq} lacks payload.revision`);
        assert.ok((e.payload['revision'] as number) <= readBlueprintYaml(root).revision);
      }
    }
  });
});

describe('core/concurrency: failure and lock-release policy', () => {
  it('a throwing critical section always releases the lock (no wedged repo)', () => {
    const root = initRepo();
    const lockDir = join(root, '.dsh-bricks/.dsh-brick/.control.lock');
    // A CAS rejection throws inside the lock: it must not leak.
    assert.throws(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: 99,
          next: readBlueprintYaml(root),
          actor: { kind: 'user' },
          type: 'blueprint.layers_set',
          payload: {},
        }),
      (err: unknown) => (err as { code?: string }).code === 'REVISION_CONFLICT',
    );
    assert.equal(existsSync(lockDir), false, 'lock released after REVISION_CONFLICT');

    // ...and the next legitimate write still works.
    const cur = readBlueprintYaml(root);
    const written = writeBlueprint({
      rootDir: root,
      baseRevision: cur.revision,
      next: cur,
      actor: { kind: 'user' },
      type: 'blueprint.brick_upserted',
      payload: { brick_id: 'auth' },
    });
    assert.equal(written.revision, 2);
  });

  it('a stale lock from a dead process is reclaimed instead of wedging the repo', async () => {
    const root = initRepo();
    const lockDir = join(root, '.dsh-bricks/.dsh-brick/.events.lock');
    const { mkdirSync } = await import('node:fs');
    // Simulate a crashed writer: a lock dir whose owner pid no longer exists.
    const dead = await new Promise<number>((res) => {
      const c = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      c.on('close', () => res(c.pid ?? 0));
    });
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: dead, host: (await import('node:os')).hostname(), acquired_at: new Date(0).toISOString(), token: 'dead' }),
    );

    // Must succeed by breaking the stale lock, not hang until LOCK_TIMEOUT.
    const { appendNextEvents } = await import('../events.ts');
    const [event] = appendNextEvents(eventsFile(root), [
      { actor: { kind: 'master' }, type: 'guard.write_denied', payload: { revision: 1, path: 'bricks/auth/x.ts' } },
    ]);
    assert.equal(event!.seq, 2);
    assert.equal(existsSync(lockDir), false);
  });

  it('toggle is atomic: a failing event append leaves bindings untouched', async () => {
    const root = initRepo();
    const { toggleBrickWriteGuard } = await import('../guard.ts');
    const { mkdirSync, rmSync } = await import('node:fs');

    const before = readBindings(root);
    assert.deepEqual(before.bricks, {});

    // Make the events append fail deterministically: replace events.jsonl with a directory.
    const file = eventsFile(root);
    const saved = readEvents({ file });
    rmSync(file);
    mkdirSync(file);

    assert.throws(() => toggleBrickWriteGuard({ rootDir: root, brickId: 'auth', enabled: true, actor: { kind: 'user' } }));

    // The binding must NOT have changed: the guard is never left unlocked without an audit trail.
    assert.deepEqual(readBindings(root).bricks, {}, 'binding unchanged when the event append fails');
    // And the lock was released, so the repo is not wedged for the next caller.
    assert.equal(existsSync(join(root, '.dsh-bricks/.dsh-brick/.control.lock')), false);

    // Repair and confirm the same toggle now works end to end.
    rmSync(file, { recursive: true });
    writeFileSync(file, saved.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const ok = toggleBrickWriteGuard({ rootDir: root, brickId: 'auth', enabled: true, actor: { kind: 'user' } });
    assert.equal(readBindings(root).bricks['auth']!.write_guard_unlocked_by, 'user');
    assert.ok(ok.seq > 0);
  });

  it('guard denial in a repo with no events file yet is recorded (never ENOENT)', async () => {
    const root = initRepo();
    const { rmSync } = await import('node:fs');
    const dir = join(root, '.dsh-bricks', '.dsh-brick');
    rmSync(eventsFile(root), { force: true });
    const { recordGuardDenial } = await import('../guard.ts');
    const seq = recordGuardDenial(root, { path: 'bricks/auth/x.ts', tool: 'write', decision: denial('x.ts') });
    assert.equal(seq, 1);
    const events = readEvents({ file: eventsFile(root) });
    assert.equal(events.length, 1);
    // The lock dir must not linger in the control dir.
    assert.ok(!readdirSync(dir).includes('.events.lock'));
  });
});
