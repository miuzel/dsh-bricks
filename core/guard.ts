/**
 * Master write-guard (DESIGN.md §4.1 gate #1).
 *
 * The guard answers one question: *may the Brick Master write this path?* Two call sites exist:
 * 1. structured file tools (`write` / `edit`) => {@link evaluateWriteGuard} with exact
 *    `realpath`-canonicalized paths;
 * 2. `bash` => {@link inspectBashCommandForWriteGuard}, a best-effort static scan that reuses the
 *    exact same canonicalization and unlock logic.
 *
 * Symlink containment is enforced against the **realpath of the deepest existing ancestor**, so
 * `../` traversal and symlinked parent directories cannot sneak into a guarded brick directory
 * (a symlink that resolves into `brick.path/**` or `bricks/<id>/**` is still denied, even when its
 * real target lives outside the repo). The guard's remit is **brick source trees only** (g-032):
 * a target that belongs to no brick — inside or outside the repo — is not the guard's business; a
 * symlink escape *out* of the repo is the host sandbox's job, not `WRITE_GUARD_DENIED`.
 * Honest boundary (per DESIGN §4.1): static `bash` analysis cannot be
 * complete without OS-level isolation; it is a defence-in-depth layer, not a sandbox.
 */

import { existsSync, lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { BricksError } from './errors.ts';
import { appendNextEvents, currentRevisionForSideEvent, lastEventSeq, readEvents, type Actor } from './events.ts';
import { withLock } from './lock.ts';
import { POST_SCAFFOLD_BRICK_STATUSES } from './machine.ts';
import type { Blueprint, BrickStatus } from './model.ts';
import { defaultBrickPath } from './layout.ts';
import {
  BRICKS_PATHS,
  assertUserActor,
  controlLockDir,
  pathIn,
  readBindings,
  readConfig,
  writeBindingsLocked,
  type BindingsFile,
} from './storage.ts';

// ---------------------------------------------------------------------------
// Canonicalization
// ---------------------------------------------------------------------------

export interface CanonicalPathResult {
  /** Absolute, lexically normalized path. */
  readonly absolute: string;
  /** Real path of the intended target (or of the deepest existing ancestor + remainder). */
  readonly real: string;
  /** True when the target itself already exists. */
  readonly exists: boolean;
  /** Number of non-existent trailing path components (0 when the target exists). */
  readonly missingSegments: number;
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

/**
 * Resolve `inputPath` against `rootDir` and canonicalize it by realpath'ing the deepest existing
 * ancestor (walking *up* on ENOENT) and re-appending the non-existent tail.
 *
 * This defeats parent-directory symlinks: if `bricks/auth-core` is a symlink to `/etc`, then the
 * real path of a not-yet-created `bricks/auth-core/secret.txt` is `/etc/secret.txt`, which is
 * outside `rootDir` and therefore rejected.
 */
export function canonicalizePath(rootDir: string, inputPath: string): CanonicalPathResult {
  const rootAbs = resolve(rootDir);
  const absolute = isAbsolute(inputPath) ? resolve(inputPath) : resolve(rootAbs, inputPath);

  // Walk up to the deepest existing ancestor, collecting the non-existent remainder in order.
  const missing: string[] = [];
  let probe = absolute;
  for (;;) {
    const st = tryLstat(probe);
    if (st !== null) break;
    const parent = resolve(probe, '..');
    if (parent === probe) break; // reached filesystem root
    missing.unshift(posix.basename(toPosix(probe)));
    probe = parent;
  }

  const realBase = resolveReal(probe);
  const real = missing.length === 0 ? realBase : join(realBase, ...missing);
  return {
    absolute,
    real,
    exists: missing.length === 0,
    missingSegments: missing.length,
  };
}

function tryLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Realpath of `target`. Filesystem operations already dereference symlinks, so `realpath` is the
 * authoritative answer; a dangling symlink (which would throw) is resolved one hop so the
 * *intended* destination — not the link text — is what the guard judges.
 */
function resolveReal(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    const st = tryLstat(target);
    if (st !== null && st.isSymbolicLink()) {
      try {
        let link = readlinkSync(target);
        if (!isAbsolute(link)) link = resolve(resolve(target, '..'), link);
        return resolveReal(link);
      } catch {
        return target;
      }
    }
    return target;
  }
}

// ---------------------------------------------------------------------------
// Glob → RegExp (only the two forms the config needs)
// ---------------------------------------------------------------------------

export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charAt(i);
    if (ch === '*') {
      if (normalized.charAt(i + 1) === '*') {
        i++;
        if (normalized.charAt(i + 1) === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

/** Paths the Master may always write (DESIGN.md §4.1 gate #1 "放行" list). */
export const DEFAULT_ALLOWED_EXACT: readonly string[] = [
  BRICKS_PATHS.blueprint,
  BRICKS_PATHS.lock,
  BRICKS_PATHS.gitignore,
  BRICKS_PATHS.readme,
];

export const DEFAULT_ALLOWED_GLOBS: readonly string[] = [
  `${BRICKS_PATHS.contracts}/**`,
  `${BRICKS_PATHS.mocks}/**`,
  `${BRICKS_PATHS.integration}/**`,
  `${BRICKS_PATHS.tests}/**`,
  `${BRICKS_PATHS.scripts}/**`,
];

// ---------------------------------------------------------------------------
// Decision model
// ---------------------------------------------------------------------------

export const GUARD_REASONS = [
  'not-guarded',
  'guarded-brick-path',
  'allowed-top-level',
  'allowed-explicit',
  'allowed-brick-unlocked',
  'guard-disabled',
] as const;
export type GuardReason = (typeof GUARD_REASONS)[number];

/** JSON file tools are always readable; only *writes* are guarded. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'glob', 'grep', 'lsp', 'search']);

export interface GuardBindings {
  readonly bricks: Readonly<
    Record<string, { readonly write_guard_unlocked_until?: string | null | undefined } | undefined>
  >;
}

export interface WriteGuardPolicy {
  readonly enabled: boolean;
  readonly allowPaths: readonly string[];
  readonly allowedExact?: readonly string[];
  readonly allowedGlobs?: readonly string[];
}

/** Load the write-guard policy from `.dsh-bricks/.dsh-brick/config.yaml` (fails closed when missing). */
export function readWriteGuardPolicy(rootDir: string): WriteGuardPolicy {
  const file = pathIn(rootDir, BRICKS_PATHS.config);
  if (!existsSync(file)) {
    // Missing config must not silently disable a security gate: fail closed to enabled.
    return { enabled: true, allowPaths: [] };
  }
  const config = readConfig(rootDir);
  return {
    enabled: config.write_guard.enabled,
    allowPaths: config.write_guard.allow_paths,
  };
}

export interface WriteGuardInput {
  readonly rootDir: string;
  /** Path as supplied by the tool (relative to rootDir or absolute). */
  readonly path: string;
  readonly tool?: string | undefined;
  readonly operation?: 'write' | 'read' | undefined;
  readonly policy?: WriteGuardPolicy | undefined;
  readonly bindings?: GuardBindings | undefined;
  readonly blueprint?: Blueprint | undefined;
  readonly now?: Date | undefined;
}

export interface WriteGuardDecision {
  readonly allowed: boolean;
  readonly reason: GuardReason;
  readonly canonicalPath: string;
  readonly repoPath: string;
  readonly relativePath: string;
  /** Brick id owning the guarded path, when applicable. */
  readonly brickId: string | null;
  readonly parentBrickIds: readonly string[];
  readonly brickStatus: BrickStatus | null;
  readonly unlockedUntil: string | null;
  readonly message: string;
  readonly guidance: string | null;
}

const GUIDANCE =
  '请使用 `brick_dispatch_directive` 将变更指令派发给该 Brick 的子工作区 Supervisor；如需临时授权 Master 直接写入，请由用户在 UI 显式开启该 Brick 的临时越界写解锁开关。';

/**
 * Which declared brick, if any, owns this repo-relative path?
 *
 * The guard's whole job is "is this a write into somebody else's source tree?", and since g-013 a
 * brick's tree is whatever `brick.path` says — not necessarily `bricks/<id>`. The answer therefore
 * comes from the blueprint, and the **longest** matching directory wins so a nested brick path
 * (`L1-base/L1-1-db/x` vs `L1-base/L1-1-db`) attributes to the more specific brick.
 *
 * Returns `null` when the path belongs to no declared brick (the caller then applies the legacy
 * `bricks/<id>` reading, which is what keeps "undeclared brick directory" conservative).
 */
function declaredBrickOwning(
  blueprint: Blueprint | undefined,
  relativePath: string,
): { readonly id: string; readonly dir: string } | null {
  if (blueprint === undefined) return null;
  const candidate = relativePath.replace(/\\/g, '/').replace(/\/+$/g, '');
  let best: { id: string; dir: string } | null = null;
  for (const brick of blueprint.bricks) {
    // g-026: the brick's declared path lives at the project root (`L1-base/...`), and the legacy
    // `bricks/<id>` container is gone from new projects. A blueprint whose bricks were moved to the
    // layered layout no longer has its source tree under `bricks/` — the paths that do are the
    // conservative case, not the normal one.
    const dir = (brick.path ?? defaultBrickPath(brick.id)).replace(/\\/g, '/').replace(/\/+$/g, '');
    if (dir.length === 0) continue;
    if (candidate !== dir && !candidate.startsWith(`${dir}/`)) continue;
    if (best === null || dir.length > best.dir.length) best = { id: brick.id, dir };
  }
  return best;
}

function normalizeUnlockUntil(value: string | null | undefined, now: Date): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return ms > now.getTime() ? value : null;
}

/** Statuses whose brick directories are guarded (scaffolded and beyond). */
function isGuardedStatus(status: BrickStatus | null): boolean {
  return status !== null && POST_SCAFFOLD_BRICK_STATUSES.includes(status);
}

/**
 * Decide whether a write to `path` is permitted.
 *
 * Order of checks:
 * 1. guard disabled => allow (`guard-disabled`);
 * 2. **A brick's own directory**, resolved from the blueprint (g-013 problem 3):
 *    - the directory is whatever `brick.path` says when the brick declares one, and
 *      `bricks/<id>` otherwise — never the literal prefix alone, because a provisioned brick now
 *      lives at `L1-base/L1-1-db/database-service`;
 *    - a path under **no** declared brick directory but under `bricks/` is still treated as a brick
 *      path (the "undeclared brick" conservative case);
 *    - a brick in `scaffolded..blocked` **or** any brick directory (unknown/undeletable origin)
 *      => deny unless the brick has an active unlock window;
 *    - `proposed` / `archived` bricks are not yet / no longer protected => allow;
 * 3. explicit allow list, then default top-level allow list => allow;
 * 4. anything else — including paths outside the repo and device/special paths (`/dev/null`, …)
 *    — => allow (`not-guarded`): the guard's remit is Brick sources only (g-032). A symlink whose
 *    **real** target resolves into a guarded brick directory is still denied in step 2, because
 *    ownership is decided on the canonical (realpath) relative path.
 */
export function evaluateWriteGuard(input: WriteGuardInput): WriteGuardDecision {
  const rootDir = resolve(input.rootDir);
  const now = input.now ?? new Date();
  const canonical = canonicalizePath(rootDir, input.path);
  const rootReal = canonicalizePath(rootDir, '.').real;
  const relRepo = toPosix(relative(rootReal, canonical.real));
  const outsideRoot = relRepo.startsWith('..');
  const relativePath = outsideRoot ? '' : relRepo;
  // Lexical repo-relative path (no realpath): used only when the canonical path escapes the repo,
  // to decide whether the *intended* target is a brick-write attempt through a symlink.
  const lexicalRelRepo = toPosix(relative(rootReal, canonical.absolute));
  const lexicalRepoPath = lexicalRelRepo.startsWith('..') || isAbsolute(lexicalRelRepo) ? '' : lexicalRelRepo;

  const base = {
    canonicalPath: canonical.real,
    repoPath: relativePath,
    relativePath,
    unlockedUntil: null,
    brickStatus: null,
  } as const;

  // (1) Global kill switch (user-only gate; the caller is responsible for authorizing it).
  if (input.policy?.enabled === false) {
    return {
      ...base,
      allowed: true,
      reason: 'guard-disabled',
      brickId: null,
      parentBrickIds: [],
      message: 'Write guard disabled by project config.',
      guidance: null,
    };
  }

  // (1b) Outside the repo: not brick source territory. This is the host sandbox's concern
  // (g-032: the guard only stops writes into brick source trees; `/dev/null` and other device
  // targets are not refused here). A path *inside* the repo whose real target escapes through a
  // symlink is likewise not brick source; only a symlink that lands inside a brick is caught below
  // (its canonical path is relative to the repo).
  if (outsideRoot) {
    // A symlink whose *lexical* position is inside a brick directory (e.g. `bricks/auth` →
    // `/etc`, or `bricks/auth/link.ts` → outside): the Master is reaching into a brick's tree, and
    // that tree must not be escape-writable. Judge by the lexical owner so a symlinked brick
    // directory pointing outside the repo stays denied (the safety property g-013 established).
    const lexicalOwner = declaredBrickOwning(input.blueprint, lexicalRepoPath);
    const lexicalSegments = lexicalRepoPath.split('/').filter((s) => s.length > 0);
    const lexicallyUnderBricks = lexicalSegments[0] === BRICKS_PATHS.bricks;
    if (lexicalOwner !== null || lexicallyUnderBricks) {
      const brickId = lexicalOwner?.id ?? (lexicalSegments.length >= 2 ? lexicalSegments[1]! : null);
      if (brickId !== null) {
        const brickById = new Map<string, BrickStatus>();
        if (input.blueprint) for (const b of input.blueprint.bricks) brickById.set(b.id, b.status);
        const known = brickById.get(brickId);
        const status = known ?? null;
        const binding = input.bindings?.bricks[brickId];
        const unlockedUntil = normalizeUnlockUntil(binding?.write_guard_unlocked_until, now);
        const guarded = known === undefined || isGuardedStatus(status);
        if (guarded) {
          if (unlockedUntil !== null) {
            return {
              ...base,
              unlockedUntil,
              brickStatus: status,
              allowed: true,
              reason: 'allowed-brick-unlocked',
              brickId,
              parentBrickIds: [brickId],
              message: `Brick "${brickId}" is temporarily unlocked until ${unlockedUntil}.`,
              guidance: null,
            };
          }
          return {
            ...base,
            brickStatus: status,
            allowed: false,
            reason: 'guarded-brick-path',
            brickId,
            parentBrickIds: [brickId],
            message:
              status === null
                ? `Refused: "${lexicalOwner?.dir ?? defaultBrickPath(brickId)}/**" belongs to an undeclared brick and is treated as guarded (it resolves outside the repo through a symlink to ${canonical.real}).`
                : `Refused: brick "${brickId}" is "${status}"; the Master must not write its source tree ("${lexicalOwner?.dir ?? defaultBrickPath(brickId)}/**"), and this target resolves outside the repo through a symlink (real path ${canonical.real}).`,
            guidance: GUIDANCE,
          };
        }
      }
    }
    return {
      ...base,
      allowed: true,
      reason: 'not-guarded',
      brickId: null,
      parentBrickIds: [],
      message: `"${input.path}" is outside the brick master repo; the write guard only protects brick source trees.`,
      guidance: null,
    };
  }

  const blueprint = input.blueprint;
  const brickById = new Map<string, { status: BrickStatus }>();
  if (blueprint) {
    for (const b of blueprint.bricks) brickById.set(b.id, { status: b.status });
  }

  const parentBrickIds: string[] = [];

  // (2) A brick's own directory protection.
  const owner = declaredBrickOwning(blueprint, relativePath);
  const segments = relativePath.split('/').filter((s) => s.length > 0);
  // g-026: a path under the legacy `bricks/` container that no declared brick owns is still
  // treated as a brick path ("undeclared brick" conservative case).
  const underLegacyContainer = segments[0] === BRICKS_PATHS.bricks;
  if (owner !== null || underLegacyContainer) {
    const brickId = owner?.id ?? (segments.length >= 2 ? segments[1]! : null);
    if (brickId !== null) {
      parentBrickIds.push(brickId);
      const known = brickById.get(brickId);
      const status = known ? known.status : null;
      const binding = input.bindings?.bricks[brickId];
      const unlockedUntil = normalizeUnlockUntil(binding?.write_guard_unlocked_until, now);
      // The directory this brick actually occupies — used only for the human-readable message.
      const brickDir = owner?.dir ?? defaultBrickPath(brickId);

      // Unknown brick (not in blueprint) => conservative: treat as guarded, since it is
      // exactly the "scaffolded or later" shape and we cannot prove otherwise.
      const guarded = known === undefined || isGuardedStatus(status);

      if (guarded) {
        if (unlockedUntil !== null) {
          return {
            ...base,
            unlockedUntil,
            brickStatus: status,
            allowed: true,
            reason: 'allowed-brick-unlocked',
            brickId,
            parentBrickIds,
            message: `Brick "${brickId}" is temporarily unlocked until ${unlockedUntil}.`,
            guidance: null,
          };
        }
        const message =
          status === null
            ? `Refused: "${brickDir}/**" belongs to an undeclared brick and is treated as guarded.`
            : `Refused: brick "${brickId}" is "${status}"; the Master must not write its source tree ("${brickDir}/**").`;
        return {
          ...base,
          brickStatus: status,
          allowed: false,
          reason: 'guarded-brick-path',
          brickId,
          parentBrickIds,
          message,
          guidance: GUIDANCE,
        };
      }

      return {
        ...base,
        brickStatus: status,
        allowed: true,
        reason: 'not-guarded',
        brickId,
        parentBrickIds,
        message: `Brick "${brickId}" is "${status ?? 'unknown'}" and not yet protected by the write guard.`,
        guidance: null,
      };
    }
    // `bricks/` itself (e.g. creating the legacy container) is allowed.
    return {
      ...base,
      allowed: true,
      reason: 'not-guarded',
      brickId: null,
      parentBrickIds,
      message: 'Creating the bricks/ container directory is allowed.',
      guidance: null,
    };
  }

  // (3) Explicit allows (config.write_guard.allow_paths) then the default top-level list.
  const allowPaths = input.policy?.allowPaths ?? [];
  const explicit = allowPaths.some((g) => globToRegExp(g).test(relativePath));
  if (explicit) {
    return {
      ...base,
      allowed: true,
      reason: 'allowed-explicit',
      brickId: null,
      parentBrickIds,
      message: `"${relativePath}" is explicitly allowed by write_guard.allow_paths.`,
      guidance: null,
    };
  }

  const exact = input.policy?.allowedExact ?? DEFAULT_ALLOWED_EXACT;
  const globs = input.policy?.allowedGlobs ?? DEFAULT_ALLOWED_GLOBS;
  if (exact.includes(relativePath) || globs.some((g) => globToRegExp(g).test(relativePath))) {
    return {
      ...base,
      allowed: true,
      reason: 'allowed-top-level',
      brickId: null,
      parentBrickIds,
      message: `"${relativePath}" is a top-level master-repo deliverable.`,
      guidance: null,
    };
  }

  return {
    ...base,
    allowed: true,
    reason: 'not-guarded',
    brickId: null,
    parentBrickIds,
    message: `"${relativePath}" is outside brick source trees.`,
    guidance: null,
  };
}

export interface GuardConfigAccess {
  readonly rootDir: string;
  readonly blueprint?: Blueprint | undefined;
  readonly now?: Date | undefined;
}

/** Convenience wrapper that loads policy + bindings from disk and evaluates. */
export function guardWrite(access: GuardConfigAccess, path: string, tool?: string): WriteGuardDecision {
  const decision = evaluateWriteGuard({
    rootDir: access.rootDir,
    path,
    ...(tool !== undefined ? { tool } : {}),
    policy: readWriteGuardPolicy(access.rootDir),
    bindings: readBindings(access.rootDir),
    ...(access.blueprint !== undefined ? { blueprint: access.blueprint } : {}),
    ...(access.now !== undefined ? { now: access.now } : {}),
  });
  if (!decision.allowed) recordGuardDenial(access.rootDir, { path, tool: tool ?? 'write', decision, actor: { kind: 'master' } });
  return decision;
}

// ---------------------------------------------------------------------------
// Event recording + unlock toggle
// ---------------------------------------------------------------------------

export interface RecordGuardDenialOptions {
  readonly actor?: Actor | undefined;
  readonly now?: Date | undefined;
}

export function recordGuardDenial(
  rootDir: string,
  input: { readonly path: string; readonly tool: string; readonly decision: WriteGuardDecision; readonly actor?: Actor; readonly now?: Date },
): number {
  // The denial must never be lost: if the log cannot be written the caller still gets the
  // decision, but the failure is *not* swallowed — `appendNextEvents` rethrows, and the caller
  // sees it. Recording is event-first (nothing else is mutated here), so there is no half-state.
  // `rootDir` is resolved so the side-event revision is read from *this* repo's blueprint, even
  // when the caller passes a cwd-relative path.
  const root = resolve(rootDir);
  const event = appendNextEvents(pathIn(root, BRICKS_PATHS.events), [
    {
      actor: input.actor ?? { kind: 'master' },
      type: 'guard.write_denied',
      // `revision` is mandatory for every event; the guard is a side event, so it repeats the
      // current revision rather than inventing one (otherwise the conflict digest miscounts).
      payload: {
        revision: currentRevisionForSideEvent(pathIn(root, BRICKS_PATHS.events)),
        path: input.decision.repoPath || input.decision.canonicalPath,
        tool: input.tool,
        reason: input.decision.reason,
        brick_id: input.decision.brickId,
        brick_status: input.decision.brickStatus,
      },
      ...(input.now !== undefined ? { now: input.now } : {}),
    },
  ])[0]!;
  return event.seq;
}

export interface OverrideToggleInput {
  readonly rootDir: string;
  readonly brickId: string;
  /** `true` => unlock; `false` => restore the lock. */
  readonly enabled: boolean;
  readonly actor: Actor;
  /** Unlock window length in seconds (only when `enabled`). */
  readonly ttlSeconds?: number | undefined;
  readonly now?: Date | undefined;
}

export interface OverrideToggleResult {
  readonly bindings: BindingsFile;
  readonly unlockedUntil: string | null;
  readonly seq: number;
}

/**
 * Toggle a single brick's temporary write-guard unlock (user-only, DESIGN.md §4.1 gate #6).
 *
 * The binding change and its `guard.override_toggled` record are **one atomic unit**, taken under
 * the control-plane lock and committed in `events → bindings` order. That ordering matters: if the
 * event append fails, the binding is untouched (the lock is released in a `finally`), so the guard
 * can never be left unlocked without an audit trail — the previous implementation wrote the
 * binding first and could exit with the lock state changed by an unaudited write.
 */
export function toggleBrickWriteGuard(input: OverrideToggleInput): OverrideToggleResult {
  assertUserActor(input.actor, 'toggleBrickWriteGuard');
  const rootDir = resolve(input.rootDir);
  const ttl = input.ttlSeconds ?? 900;
  if (input.enabled && (!Number.isFinite(ttl) || ttl <= 0)) {
    throw new BricksError('INVALID_INPUT', 'ttlSeconds must be a positive number.', { ttlSeconds: ttl });
  }

  return withLock({ dir: controlLockDir(rootDir) }, () => {
    const eventsFile = pathIn(rootDir, BRICKS_PATHS.events);
    const bindings = readBindings(rootDir);
    const existing = bindings.bricks[input.brickId];
    const now = input.now ?? new Date();
    const unlockedUntil = input.enabled ? new Date(now.getTime() + ttl * 1000).toISOString() : null;

    const updated: BindingsFile = {
      ...bindings,
      bricks: {
        ...bindings.bricks,
        [input.brickId]: {
          workspace_id: existing?.workspace_id ?? null,
          supervisor_session_id: existing?.supervisor_session_id ?? null,
          write_guard_unlocked_until: unlockedUntil,
          write_guard_unlocked_by: input.enabled ? input.actor.kind : null,
        },
      },
    };

    // Event-first: append, and only then publish the new bindings.
    const seq = appendNextEvents(eventsFile, [
      {
        actor: input.actor,
        type: 'guard.override_toggled',
        payload: {
          revision: currentRevisionForSideEvent(eventsFile),
          brick_id: input.brickId,
          enabled: input.enabled,
          unlocked_until: unlockedUntil,
        },
        ...(input.now !== undefined ? { now: input.now } : {}),
      },
    ])[0]!.seq;
    writeBindingsLocked(rootDir, updated);

    return { bindings: updated, unlockedUntil, seq };
  });
}

// ---------------------------------------------------------------------------
// bash static target detection (best effort)
// ---------------------------------------------------------------------------

export const BASH_WRITE_COMMANDS: ReadonlySet<string> = new Set([
  'cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'truncate', 'ln', 'install', 'installer',
  'rsync', 'unlink', 'shred', 'tee', 'dd', 'patch', 'sed', 'perl', 'python', 'python3',
  'chmod', 'chown', 'cat',
]);

export interface BashTarget {
  readonly command: string;
  readonly path: string;
  readonly kind: 'redirect' | 'copy-dest' | 'move-dest' | 'remove' | 'create' | 'inplace-edit' | 'tee';
}

/** Crude but strict shell tokenizer: honours single/double quotes and backslash escapes. */
function tokenizeShell(segment: string): { tokens: string[]; redirects: { path: string; kind: '>' | '>>' }[] } {
  const tokens: string[] = [];
  const redirects: { path: string; kind: '>' | '>>' }[] = [];
  let current = '';
  let i = 0;
  let hasToken = false;
  const push = () => {
    if (hasToken) tokens.push(current);
    current = '';
    hasToken = false;
  };

  while (i < segment.length) {
    const ch = segment.charAt(i);
    if (ch === "'") {
      hasToken = true;
      i++;
      while (i < segment.length && segment.charAt(i) !== "'") {
        current += segment.charAt(i);
        i++;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      hasToken = true;
      i++;
      while (i < segment.length && segment.charAt(i) !== '"') {
        if (segment.charAt(i) === '\\' && i + 1 < segment.length) {
          current += segment.charAt(i + 1);
          i += 2;
          continue;
        }
        current += segment.charAt(i);
        i++;
      }
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      hasToken = true;
      current += segment.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === '>' || ch === '<') {
      const kind = ch === '>' && segment.charAt(i + 1) === '>' ? '>>' : ch === '>' ? '>' : '<';
      i += kind === '>>' ? 2 : 1;
      let target = '';
      let targetHas = false;
      while (i < segment.length && /\s/.test(segment.charAt(i))) i++;
      if (segment.charAt(i) === '&') {
        // `2>&1`, `>&2`: descriptor duplication, not a file target.
        i++;
        while (i < segment.length && !/[\s;&|]/.test(segment.charAt(i))) i++;
        continue;
      }
      while (i < segment.length && !/[\s;&|]/.test(segment.charAt(i))) {
        const c = segment.charAt(i);
        if (c === '"' || c === "'") {
          const quote = c;
          i++;
          while (i < segment.length && segment.charAt(i) !== quote) {
            target += segment.charAt(i);
            i++;
          }
          i++;
          targetHas = true;
          continue;
        }
        target += c;
        targetHas = true;
        i++;
      }
      if (kind !== '<' && targetHas) redirects.push({ path: target, kind: kind === '>>' ? '>>' : '>' });
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || /\s/.test(ch)) {
      push();
      i++;
      continue;
    }
    hasToken = true;
    current += ch;
    i++;
  }
  push();
  return { tokens, redirects };
}

function isFlag(token: string): boolean {
  return token.startsWith('-') && token.length > 1;
}

/**
 * Is `path` a device / pseudo-file target that never denotes a brick source file? (g-032)
 *
 * `2>/dev/null`, `>/dev/null`, `tee /dev/null`, `/dev/stdout|stderr|stdin|tty`, `/proc/self/fd/*`
 * and `/proc/<pid>/fd/*` are legitimate plumbing targets of ordinary shell commands; the guard's
 * remit is brick source trees, so these are never violations. Pure (no filesystem access): the
 * static bash scan should stay side-effect free.
 */
export function isDevicePath(inputPath: string): boolean {
  const p = inputPath.replace(/\\/g, '/');
  if (p === '/dev/null') return true;
  if (/^\/dev\/(stdout|stderr|stdin|tty)$/.test(p)) return true;
  if (/^\/proc\/(self|\d+)\/fd(\/|$)/.test(p)) return true;
  return false;
}

/** Flags whose *next* token is their value (so it must not be mistaken for a path operand). */
const FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  '-e', '-f', '-d', '-i', '--expression', '-m', '-M', '-l', '-w',
]);

/** Strip flag clusters and their values to leave genuine path operands. */
function pathOperands(rawArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]!;
    if (isFlag(arg)) {
      const takesValue =
        FLAGS_WITH_VALUE.has(arg) || /^-[a-zA-Z]*[ei]$/.test(arg) && !arg.includes('=');
      if (takesValue && i + 1 < rawArgs.length) i++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

export interface BashGuardFinding {
  readonly path: string;
  readonly decision: WriteGuardDecision;
  readonly command: string;
  readonly kind: BashTarget['kind'];
}

export interface BashGuardReport {
  readonly allowed: boolean;
  readonly targets: readonly BashTarget[];
  readonly violations: readonly BashGuardFinding[];
  readonly message: string;
}

export interface BashGuardOptions {
  readonly rootDir: string;
  readonly command: string;
  readonly policy?: WriteGuardPolicy | undefined;
  readonly bindings?: GuardBindings | undefined;
  readonly blueprint?: Blueprint | undefined;
  readonly cwd?: string | undefined;
  readonly now?: Date | undefined;
}

/** Extract probable write targets from a shell command (best effort; never executes it). */
export function extractBashWriteTargets(command: string, cwd = '.'): BashTarget[] {
  const targets: BashTarget[] = [];
  // Split on command separators only. A pipeline (`a | b`) is split into stages so each
  // stage is parsed with its own argv (that is how `... | tee file` is detected).
  for (const statement of command.split(/(?:&&|\|\||;|\n)/)) {
    for (const stage of statement.split('|')) {
      const segment = stage.trim();
      if (segment.length > 0) collectStageTargets(segment, targets);
    }
  }
  return targets.map((t) => (cwd === '.' ? t : { ...t, path: resolve(cwd, t.path) }));
}

function collectStageTargets(segment: string, targets: BashTarget[]): void {
  const { tokens, redirects } = tokenizeShell(segment);
  for (const r of redirects) {
    // g-032: `2>/dev/null` and friends are device plumbing, not a write into brick sources.
    if (isDevicePath(r.path)) continue;
    targets.push({ command: tokens[0] ?? '?', path: r.path, kind: 'redirect' });
  }

  // Strip leading env assignments (`FOO=bar cmd`) and privilege/time wrappers.
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx] ?? '')) idx++;
  while (idx < tokens.length && ['sudo', 'env', 'command', 'nohup', 'time'].includes(tokens[idx]!)) idx++;
  if (idx >= tokens.length) return;

  const cmd = tokens[idx]!;
  const rawArgs = tokens.slice(idx + 1);
  const args = pathOperands(rawArgs);

  switch (cmd) {
    case 'cd':
    case 'pushd':
      // A cd target is itself a directory write candidate (creating/entering brick dirs).
      if (args.length > 0) targets.push({ command: cmd, path: args[0]!, kind: 'create' });
      return;
    case 'git':
      for (let i = 0; i < rawArgs.length - 1; i++) {
        if (rawArgs[i] === '-C' || rawArgs[i] === '--git-dir' || rawArgs[i] === '--work-tree') {
          targets.push({ command: 'git', path: rawArgs[i + 1]!, kind: 'create' });
        }
      }
      return;
    case 'tee':
      for (const a of args) if (!isDevicePath(a)) targets.push({ command: cmd, path: a, kind: 'tee' });
      return;
    case 'cp':
    case 'rsync':
    case 'install':
      if (args.length >= 2) targets.push({ command: cmd, path: args[args.length - 1]!, kind: 'copy-dest' });
      return;
    case 'mv':
    case 'ln':
      if (args.length >= 2) targets.push({ command: cmd, path: args[args.length - 1]!, kind: 'move-dest' });
      return;
    case 'rm':
    case 'rmdir':
    case 'unlink':
    case 'shred':
      for (const a of args) if (!isDevicePath(a)) targets.push({ command: cmd, path: a, kind: 'remove' });
      return;
    case 'truncate':
    case 'touch':
    case 'mkdir':
    case 'chmod':
    case 'chown':
      for (const a of args) if (!isDevicePath(a)) targets.push({ command: cmd, path: a, kind: 'create' });
      return;
    case 'dd': {
      const of = args.find((a) => a.startsWith('of='));
      if (of && !isDevicePath(of.slice(3))) targets.push({ command: cmd, path: of.slice(3), kind: 'create' });
      return;
    }
    case 'sed':
    case 'perl':
    case 'python':
    case 'python3':
      // In-place editing: `-i`, `-i.bak`, and clusters such as perl's `-pi` / `-pie`.
      if (rawArgs.some((a) => /^-[a-zA-Z]*i/.test(a))) {
        for (const a of args) if (!isDevicePath(a)) targets.push({ command: cmd, path: a, kind: 'inplace-edit' });
      }
      return;
    case 'patch':
      for (const a of args) if (!isDevicePath(a)) targets.push({ command: cmd, path: a, kind: 'inplace-edit' });
      return;
    default:
      // Generic fallback: any argument that clearly points into a brick directory.
      for (const a of rawArgs) {
        if (isFlag(a)) continue;
        if (/(^|\/)bricks\//.test(a)) targets.push({ command: cmd, path: a, kind: 'create' });
      }
  }
}

/**
 * Best-effort static write-guard inspection of a `bash` command line.
 *
 * Detects redirects (`>`, `>>`), `tee`, `cp`/`mv`/`rm`/`touch`/`mkdir`/`chmod`, `sed -i`,
 * `perl -i`, patch, `cd bricks/<id> && ...`, `git -C bricks/<id> ...`, and any token that points
 * into a brick directory. Reuses the exact {@link evaluateWriteGuard} canonicalization.
 */
export function inspectBashCommandForWriteGuard(options: BashGuardOptions): BashGuardReport {
  const rootDir = resolve(options.rootDir);
  const targets = extractBashWriteTargets(options.command);
  const violations: BashGuardFinding[] = [];

  // Also consider explicit `cd` prefixes so relative paths after `cd bricks/x` resolve right.
  const cdMatches = [...options.command.matchAll(/(?:^|&&|;|\n)\s*cd\s+("([^"]+)"|'([^']+)'|([^\s;&|]+))/g)];
  const cdPaths = cdMatches
    .map((m) => m[2] ?? m[3] ?? m[4])
    .filter((v): v is string => typeof v === 'string' && !v.startsWith('-'))
    .filter((v) => v !== '~' && !v.startsWith('$'));

  const extraTargets: BashTarget[] = cdPaths.map((p) => ({ command: 'cd', path: p, kind: 'create' }));

  for (const target of [...targets, ...extraTargets]) {
    // Defence in depth: an explicitly-extracted device target is never a brick write either.
    if (isDevicePath(target.path)) continue;
    const decision = evaluateWriteGuard({
      rootDir,
      path: target.path,
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.bindings !== undefined ? { bindings: options.bindings } : {}),
      ...(options.blueprint !== undefined ? { blueprint: options.blueprint } : {}),
      operation: 'write',
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    if (decision.allowed) continue;
    violations.push({ path: target.path, decision, command: target.command, kind: target.kind });
  }

  if (violations.length === 0) {
    return {
      allowed: true,
      targets,
      violations: [],
      message: 'No guarded write targets detected in the bash command (best-effort static analysis).',
    };
  }

  return {
    allowed: false,
    targets,
    violations,
    message: `Blocked (best-effort bash analysis): ${violations
      .map((v) => `\`${v.command}\` -> ${v.decision.repoPath || v.path}`)
      .join(', ')}. ${GUIDANCE}`,
  };
}

/** Record a `guard.write_denied` event for a blocked bash command. */
export function recordBashGuardDenial(rootDir: string, report: BashGuardReport, actor: Actor = { kind: 'master' }): number {
  const root = resolve(rootDir);
  const eventsFile = pathIn(root, BRICKS_PATHS.events);
  if (report.violations.length === 0) {
    return lastEventSeq(readEvents({ file: eventsFile }));
  }
  // One locked batch: every violation of this command gets a contiguous `seq`, so a concurrent
  // writer can never interleave between the denials of a single decision.
  const revision = currentRevisionForSideEvent(eventsFile);
  const events = appendNextEvents(
    eventsFile,
    report.violations.map((v) => ({
      actor,
      type: 'guard.write_denied' as const,
      payload: {
        revision,
        path: v.decision.repoPath || v.path,
        tool: 'bash',
        command: v.command,
        reason: v.decision.reason,
        brick_id: v.decision.brickId,
        brick_status: v.decision.brickStatus,
        detection: 'best-effort-static',
      },
    })),
  );
  return events[events.length - 1]!.seq;
}
