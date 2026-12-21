/**
 * Deterministic integration engine (DESIGN.md §8.1 / §8.3): extraction, Sibling-Mock lifecycle,
 * `brick_integrate` gates and the `bricks.lock.json` snapshot.
 *
 * Two things make this module hard, and both drive the design:
 *
 * 1. **Determinism.** `artifact_sha256` / `mock_sha256` must survive a re-run on another machine,
 *    another checkout or another filesystem. So the hashers never hash raw bytes-on-disk: they
 *    walk a sorted file list, fold CRLF→LF, drop a UTF-8 BOM and hash `path \0 sha256(content)`
 *    per entry. Paths are POSIX-normalized, timestamps/permissions/ownership are ignored, and file
 *    modes only contribute their *executable* bit (the one bit that changes program behaviour).
 *    `git archive` also embeds timestamps and a pax global header, so a `git-archive` mount is
 *    **re-hashed from the extracted tree** rather than trusted from the tarball.
 *
 * 2. **Zero side effects on rejection.** `brick_integrate` runs every gate against a pure,
 *    in-memory plan before a single byte is written. Extraction itself is two-phase: payloads are
 *    materialized into a staging directory, the production-artifact audit runs on the staged tree,
 *    and only a clean staging tree is swapped into `integration/`. A gate failure therefore leaves
 *    `integration/`, `bricks.lock.json` and the event log untouched.
 *
 * Sibling and Sibling-Mock are *optional* everywhere: zero siblings, siblings without a `mock`, and
 * siblings with a mock all take the same code path — only a `mock`-bearing sibling whose
 * `local-server` strategy is actually used gets a child process at all.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { URL } from 'node:url';

import { BricksError } from './errors.ts';
import { defaultBrickPath } from './layout.ts';
import { appendNextEvents, type Actor } from './events.ts';
import { diagnoseBrickRepo, readBricksLock, resolveSpecPath, computeSpecHash, normalizeHash } from './sync.ts';
import {
  formatBuildFindings,
  inspectDeliveryBuildCommandFor,
  scanBrickBuildSurface,
} from './delivery.ts';
import {
  BRICKS_PATHS,
  atomicWriteFileSync,
  pathIn,
  readBlueprintYaml,
  readConfig,
  type BricksConfig,
} from './storage.ts';
import type { Blueprint, Brick, Contract, Sibling, SiblingMockStrategy, CrossBuildFinding } from './model.ts';
import { deliveryAllowsBuild, effectiveDeliveryBuild, type DeliveryBuildPolicy } from './model.ts';

// ---------------------------------------------------------------------------
// Deterministic directory hashing
// ---------------------------------------------------------------------------

/** Prefix used by every hash in this module and in `bricks.lock.json`. */
export const INTEGRITY_PREFIX = 'sha256:';

/**
 * Directory walk order is a total order over *POSIX* paths, never over raw `readdirSync` order and
 * never over locale-sensitive collation: `Array#sort()` on plain strings compares UTF-16 code
 * units, which is what every platform-level `readdir` order is compared against here.
 */
function listTree(root: string): string[] {
  const out: string[] = [];

  const walk = (dir: string, rel: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable directory contributes nothing (and the caller hashes what exists)
    }
    entries.sort();
    for (const name of entries) {
      const abs = join(dir, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        out.push(relPath); // recorded as a link entry, never followed (a link may point anywhere)
        continue;
      }
      if (st.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (st.isFile()) out.push(relPath);
    }
  };

  if (existsSync(root)) walk(root, '');
  // `sort()` again over the composed POSIX path: recursion order and final order must not differ.
  return out.sort();
}

/**
 * Deterministic hash of a directory tree, returned as `sha256:<hex>`.
 *
 * Per entry, in sorted path order: `"<kind> <path>\0<content-sha256-or-link-target>\n"`, where
 * `kind` is `f` (file), `x` (executable file) or `l` (symlink whose target is hashed, not followed).
 * Files are hashed with {@link hashFileContent} so line endings cannot change the digest.
 */
export function hashDirectoryTree(root: string): string {
  const hash = createHash('sha256');
  for (const relPath of listTree(root)) {
    const abs = join(root, relPath);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(abs);
      hash.update(`l ${relPath}\0${createHash('sha256').update(target, 'utf8').digest('hex')}\n`);
      continue;
    }
    const executable = (st.mode & 0o111) !== 0;
    hash.update(`${executable ? 'x' : 'f'} ${relPath}\0${hashFileContent(abs)}\n`);
  }
  return `${INTEGRITY_PREFIX}${hash.digest('hex')}`;
}

/**
 * Content hash of one file.
 *
 * Text is normalized exactly like {@link computeSpecHash} (UTF-8 BOM stripped, CRLF/CR → LF) so a
 * checkout with different line endings hashes identically. "Text" is decided mechanically — the
 * buffer contains no NUL byte and is valid UTF-8 (round-trips byte-for-byte) — and everything else
 * (a PNG, a gzip, a source map full of NULs) is hashed as raw bytes. Applying the line-ending fold
 * to binary data would silently hash a *corrupted* copy while pretending to be deterministic.
 */
function hashFileContent(absolutePath: string): string {
  const buf = readFileSync(absolutePath);
  const text = buf.toString('utf8');
  const isText = !buf.includes(0) && Buffer.from(text, 'utf8').equals(buf);
  if (!isText) {
    return createHash('sha256').update(buf).digest('hex');
  }
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Deterministic hash of a single file (same normalization), returned as `sha256:<hex>`. */
export function hashFile(absolutePath: string): string {
  return `${INTEGRITY_PREFIX}${hashFileContent(absolutePath)}`;
}

// ---------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------

/** True when `rel` stays inside the tree (no absolute path, no `..`, no drive/UNC prefix). */
function isContainedRelativePath(rel: string): boolean {
  if (rel.length === 0 || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.replace(/\\/g, '/').split('/');
  return parts.every((p) => p !== '..' && p !== '.');
}

/**
 * Resolve `rel` inside `root`, refusing anything that escapes it.
 *
 * `mount_to` / `mock.path` come from user-editable YAML, so `path.resolve(root, rel)` alone is not
 * enough: `../outside` and absolute paths would silently write outside the project. Containment is
 * decided with `path.relative` (not a string prefix), matching `sync.resolveSpecPath`.
 */
export function resolveInside(root: string, rel: string, label: string): string {
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, rel);
  const relToRoot = relative(rootAbs, abs);
  if (isAbsolute(relToRoot) || relToRoot === '..' || relToRoot.startsWith(`..${sep}`)) {
    throw new BricksError('INVALID_INPUT', `${label} "${rel}" escapes the project root.`, { label, rel, root: rootAbs });
  }
  return abs;
}

/**
 * Glob matcher for `delivery.extract_from` (`dist/**`, `dist/*.js`, `lib` …).
 *
 * Deliberately a closed subset — `*` (one segment), `**` (any depth), `?`, `[abc]`, `{a,b}` — with
 * no negation and no dependence on `fs.glob` semantics, so a `node_modules` bump cannot silently
 * change which files land in a release.
 */
export function matchExtractGlob(pattern: string, relPath: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const source = globToRegExpSource(normalizedPattern);
  const re = new RegExp(`^${source}$`);
  return re.test(relPath.replace(/\\/g, '/'));
}

function globToRegExpSource(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` may also match zero segments (`dist/**` matches `dist/` itself).
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end === -1) {
        out += '\\[';
        i += 1;
        continue;
      }
      const body = pattern.slice(i + 1, end);
      out += body.startsWith('!') ? `[^${escapeRegex(body.slice(1))}]` : `[${escapeRegex(body)}]`;
      i = end + 1;
      continue;
    }
    if (ch === '{') {
      const end = pattern.indexOf('}', i + 1);
      if (end !== -1) {
        const alternatives = pattern
          .slice(i + 1, end)
          .split(',')
          .map((alt) => globToRegExpSource(alt));
        out += `(?:${alternatives.join('|')})`;
        i = end + 1;
        continue;
      }
    }
    out += escapeRegex(ch);
    i += 1;
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Command execution (shared by build / verify / mock start)
// ---------------------------------------------------------------------------

export interface CommandResult {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  /** True when the command could not be launched at all (ENOENT, EACCES …). */
  readonly spawnError: string | null;
}

export interface RunCommandOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  /** Injected for tests so the clock is controllable. */
  readonly now?: () => number;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const OUTPUT_CAPTURE_LIMIT = 64 * 1024;

/**
 * Run a shell command **synchronously** in `cwd`, capturing bounded stdout/stderr.
 *
 * Commands come from `blueprint.yaml` (`build_cmd`, `verify_cmd`) and are therefore run through the
 * shell by design — this is the documented contract of those fields. The bounded capture matters:
 * a runaway build must not OOM the engine, and a report must not embed megabytes of log.
 */
export function runCommand(command: string, options: RunCommandOptions): CommandResult {
  const now = options.now ?? (() => Date.now());
  const started = now();
  const result = spawnSync(command, {
    cwd: options.cwd,
    shell: true,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    maxBuffer: OUTPUT_CAPTURE_LIMIT * 4,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(options.env ?? {}) },
    // A signal-terminated child reports `status === null`; normalizing it to 128+signum keeps
    // `exit_code === 0` the single "green" comparison everywhere else in this module.
    windowsHide: true,
  });
  const durationMs = now() - started;

  if (result.error) {
    const errno = result.error as NodeJS.ErrnoException;
    return {
      command,
      cwd: options.cwd,
      // Shell convention for "command not found / not executable".
      exitCode: 127,
      signal: result.signal ?? null,
      stdout: truncate(String(result.stdout ?? '')),
      stderr: truncate(String(result.stderr ?? errno.message)),
      durationMs,
      spawnError: errno.message,
    };
  }

  const exitCode = result.status ?? (result.signal ? 128 + signalNumber(result.signal) : 127);
  return {
    command,
    cwd: options.cwd,
    exitCode,
    signal: result.signal ?? null,
    stdout: truncate(String(result.stdout ?? '')),
    stderr: truncate(String(result.stderr ?? '')),
    durationMs,
    spawnError: null,
  };
}

function signalNumber(signal: NodeJS.Signals): number {
  const map: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 };
  return map[signal] ?? 0;
}

function truncate(text: string): string {
  if (text.length <= OUTPUT_CAPTURE_LIMIT) return text;
  const omitted = text.length - OUTPUT_CAPTURE_LIMIT;
  return `${text.slice(0, OUTPUT_CAPTURE_LIMIT)}\n…[truncated ${omitted} chars]`;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/** Run `git -C <cwd> <args>` synchronously; never throws (callers branch on `ok`). */
export function runGit(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): GitResult {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    env: { ...process.env, ...(env ?? {}) },
  });
  const missing = result.error !== undefined && result.error !== null;
  const exitCode = missing ? 127 : (result.status ?? (result.signal ? 128 + signalNumber(result.signal) : 127));
  if (missing) {
    throw new BricksError('GIT_UNAVAILABLE', `git is not available: ${(result.error as Error).message}`, {
      cwd,
      args: [...args],
    });
  }
  return {
    ok: exitCode === 0,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    exitCode,
  };
}

// ---------------------------------------------------------------------------
// Deterministic extraction (DESIGN.md §8.1)
// ---------------------------------------------------------------------------

/** The two extraction modes Phase 4 implements. `pack-tarball` / `workspace-link` are reserved. */
export type ImplementedExtractMode = 'dist-extract' | 'git-archive';

export interface DistExtractInput {
  readonly rootDir: string;
  readonly brick: Brick;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Run `delivery.build_cmd` before copying. Defaults to `true`. */
  readonly build?: boolean | undefined;
  readonly now?: () => number;
}

export interface ExtractResult {
  readonly mode: ImplementedExtractMode;
  readonly files: readonly string[];
  readonly artifactSha256: string;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly buildResult: CommandResult | null;
  /**
   * Whether the source build actually ran (g-035). `false` for a frozen delivery (the integrator
   * never builds it), for a `dist-extract` brick without `build_cmd`, and for `git-archive`.
   */
  readonly buildRan: boolean;
}

/**
 * `dist-extract`: optionally run `delivery.build_cmd`, then copy the `delivery.extract_from` glob
 * matches **in sorted order** into a clean `targetDir`.
 *
 * Sorted copy order is not cosmetic: it makes the two-phase staging swap reproducible, and it
 * makes a partially-copied tree (a build that died midway) hash to the same digest on every retry.
 */
export function extractDist(input: DistExtractInput): ExtractResult {
  const delivery = input.brick.delivery;
  if (!delivery) {
    throw new BricksError('INVALID_INPUT', `Brick "${input.brick.id}" has no delivery block.`, { brickId: input.brick.id });
  }
  // g-035: a frozen delivery is accepted, extracted, checked and mounted — never built. The
  // integrator does not run the brick's source build even if `build_cmd` is still declared
  // (validation reports the policy conflict; at integration time `build: 'frozen'` wins and the
  // committed artifact is what gets mounted).
  const policy = effectiveDeliveryBuild(delivery);
  const shouldBuild =
    policy === 'recompilable' &&
    input.build !== false &&
    typeof delivery.build_cmd === 'string' &&
    delivery.build_cmd.length > 0;
  const buildResult =
    shouldBuild
      ? runCommand(delivery.build_cmd, { cwd: input.sourceDir, env: input.env, ...(input.now ? { now: input.now } : {}) })
      : null;

  if (buildResult !== null && buildResult.exitCode !== 0) {
    throw new BricksError('VALIDATION_FAILED', `build_cmd failed for brick "${input.brick.id}" (exit ${buildResult.exitCode}).`, {
      brickId: input.brick.id,
      command: buildResult.command,
      exitCode: buildResult.exitCode,
      stderr: buildResult.stderr,
    });
  }

  const pattern = delivery.extract_from ?? 'dist/**';
  const matches = listTree(input.sourceDir).filter((rel) => matchExtractGlob(pattern, rel));
  if (matches.length === 0) {
    throw new BricksError(
      'VALIDATION_FAILED',
      `extract_from "${pattern}" matched no files in brick "${input.brick.id}"; nothing to integrate.`,
      { brickId: input.brick.id, extract_from: pattern, sourceDir: input.sourceDir },
    );
  }

  // `dist/**` should mount the *contents* of dist/ at the mount point, not a nested `dist/` dir.
  const stripPrefix = stripGlobBase(pattern);
  rmSync(input.targetDir, { recursive: true, force: true });
  mkdirSync(input.targetDir, { recursive: true });

  const copied: string[] = [];
  for (const rel of matches) {
    const outRel = stripPrefix !== null && rel.startsWith(`${stripPrefix}/`) ? rel.slice(stripPrefix.length + 1) : rel;
    if (!isContainedRelativePath(outRel)) continue;
    const src = join(input.sourceDir, rel);
    const dst = join(input.targetDir, outRel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    copied.push(outRel);
  }
  copied.sort();

  return {
    mode: 'dist-extract',
    files: copied,
    artifactSha256: hashDirectoryTree(input.targetDir),
    sourceDir: input.sourceDir,
    targetDir: input.targetDir,
    buildResult,
    buildRan: buildResult !== null,
  };
}

/**
 * The literal directory prefix of a glob (`dist/**` → `dist`, `lib/*.js` → `lib`), or `null` when
 * the pattern has no literal leading directory.
 */
function stripGlobBase(pattern: string): string | null {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  const literal: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0) continue;
    if (/[*?[{]/.test(segment)) break;
    // The last literal segment names a file, not a directory to strip.
    if (literal.length + 1 === segments.filter((s) => s.length > 0).length) break;
    literal.push(segment);
  }
  return literal.length > 0 ? literal.join('/') : null;
}

export interface GitArchiveInput {
  readonly brick: Brick;
  readonly sourceDir: string;
  readonly targetDir: string;
  /** Commit-ish to archive. Defaults to the brick's current `HEAD` (validated by the gate). */
  readonly revision?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/**
 * Materialize a **pristine build tree** for a `dist-extract` build.
 *
 * Why this exists: `build_cmd` writes into the brick's working tree (`dist/`, `node_modules/`, …).
 * Building inside the audited sub-repo would make the *next* integration find `?? dist/` and refuse
 * with `SUBREPO_DIRTY` — the engine would defeat itself on the second run. The gate's promise is
 * "integrate from a clean commit", so the build runs against a scratch copy of that clean `HEAD`
 * instead and the real sub-repo is never touched.
 *
 * `git archive HEAD` yields exactly the committed tree, so this stays deterministic and drags no
 * untracked junk into the build.
 */
export function materializeScratchTree(input: {
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): { readonly ok: boolean; readonly reason: string | null } {
  rmSync(input.targetDir, { recursive: true, force: true });
  mkdirSync(input.targetDir, { recursive: true });
  const archivePath = `${input.targetDir}.tar`;
  try {
    const written = runGit(['archive', '--format=tar', `--output=${archivePath}`, 'HEAD'], input.sourceDir, input.env);
    if (!written.ok) return { ok: false, reason: written.stderr.trim() || 'git archive failed' };
    const untar = spawnSync('tar', ['-x', '-C', input.targetDir, '-f', archivePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    if (untar.error || (untar.status ?? 1) !== 0) {
      return { ok: false, reason: String(untar.stderr ?? untar.error?.message ?? 'tar failed').trim() };
    }
    return { ok: true, reason: null };
  } finally {
    rmSync(archivePath, { force: true });
  }
}

/**
 * `git-archive`: expand a clean `HEAD` into `targetDir` with the project's own Git, so relative
 * links, `export-ignore` attributes and `.gitattributes` filters behave exactly as a release does.
 *
 * The expansion **does** shell out to `tar -x` (see the `spawnSync('tar', …)` below), exactly like
 * {@link materializeScratchTree}: `git archive --output` writes a binary tar that must not travel
 * through a UTF-8 pipe, and the system `tar` is the only portable expander Node offers. The cost is
 * the moving part (GNU vs BSD tar, pax header quirks) — accepted because the alternative would be
 * re-implementing a tar reader here.
 *
 * Only the extraction result is trusted, never the archive: the expanded tree is re-hashed
 * (`hashDirectoryTree`) because `git archive` embeds mtimes and a pax global header that differ
 * per run. `.git` is removed explicitly after extraction — `git archive` does not emit it, but the
 * directory must not appear even if a future revision of `tar` or the archive changes.
 */
export function extractGitArchive(input: GitArchiveInput): ExtractResult {
  const revision = input.revision ?? 'HEAD';
  rmSync(input.targetDir, { recursive: true, force: true });
  const archivePath = `${input.targetDir}.tar`;
  rmSync(archivePath, { force: true });
  // `git archive` writes binary tar; capturing it through a UTF-8 pipe would corrupt it, so the
  // archive is written straight to a file with `--output` and only the exit status is inspected.
  const written = runGit(['archive', '--format=tar', `--output=${archivePath}`, revision], input.sourceDir, input.env);
  if (!written.ok) {
    throw new BricksError('VALIDATION_FAILED', `git archive --output failed for brick "${input.brick.id}": ${written.stderr.trim()}`, {
      brickId: input.brick.id,
      revision,
      stderr: written.stderr,
    });
  }

  try {
    mkdirSync(input.targetDir, { recursive: true });
    const untar = spawnSync('tar', ['-x', '-C', input.targetDir, '-f', archivePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    if (untar.error || (untar.status ?? 1) !== 0) {
      throw new BricksError('VALIDATION_FAILED', `Failed to expand git archive for brick "${input.brick.id}".`, {
        brickId: input.brick.id,
        stderr: String(untar.stderr ?? untar.error?.message ?? ''),
      });
    }
  } finally {
    rmSync(archivePath, { force: true });
  }

  rmSync(join(input.targetDir, '.git'), { recursive: true, force: true });
  const files = listTree(input.targetDir);
  return {
    mode: 'git-archive',
    files,
    artifactSha256: hashDirectoryTree(input.targetDir),
    sourceDir: input.sourceDir,
    targetDir: input.targetDir,
    buildResult: null,
    buildRan: false,
  };
}

// ---------------------------------------------------------------------------
// Sibling Mock lifecycle (DESIGN.md §8.3)
// ---------------------------------------------------------------------------

export type MockStrategy = SiblingMockStrategy;

export interface MockProcessInfo {
  readonly siblingId: string;
  readonly pid: number | null;
  readonly strategy: MockStrategy;
  readonly endpointUrl: string | null;
  readonly endpointEnv: string | null;
  readonly startedAt: string;
  /**
   * Whether the mock process is alive **at the moment `info()` was called** (a live `kill(pid, 0)`
   * probe, not a cached flag). `integrate` samples it *after* `close()`, so a reported `true` is a
   * real leak rather than a pre-reap snapshot.
   */
  readonly alive: boolean;
}

/** A started mock plus the endpoint it serves. `close()` is idempotent and always succeeds. */
export interface MockHandle {
  readonly siblingId: string;
  readonly strategy: MockStrategy;
  readonly endpointUrl: string | null;
  readonly endpointEnv: string | null;
  /** Environment overlay to inject into verify/integration child processes. */
  readonly env: Readonly<Record<string, string>>;
  readonly pid: number | null;
  readonly startedAt: string;
  info(): MockProcessInfo;
  close(): Promise<void>;
}

export interface StartMockOptions {
  readonly rootDir: string;
  readonly sibling: Sibling;
  /** Readiness polling budget for `local-server` (default 15s). */
  readonly readyTimeoutMs?: number | undefined;
  readonly readyPollIntervalMs?: number | undefined;
  /** Grace period before escalating SIGTERM → SIGKILL (default 5s). */
  readonly killTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

const DEFAULT_MOCK_READY_TIMEOUT_MS = 15_000;
const DEFAULT_MOCK_POLL_INTERVAL_MS = 100;
const DEFAULT_MOCK_KILL_TIMEOUT_MS = 5_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => {
    setTimeout(r, ms);
  });
}

/**
 * Start a Sibling's mock according to its `mock.strategy`.
 *
 * - `fixture` / `adapter-stub` need no process: the overlay is `endpoint_env = <mock dir>` (a path
 *   the consumer's own fixture loader or adapter picks up), which keeps them deterministic and
 *   dependency-free.
 * - `local-server` spawns `mock.start_cmd` **detached** (its own process group) so the whole tree
 *   the command forks — `pnpm run` → `node` → grandchildren — can be reaped with one `SIGKILL` to
 *   `-pid`. Killing only the direct child is the classic orphaned-mock bug: `pnpm` exits, the real
 *   server keeps listening and the next test run hijacks a dead port.
 *
 * The endpoint URL is taken from `mock.healthcheck` (the probe URL) because it is the only address
 * the blueprint actually declares; `start_cmd` is free-form. `__PORT__` / `{port}` placeholders in
 * `start_cmd`, `healthcheck` and `PORT` in the environment are substituted with a concrete free
 * port, so a mock can bind `0.0.0.0:0`-style ephemeral ports without knowing them up front.
 */
export async function startSiblingMock(options: StartMockOptions): Promise<MockHandle> {
  const mock = options.sibling.mock;
  if (!mock) {
    throw new BricksError('MOCK_NOT_FOUND', `Sibling "${options.sibling.id}" declares no mock; nothing to start.`, {
      siblingId: options.sibling.id,
    });
  }
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;
  const mockDir = resolveInside(options.rootDir, mock.path, `sibling "${options.sibling.id}".mock.path`);
  const endpointEnv = options.sibling.endpoint_env ?? null;
  const startedAt = new Date(now()).toISOString();

  if (mock.strategy !== 'local-server') {
    // fixture / adapter-stub: no child process, no readiness probe. The consumer addresses the
    // mock through a path, which is all these strategies need.
    const env: Record<string, string> = endpointEnv !== null ? { [endpointEnv]: mockDir } : {};
    return makeHandle({
      siblingId: options.sibling.id,
      strategy: mock.strategy,
      endpointUrl: null,
      endpointEnv,
      env,
      pid: null,
      startedAt,
      close: async () => {},
    });
  }

  if (!mock.start_cmd) {
    throw new BricksError('MOCK_NOT_FOUND', `Sibling "${options.sibling.id}" uses local-server but declares no start_cmd.`, {
      siblingId: options.sibling.id,
      mockPath: mock.path,
    });
  }
  if (!existsSync(mockDir)) {
    throw new BricksError('MOCK_NOT_FOUND', `Mock directory "${mock.path}" for sibling "${options.sibling.id}" is missing.`, {
      siblingId: options.sibling.id,
      mockPath: mock.path,
    });
  }

  const port = await pickFreePort();
  const startCmd = substitutePort(mock.start_cmd, port);
  const healthcheckUrl = mock.healthcheck ? substitutePort(mock.healthcheck, port) : `http://127.0.0.1:${port}/`;

  const child = spawn(startCmd, {
    cwd: mockDir,
    shell: true,
    detached: true, // own process group ⇒ one group kill reaps wrappers and grandchildren
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(endpointEnv !== null ? { [endpointEnv]: healthcheckUrl } : {}), PORT: String(port) },
  });

  let output = '';
  const capture = (chunk: unknown): void => {
    if (output.length < OUTPUT_CAPTURE_LIMIT) output += String(chunk);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });

  const ready = await waitForHealthcheck({
    url: healthcheckUrl,
    timeoutMs: options.readyTimeoutMs ?? DEFAULT_MOCK_READY_TIMEOUT_MS,
    intervalMs: options.readyPollIntervalMs ?? DEFAULT_MOCK_POLL_INTERVAL_MS,
    now,
    sleep,
    isProcessGone: () => child.exitCode !== null || child.signalCode !== null,
    output: () => output,
    siblingId: options.sibling.id,
  });

  if (!ready.ok) {
    await terminateProcessTree(child, options.killTimeoutMs ?? DEFAULT_MOCK_KILL_TIMEOUT_MS);
    throw new BricksError('MOCK_NOT_FOUND', `Mock for sibling "${options.sibling.id}" failed its healthcheck: ${ready.reason}`, {
      siblingId: options.sibling.id,
      command: startCmd,
      healthcheck: healthcheckUrl,
      output,
    });
  }

  const env: Record<string, string> = {};
  if (endpointEnv !== null) env[endpointEnv] = healthcheckUrl;

  let closed = false;
  return makeHandle({
    siblingId: options.sibling.id,
    strategy: mock.strategy,
    endpointUrl: healthcheckUrl,
    endpointEnv,
    env,
    pid: child.pid ?? null,
    startedAt,
    close: async () => {
      if (closed) return; // idempotent: double-close (finally + explicit) must be a no-op
      closed = true;
      await terminateProcessTree(child, options.killTimeoutMs ?? DEFAULT_MOCK_KILL_TIMEOUT_MS, exited);
    },
  });
}

function makeHandle(
  input: Omit<MockProcessInfo, 'alive'> & {
    readonly env: Readonly<Record<string, string>>;
    readonly close: () => Promise<void>;
  },
): MockHandle {
  const base = {
    siblingId: input.siblingId,
    strategy: input.strategy,
    endpointUrl: input.endpointUrl,
    endpointEnv: input.endpointEnv,
    pid: input.pid,
    startedAt: input.startedAt,
  };
  return {
    ...base,
    env: input.env,
    info: () => ({ ...base, alive: input.pid !== null && isPidAlive(input.pid) }),
    close: input.close,
  };
}

function substitutePort(value: string, port: number): string {
  return value.replaceAll('__PORT__', String(port)).replaceAll('{port}', String(port));
}

/**
 * Ask the kernel for a currently-free ephemeral port by binding `127.0.0.1:0`.
 *
 * Inherently racy (the port is released before the mock binds it), which is why the healthcheck —
 * not this function — decides readiness. Doing it this way still beats a fixed port: a fixed port
 * collides with whatever else is already running on the machine, which is the failure mode we see
 * most often in CI.
 */
async function pickFreePort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

interface HealthcheckOptions {
  readonly url: string;
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly isProcessGone: () => boolean;
  readonly output: () => string;
  readonly siblingId: string;
}

/**
 * Poll `url` until it answers (any status < 500) or the budget expires.
 *
 * Process death short-circuits the wait: there is no point polling for 15 s against a mock whose
 * `start_cmd` crashed on a missing dependency — the caller gets the captured output instead.
 */
async function waitForHealthcheck(options: HealthcheckOptions): Promise<{ ok: boolean; reason: string }> {
  const deadline = options.now() + options.timeoutMs;
  let lastError = 'no response';
  for (;;) {
    if (options.isProcessGone()) {
      return { ok: false, reason: `process exited before becoming ready (${options.output().trim() || 'no output'})` };
    }
    const probe = await probeHttp(options.url, Math.min(2_000, Math.max(250, options.timeoutMs)));
    if (probe.ok) return { ok: true, reason: 'ready' };
    lastError = probe.reason;
    if (options.now() >= deadline) {
      return { ok: false, reason: `healthcheck ${options.url} not ready within ${options.timeoutMs}ms (${lastError})` };
    }
    await options.sleep(options.intervalMs);
  }
}

function probeHttp(url: string, timeoutMs: number): Promise<{ ok: boolean; reason: string }> {
  return new Promise((resolveProbe) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      resolveProbe({ ok: false, reason: `invalid healthcheck URL "${url}"` });
      return;
    }
    const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = requestFn(
      parsed,
      { method: 'GET', timeout: timeoutMs, headers: { accept: '*/*' } },
      (res) => {
        res.resume(); // drain so the socket is released
        const status = res.statusCode ?? 0;
        resolveProbe(status > 0 && status < 500 ? { ok: true, reason: `status ${status}` } : { ok: false, reason: `status ${status}` });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolveProbe({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err) => resolveProbe({ ok: false, reason: err.message }));
    req.end();
  });
}

/**
 * Reap a detached child's **entire process group**, escalating SIGTERM → SIGKILL.
 *
 * Resolution is not "I sent a signal" but "the tree is gone": after SIGKILL we poll liveness until
 * the kernel reports `ESRCH`, so a caller that asserts "no residue" is asserting a fact, not a hope.
 */
async function terminateProcessTree(
  child: ChildProcess,
  killTimeoutMs: number,
  exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (child.exitCode !== null && !isPidAlive(pid)) return; // already reaped

  const signalGroup = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal); // negative pid ⇒ the whole process group
      return true;
    } catch {
      // Group already gone (ESRCH) or, rarely, the child did not get its own group (EPERM/EINVAL).
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  };

  let gone = !signalGroup('SIGTERM');
  const deadline = Date.now() + Math.max(0, killTimeoutMs);
  while (!gone && Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      gone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!gone) {
    signalGroup('SIGKILL');
    // Poll for the kernel to report the group gone; SIGKILL cannot be ignored.
    const hardDeadline = Date.now() + 3_000;
    while (Date.now() < hardDeadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  // Let the `exit` event flush so the caller's captured output is complete.
  if (exited) await Promise.race([exited, new Promise((r) => setTimeout(r, 1_000))]);
}

// ---------------------------------------------------------------------------
// Contract / mock verification (brick_verify_contracts)
// ---------------------------------------------------------------------------

export type VerifyMode = 'mock' | 'live';

export interface ContractVerification {
  readonly contractId: string;
  readonly provider: string;
  readonly providerKind: 'brick' | 'sibling';
  readonly version: string;
  readonly specPath: string;
  readonly specHash: string | null;
  readonly expectedSpecHash: string | null;
  readonly hashOk: boolean;
  readonly command: string | null;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly status: 'passed' | 'failed' | 'skipped';
  readonly reason: string | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface MockVerification {
  readonly siblingId: string;
  readonly strategy: MockStrategy;
  readonly mockPath: string;
  readonly mockSha256: string | null;
  readonly command: string | null;
  readonly started: boolean;
  readonly endpointUrl: string | null;
  readonly endpointEnv: string | null;
  /**
   * OS pid of the mock process, when one was spawned. Reported so a caller (or a test) can prove
   * the process is really gone after `close()` rather than take it on faith.
   */
  readonly pid: number | null;
  readonly exitCode: number | null;
  readonly status: 'passed' | 'failed' | 'skipped' | 'not-configured';
  readonly reason: string | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly mode: VerifyMode;
  readonly blueprintRevision: number;
  readonly checkedAt: string;
  readonly contracts: readonly ContractVerification[];
  readonly mocks: readonly MockVerification[];
  readonly summary: string;
  /** Written report path (relative to the project root), when `writeReport` was requested. */
  readonly reportPath: string | null;
}

export interface VerifyContractsOptions {
  readonly rootDir: string;
  readonly actor?: Actor | undefined;
  /** `mock` (default) runs tests against `mocks/`; `live` probes the real endpoints. */
  readonly mode?: VerifyMode | undefined;
  /** Only verify these contract ids (default: every contract). */
  readonly contractIds?: readonly string[] | undefined;
  /** Only run this many verifications concurrently (default 1: commands are heavy and IO-bound). */
  /**
   * Persist the report under `.dsh-brick/reports/`.
   *
   * - `true` / omitted: never write (the caller keeps the report in memory).
   * - `true`: always write, success or failure. Correct for a **standalone** verification whose own
   *   report *is* the product — a rejected run that leaves no diagnostics behind is useless.
   * - `'on-success'`: write only when the verification passed. Required by any caller whose
   *   rejection contract is "zero side effects": `integrate` (DESIGN.md §7) must not leave a
   *   report file behind when it refuses the integration.
   */
  readonly writeReport?: boolean | 'on-success' | undefined;
  readonly readyTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Skip the `verify_cmd` execution and only check spec hashes (used by `integrate` pre-flight). */
  readonly hashOnly?: boolean | undefined;
}

/**
 * `brick_verify_contracts`: verify every contract's spec hash, run its `verify_cmd`, and — in
 * `mock` mode only — start, probe, exercise and reap each `mock`-bearing Sibling's mock server.
 *
 * Ordering matters for safety: mocks are started **before** any verify command and are all reaped
 * in a `finally`, so a throwing verify command cannot leak a listening process. `live` mode never
 * starts a mock at all: that is the whole point of having two modes.
 */
export async function verifyContracts(options: VerifyContractsOptions): Promise<VerifyReport> {
  const rootDir = resolve(options.rootDir);
  const mode = options.mode ?? 'mock';
  const blueprint = readBlueprintYaml(rootDir);
  const now = options.now ?? (() => Date.now());
  const checkedAt = new Date(now()).toISOString();
  const selected = options.contractIds === undefined ? null : new Set(options.contractIds);

  const mocks: MockVerification[] = [];
  const contracts: ContractVerification[] = [];

  const mockBearing = blueprint.siblings.filter((s) => s.mock !== undefined);
  const liveMode = mode === 'live';

  const handles: MockHandle[] = [];
  try {
    // ---- Sibling mocks -------------------------------------------------------------
    for (const sibling of mockBearing) {
      const mock = sibling.mock!;
      const mockDirAbs = resolveInside(rootDir, mock.path, `sibling "${sibling.id}".mock.path`);
      const mockSha256 = existsSync(mockDirAbs) ? hashDirectoryTree(mockDirAbs) : null;
      const start = now();

      if (liveMode) {
        mocks.push({
          siblingId: sibling.id,
          strategy: mock.strategy,
          mockPath: mock.path,
          mockSha256,
          command: null,
          started: false,
          endpointUrl: null,
          endpointEnv: sibling.endpoint_env ?? null,
          pid: null,
          exitCode: null,
          status: 'skipped',
          reason: 'live mode: mocks are not started; the real endpoint is exercised',
          durationMs: now() - start,
          stdout: '',
          stderr: '',
        });
        continue;
      }

      let handle: MockHandle | null = null;
      try {
        handle = await startSiblingMock({
          rootDir,
          sibling,
          now,
          ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
        });
        handles.push(handle);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        mocks.push({
          siblingId: sibling.id,
          strategy: mock.strategy,
          mockPath: mock.path,
          mockSha256,
          command: mock.start_cmd ?? null,
          started: false,
          endpointUrl: mock.healthcheck ?? null,
          endpointEnv: sibling.endpoint_env ?? null,
          pid: null,
          exitCode: null,
          status: 'failed',
          reason: `mock could not be started: ${message}`,
          durationMs: now() - start,
          stdout: '',
          stderr: message,
        });
        continue;
      }

      // The mock's own contract-conformance command runs from the mock dir by design: the fixture
      // and the tests that assert on it live together under `mocks/<id>/`.
      const verify = mock.verify_cmd
        ? runCommand(mock.verify_cmd, { cwd: mockDirAbs, env: handle.env, now })
        : null;
      const passed = verify === null || verify.exitCode === 0;
      mocks.push({
        siblingId: sibling.id,
        strategy: mock.strategy,
        mockPath: mock.path,
        mockSha256,
        command: mock.verify_cmd ?? null,
        started: true,
        endpointUrl: handle.endpointUrl,
        endpointEnv: handle.endpointEnv,
        pid: handle.pid,
        exitCode: verify?.exitCode ?? null,
        status: passed ? 'passed' : 'failed',
        reason: verify === null ? 'mock declares no verify_cmd; start + healthcheck only' : passed ? null : `verify_cmd exited ${verify.exitCode}`,
        durationMs: now() - start,
        stdout: verify?.stdout ?? '',
        stderr: verify?.stderr ?? '',
      });
    }

    // ---- Contracts -----------------------------------------------------------------
    const mockEnv: Record<string, string> = {};
    for (const handle of handles) Object.assign(mockEnv, handle.env);

    for (const contract of blueprint.contracts) {
      if (selected !== null && !selected.has(contract.id)) continue;
      contracts.push(
        verifyOneContract({ rootDir, blueprint, contract, mode, env: mockEnv, now, hashOnly: options.hashOnly === true }),
      );
    }
  } finally {
    // Reverse start order: the last mock started is the first reaped.
    for (const handle of handles.splice(0).reverse()) {
      await handle.close();
    }
  }

  const failedContracts = contracts.filter((c) => c.status === 'failed');
  const failedMocks = mocks.filter((m) => m.status === 'failed');
  const ok = failedContracts.length === 0 && failedMocks.length === 0;

  const parts: string[] = [];
  parts.push(`mode=${mode}`);
  parts.push(`${contracts.length} contract(s): ${contracts.filter((c) => c.status === 'passed').length} passed, ${failedContracts.length} failed`);
  if (mockBearing.length > 0) {
    parts.push(`${mockBearing.length} mock(s): ${mocks.filter((m) => m.status === 'passed').length} passed, ${failedMocks.length} failed`);
  } else {
    parts.push('no sibling mock declared');
  }

  const report: VerifyReport = {
    ok,
    mode,
    blueprintRevision: blueprint.revision,
    checkedAt,
    contracts,
    mocks,
    summary: parts.join('; '),
    reportPath: null,
  };

  const shouldWrite =
    options.writeReport === true || (options.writeReport === 'on-success' && ok);
  if (shouldWrite) {
    return { ...report, reportPath: writeVerifyReport(rootDir, report) };
  }
  return report;
}

function verifyOneContract(input: {
  readonly rootDir: string;
  readonly blueprint: Blueprint;
  readonly contract: Contract;
  readonly mode: VerifyMode;
  readonly env: Readonly<Record<string, string>>;
  readonly now: () => number;
  readonly hashOnly: boolean;
}): ContractVerification {
  const { contract, blueprint, rootDir } = input;
  const start = input.now();
  const specAbs = resolveSpecPath(rootDir, contract.spec_path);
  const specHash = specAbs !== null ? computeSpecHash(specAbs) : null;
  const expected = contract.spec_hash ?? null;
  const hashOk = specHash !== null && expected !== null && normalizeHash(specHash) === normalizeHash(expected);

  const providerBrick = blueprint.bricks.find((b) => b.id === contract.provider);
  const providerSibling = blueprint.siblings.find((s) => s.id === contract.provider);
  const providerKind: 'brick' | 'sibling' = providerSibling !== undefined ? 'sibling' : 'brick';

  const cwd =
    contract.verify_cwd === 'provider' && providerBrick?.path !== undefined
      ? resolveInside(rootDir, providerBrick.path, `contract "${contract.id}" verify_cwd`)
      : rootDir;

  const base = {
    contractId: contract.id,
    provider: contract.provider,
    providerKind,
    version: contract.version,
    specPath: contract.spec_path,
    specHash,
    expectedSpecHash: expected,
    hashOk,
    command: contract.verify_cmd ?? null,
    cwd,
  };

  if (specHash === null) {
    return {
      ...base,
      exitCode: null,
      status: 'failed',
      reason: `spec file "${contract.spec_path}" is missing or outside the project`,
      durationMs: input.now() - start,
      stdout: '',
      stderr: '',
    };
  }
  if (!hashOk) {
    return {
      ...base,
      exitCode: null,
      status: 'failed',
      reason: `spec_hash mismatch for "${contract.id}" (expected ${expected ?? '<none>'}, actual ${specHash})`,
      durationMs: input.now() - start,
      stdout: '',
      stderr: '',
    };
  }
  if (input.hashOnly) {
    return {
      ...base,
      exitCode: null,
      status: 'passed',
      reason: 'hash-only check',
      durationMs: input.now() - start,
      stdout: '',
      stderr: '',
    };
  }
  if (!contract.verify_cmd) {
    return {
      ...base,
      exitCode: null,
      status: 'passed',
      reason: 'contract declares no verify_cmd; spec hash is the only check',
      durationMs: input.now() - start,
      stdout: '',
      stderr: '',
    };
  }

  const result = runCommand(contract.verify_cmd, { cwd, env: input.env, now: input.now });
  return {
    ...base,
    exitCode: result.exitCode,
    status: result.exitCode === 0 ? 'passed' : 'failed',
    reason: result.exitCode === 0 ? null : `verify_cmd exited ${result.exitCode}`,
    durationMs: input.now() - start,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Write a verification report under `.dsh-brick/reports/` and return its project-relative path. */
export function writeVerifyReport(rootDir: string, report: VerifyReport): string {
  const stamp = report.checkedAt.replace(/[:.]/g, '-');
  const name = `verify-contracts-${stamp}.json`;
  const rel = `${BRICKS_PATHS.reports}/${name}`;
  atomicWriteFileSync(pathIn(rootDir, rel), `${JSON.stringify(report, null, 2)}\n`);
  return rel;
}

// ---------------------------------------------------------------------------
// production-artifact audit (zero Mock leakage)
// ---------------------------------------------------------------------------

export interface MockLeakFinding {
  readonly file: string;
  readonly pattern: string;
  readonly snippet: string;
}

/**
 * Patterns that mean "a mock was baked into the release artifact".
 *
 * Deliberately conservative: each pattern is something a *production* artifact has no business
 * containing. A real `mocks/` path, a hard-coded localhost Mock URL passed as the endpoint, or a
 * literal mock fixture marker. A legitimate runtime that merely *reads* `process.env.<X>` does not
 * match — which is exactly the "produces via `endpoint_env`" contract we want to enforce.
 */
const MOCK_LEAK_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: 'mock-dir-reference', re: /(?:^|[^a-zA-Z0-9_.-])mocks\/[a-z0-9][a-z0-9._-]*\//i },
  { id: 'mock-marker', re: /\bdsh-bricks:mock(?:-fixture)?\b/i },
  { id: 'hardcoded-mock-endpoint', re: /https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/(?:mock|__mock__|fixtures?)\b/i },
  // Baked-in mock code: `./mocks/x`, `../mocks/x`, `/abs/mocks/x` (an explicit `(?:…\/)?` prefix —
  // letting `[^'"]*` absorb the `/` silently failed for `'./mocks/...'` because it is greedy).
  { id: 'mock-fixture-import', re: /from\s+['"](?:[^'"]*\/)?mocks\/[^'"]*['"]/i },
  // A module literally named `*.mock.ts|js`: mock implementation shipped inside the artifact.
  { id: 'mock-module-import', re: /from\s+['"][^'"]*\.mock\.(?:js|mjs|cjs|ts)['"]/i },
];

/**
 * Audit a staged production tree for Mock leakage.
 *
 * Only files whose extension suggests code/config are scanned: binary blobs (images, archives) are
 * skipped so a PNG cannot trip the audit, and the scan is bounded per file so a 100 MB bundle
 * cannot stall integration.
 */
export function auditMockLeakage(stagingDir: string): readonly MockLeakFinding[] {
  const findings: MockLeakFinding[] = [];
  const scannable = /\.(?:js|mjs|cjs|jsx|ts|tsx|json|ya?ml|toml|ini|env|sh|bash|zsh|py|rb|go|rs|java|kt|cs|php|lua|sql|txt|md|html|css)$/i;
  const maxBytes = 4 * 1024 * 1024;
  for (const rel of listTree(stagingDir)) {
    if (!scannable.test(rel)) continue;
    const abs = join(stagingDir, rel);
    let text: string;
    try {
      const st = statSync(abs);
      if (st.size > maxBytes) continue;
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    // Node_modules of a vendored bundle is production code; mocks/ inside it is still a leak.
    for (const pattern of MOCK_LEAK_PATTERNS) {
      const match = pattern.re.exec(text);
      if (match === null) continue;
      const at = Math.max(0, match.index - 40);
      findings.push({
        file: rel,
        pattern: pattern.id,
        snippet: text.slice(at, Math.min(text.length, match.index + match[0].length + 40)).replace(/\s+/g, ' ').trim(),
      });
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Integration gates + lock file (brick_integrate)
// ---------------------------------------------------------------------------

/** Statuses allowed to participate in integration (DESIGN.md §4.1 row 5). */
export const INTEGRATABLE_BRICK_STATUSES = ['ready', 'integrated', 'published'] as const;

export type IntegrationGateCode =
  | 'BLUEPRINT_INVALID'
  | 'PACK_TARBALL_UNSUPPORTED'
  | 'WORKSPACE_LINK_FORBIDDEN'
  | 'BRICK_STATUS_NOT_INTEGRATABLE'
  | 'BRICK_DRIFTED'
  | 'SUBREPO_MISSING'
  | 'SUBREPO_NOT_GIT'
  | 'SUBREPO_DIRTY'
  | 'SUBREPO_HEAD_MISMATCH'
  | 'CONTRACT_UNFROZEN'
  | 'CONTRACT_HASH_MISMATCH'
  | 'CONTRACT_NOT_VERIFIED'
  | 'MOCK_NOT_VERIFIED'
  | 'MOCK_LEAK'
  | 'BUILD_FAILED'
  | 'EXTRACT_FAILED'
  /** g-035: a recompilable brick's build surface reaches into the parent building. */
  | 'CROSS_BUILD_DEPENDENCY'
  | 'INTEGRATION_VERIFY_FAILED';

export interface IntegrationGateFailure {
  readonly code: IntegrationGateCode;
  readonly subject: string;
  readonly message: string;
  /** Structured form of a cross-building diagnostic (code CROSS_BUILD_DEPENDENCY only). */
  readonly findings?: readonly CrossBuildFinding[];
  /** The brick field/command the failure is about. */
  readonly field?: string;
}

export interface BrickLockEntry {
  readonly kind: string;
  readonly version: string;
  readonly commit: string | null;
  readonly delivery_mode: string;
  /** g-035: the delivery semantics applied (`frozen` = mounted as delivered, never rebuilt). */
  readonly delivery_build: DeliveryBuildPolicy;
  /** g-035: whether the brick's own source build ran during integration. */
  readonly build_ran: boolean;
  readonly mount_to: string;
  readonly artifact_sha256: string;
  readonly contracts: Readonly<
    Record<string, { readonly version: string; readonly spec_hash: string; readonly verified_exit_code: number | null }>
  >;
}

export interface SiblingLockEntry {
  readonly kind: string;
  readonly protocol: string;
  readonly endpoint_env: string | null;
  readonly mock_strategy: MockStrategy | null;
  /**
   * Digest of the Sibling's `mock.path` tree — recorded **only** when that mock was actually
   * verified in this run.
   *
   * Under `sibling_mode: 'live'` no mock is started and no `mock.verify_cmd` runs, so the digest
   * would attest to a mock nobody exercised: a consumer reading the lock would take "sha256 of an
   * unverified mock" for proof of conformance. In that mode this field is `null` and
   * {@link SiblingLockEntry.mock_verified} is `false`, which is an explicit "not applicable",
   * never a fabricated hash (mirroring how `mock_*` stays `null` for a mock-less sibling).
   */
  readonly mock_sha256: string | null;
  /** Whether `mock_sha256` was produced by a mock verification in this run (`false` in live mode). */
  readonly mock_verified: boolean;
  readonly mock_verified_exit_code: number | null;
  readonly contracts: Readonly<
    Record<
      string,
      { readonly version: string; readonly spec_hash: string; readonly verified_mode: VerifyMode; readonly verified_exit_code: number | null }
    >
  >;
}

export interface BricksLockSnapshot {
  readonly schema_version: 1;
  readonly generated_at: string;
  readonly blueprint_revision: number;
  readonly structure_version: string;
  readonly release: boolean;
  readonly bricks: Readonly<Record<string, BrickLockEntry>>;
  readonly siblings: Readonly<Record<string, SiblingLockEntry>>;
  readonly integration_verify: {
    readonly command: string | null;
    readonly sibling_mode: VerifyMode;
    readonly exit_code: number | null;
    readonly verified_at: string;
  };
}

export interface IntegrateOptions {
  readonly rootDir: string;
  readonly actor?: Actor | undefined;
  readonly now?: Date | undefined;
  /** Defaults to `true` (mock self-contained mode). `live` skips mock start-up entirely. */
  readonly siblingMode?: VerifyMode | undefined;
  /** Run contract/mock verification as part of integration (default `true`). */
  readonly verify?: boolean | undefined;
  /** A formal release: forbids `workspace-link` and runs the zero-Mock-leak audit. */
  readonly release?: boolean | undefined;
  /** Run `integration.verify_cmd` inside `integration/` after the swap (default `true`). */
  readonly runIntegrationVerify?: boolean | undefined;
  /** Run each brick's `delivery.build_cmd` for `dist-extract` (default `true`). */
  readonly build?: boolean | undefined;
  /**
   * g-036: lock upgrade (rebase). When `true`, a brick whose sub-repo HEAD no longer matches the
   * commit declared in `bricks.lock.json` is **not** refused with `SUBREPO_HEAD_MISMATCH`; instead
   * the run proceeds through every other gate (dirty tree, contract hash, verify, cross-building,
   * mock leak, integration verify) and the new lock records the current HEAD. The rebased bricks
   * are reported in `IntegrateResult.lockRebased` and in the `integration.executed` event.
   *
   * Default (`false` / omitted): `SUBREPO_HEAD_MISMATCH` still refuses with zero side effects, so
   * a lock can only be advanced through this explicit opt-in — never by hand-editing the lock file.
   */
  readonly acceptHead?: boolean | undefined;
  readonly readyTimeoutMs?: number | undefined;
}

/** g-036: one brick whose lock commit was rebased to the current sub-repo HEAD in this run. */
export interface LockRebaseEntry {
  readonly brickId: string;
  /** The commit previously declared in `bricks.lock.json` (or the blueprint `source.commit`). */
  readonly from: string | null;
  /** The sub-repo HEAD written into the new lock. */
  readonly to: string | null;
}

export interface BrickIntegrationOutcome {
  readonly brickId: string;
  readonly mode: ImplementedExtractMode;
  readonly mountTo: string;
  readonly artifactSha256: string;
  readonly fileCount: number;
  readonly commit: string | null;
  /** g-035: the delivery semantics actually applied (`frozen` = the integrator never built it). */
  readonly deliveryBuild: DeliveryBuildPolicy;
  /** g-035: whether the brick's own source build ran during this integration. */
  readonly buildRan: boolean;
}

export interface IntegrateResult {
  readonly ok: boolean;
  readonly release: boolean;
  readonly siblingMode: VerifyMode;
  readonly bricks: readonly BrickIntegrationOutcome[];
  readonly failures: readonly IntegrationGateFailure[];
  readonly lock: BricksLockSnapshot | null;
  readonly lockPath: string | null;
  readonly verify: VerifyReport | null;
  readonly mockLeakFindings: readonly MockLeakFinding[];
  /**
   * Mocks started **around `integration.verify_cmd`** (separate from the ones `verifyContracts()`
   * starts for the gate). `[]` when no Sibling declares a mock or in `live` mode — "not
   * applicable", never a fabricated record.
   */
  readonly integrationMocks: readonly MockProcessInfo[];
  readonly integrationVerifyExitCode: number | null;
  /**
   * Whether `integration.verify_cmd` actually **ran to completion**.
   *
   * `integrationVerifyExitCode === null` is ambiguous on its own: it means "no command declared",
   * "`runIntegrationVerify: false`", *and* "the command could not even be prepared (a Sibling mock
   * failed its healthcheck)". This flag is the unambiguous answer — `false` on every refusal that
   * happened before the child process was spawned, so a caller (or a human reading the refusal)
   * never mistakes "never ran" for "ran and passed with no exit code".
   */
  readonly integrationVerifyRan: boolean;
  /**
   * g-036: bricks whose lock commit was rebased to their current HEAD (only with
   * `acceptHead: true`). Always an array (`[]` when no lock entry moved), never omitted, so a
   * reader can tell "no rebase happened" from "this result predates the field".
   */
  readonly lockRebased: readonly LockRebaseEntry[];
  readonly summary: string;
  readonly reportPath: string | null;
}

function fail(code: IntegrationGateCode, subject: string, message: string): IntegrationGateFailure {
  return { code, subject, message };
}

/**
 * The pure, read-only half of `brick_integrate`: every gate that can be decided without touching
 * the filesystem outside the project's existing state.
 *
 * Split out so tests — and the Host UI — can render "why integration would be refused" without
 * running a build or spawning a mock.
 */
export function evaluateIntegrationGates(input: {
  readonly rootDir: string;
  readonly blueprint: Blueprint;
  readonly release: boolean;
  readonly allowWorkspaceLinkOnRelease?: boolean | undefined;
  /**
   * Verification mode. A `live` integration talks to the real endpoints, so a missing `mocks/`
   * directory is irrelevant and must not block it; `mock` mode needs the directory present.
   */
  readonly siblingMode?: VerifyMode | undefined;
  /**
   * g-036: lock upgrade path — accept a sub-repo HEAD that differs from the commit declared in
   * `bricks.lock.json` and record the current HEAD in the new lock instead of refusing with
   * `SUBREPO_HEAD_MISMATCH`. Every other gate still applies.
   */
  readonly acceptHead?: boolean | undefined;
}): readonly IntegrationGateFailure[] {
  const rootDir = resolve(input.rootDir);
  const failures: IntegrationGateFailure[] = [];
  const lock = readBricksLock(rootDir);

  const siblingsById = new Map(input.blueprint.siblings.map((s) => [s.id, s]));
  const contractsById = new Map(input.blueprint.contracts.map((c) => [c.id, c]));

  for (const brick of input.blueprint.bricks) {
    const delivery = brick.delivery;
    if (!delivery) {
      failures.push(fail('BRICK_STATUS_NOT_INTEGRATABLE', brick.id, `brick "${brick.id}" declares no delivery block`));
      continue;
    }
    if (delivery.mode === 'pack-tarball') {
      failures.push(
        fail('PACK_TARBALL_UNSUPPORTED', brick.id, `brick "${brick.id}" uses pack-tarball, which Phase 4 does not implement yet`),
      );
      continue;
    }
    if (delivery.mode === 'workspace-link') {
      if (input.release && input.allowWorkspaceLinkOnRelease !== true) {
        failures.push(
          fail('WORKSPACE_LINK_FORBIDDEN', brick.id, `brick "${brick.id}" uses workspace-link, which a formal release forbids`),
        );
      }
      continue; // a non-release workspace-link run is a local shortcut, not an extraction
    }

    if (brick.status === 'drifted') {
      failures.push(fail('BRICK_DRIFTED', brick.id, `brick "${brick.id}" is drifted; adapt to the new contract and re-verify first`));
      continue;
    }
    if (!(INTEGRATABLE_BRICK_STATUSES as readonly string[]).includes(brick.status)) {
      failures.push(
        fail(
          'BRICK_STATUS_NOT_INTEGRATABLE',
          brick.id,
          `brick "${brick.id}" has status "${brick.status}"; integration requires ${INTEGRATABLE_BRICK_STATUSES.join(' | ')}`,
        ),
      );
      continue;
    }
    if (brick.kind !== 'local') continue; // external-published bricks are mounted from the registry, not from a local sub-repo

    // ---- sub-repo cleanliness + HEAD ------------------------------------------------
    const diag = diagnoseBrickRepo(rootDir, brick, lock);
    if (diag.error === 'repository directory missing') {
      failures.push(fail('SUBREPO_MISSING', brick.id, `sub-repo for brick "${brick.id}" is missing at "${diag.repoPath}"`));
      continue;
    }
    if (!diag.isGitRepo) {
      failures.push(fail('SUBREPO_NOT_GIT', brick.id, `sub-repo for brick "${brick.id}" is not a git work tree (${diag.error ?? 'unknown error'})`));
      continue;
    }
    if (diag.dirty) {
      failures.push(
        fail(
          'SUBREPO_DIRTY',
          brick.id,
          `sub-repo for brick "${brick.id}" has ${diag.dirtyEntries.length} uncommitted change(s): ${diag.dirtyEntries.slice(0, 5).join(', ')}`,
        ),
      );
      continue;
    }
    if (diag.headMismatch) {
      // g-036: the explicit lock-upgrade path. The brick passes this gate; every other gate below
      // still runs, and the new lock records the current HEAD (see `lockRebased`).
      if (input.acceptHead === true) continue;
      failures.push(
        fail(
          'SUBREPO_HEAD_MISMATCH',
          brick.id,
          `sub-repo HEAD ${diag.head ?? '<unknown>'} does not match declared commit ${diag.declaredCommit ?? '<none>'} for brick "${brick.id}" ` +
            '(after the brick delivered a new commit, re-run brick_integrate with accept_head: true to upgrade the lock; never hand-edit bricks.lock.json)',
        ),
      );
      continue;
    }

    // ---- contracts consumed by this brick -------------------------------------------
    for (const edge of input.blueprint.edges) {
      if (edge.from !== brick.id) continue;
      const contract = contractsById.get(edge.contract_id);
      if (!contract) {
        failures.push(fail('CONTRACT_UNFROZEN', brick.id, `brick "${brick.id}" references unknown contract "${edge.contract_id}"`));
        continue;
      }
      if (contract.status !== 'frozen') {
        failures.push(
          fail(
            'CONTRACT_UNFROZEN',
            contract.id,
            `contract "${contract.id}" consumed by "${brick.id}" is "${contract.status}"; only frozen contracts may be integrated`,
          ),
        );
        continue;
      }
      const specAbs = resolveSpecPath(rootDir, contract.spec_path);
      if (specAbs === null) {
        failures.push(fail('CONTRACT_HASH_MISMATCH', contract.id, `spec file "${contract.spec_path}" for contract "${contract.id}" is missing`));
        continue;
      }
      const actual = computeSpecHash(specAbs);
      if (contract.spec_hash === undefined || normalizeHash(actual) !== normalizeHash(contract.spec_hash)) {
        failures.push(
          fail(
            'CONTRACT_HASH_MISMATCH',
            contract.id,
            `spec_hash mismatch for contract "${contract.id}" (declared ${contract.spec_hash ?? '<none>'}, actual ${actual})`,
          ),
        );
      }
    }
  }

  // ---- sibling mocks: only mock-bearing siblings are gated at all --------------------
  for (const sibling of siblingsById.values()) {
    if (sibling.mock === undefined) continue; // mock-less sibling: nothing to gate (by design)
    if (input.siblingMode === 'live') continue; // live mode never touches mocks/
    const mockDirAbs = (() => {
      try {
        return resolveInside(rootDir, sibling.mock!.path, `sibling "${sibling.id}".mock.path`);
      } catch {
        return null;
      }
    })();
    if (mockDirAbs === null || !existsSync(mockDirAbs)) {
      failures.push(
        fail('MOCK_NOT_VERIFIED', sibling.id, `mock directory "${sibling.mock.path}" for sibling "${sibling.id}" is missing`),
      );
    }
  }

  return failures;
}

/**
 * `brick_integrate`: verify → extract to staging → audit → swap → write lock → record event.
 *
 * Failure discipline: gates run first and the function **returns** `ok: false` with details instead
 * of throwing (`throwing` would be indistinguishable from a crash for the Host tool boundary). The
 * one exception is an unreadable/invalid `blueprint.yaml`, which propagates as `BricksError` from
 * `readBlueprintYaml` because nothing can be decided without it.
 */
export async function integrate(options: IntegrateOptions): Promise<IntegrateResult> {
  const rootDir = resolve(options.rootDir);
  const siblingMode = options.siblingMode ?? 'mock';
  const release = options.release === true;
  const now = options.now ?? new Date();
  const nowMs = () => now.getTime();
  const actor = options.actor ?? { kind: 'system' };
  const blueprint = readBlueprintYaml(rootDir);
  const config = readIntegrationConfig(rootDir);
  const acceptHead = options.acceptHead === true;
  const buildSkipped = options.build === false;
  // g-036: the commits to rebase, computed before any write from the lock as it stands now. Only
  // with `acceptHead`; `[]` otherwise. The lock itself is written only on a fully successful run.
  const lockRebased: LockRebaseEntry[] = acceptHead ? planLockRebase(rootDir, blueprint) : [];

  const base = {
    release,
    siblingMode,
    lock: null,
    lockPath: null,
    verify: null,
    mockLeakFindings: [] as readonly MockLeakFinding[],
    integrationMocks: [] as readonly MockProcessInfo[],
    integrationVerifyExitCode: null,
    // Every early refusal in this function happens before `integration.verify_cmd` is even
    // considered, so the honest default is "did not run"; the one place that flips it is below.
    integrationVerifyRan: false,
    lockRebased: [] as readonly LockRebaseEntry[],
    reportPath: null,
  } satisfies Partial<IntegrateResult>;

  // ---- gate 1: static, read-only ---------------------------------------------------
  const staticFailures = evaluateIntegrationGates({
    rootDir,
    blueprint,
    release,
    acceptHead,
    siblingMode,
    ...(config?.integration.allow_workspace_link_on_release !== undefined
      ? { allowWorkspaceLinkOnRelease: config.integration.allow_workspace_link_on_release }
      : {}),
  });
  if (staticFailures.length > 0) {
    return {
      ...base,
      ok: false,
      bricks: [],
      failures: staticFailures,
      summary: `integration refused: ${staticFailures.length} gate failure(s) — ${staticFailures.map((f) => f.code).join(', ')}`,
    };
  }

  // ---- gate 2: contracts + sibling mocks (no writes yet) ---------------------------
  let verify: VerifyReport | null = null;
  if (options.verify !== false) {
    verify = await verifyContracts({
      rootDir,
      actor,
      mode: siblingMode,
      // `integrate` promises a **zero-side-effect** refusal (DESIGN.md §7), and this gate runs
      // before anything is mounted — so it must not persist anything here. Not even on success:
      // gates 3 (mock leak) and 4 (`integration.verify_cmd`) can still refuse afterwards, and a
      // report file would then be residue of a refused integration. The successful path writes the
      // verification report itself, at the very end, next to the lock (see below).
      writeReport: false,
      now: () => now.getTime(),
      hashOnly: false,
      ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    });
    const verifyFailures: IntegrationGateFailure[] = [];
    for (const c of verify.contracts) {
      if (c.status === 'failed') verifyFailures.push(fail('CONTRACT_NOT_VERIFIED', c.contractId, c.reason ?? 'contract verification failed'));
    }
    for (const m of verify.mocks) {
      if (m.status === 'failed') verifyFailures.push(fail('MOCK_NOT_VERIFIED', m.siblingId, m.reason ?? 'sibling mock verification failed'));
    }
    if (verifyFailures.length > 0) {
      return {
        ...base,
        verify,
        ok: false,
        bricks: [],
        failures: verifyFailures,
        summary: `integration refused: ${verifyFailures.length} verification failure(s)`,
      };
    }
  }

  // ---- extraction to staging ------------------------------------------------------
  const extractable = blueprint.bricks.filter(
    (b) => b.delivery !== undefined && (b.delivery.mode === 'dist-extract' || b.delivery.mode === 'git-archive'),
  );
  const stagingRoot = pathIn(rootDir, `${BRICKS_PATHS.control}/runtime/integration-staging`);
  const outcomes: BrickIntegrationOutcome[] = [];
  const plan: {
    readonly brick: Brick;
    readonly staged: string;
    readonly finalAbs: string;
    readonly result: ExtractResult;
    /** The brick's real sub-repo (never the scratch build tree): the lock records its HEAD. */
    readonly repoDir: string;
  }[] = [];

  // ---- gate 2b (g-035): the build surface must not reach into the parent building ----------
  // Checked before any build runs and before anything is written: a build script that scans
  // `../` or an absolute path cannot be "fixed" by changing where integration stages its tree.
  // A frozen delivery is scanned too — a build script that reaches into a sibling is a defect of
  // the delivered brick even though the integrator never runs it.
  const crossBuildFailures: IntegrationGateFailure[] = [];
  for (const brick of extractable) {
    if (brick.kind !== 'local') continue;
    const delivery = brick.delivery!;
    const sourceDir = resolveInside(rootDir, brick.path ?? defaultBrickPath(brick.id), `brick "${brick.id}".path`);
    if (effectiveDeliveryBuild(delivery) === 'recompilable') {
      const cmdFindings = inspectDeliveryBuildCommandFor(delivery);
      if (cmdFindings.length > 0) {
        crossBuildFailures.push({
          code: 'CROSS_BUILD_DEPENDENCY',
          subject: brick.id,
          field: 'delivery.build_cmd',
          message: formatBuildFindings(brick.id, cmdFindings),
          findings: cmdFindings,
        });
      }
    }
    const surfaceFindings = scanBrickBuildSurface(sourceDir);
    if (surfaceFindings.length > 0) {
      crossBuildFailures.push({
        code: 'CROSS_BUILD_DEPENDENCY',
        subject: brick.id,
        field: surfaceFindings[0]!.where,
        message: formatBuildFindings(brick.id, surfaceFindings),
        findings: surfaceFindings,
      });
    }
  }
  if (crossBuildFailures.length > 0) {
    return {
      ...base,
      verify,
      ok: false,
      bricks: [],
      failures: crossBuildFailures,
      summary:
        `integration refused: ${crossBuildFailures.length} cross-building build dependency finding(s) — ` +
        crossBuildFailures.map((f) => f.subject).join(', '),
    };
  }

  try {
    rmSync(stagingRoot, { recursive: true, force: true });
    mkdirSync(stagingRoot, { recursive: true });

    for (const brick of extractable) {
      const delivery = brick.delivery!;
      const mountTo = delivery.mount_to ?? `${BRICKS_PATHS.integration}/vendor/${brick.id}`;
      const staged = join(stagingRoot, brick.id);
      const finalAbs = resolveInside(rootDir, mountTo, `brick "${brick.id}".delivery.mount_to`);
      const sourceDir =
        brick.kind === 'local'
          ? resolveInside(rootDir, brick.path ?? defaultBrickPath(brick.id), `brick "${brick.id}".path`)
          : finalAbs; // external-published bricks are already materialized at mount_to

      let result: ExtractResult;
      try {
        if (brick.kind !== 'local') {
          if (!existsSync(finalAbs)) {
            throw new BricksError('INVALID_INPUT', `external brick "${brick.id}" is not materialized at "${mountTo}"`, {
              brickId: brick.id,
              mountTo,
            });
          }
          // Nothing to copy: hash what is already mounted (it came from the registry, not the repo).
          result = {
            mode: delivery.mode as ImplementedExtractMode,
            files: listTree(finalAbs),
            artifactSha256: hashDirectoryTree(finalAbs),
            sourceDir: finalAbs,
            targetDir: finalAbs,
            buildResult: null,
            buildRan: false,
          };
        } else if (delivery.mode === 'git-archive') {
          result = extractGitArchive({ brick, sourceDir, targetDir: staged });
        } else {
          // g-035: only a `recompilable` delivery may build, and only in a pristine copy of the
          // clean HEAD (never in the audited sub-repo itself: otherwise `dist/` would appear as
          // an untracked change and the next run would refuse with SUBREPO_DIRTY). A `frozen`
          // delivery is extracted as committed — the integrator never runs the brick's source
          // build.
          let buildSource = sourceDir;
          if (deliveryAllowsBuild(delivery) && options.build !== false) {
            const scratch = join(stagingRoot, `${brick.id}.build`);
            const prepared = materializeScratchTree({ sourceDir, targetDir: scratch });
            if (!prepared.ok) {
              throw new BricksError(
                'VALIDATION_FAILED',
                `cannot prepare a build tree for brick "${brick.id}": ${prepared.reason ?? 'unknown error'}`,
                { brickId: brick.id },
              );
            }
            buildSource = scratch;
          }
          result = extractDist({
            rootDir,
            brick,
            sourceDir: buildSource,
            targetDir: staged,
            build: options.build !== false,
            now: nowMs,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Distinguish "the build died" from "the build produced nothing to mount": both are
        // extraction failures, but only the first is fixed by looking at the brick's build log.
        const buildFailed = message.startsWith('build_cmd failed');
        if (buildFailed) {
          // g-035: a recompilable build that fails inside the scratch tree is almost always a
          // cross-building dependency (it expected the sibling checkouts of the original layout).
          // The actionable message is the refactor, not "retry with a deeper search".
          return {
            ...base,
            verify,
            ok: false,
            bricks: outcomes,
            failures: [
              fail(
                'BUILD_FAILED',
                brick.id,
                `${message} (build ran in an isolated scratch tree; if the command references another ` +
                  'brick via ../, an absolute path or an upward scan it cannot succeed here — make the ' +
                  'build self-contained or ship the artifact with delivery.build: "frozen")',
              ),
            ],
            summary: `integration refused: build failed for brick "${brick.id}"`,
          };
        }
        return {
          ...base,
          verify,
          ok: false,
          bricks: outcomes,
          failures: [fail('EXTRACT_FAILED', brick.id, message)],
          summary: `integration refused: extraction failed for brick "${brick.id}"`,
        };
      }
      plan.push({ brick, staged, finalAbs, result, repoDir: sourceDir });
    }

    // ---- gate 3: production artifacts must not leak mocks ---------------------------
    const stagedLeaks: MockLeakFinding[] = [];
    for (const entry of plan) {
      if (entry.brick.kind !== 'local') continue;
      for (const finding of auditMockLeakage(entry.staged)) stagedLeaks.push(finding);
    }
    if (stagedLeaks.length > 0) {
      return {
        ...base,
        verify,
        ok: false,
        bricks: [],
        failures: stagedLeaks.map((f) => fail('MOCK_LEAK', f.file, `production artifact leaks mock data (${f.pattern}): ${f.snippet}`)),
        mockLeakFindings: stagedLeaks,
        summary: `integration refused: ${stagedLeaks.length} mock-leak finding(s) in staged production artifacts`,
      };
    }

    // ---- commit: swap staging into place ------------------------------------------
    // The audit above already ran on the staged tree (the exact bytes that will ship), so the swap
    // itself cannot introduce a leak: it is a byte-for-byte copy. Auditing *after* the swap would
    // be too late — the violated tree would already be committed to `integration/`.
    for (const entry of plan) {
      if (entry.brick.kind !== 'local') continue;
      rmSync(entry.finalAbs, { recursive: true, force: true });
      mkdirSync(dirname(entry.finalAbs), { recursive: true });
      copyTree(entry.staged, entry.finalAbs);
    }

    for (const entry of plan) {
      const head = entry.brick.kind === 'local' ? readHead(entry.repoDir) : null;
      outcomes.push({
        brickId: entry.brick.id,
        mode: entry.result.mode,
        mountTo: relative(rootDir, entry.finalAbs).split(sep).join('/'),
        artifactSha256: entry.result.artifactSha256,
        fileCount: entry.result.files.length,
        commit: head,
        deliveryBuild: effectiveDeliveryBuild(entry.brick.delivery),
        buildRan: entry.result.buildRan,
      });
    }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }

  // ---- integration.verify_cmd inside integration/ ---------------------------------
  let integrationVerifyExitCode: number | null = null;
  // Flipped to `true` only once the child process actually ran and reported an exit code.
  let integrationVerifyRan = false;
  const integrationMocks: MockProcessInfo[] = [];
  const verifyCmd = blueprint.integration?.verify_cmd;
  if (options.runIntegrationVerify !== false && verifyCmd && verifyCmd.length > 0) {
    let run: IntegrationVerifyRun;
    try {
      run = await runIntegrationVerifyCommand({
        rootDir,
        blueprint,
        command: verifyCmd,
        siblingMode,
        now: nowMs,
        ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
        reportMocks: (started) => {
          integrationMocks.push(...started);
        },
      });
    } catch (err) {
      // A Sibling mock that never became healthy (or a mock dir that vanished between the gate and
      // here) refuses the integration as a first-class failure instead of escaping as a crash. The
      // mocks already started were reaped by `runIntegrationVerifyCommand`'s `finally`.
      const message = err instanceof Error ? err.message : String(err);
      return {
        ...base,
        verify,
        ok: false,
        bricks: outcomes,
        failures: [
          fail('MOCK_NOT_VERIFIED', 'integration.verify_cmd', `could not prepare the integration environment: ${message}`),
        ],
        integrationMocks,
        integrationVerifyExitCode,
        integrationVerifyRan,
        summary: 'integration refused: integration.verify_cmd could not run',
      };
    }
    integrationVerifyExitCode = run.exitCode;
    integrationVerifyRan = true;
    if (run.exitCode !== 0) {
      return {
        ...base,
        verify,
        ok: false,
        bricks: outcomes,
        failures: [
          fail(
            'INTEGRATION_VERIFY_FAILED',
            'integration.verify_cmd',
            `"${verifyCmd}" exited ${run.exitCode}${run.stderr.trim() ? `: ${run.stderr.trim().split('\n').slice(-3).join(' | ')}` : ''}`,
          ),
        ],
        integrationMocks,
        integrationVerifyExitCode,
        integrationVerifyRan,
        summary: 'integration refused: integration.verify_cmd failed',
      };
    }
  }

  // ---- lock file -------------------------------------------------------------------
  const lock = buildLockSnapshot({ rootDir, blueprint, outcomes, verify, siblingMode, release, now, integrationVerifyExitCode });
  const lockPath = BRICKS_PATHS.lock;
  // Event-first, then the file: a crash between the two leaves an event log that already says the
  // integration happened, which `brick_validate` can reconcile (the reverse loses the audit trail).
  appendNextEvents(pathIn(rootDir, BRICKS_PATHS.events), [
    {
      actor,
      type: 'integration.executed',
      payload: {
        revision: blueprint.revision,
        release,
        sibling_mode: siblingMode,
        bricks: outcomes.map((o) => ({ brick_id: o.brickId, mode: o.mode, mount_to: o.mountTo, artifact_sha256: o.artifactSha256 })),
        siblings: Object.entries(lock.siblings).map(([id, s]) => ({ sibling_id: id, mock_sha256: s.mock_sha256 })),
        integration_verify_exit_code: integrationVerifyExitCode,
        // g-036: parameters + rebase facts, so the audit log says how the lock was advanced.
        accept_head: acceptHead,
        build: options.build !== false,
        lock_rebased: lockRebased.map((r) => ({ brick_id: r.brickId, from: r.from, to: r.to })),
      },
      now,
    },
  ]);

  atomicWriteFileSync(pathIn(rootDir, lockPath), `${JSON.stringify(lock, null, 2)}\n`);

  // Success is now certain: this is the first moment at which persisting the verification report
  // is not a side effect of a refusal. It is written *before* the integration report so that a
  // failure halfway through still leaves the diagnostics that explain the verification.
  const verifyReportPath = verify === null ? null : writeVerifyReport(rootDir, verify);
  verify = verify === null ? null : { ...verify, reportPath: verifyReportPath };
  const reportPath = writeIntegrateReport(rootDir, { lock, outcomes, verify, now });
  return {
    ok: true,
    release,
    siblingMode,
    bricks: outcomes,
    failures: [],
    lock,
    lockPath,
    verify,
    mockLeakFindings: [],
    integrationMocks,
    integrationVerifyExitCode,
    integrationVerifyRan,
    lockRebased,
    summary:
      `integrated ${outcomes.length} brick(s) (${siblingMode} mode${release ? ', release' : ''}` +
      `${buildSkipped ? ', build: off' : ''}${lockRebased.length > 0 ? `, ${lockRebased.length} lock commit(s) rebased` : ''}); ` +
      `lock written to ${lockPath}`,
    reportPath,
  };
}

/**
 * g-036: bricks whose sub-repo HEAD differs from the declared commit in the current lock.
 *
 * Read-only. Uses the same diagnostic as the `SUBREPO_HEAD_MISMATCH` gate so the reported
 * `from`/`to` are exactly what the gate compared (`from` = committed field as declared, possibly
 * an abbreviated sha; `to` = full HEAD recorded in the new lock).
 */
function planLockRebase(rootDir: string, blueprint: Blueprint): LockRebaseEntry[] {
  const lock = readBricksLock(rootDir);
  const out: LockRebaseEntry[] = [];
  for (const brick of blueprint.bricks) {
    if (brick.kind !== 'local') continue;
    if (!(INTEGRATABLE_BRICK_STATUSES as readonly string[]).includes(brick.status)) continue;
    const diag = diagnoseBrickRepo(rootDir, brick, lock);
    if (!diag.isGitRepo || !diag.headMismatch) continue;
    out.push({ brickId: brick.id, from: diag.declaredCommit, to: diag.head });
  }
  return out;
}

function readIntegrationConfig(rootDir: string): BricksConfig | null {
  // A missing/invalid config must never block integration: `release` gating falls back to the
  // conservative default (workspace-link forbidden) when we cannot read the operator's intent.
  try {
    return readConfig(rootDir);
  } catch {
    return null;
  }
}

function readHead(sourceDir: string): string | null {
  try {
    const result = runGit(['rev-parse', 'HEAD'], sourceDir);
    return result.ok ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

/** Copy a tree (files, dirs, symlinks as symlinks) preserving the executable bit. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dst);
      continue;
    }
    if (st.isDirectory()) {
      copyTree(src, dst);
      continue;
    }
    copyFileSync(src, dst);
  }
}

interface IntegrationVerifyRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run `integration.verify_cmd` with the cwd set to `integration/` **or** the project root.
 *
 * `integration/` is not necessarily a runnable project on its own (it is a mount point, and the
 * real test harness usually lives in `tests/` next to the root `package.json`). Rather than guess,
 * we run it at the root when `integration/` has no `package.json`, and inside `integration/` when
 * it does — the two layouts that actually occur.
 *
 * ## Sibling mocks are started *around this command*
 *
 * Under `sibling_mode: 'mock'` (DESIGN.md §8.3.1 / §717) the assembled product is exercised with
 * the Sibling mocks standing in for the real systems — that is the entire point of the mode, and
 * it is not a side effect of the contract gate. `verifyContracts()` starts mocks for its own
 * contract checks and reaps them before this function runs, so relying on it would leave this
 * child process with no `endpoint_env` at all (the original defect: a consumer brick that can only
 * address a Sibling through `endpoint_env` had nowhere to send its request, so a genuinely
 * end-to-end check was impossible and the suite had to skip it).
 *
 * The lifecycle is therefore owned here and mirrors the contract path exactly: start → healthcheck
 * (inside `startSiblingMock`) → merge `handle.env` into the child's environment → run → reap. The
 * `finally` reaps on **every** exit path, including a failed or throwing `verify_cmd`, so a red
 * integration never leaks a listening mock into the next run.
 *
 * Mocks stay strictly opt-in per Sibling: a Sibling declaring no `mock` contributes nothing, a
 * Structure with no Siblings never spawns anything, and `live` mode deliberately starts none.
 */
async function runIntegrationVerifyCommand(input: {
  readonly rootDir: string;
  readonly blueprint: Blueprint;
  readonly command: string;
  readonly siblingMode: VerifyMode;
  readonly readyTimeoutMs?: number | undefined;
  readonly now: () => number;
  /** Called once in `finally` with the mocks that were started, on every exit path. */
  readonly reportMocks?: ((mocks: readonly MockProcessInfo[]) => void) | undefined;
}): Promise<IntegrationVerifyRun> {
  const integrationDir = pathIn(input.rootDir, input.blueprint.integration?.entry ?? BRICKS_PATHS.integration);
  const cwd = existsSync(join(integrationDir, 'package.json')) ? integrationDir : input.rootDir;
  const handles: MockHandle[] = [];
  // Filled in the `finally` from `handle.info()`, which re-probes the OS (`kill(pid, 0)`): a mock
  // that survived its own close shows up as `alive: true` rather than being quietly forgotten.
  const mocks: MockProcessInfo[] = [];
  try {
    if (input.siblingMode === 'mock') {
      for (const sibling of input.blueprint.siblings) {
        if (sibling.mock === undefined) continue; // mock-less sibling: nothing to start (by design)
        const handle = await startSiblingMock({
          rootDir: input.rootDir,
          sibling,
          now: input.now,
          ...(input.readyTimeoutMs !== undefined ? { readyTimeoutMs: input.readyTimeoutMs } : {}),
        });
        handles.push(handle);
      }
    }

    const env: Record<string, string> = {};
    for (const handle of handles) Object.assign(env, handle.env);

    const result = runCommand(input.command, { cwd, env, now: input.now });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } finally {
    // Reverse start order: the last mock started is the first reaped.
    for (const handle of [...handles].reverse()) {
      await handle.close();
      // Re-sampled **after** `close()`, not before it. `info()` re-probes the OS (`kill(pid, 0)`),
      // so the pre-close snapshot always said `alive: true` on the success path — which reads as
      // "the reap failed" to anyone inspecting `integrationMocks`. Post-close is the honest
      // answer: `alive: false` proves the process is really gone, `alive: true` is a genuine leak.
      // The identity fields come from the handle itself so nothing is lost by re-sampling.
      mocks.push({
        ...handle.info(),
        siblingId: handle.siblingId,
        strategy: handle.strategy,
        endpointUrl: handle.endpointUrl,
        endpointEnv: handle.endpointEnv,
        pid: handle.pid,
        startedAt: handle.startedAt,
      });
    }
    input.reportMocks?.(mocks);
  }
}

function buildLockSnapshot(input: {
  readonly rootDir: string;
  readonly blueprint: Blueprint;
  readonly outcomes: readonly BrickIntegrationOutcome[];
  readonly verify: VerifyReport | null;
  readonly siblingMode: VerifyMode;
  readonly release: boolean;
  readonly now: Date;
  readonly integrationVerifyExitCode: number | null;
}): BricksLockSnapshot {
  const bricks: Record<string, BrickLockEntry> = {};
  for (const outcome of input.outcomes) {
    const brick = input.blueprint.bricks.find((b) => b.id === outcome.brickId)!;
    const contracts: Record<string, { version: string; spec_hash: string; verified_exit_code: number | null }> = {};
    for (const contract of input.blueprint.contracts) {
      if (contract.provider !== brick.id) continue;
      const verification = input.verify?.contracts.find((c) => c.contractId === contract.id);
      contracts[contract.id] = {
        version: contract.version,
        spec_hash: contract.spec_hash ?? '',
        verified_exit_code: verification?.exitCode ?? null,
      };
    }
    bricks[brick.id] = {
      kind: brick.kind,
      version: brick.version,
      commit: outcome.commit,
      delivery_mode: outcome.mode,
      delivery_build: outcome.deliveryBuild,
      build_ran: outcome.buildRan,
      mount_to: outcome.mountTo,
      artifact_sha256: outcome.artifactSha256,
      contracts,
    };
  }

  const siblings: Record<string, SiblingLockEntry> = {};
  for (const sibling of input.blueprint.siblings) {
    const mock = input.verify?.mocks.find((m) => m.siblingId === sibling.id) ?? null;
    // A sibling has a lock entry whenever it participates at all; `mock_*` stays null when no mock
    // is declared — an explicit "not applicable", never a fabricated hash.
    //
    // "Verified" means this run actually started the mock and ran its `verify_cmd` (status
    // `passed`). Under `live` mode the record is `skipped`, so no digest is attested; the same
    // applies when the gate did not run at all (`integrate({verify:false})` → `verify === null`)
    // or when the mock failed, so `mock_verified: false` always pairs with `mock_sha256: null`.
    const mockVerified = mock?.status === 'passed';
    const mockStrategy = sibling.mock?.strategy ?? null;
    const contracts: Record<string, { version: string; spec_hash: string; verified_mode: VerifyMode; verified_exit_code: number | null }> = {};
    for (const contract of input.blueprint.contracts) {
      if (contract.provider !== sibling.id) continue;
      const verification = input.verify?.contracts.find((c) => c.contractId === contract.id);
      contracts[contract.id] = {
        version: contract.version,
        spec_hash: contract.spec_hash ?? '',
        verified_mode: input.siblingMode,
        verified_exit_code: verification?.exitCode ?? null,
      };
    }
    siblings[sibling.id] = {
      kind: sibling.kind,
      protocol: sibling.protocol,
      endpoint_env: sibling.endpoint_env ?? null,
      mock_strategy: mockStrategy,
      // `verified` is the mock record of *this* run: `live` mode records `status: 'skipped'` and
      // starts nothing, so the digest is withheld rather than published as if it were checked.
      mock_sha256: mockVerified ? mockSha256Of(input.rootDir, sibling) : null,
      mock_verified: mockVerified,
      mock_verified_exit_code: mock?.exitCode ?? null,
      contracts,
    };
  }

  return {
    schema_version: 1,
    generated_at: input.now.toISOString(),
    blueprint_revision: input.blueprint.revision,
    structure_version: input.blueprint.structure.version,
    release: input.release,
    bricks,
    siblings,
    integration_verify: {
      command: input.blueprint.integration?.verify_cmd ?? null,
      sibling_mode: input.siblingMode,
      exit_code: input.integrationVerifyExitCode,
      verified_at: input.now.toISOString(),
    },
  };
}

function mockSha256Of(rootDir: string, sibling: Sibling): string | null {
  if (sibling.mock === undefined) return null;
  try {
    const dir = resolveInside(rootDir, sibling.mock.path, `sibling "${sibling.id}".mock.path`);
    return existsSync(dir) ? hashDirectoryTree(dir) : null;
  } catch {
    return null;
  }
}

/** Write an integration report under `.dsh-brick/reports/`; returns the project-relative path. */
export function writeIntegrateReport(
  rootDir: string,
  input: {
    readonly lock: BricksLockSnapshot;
    readonly outcomes: readonly BrickIntegrationOutcome[];
    readonly verify: VerifyReport | null;
    readonly now: Date;
  },
): string {
  const stamp = input.now.toISOString().replace(/[:.]/g, '-');
  const rel = `${BRICKS_PATHS.reports}/integration-${stamp}.json`;
  const body = {
    lock: input.lock,
    bricks: input.outcomes,
    verify: input.verify,
  };
  atomicWriteFileSync(pathIn(rootDir, rel), `${JSON.stringify(body, null, 2)}\n`);
  return rel;
}
