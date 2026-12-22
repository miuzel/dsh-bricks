/**
 * Cross-process mutual exclusion for the blueprint control plane (DESIGN.md §2.1 / §2.2.6).
 *
 * Why this exists
 * - `events.jsonl` is append-only and `seq` must be strictly monotonic; `blueprint.yaml`,
 *   `bindings.json` and `next-seq.json` are read-modify-write files. Reading "next seq" and then
 *   appending is a race: with N concurrent writers several of them observe the same `lastSeq` and
 *   append duplicate `seq` values, after which `readEvents` (correctly) reports
 *   `EVENT_LOG_CORRUPT` and every later write is blocked.
 * - Node has no in-process mutex that helps here — writers are separate *processes* (Host, CLI,
 *   Master session, sub-agents), so the exclusion primitive must be a filesystem lock.
 *
 * Design
 * - **Atomic acquisition**: `mkdir(lockDir)` is atomic on POSIX (and fails with `EEXIST`), so the
 *   lock is a directory, not a file. A lock file created via `open(..., 'wx')` would work too,
 *   but a directory doubles as a place to keep `owner.json` without racing on it.
 * - **Stale-lock recovery**: the owner writes `{ pid, acquired_at, token }`. Before stealing we
 *   (a) treat a lock older than `staleMs` as abandoned (crash without release), and (b) — only for
 *   locks on the same host — probe `process.kill(pid, 0)`; a dead owner is a stale lock. A live
 *   owner is never stolen, no matter how slow it is.
 * - **Bounded wait**: acquisition retries with jittered backoff until `timeoutMs`, then throws
 *   `LOCK_TIMEOUT` so a caller can surface a retryable "busy" instead of corrupting the log.
 * - **Always released**: {@link withLock} releases in a `finally`, so a throwing critical section
 *   (validation error, `REVISION_CONFLICT`, CAS rejection) never leaks the lock.
 */

import { mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

import { BricksError } from './errors.ts';

export interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly acquired_at: string;
  readonly token: string;
}

export interface LockOptions {
  /** Lock directory (created atomically). Usually `<rootDir>/.dsh-bricks/.dsh-brick/.control.lock`. */
  readonly dir: string;
  /** Give up (throw `LOCK_TIMEOUT`) after this long. */
  readonly timeoutMs?: number | undefined;
  /** A lock directory older than this is presumed abandoned (crash). */
  readonly staleMs?: number | undefined;
  /** Injected for tests/`now` plumbing. */
  readonly now?: Date | undefined;
}

export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_STALE_MS = 30_000;

let tokenCounter = 0;

function makeToken(): string {
  tokenCounter += 1;
  return `${process.pid}-${Date.now().toString(36)}-${tokenCounter}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

function sleepSync(ms: number): void {
  // Synchronous sleep: the whole domain engine is sync, so we cannot await here.
  const shared = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(shared), 0, 0, ms);
}

/** Read the owner descriptor of an existing lock, or `null` when absent/unreadable. */
export function readLockOwner(dir: string): LockOwner | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) as Partial<LockOwner>;
    if (typeof raw.pid !== 'number' || typeof raw.token !== 'string') return null;
    return {
      pid: raw.pid,
      host: typeof raw.host === 'string' ? raw.host : 'unknown',
      acquired_at: typeof raw.acquired_at === 'string' ? raw.acquired_at : new Date(0).toISOString(),
      token: raw.token,
    };
  } catch {
    return null;
  }
}

/** True when `pid` is alive on this host (signal 0 probe; `EPERM` also means alive). */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (isErrno(err, 'EPERM')) return true;
    return false;
  }
}

function lockAgeMs(dir: string, now: Date): number {
  try {
    return now.getTime() - statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Decide whether an existing lock may be broken. Deliberately conservative: a live owner on the
 * same host is *never* stolen (a slow writer must not be raced); only a dead local pid, a
 * remote-host lock past `staleMs`, or a local lock past `staleMs` qualifies.
 */
function isStale(dir: string, now: Date, staleMs: number): boolean {
  const age = lockAgeMs(dir, now);
  const owner = readLockOwner(dir);
  if (!owner) return age >= staleMs; // unreadable/absent owner: age is the only signal
  if (owner.host === hostname()) {
    if (!pidIsAlive(owner.pid)) return true;
    return false; // live local owner: never steal, however old
  }
  return age >= staleMs;
}

/** Remove a lock directory, tolerating a concurrent removal. */
function removeLockDir(dir: string): void {
  try {
    unlinkSync(join(dir, 'owner.json'));
  } catch {
    /* owner.json may be absent; the rmdir below is what matters */
  }
  try {
    rmdirSync(dir);
  } catch {
    /* already gone, or a peer re-created it — nothing to do */
  }
}

/**
 * Acquire the lock, returning the release function.
 * Throws `BricksError('LOCK_TIMEOUT')` when the lock stays held past `timeoutMs`.
 */
export function acquireLock(options: LockOptions): () => void {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const token = makeToken();

  for (;;) {
    try {
      mkdirSync(options.dir, { recursive: false });
      // We own the directory now; publish the owner descriptor best-effort.
      try {
        writeFileSync(
          join(options.dir, 'owner.json'),
          `${JSON.stringify({ pid: process.pid, host: hostname(), acquired_at: new Date().toISOString(), token }, null, 2)}\n`,
        );
      } catch {
        /* liveness probing degrades to age-based staleness; the lock itself is already held */
      }
      return () => {
        const owner = readLockOwner(options.dir);
        // Only the owner releases: if our lock was broken as stale and someone else took it,
        // dropping their directory would hand out a second lock concurrently.
        if (owner !== null && owner.token !== token) return;
        removeLockDir(options.dir);
      };
    } catch (err) {
      if (!isErrno(err, 'EEXIST')) {
        throw new BricksError('LOCK_TIMEOUT', `Cannot create lock directory "${options.dir}".`, {
          dir: options.dir,
          cause: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const now = new Date();
    if (isStale(options.dir, now, staleMs)) {
      removeLockDir(options.dir);
      continue; // retry immediately after breaking the stale lock
    }

    if (Date.now() >= deadline) {
      throw new BricksError(
        'LOCK_TIMEOUT',
        `Timed out after ${timeoutMs}ms waiting for the control-plane lock "${options.dir}".`,
        { dir: options.dir, timeoutMs, owner: readLockOwner(options.dir) },
      );
    }
    sleepSync(2 + Math.floor(Math.random() * 8));
  }
}

/** Run `fn` while holding the lock; the lock is always released, even when `fn` throws. */
export function withLock<T>(options: LockOptions, fn: () => T): T {
  const release = acquireLock(options);
  try {
    return fn();
  } finally {
    release();
  }
}
