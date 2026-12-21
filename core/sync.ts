/**
 * Contract freezing, drift propagation and external-change synchronization (DESIGN.md §3.2, §3.3).
 *
 * Sibling / Sibling-Mock are **optional** throughout: a structure with zero siblings, or with
 * siblings that declare no `mock`, takes exactly the same code paths and never errors — only
 * siblings that actually declare a mock get their verification state invalidated.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { BricksError } from './errors.ts';
import { defaultBrickPath } from './layout.ts';
import { DRIFTABLE_BRICK_STATUSES, assertBrickTransition, assertContractTransition } from './machine.ts';
import type { Blueprint, Brick, BrickStatus, Contract } from './model.ts';
import { effectiveDeliveryBuild } from './model.ts';
import { formatBuildFindings, inspectDeliveryBuildCommandFor, scanBrickBuildSurface } from './delivery.ts';
import {
  appendNextEvents,
  lastEventSeq,
  readEvents,
  summarizeRevisionRange,
  type Actor,
  type RevisionSummary,
} from './events.ts';
import {
  BRICKS_PATHS,
  atomicWriteFileSync,
  pathIn,
  readBlueprintYaml,
  readConfig,
  writeBlueprint,
  type BlueprintEventSpec,
} from './storage.ts';

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

export const SPEC_HASH_PREFIX = 'sha256:';

/**
 * SHA-256 of a contract spec file, returned as `sha256:<hex>`.
 *
 * Normalization: the file is read as UTF-8, CRLF/CR are folded to LF and a UTF-8 BOM is stripped,
 * so a checkout with different line endings on another OS still verifies. Content is otherwise
 * hashed byte-for-byte (no trailing-newline trimming).
 */
export function computeSpecHash(absolutePath: string): string {
  const buf = readFileSync(absolutePath);
  const text = buf.toString('utf8');
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  return `${SPEC_HASH_PREFIX}${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

/**
 * Locate a contract spec file without escaping `rootDir` (realpath-checked).
 *
 * Containment is decided with `path.relative` rather than a string prefix: `startsWith(root)` would
 * accept a *sibling directory* whose name merely continues the root's name (`/repo` vs
 * `/repo-evil/x`, or `/repo2/...`), letting a symlink point the spec outside the project.
 */
export function resolveSpecPath(rootDir: string, specPath: string): string | null {
  const candidate = pathIn(rootDir, specPath);
  if (!existsSync(candidate)) return null;
  try {
    const rootReal = realpathSync(resolve(rootDir));
    const real = realpathSync(candidate);
    // `relative` yields '' for the root itself and a `..`-prefixed or absolute path when outside.
    const rel = relative(rootReal, real);
    if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) return null;
    if (!statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

export function normalizeHash(hash: string | undefined): string {
  if (hash === undefined) return '';
  const trimmed = hash.trim().toLowerCase();
  return trimmed.startsWith(SPEC_HASH_PREFIX) ? trimmed.slice(SPEC_HASH_PREFIX.length) : trimmed;
}

// ---------------------------------------------------------------------------
// Drift propagation
// ---------------------------------------------------------------------------

export const DRIFTABLE_CONSUMER_STATUSES: readonly BrickStatus[] = ['active', 'ready', 'integrated'];

export interface DriftPropagationInput {
  readonly rootDir: string;
  readonly baseRevision: number;
  readonly contractIds: readonly string[];
  readonly actor: Actor;
  readonly cause: 'breaking' | 'external' | 'mock';
  readonly now?: Date;
  /** Extra payload merged into the `brick.drifted` events (e.g. hash details). */
  readonly note?: string;
}

export interface DriftPropagationResult {
  readonly driftedBrickIds: readonly string[];
  readonly invalidatedMocks: readonly { readonly siblingId: string; readonly mockPath: string }[];
  readonly revision: number;
}

/**
 * Mark every internal Brick that consumes one of `contractIds` and currently sits in
 * `active | ready | integrated` as `drifted`, and invalidate the mock verification state of any
 * **sibling provider** that declares a mock.
 */
export function propagateContractDrift(input: DriftPropagationInput): DriftPropagationResult {
  const rootDir = resolve(input.rootDir);
  const blueprint = readBlueprintYaml(rootDir);
  const contractIdSet = new Set(input.contractIds);
  const drifted = new Set<string>();

  for (const edge of blueprint.edges) {
    if (!contractIdSet.has(edge.contract_id)) continue;
    const consumer = blueprint.bricks.find((b) => b.id === edge.from);
    if (!consumer) continue; // Sibling-as-source is rejected by validation; defensive only.
    if (!DRIFTABLE_CONSUMER_STATUSES.includes(consumer.status)) continue;
    drifted.add(consumer.id);
  }

  const invalidatedMocks: { siblingId: string; mockPath: string }[] = [];
  for (const contractId of contractIdSet) {
    const contract = blueprint.contracts.find((c) => c.id === contractId);
    if (!contract) continue;
    const provider = blueprint.siblings.find((s) => s.id === contract.provider);
    if (!provider?.mock) continue; // Zero siblings or mock-less sibling => graceful skip.
    if (invalidatedMocks.some((m) => m.siblingId === provider.id)) continue;
    invalidatedMocks.push({ siblingId: provider.id, mockPath: provider.mock.path });
  }

  const nowIso = (input.now ?? new Date()).toISOString();

  if (drifted.size === 0 && invalidatedMocks.length === 0) {
    return { driftedBrickIds: [], invalidatedMocks: [], revision: blueprint.revision };
  }

  const driftedBricks: Brick[] = blueprint.bricks.map((b) =>
    drifted.has(b.id) ? { ...b, status: 'drifted' as BrickStatus } : b,
  );

  // All events of this propagation are committed atomically under ONE CAS check:
  // `brick.drifted` (xN) + `sibling.mock_verified` (invalidated) + the primary
  // `blueprint.external_sync`. Nothing is appended before the CAS/validation gate passes,
  // so a concurrent REVISION_CONFLICT leaves zero side effects.
  const extraEvents: BlueprintEventSpec[] = [...[...drifted].sort()].map((brickId) => ({
    type: 'brick.drifted' as const,
    payload: {
      brick_id: brickId,
      contract_ids: input.contractIds,
      cause: input.cause,
      ...(input.note !== undefined ? { note: input.note } : {}),
    },
  }));
  for (const mock of invalidatedMocks) {
    extraEvents.push({
      type: 'sibling.mock_verified',
      payload: {
        sibling_id: mock.siblingId,
        mock_path: mock.mockPath,
        valid: false,
        contract_ids: [...contractIdSet],
        reason: 'upstream-contract-changed',
        invalidated_at: nowIso,
      },
    });
  }

  const written = writeBlueprint({
    rootDir,
    baseRevision: input.baseRevision,
    next: { ...blueprint, bricks: driftedBricks },
    actor: input.actor,
    type: 'blueprint.external_sync',
    payload: {
      cause: input.cause,
      contract_ids: input.contractIds,
      drifted_bricks: [...drifted].sort(),
      invalidated_sibling_mocks: invalidatedMocks.map((m) => m.siblingId),
      ...(input.note !== undefined ? { note: input.note } : {}),
    },
    extraEvents,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });

  return {
    driftedBrickIds: [...drifted].sort(),
    invalidatedMocks,
    revision: written.revision,
  };
}

// ---------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------

export interface FreezeContractInput {
  readonly rootDir: string;
  readonly contractId: string;
  readonly baseRevision: number;
  readonly actor: Actor;
  readonly now?: Date;
}

export interface FreezeContractResult {
  readonly contract: Contract;
  readonly specHash: string;
  readonly revision: number;
  readonly previousRevision: number;
}

/**
 * Freeze a contract: compute `spec_hash = sha256(<spec_path>)`, transition `-> frozen`, write
 * `contract.frozen` and atomically update `blueprint.yaml` (event-first, CAS-guarded).
 */
export function freezeContract(input: FreezeContractInput): FreezeContractResult {
  const rootDir = resolve(input.rootDir);
  const blueprint = readBlueprintYaml(rootDir);
  if (input.baseRevision !== blueprint.revision) {
    const events = readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) });
    const changes: RevisionSummary = summarizeRevisionRange(events, input.baseRevision, blueprint.revision);
    throw new BricksError('REVISION_CONFLICT', `REVISION_CONFLICT: base_revision ${input.baseRevision} != ${blueprint.revision}.`, {
      expected: input.baseRevision,
      actual: blueprint.revision,
      changes,
    });
  }

  const contract = blueprint.contracts.find((c) => c.id === input.contractId);
  if (!contract) {
    throw new BricksError('INVALID_INPUT', `Unknown contract "${input.contractId}".`, { contractId: input.contractId });
  }

  assertContractTransition({ from: contract.status, to: 'frozen' });

  const specAbs = resolveSpecPath(rootDir, contract.spec_path);
  if (specAbs === null) {
    throw new BricksError('VALIDATION_FAILED', `Contract spec file "${contract.spec_path}" is missing or outside the repo.`, {
      contractId: contract.id,
      spec_path: contract.spec_path,
    });
  }
  const specHash = computeSpecHash(specAbs);

  const contracts: Contract[] = blueprint.contracts.map((c) =>
    c.id === contract.id ? { ...c, status: 'frozen' as const, spec_hash: specHash } : c,
  );

  const written = writeBlueprint({
    rootDir,
    baseRevision: input.baseRevision,
    next: { ...blueprint, contracts },
    actor: input.actor,
    type: 'contract.frozen',
    payload: {
      contract_id: contract.id,
      spec_path: contract.spec_path,
      spec_hash: specHash,
      previous_status: contract.status,
      version: contract.version,
    },
    ...(input.now !== undefined ? { now: input.now } : {}),
  });

  const frozen = written.blueprint.contracts.find((c) => c.id === contract.id)!;
  return { contract: frozen, specHash, revision: written.revision, previousRevision: blueprint.revision };
}

// ---------------------------------------------------------------------------
// Breaking bump
// ---------------------------------------------------------------------------

export interface BumpContractBreakingInput {
  readonly rootDir: string;
  readonly contractId: string;
  readonly baseRevision: number;
  readonly actor: Actor;
  readonly now?: Date;
}

/**
 * Bump a frozen contract to `breaking` and propagate drift to its consumers.
 * The caller (storage `submitBlueprintChange`) decides whether this requires a Proposal.
 *
 * Everything lands in **one** CAS-guarded `writeBlueprint`: the contract becomes `breaking`, every
 * consuming brick in {@link DRIFTABLE_BRICK_STATUSES} becomes `drifted`, and mock-bearing sibling
 * providers get their verification invalidated — as one batch of events and one revision bump.
 * Doing it as two writes (bump, then propagate) would leave a window where the contract is already
 * `breaking` while its consumers are still `active`, i.e. bricks building against a dead contract.
 */
export function bumpContractBreaking(input: BumpContractBreakingInput): DriftPropagationResult & {
  readonly revision: number;
} {
  const rootDir = resolve(input.rootDir);
  const blueprint = readBlueprintYaml(rootDir);
  const contract = blueprint.contracts.find((c) => c.id === input.contractId);
  if (!contract) {
    throw new BricksError('INVALID_INPUT', `Unknown contract "${input.contractId}".`, { contractId: input.contractId });
  }
  assertContractTransition({ from: contract.status, to: 'breaking' });

  // --- compute the whole post-state in memory, before touching anything ---------------
  const drifted = new Set<string>();
  for (const edge of blueprint.edges) {
    if (edge.contract_id !== contract.id) continue;
    const consumer = blueprint.bricks.find((b) => b.id === edge.from);
    if (!consumer) continue;
    if (!DRIFTABLE_BRICK_STATUSES.includes(consumer.status)) continue;
    drifted.add(consumer.id);
  }

  const provider = blueprint.siblings.find((s) => s.id === contract.provider);
  const invalidatedMocks: { siblingId: string; mockPath: string }[] =
    provider?.mock !== undefined ? [{ siblingId: provider.id, mockPath: provider.mock.path }] : [];

  const contracts: Contract[] = blueprint.contracts.map((c) =>
    c.id === contract.id ? { ...c, status: 'breaking' as const } : c,
  );
  const bricks: Brick[] = blueprint.bricks.map((b) =>
    drifted.has(b.id) ? { ...b, status: 'drifted' as BrickStatus } : b,
  );

  const extraEvents: BlueprintEventSpec[] = [];
  for (const brickId of [...drifted].sort()) {
    // Validate each edge against the closed state machine before committing the batch.
    const brick = blueprint.bricks.find((b) => b.id === brickId)!;
    assertBrickTransition({ from: brick.status, to: 'drifted' });
    extraEvents.push({
      type: 'brick.drifted',
      payload: { brick_id: brickId, contract_ids: [contract.id], cause: 'breaking' },
    });
  }
  for (const mock of invalidatedMocks) {
    extraEvents.push({
      type: 'sibling.mock_verified',
      payload: {
        sibling_id: mock.siblingId,
        mock_path: mock.mockPath,
        valid: false,
        contract_ids: [contract.id],
        reason: 'upstream-contract-changed',
      },
    });
  }

  const written = writeBlueprint({
    rootDir,
    baseRevision: input.baseRevision,
    next: { ...blueprint, contracts, bricks },
    actor: input.actor,
    type: 'contract.breaking_bumped',
    payload: {
      contract_id: contract.id,
      provider: contract.provider,
      previous_status: contract.status,
      version: contract.version,
      drifted_bricks: [...drifted].sort(),
      invalidated_sibling_mocks: invalidatedMocks.map((m) => m.siblingId),
    },
    ...(extraEvents.length > 0 ? { extraEvents } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });

  return { driftedBrickIds: [...drifted].sort(), invalidatedMocks, revision: written.revision };
}

// ---------------------------------------------------------------------------
// External sync / git diagnostics
// ---------------------------------------------------------------------------

export interface ContractSyncFinding {
  readonly contractId: string;
  readonly specPath: string;
  readonly expectedHash: string | null;
  readonly actualHash: string | null;
  readonly problem: 'missing-spec-file' | 'hash-mismatch' | 'missing-spec-hash' | null;
  readonly driftedBrickIds: readonly string[];
}

export interface BrickGitDiagnostic {
  readonly brickId: string;
  readonly repoPath: string;
  readonly isGitRepo: boolean;
  readonly dirty: boolean;
  readonly dirtyEntries: readonly string[];
  readonly head: string | null;
  readonly declaredCommit: string | null;
  readonly headMismatch: boolean;
  readonly error: string | null;
}

export interface SiblingMockSyncDiagnostic {
  readonly siblingId: string;
  readonly mockPath: string;
  readonly mockDirExists: boolean;
}

export interface ExternalSyncReport {
  readonly ok: boolean;
  readonly revision: number;
  readonly externalChangesDetected: boolean;
  readonly contracts: readonly ContractSyncFinding[];
  readonly driftedBrickIds: readonly string[];
  readonly invalidatedSiblingMocks: readonly { readonly siblingId: string; readonly mockPath: string }[];
  readonly bricks: readonly BrickGitDiagnostic[];
  readonly siblingMocks: readonly SiblingMockSyncDiagnostic[];
  /** Non-fatal diagnostics (missing git binary, corrupt sub-repo, ...). */
  readonly warnings: readonly string[];
  readonly summary: string;
}

export interface SyncExternalChangesInput {
  readonly rootDir: string;
  readonly actor: Actor;
  /**
   * Apply drift propagation (write events + drifted statuses). When `false` the report is
   * diagnosis-only, which is what `brick_validate` uses before mutating anything.
   */
  readonly apply?: boolean | undefined;
  /** Check `bricks/<id>/` sub-repositories via `git` (default true). */
  readonly checkGit?: boolean | undefined;
  readonly now?: Date;
}

function git(args: readonly string[], cwd: string): { ok: true; stdout: string } | { ok: false; stderr: string } {
  try {
    // execFileSync with an argv array: no shell, so user-controlled paths cannot inject commands.
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    return { ok: true, stdout };
  } catch (err) {
    const e = err as { stderr?: unknown; message?: unknown; code?: unknown };
    const stderr = typeof e.stderr === 'string' ? e.stderr : typeof e.message === 'string' ? e.message : String(err);
    return { ok: false, stderr };
  }
}

/** Minimal shape of `bricks.lock.json` (DESIGN.md §2.2.2) — the authoritative commit snapshot. */
export interface BricksLockFile {
  readonly schema_version?: number;
  readonly blueprint_revision?: number;
  readonly bricks?: Readonly<
    Record<string, { readonly commit?: unknown; readonly version?: unknown; readonly kind?: unknown } | undefined>
  >;
  readonly siblings?: Readonly<Record<string, unknown> | undefined>;
}

/** Read `bricks.lock.json`; returns `null` when absent or malformed (never throws). */
export function readBricksLock(rootDir: string): BricksLockFile | null {
  const file = pathIn(rootDir, BRICKS_PATHS.lock);
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as BricksLockFile;
  } catch {
    return null;
  }
}

/**
 * The commit the brick's source tree is declared to be at.
 *
 * Authoritative source is `bricks.lock.json` (DESIGN.md §2.2.2 `bricks.<id>.commit`); when no
 * lock entry exists we fall back to any `commit` recorded on the blueprint brick's
 * `source` block (e.g. an `external-published` brick pinned in the blueprint).
 */
function declaredCommitOf(brick: Brick, lock: BricksLockFile | null): { commit: string | null; source: string } {
  const fromLock = lock?.bricks?.[brick.id]?.commit;
  if (typeof fromLock === 'string' && fromLock.length > 0) return { commit: fromLock, source: 'bricks.lock.json' };
  const source = brick.source as (Brick['source'] & { commit?: unknown }) | undefined;
  if (source && typeof source.commit === 'string' && source.commit.length > 0) {
    return { commit: source.commit, source: 'blueprint.source.commit' };
  }
  return { commit: null, source: 'none' };
}

/** Diagnose one `bricks/<id>/` sub-repository (dirty tree / HEAD drift). */
export function diagnoseBrickRepo(
  rootDir: string,
  brick: Brick,
  lock: BricksLockFile | null = readBricksLock(rootDir),
): BrickGitDiagnostic {
  const repoPath = brick.path ?? defaultBrickPath(brick.id);
  const absolute = resolve(rootDir, repoPath);
  const declaredCommit = declaredCommitOf(brick, lock).commit;
  const base: BrickGitDiagnostic = {
    brickId: brick.id,
    repoPath,
    isGitRepo: false,
    dirty: false,
    dirtyEntries: [],
    head: null,
    declaredCommit,
    headMismatch: false,
    error: null,
  };

  if (!existsSync(absolute)) {
    return { ...base, error: 'repository directory missing' };
  }

  const insideCheck = git(['rev-parse', '--is-inside-work-tree'], absolute);
  if (!insideCheck.ok) {
    return { ...base, error: insideCheck.stderr.trim() };
  }
  if (insideCheck.stdout.trim() !== 'true') {
    return { ...base, error: 'not a git work tree' };
  }

  const status = git(['status', '--porcelain'], absolute);
  if (!status.ok) {
    return { ...base, isGitRepo: true, error: status.stderr.trim() };
  }
  const entries = status.stdout.split('\n').filter((l) => l.length > 0);

  const head = git(['rev-parse', 'HEAD'], absolute);
  const headSha = head.ok ? head.stdout.trim() : null;

  const headMismatch =
    declaredCommit !== null && headSha !== null && !headSha.startsWith(declaredCommit) && !declaredCommit.startsWith(headSha);

  return {
    ...base,
    isGitRepo: true,
    dirty: entries.length > 0,
    dirtyEntries: entries,
    head: headSha,
    headMismatch,
    error: head.ok ? null : head.stderr.trim(),
  };
}

/**
 * Re-read + validate `blueprint.yaml`, recompute every `frozen` contract hash, propagate drift,
 * and return a structured sync report (including per-brick git diagnostics).
 *
 * Never throws for *expected* divergence (missing spec file, dirty repo, missing git binary):
 * those are reported. Throws only for an unreadable/invalid blueprint (`VALIDATION_FAILED`).
 */
export function syncExternalChanges(input: SyncExternalChangesInput): ExternalSyncReport {
  const rootDir = resolve(input.rootDir);
  const apply = input.apply ?? true;
  const checkGit = input.checkGit ?? true;
  const warnings: string[] = [];

  let blueprint: Blueprint;
  try {
    blueprint = readBlueprintYaml(rootDir);
  } catch (err) {
    if (err instanceof BricksError) {
      throw new BricksError('EXTERNAL_SYNC_ERROR', `Cannot sync: ${err.message}`, { ...err.details });
    }
    throw err;
  }

  // Config is read for completeness of validation, but a missing config must not block sync.
  try {
    readConfig(rootDir);
  } catch (err) {
    warnings.push(err instanceof Error ? err.message : String(err));
  }

  const findings: ContractSyncFinding[] = [];
  const brokenContractIds: string[] = [];
  const consumerIds = new Set<string>();
  const findingsByContract = new Map<string, ContractSyncFinding>();

  for (const contract of blueprint.contracts) {
    if (contract.status !== 'frozen') continue;
    const specAbs = resolveSpecPath(rootDir, contract.spec_path);
    let problem: ContractSyncFinding['problem'] = null;
    let actualHash: string | null = null;

    if (specAbs === null) {
      problem = 'missing-spec-file';
    } else if (!normalizeHash(contract.spec_hash)) {
      problem = 'missing-spec-hash';
      actualHash = computeSpecHash(specAbs);
    } else {
      actualHash = computeSpecHash(specAbs);
      if (normalizeHash(actualHash) !== normalizeHash(contract.spec_hash)) problem = 'hash-mismatch';
    }

    if (problem === null) {
      const finding: ContractSyncFinding = {
        contractId: contract.id,
        specPath: contract.spec_path,
        expectedHash: contract.spec_hash ?? null,
        actualHash,
        problem: null,
        driftedBrickIds: [],
      };
      findings.push(finding);
      findingsByContract.set(contract.id, finding);
      continue;
    }

    brokenContractIds.push(contract.id);
    const driftedIds = blueprint.edges
      .filter((e) => e.contract_id === contract.id)
      .map((e) => blueprint.bricks.find((b) => b.id === e.from))
      .filter((b): b is Brick => b !== undefined)
      .filter((b) => DRIFTABLE_CONSUMER_STATUSES.includes(b.status))
      .map((b) => b.id);
    for (const id of driftedIds) consumerIds.add(id);

    const finding: ContractSyncFinding = {
      contractId: contract.id,
      specPath: contract.spec_path,
      expectedHash: contract.spec_hash ?? null,
      actualHash,
      problem,
      driftedBrickIds: [...new Set(driftedIds)].sort(),
    };
    findings.push(finding);
    findingsByContract.set(contract.id, finding);
  }

  const brickDiagnostics: BrickGitDiagnostic[] = [];
  const lock = readBricksLock(rootDir);
  if (checkGit) {
    for (const brick of blueprint.bricks) {
      if (brick.kind !== 'local') continue;
      const diag = diagnoseBrickRepo(rootDir, brick, lock);
      if (diag.error !== null && !diag.isGitRepo) {
        // Not every local brick has been provisioned yet (or git may be unavailable).
        if (/ENOENT|not found|command not found/i.test(diag.error)) {
          warnings.push(`git unavailable while checking brick "${brick.id}": ${diag.error}`);
        } else if (diag.error !== 'repository directory missing') {
          warnings.push(`brick "${brick.id}": ${diag.error}`);
        }
      }
      brickDiagnostics.push(diag);
    }
  }

  // g-035: a brick's build surface must not reach into the parent building. `brick_validate` is
  // the pre-dispatch check: it reports the cross-building reference as a warning (the blueprint is
  // still valid) so the Master fixes the brick's delivery contract before dispatching.
  for (const brick of blueprint.bricks) {
    const delivery = brick.delivery;
    if (delivery === undefined) continue;
    if (brick.kind === 'local') {
      const surfaceDir = pathIn(rootDir, brick.path ?? defaultBrickPath(brick.id));
      if (existsSync(surfaceDir)) {
        const surfaceFindings = scanBrickBuildSurface(surfaceDir);
        if (surfaceFindings.length > 0) {
          warnings.push(
            `brick "${brick.id}" build surface references the parent building: ${formatBuildFindings(brick.id, surfaceFindings)}`,
          );
        }
      }
    }
    if (effectiveDeliveryBuild(delivery) === 'recompilable') {
      const cmdFindings = inspectDeliveryBuildCommandFor(delivery);
      if (cmdFindings.length > 0) {
        warnings.push(
          `brick "${brick.id}": ${formatBuildFindings(brick.id, cmdFindings)}`,
        );
      }
    }
  }

  const siblingMocks: SiblingMockSyncDiagnostic[] = blueprint.siblings
    .filter((s) => s.mock !== undefined)
    .map((s) => ({
      siblingId: s.id,
      mockPath: s.mock!.path,
      mockDirExists: existsSync(pathIn(rootDir, s.mock!.path)),
    }));

  let drift: DriftPropagationResult = { driftedBrickIds: [], invalidatedMocks: [], revision: blueprint.revision };
  if (apply && brokenContractIds.length > 0) {
    drift = propagateContractDrift({
      rootDir,
      baseRevision: blueprint.revision,
      contractIds: brokenContractIds,
      actor: input.actor,
      cause: 'external',
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
    // Attribute drifted bricks back onto the contract findings.
    for (const id of brokenContractIds) {
      const finding = findingsByContract.get(id);
      if (!finding) continue;
      const drifted = drift.driftedBrickIds.filter((b) => finding.driftedBrickIds.includes(b));
      findingsByContract.set(id, { ...finding, driftedBrickIds: drifted.length > 0 ? drifted : finding.driftedBrickIds });
    }
  }

  const externalChangesDetected =
    brokenContractIds.length > 0 ||
    brickDiagnostics.some((d) => d.dirty || d.headMismatch);

  const driftedBrickIds = apply ? drift.driftedBrickIds : [...consumerIds].sort();
  const invalidatedSiblingMocks = apply ? drift.invalidatedMocks : previewMockInvalidation(blueprint, brokenContractIds);

  const parts: string[] = [];
  if (brokenContractIds.length > 0) parts.push(`${brokenContractIds.length} frozen contract(s) diverged`);
  const dirtyCount = brickDiagnostics.filter((d) => d.dirty).length;
  if (dirtyCount > 0) parts.push(`${dirtyCount} dirty sub-repo(s)`);
  const mismatchCount = brickDiagnostics.filter((d) => d.headMismatch).length;
  if (mismatchCount > 0) parts.push(`${mismatchCount} HEAD mismatch(es)`);
  if (parts.length === 0) parts.push('no external changes');

  return {
    ok: true,
    revision: apply ? drift.revision : blueprint.revision,
    externalChangesDetected,
    contracts: findings.map((f) => findingsByContract.get(f.contractId) ?? f),
    driftedBrickIds,
    invalidatedSiblingMocks,
    bricks: brickDiagnostics,
    siblingMocks,
    warnings,
    summary: parts.join('; '),
  };
}

function previewMockInvalidation(
  blueprint: Blueprint,
  contractIds: readonly string[],
): { siblingId: string; mockPath: string }[] {
  const out: { siblingId: string; mockPath: string }[] = [];
  for (const contractId of contractIds) {
    const contract = blueprint.contracts.find((c) => c.id === contractId);
    if (!contract) continue;
    const sibling = blueprint.siblings.find((s) => s.id === contract.provider);
    if (!sibling?.mock) continue;
    if (out.some((o) => o.siblingId === sibling.id)) continue;
    out.push({ siblingId: sibling.id, mockPath: sibling.mock.path });
  }
  return out;
}

/** Record a successful sibling mock verification (no-op when the sibling has no mock). */
export function recordMockVerified(input: {
  readonly rootDir: string;
  readonly siblingId: string;
  readonly actor: Actor;
  readonly contractIds?: readonly string[];
  readonly now?: Date;
}): { recorded: boolean; seq: number } {
  const rootDir = resolve(input.rootDir);
  const blueprint = readBlueprintYaml(rootDir);
  const sibling = blueprint.siblings.find((s) => s.id === input.siblingId);
  if (!sibling) {
    // Unknown sibling is a caller mistake (INVALID_INPUT), distinct from "known but has no mock",
    // which is a legitimate, first-class configuration and must stay a silent no-op.
    throw new BricksError('INVALID_INPUT', `Unknown sibling "${input.siblingId}"; cannot record a mock verification.`, {
      siblingId: input.siblingId,
      knownSiblings: blueprint.siblings.map((s) => s.id),
    });
  }
  if (!sibling.mock) {
    // Mock-less sibling: nothing to verify. Explicitly not an error.
    return { recorded: false, seq: lastEventSeq(readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) })) };
  }
  // `seq` is allocated under the event lock: concurrent verifications cannot mint duplicates.
  const event = appendNextEvents(pathIn(rootDir, BRICKS_PATHS.events), [
    {
      actor: input.actor,
      type: 'sibling.mock_verified',
      payload: {
        sibling_id: sibling.id,
        mock_path: sibling.mock.path,
        valid: true,
        revision: blueprint.revision,
        contract_ids: input.contractIds ?? [],
      },
      ...(input.now !== undefined ? { now: input.now } : {}),
    },
  ])[0]!;
  return { recorded: true, seq: event.seq };
}

/** Write an arbitrary control-plane file atomically (used by callers for reports). */
export function writeReport(rootDir: string, name: string, content: string): string {
  const file = pathIn(rootDir, `${BRICKS_PATHS.reports}/${name}`);
  atomicWriteFileSync(file, content);
  return file;
}
