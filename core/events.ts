/**
 * `.dsh-bricks/.dsh-brick/events.jsonl` — append-only audit log, revision summaries and deterministic
 * projection rebuild (DESIGN.md §2.2.6 / §3.1).
 *
 * Design notes
 * - **Event-first**: every mutation helper returns the event record *before* it is written;
 *   `storage` appends it and only then swaps `blueprint.yaml`. Nothing here writes YAML.
 * - **Deterministic**: {@link projectEvents} is a pure fold over the event stream, so a projection
 *   rebuilt from the log always equals the projection rebuilt from scratch (this is what makes
 *   `blocked_from`, proposal status and mock verification state crash-safe).
 * - **Atomic append**: each record is one line written with `appendFileSync`. A single
 *   `write()` of a small buffer to a file opened in append mode is atomic on POSIX for sizes
 *   well below `PIPE_BUF`; we additionally fsync so a crash cannot tear a record.
 * - **Monotonic across processes**: `seq` is allocated by {@link appendNextEvents} *inside* a
 *   filesystem lock (`<root>/.dsh-bricks/.dsh-brick/.events.lock`), so concurrent writers — separate
 *   processes, not just async tasks — can never mint duplicate `seq` values.
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { BricksError } from './errors.ts';
import { DEFAULT_LOCK_TIMEOUT_MS, acquireLock } from './lock.ts';
import type { BrickStatus, ContractStatus } from './model.ts';

// ---------------------------------------------------------------------------
// Closed event vocabulary (DESIGN.md §2.2.6)
// ---------------------------------------------------------------------------

export const EVENT_TYPES = [
  // Structure & blueprint
  'structure.init',
  'blueprint.layers_set',
  'blueprint.brick_upserted',
  'blueprint.brick_removed',
  'blueprint.sibling_upserted',
  'blueprint.sibling_removed',
  'blueprint.edge_set',
  'blueprint.external_sync',
  // Contracts & mocks
  'contract.defined',
  'contract.frozen',
  'contract.breaking_bumped',
  'contract.verified',
  'sibling.mock_verified',
  // Collaborative proposals
  'proposal.created',
  'proposal.edited',
  'proposal.approved',
  'proposal.rejected',
  // Lifecycle
  'brick.transition',
  'brick.drifted',
  'brick.blocked',
  'brick.unblocked',
  // Workspaces & directives
  'workspace.provisioned',
  'supervisor.bound',
  'directive.dispatched',
  'directive.reported',
  // Layout (g-013): a brick directory was moved by the Master
  'brick.relocated',
  // Layout (g-026): a pre-g-026 project was migrated to the split layout (`.dsh-bricks/` + layered bricks)
  'layout.migrated',
  // Reports (g-029): the Master consumed one or more supervisor reports (`directive.reported`).
  'directive.report_consumed',
  // Guards & gates
  'guard.write_denied',
  'guard.override_toggled',
  // Integration & release
  'integration.executed',
  'version.released',
  'brick.packed',
  'brick.published',
  'brick.imported',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

export const ACTOR_KINDS = ['user', 'master', 'supervisor', 'system'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

const ACTOR_KIND_SET: ReadonlySet<string> = new Set(ACTOR_KINDS);

export interface Actor {
  readonly kind: ActorKind;
  readonly session_id?: string;
}

export type EventPayload = Readonly<Record<string, unknown>>;

export interface BricksEvent {
  readonly seq: number;
  readonly ts: string;
  readonly actor: Actor;
  readonly type: EventType;
  readonly payload: EventPayload;
}

/** A minimal, fixed-length projection of an event used for revision-range summaries. */
export interface EventSummaryEntry {
  readonly seq: number;
  readonly type: EventType;
  readonly summary: string;
}

const SUMMARY_LIMIT = 10;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && Object.prototype.toString.call(value) === '[object Object]'
  );
}

/**
 * Validate one decoded JSON value as an event record.
 * Returns the canonical event or throws `BricksError('EVENT_LOG_CORRUPT')`.
 */
export function validateEvent(raw: unknown, context: { readonly line?: number; readonly file?: string } = {}): BricksEvent {
  const where = context.line === undefined ? '' : ` at line ${context.line}`;
  // Explicit const annotation gives TS the `never` return so it narrows `raw` after the check.
  const corrupt: (message: string, details?: Record<string, unknown>) => never = (message, details) => {
    throw new BricksError('EVENT_LOG_CORRUPT', `Invalid event record${where}: ${message}`, {
      ...(context.file !== undefined ? { file: context.file } : {}),
      ...(context.line !== undefined ? { line: context.line } : {}),
      ...details,
    });
  };

  if (!isPlainRecord(raw)) corrupt('record must be a JSON object.');

  const seq = raw['seq'];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    corrupt('"seq" must be a positive integer.', { seq });
  }

  const ts = raw['ts'];
  if (typeof ts !== 'string' || Number.isNaN(Date.parse(ts))) {
    corrupt('"ts" must be an ISO-8601 timestamp.', { ts });
  }

  const actor = raw['actor'];
  if (!isPlainRecord(actor)) corrupt('"actor" must be an object.');
  if (typeof actor['kind'] !== 'string' || !ACTOR_KIND_SET.has(actor['kind'])) {
    corrupt(`"actor.kind" must be one of ${ACTOR_KINDS.join(', ')}.`, { kind: actor['kind'] });
  }
  const sessionId = actor['session_id'];
  if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0)) {
    corrupt('"actor.session_id" must be a non-empty string when present.', { session_id: sessionId });
  }

  const type = raw['type'];
  if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) {
    corrupt(`"type" must be one of the closed event set (${EVENT_TYPES.length} types).`, { type });
  }

  const payload = raw['payload'];
  if (!isPlainRecord(payload)) corrupt('"payload" must be an object.');
  try {
    JSON.stringify(payload);
  } catch {
    corrupt('"payload" must be JSON-serializable.');
  }

  return {
    seq: seq as number,
    ts: ts as string,
    actor: {
      kind: actor['kind'] as ActorKind,
      ...(sessionId !== undefined ? { session_id: sessionId as string } : {}),
    },
    type: type as EventType,
    payload: payload as EventPayload,
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface ReadEventLogOptions {
  readonly file: string;
  /** Return only events with `seq > fromSeq`. */
  readonly fromSeq?: number | undefined;
  /**
   * When true (default) a missing file is treated as an empty log; when false it throws
   * `BricksError('EVENT_LOG_CORRUPT')`.
   */
  readonly allowMissing?: boolean | undefined;
}

/**
 * Read and validate the event log in `seq` order.
 * Throws `EVENT_LOG_CORRUPT` on non-monotonic sequence, duplicate seq, or malformed lines.
 */
export function readEvents(options: ReadEventLogOptions): BricksEvent[] {
  const { file } = options;
  const allowMissing = options.allowMissing ?? true;

  if (!existsSync(file)) {
    if (allowMissing) return [];
    throw new BricksError('EVENT_LOG_CORRUPT', `Event log "${file}" does not exist.`, { file });
  }

  const text = readFileSync(file, 'utf8');
  const events: BricksEvent[] = [];
  let expectedSeq = 1;

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0) continue;

    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      throw new BricksError('EVENT_LOG_CORRUPT', `Invalid JSON in event log at line ${i + 1}.`, {
        file,
        line: i + 1,
      });
    }

    const event = validateEvent(decoded, { line: i + 1, file });
    if (event.seq < expectedSeq) {
      throw new BricksError(
        'EVENT_LOG_CORRUPT',
        `Event log is not monotonic at line ${i + 1}: seq ${event.seq} < expected ${expectedSeq}.`,
        { file, line: i + 1, seq: event.seq, expectedSeq },
      );
    }
    expectedSeq = event.seq + 1;
    events.push(event);
  }

  return events;
}

/** Highest `seq` present in the log (0 when empty). */
export function lastEventSeq(events: readonly BricksEvent[]): number {
  let max = 0;
  for (const e of events) if (e.seq > max) max = e.seq;
  return max;
}

/**
 * The blueprint revision `eventsFile` currently sits at, for stamping **side events**
 * (guard denials, overrides, mock verifications ...) with `payload.revision`.
 *
 * Side events must repeat the *current* revision: `eventRevision()` falls back to `seq` when the
 * field is missing, which would attribute a side event to a revision that does not exist and
 * let it leak into the `REVISION_CONFLICT` digest. Reads `blueprint.yaml` directly (the YAML
 * module has no dependency on events, so this cannot cycle); a missing blueprint means revision 1.
 */
export function currentRevisionForSideEvent(eventsFile: string): number {
  // Resolve first: a relative `eventsFile` (e.g. ".dsh-bricks/.dsh-brick/events.jsonl") would otherwise have
  // its two path segments stripped lexically and read a blueprint from the wrong directory.
  const absoluteEvents = resolve(eventsFile);
  const blueprintFile = join(dirname(dirname(absoluteEvents)), 'blueprint.yaml');
  if (!existsSync(blueprintFile)) return 1;
  const match = /^revision:\s*(\d+)\s*$/m.exec(readFileSync(blueprintFile, 'utf8'));
  const parsed = match?.[1] === undefined ? NaN : Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

// ---------------------------------------------------------------------------
// Appending
// ---------------------------------------------------------------------------

export interface AppendEventOptions {
  readonly file: string;
  readonly event: BricksEvent;
}

/** Serialize an event to its canonical single-line JSONL form (no trailing newline). */
export function serializeEvent(event: BricksEvent): string {
  return JSON.stringify({
    seq: event.seq,
    ts: event.ts,
    actor: { kind: event.actor.kind, ...(event.actor.session_id !== undefined ? { session_id: event.actor.session_id } : {}) },
    type: event.type,
    payload: event.payload,
  });
}

// ---------------------------------------------------------------------------
// Sequence allocation (cross-process)
// ---------------------------------------------------------------------------

/** Lock directory guarding `events.jsonl` next to `<root>/.dsh-bricks/.dsh-brick/`. */
export function eventLogLockDir(eventsFile: string): string {
  return join(dirname(eventsFile), '.events.lock');
}

/**
 * Options for {@link appendNextEvent}.
 */
export interface AppendNextEventOptions {
  /** Path of `events.jsonl`. */
  readonly file: string;
  /** Event fields, *without* `seq` — the allocator assigns it under the lock. */
  readonly actor: Actor;
  readonly type: EventType;
  readonly payload?: EventPayload;
  readonly now?: Date | undefined;
  /** Lock acquisition budget; defaults to {@link DEFAULT_LOCK_TIMEOUT_MS}. */
  readonly lockTimeoutMs?: number | undefined;
}

/**
 * Append a batch of events with the next contiguous `seq` values, allocated atomically.
 *
 * **This is the only safe way to append.** Reading `lastSeq` and then appending in two steps is
 * exactly the concurrency defect this function exists to remove: with several writers, every one
 * of them can observe the same `lastSeq`, append duplicate `seq`, and permanently corrupt the log
 * (`EVENT_LOG_CORRUPT` on the next read). Here the read, the allocation and the append all happen
 * while holding `<root>/.dsh-bricks/.dsh-brick/.events.lock`, so `seq` is dense and strictly increasing across
 * processes. The lock is released in a `finally`, so a throwing caller never leaks it.
 *
 * `payload.revision` is **required**: every event records the blueprint revision it was written
 * at (see {@link eventRevision}); a side event repeats the *current* revision so the conflict
 * digest never attributes it to a bogus revision.
 *
 * Prepends nothing and does not touch `blueprint.yaml` — callers keep ownership of event-first
 * ordering (append here first, then swap the file).
 */
export function appendNextEvents(
  file: string,
  specs: readonly { readonly actor: Actor; readonly type: EventType; readonly payload: EventPayload; readonly now?: Date | undefined }[],
  lockTimeoutMs?: number | undefined,
): BricksEvent[] {
  if (specs.length === 0) return [];
  for (const spec of specs) {
    const revision = spec.payload['revision'];
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new BricksError(
        'INVALID_INPUT',
        `Event "${spec.type}" must carry an integer payload.revision (the current blueprint revision).`,
        { type: spec.type, revision },
      );
    }
  }

  const release = acquireLock({ dir: eventLogLockDir(file), ...(lockTimeoutMs !== undefined ? { timeoutMs: lockTimeoutMs } : {}) });
  try {
    // Read *inside* the lock: any competing writer is either done (its seq is visible) or waiting.
    const existing = readEvents({ file });
    const firstSeq = lastEventSeq(existing) + 1;
    const events = specs.map((spec, i) =>
      createEvent({
        seq: firstSeq + i,
        actor: spec.actor,
        type: spec.type,
        payload: spec.payload,
        ...(spec.now !== undefined ? { now: spec.now } : {}),
      }),
    );
    for (const event of events) appendEvent({ file, event });
    return events;
  } finally {
    release();
  }
}

/** Single-event convenience wrapper around {@link appendNextEvents}. */
export function appendNextEvent(options: AppendNextEventOptions): BricksEvent {
  const events = appendNextEvents(
    options.file,
    [
      {
        actor: options.actor,
        type: options.type,
        payload: options.payload ?? {},
        ...(options.now !== undefined ? { now: options.now } : {}),
      },
    ],
    options.lockTimeoutMs,
  );
  return events[0]!;
}

/**
 * Atomically append one event line to the log (single `write` + `fsync`).
 * Callers are responsible for having validated the event and for `seq` continuity.
 *
 * This low-level primitive does **not** allocate `seq`; use {@link appendNextEvent} (or the
 * producers built on it) for anything that must be safe under concurrency.
 */
export function appendEvent(options: AppendEventOptions): void {
  validateEvent(options.event, { file: options.file });
  const line = `${serializeEvent(options.event)}\n`;
  // 'a' keeps existing bytes; a missing file is created. Single write + fsync => no torn record.
  // The parent directory is created first: `openSync('a')` fails with ENOENT otherwise, which
  // used to make the very first guard denial in a fresh repo throw instead of being recorded.
  mkdirSync(dirname(options.file), { recursive: true });
  const fd = openSync(options.file, 'a');
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Monotonic clock that never regresses within a process (keeps `ts` non-decreasing). */
let lastTsMs = 0;

/** Build an event record; `seq` must be the log's next sequence number. */
export function createEvent(input: {
  readonly seq: number;
  readonly actor: Actor;
  readonly type: EventType;
  readonly payload?: EventPayload;
  readonly now?: Date;
}): BricksEvent {
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) {
    throw new BricksError('INVALID_INPUT', `Event seq must be a positive integer, got ${String(input.seq)}.`, {
      seq: input.seq,
    });
  }
  if (!EVENT_TYPE_SET.has(input.type)) {
    throw new BricksError('INVALID_INPUT', `Unknown event type "${String(input.type)}".`, {
      type: input.type,
      allowed: EVENT_TYPES,
    });
  }
  if (!ACTOR_KIND_SET.has(input.actor.kind)) {
    throw new BricksError('INVALID_INPUT', `Unknown actor kind "${String(input.actor.kind)}".`, {
      kind: input.actor.kind,
      allowed: ACTOR_KINDS,
    });
  }
  const nowMs = (input.now ?? new Date()).getTime();
  const tsMs = Math.max(nowMs, lastTsMs);
  lastTsMs = tsMs;
  return {
    seq: input.seq,
    ts: new Date(tsMs).toISOString(),
    actor: {
      kind: input.actor.kind,
      ...(input.actor.session_id !== undefined ? { session_id: input.actor.session_id } : {}),
    },
    type: input.type,
    payload: input.payload ?? {},
  };
}

/** Test/seed helper: reset the in-process monotonic clock. */
export function resetEventClock(): void {
  lastTsMs = 0;
}

// ---------------------------------------------------------------------------
// Revision-range summary (for REVISION_CONFLICT)
// ---------------------------------------------------------------------------

function firstString(payload: EventPayload, keys: readonly string[]): string | null {
  for (const key of keys) {
    const v = payload[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}

function describeEvent(event: BricksEvent): string {
  const p = event.payload;
  switch (event.type) {
    case 'structure.init':
      return `structure "${firstString(p, ['structure_id', 'id']) ?? '?'}" initialized`;
    case 'blueprint.layers_set':
      return `layers set (${Array.isArray(p['layers']) ? p['layers'].length : '?'} layers)`;
    case 'blueprint.brick_upserted':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" upserted`;
    case 'blueprint.brick_removed':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" removed`;
    case 'blueprint.sibling_upserted':
      return `sibling "${firstString(p, ['sibling_id', 'id']) ?? '?'}" upserted`;
    case 'blueprint.sibling_removed':
      return `sibling "${firstString(p, ['sibling_id', 'id']) ?? '?'}" removed`;
    case 'blueprint.edge_set':
      return p['removed'] === true
        ? `edge "${firstString(p, ['edge_id', 'id']) ?? '?'}" removed`
        : `edge "${firstString(p, ['edge_id', 'id']) ?? '?'}" set`;
    case 'blueprint.external_sync': {
      const drifted = Array.isArray(p['drifted_bricks']) ? p['drifted_bricks'].length : 0;
      return `external sync (${drifted} drifted brick(s))`;
    }
    case 'contract.defined':
      return `contract "${firstString(p, ['contract_id', 'id']) ?? '?'}" defined`;
    case 'contract.frozen':
      return `contract "${firstString(p, ['contract_id', 'id']) ?? '?'}" frozen`;
    case 'contract.breaking_bumped':
      return `contract "${firstString(p, ['contract_id', 'id']) ?? '?'}" breaking-bumped`;
    case 'contract.verified':
      return `contract "${firstString(p, ['contract_id', 'id']) ?? '?'}" verified`;
    case 'sibling.mock_verified':
      return `sibling "${firstString(p, ['sibling_id', 'id']) ?? '?'}" mock verified`;
    case 'proposal.created':
      return `proposal "${firstString(p, ['proposal_id', 'id']) ?? '?'}" created`;
    case 'proposal.edited':
      return `proposal "${firstString(p, ['proposal_id', 'id']) ?? '?'}" edited`;
    case 'proposal.approved':
      return `proposal "${firstString(p, ['proposal_id', 'id']) ?? '?'}" approved`;
    case 'proposal.rejected':
      return `proposal "${firstString(p, ['proposal_id', 'id']) ?? '?'}" rejected`;
    case 'brick.transition':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" ${String(p['from'] ?? '?')} -> ${String(p['to'] ?? '?')}`;
    case 'brick.drifted':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" drifted`;
    case 'brick.blocked':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" blocked`;
    case 'brick.unblocked':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" unblocked`;
    case 'brick.relocated':
      return `brick "${firstString(p, ['brick_id', 'id']) ?? '?'}" moved ${String(p['from'] ?? '?')} -> ${String(p['to'] ?? '?')}`;
    case 'layout.migrated': {
      const moved = Array.isArray(p['moved']) ? p['moved'].length : 0;
      return `layout migrated ${String(p['from'] ?? '?')} -> ${String(p['to'] ?? '?')} (${moved} brick directory move(s))`;
    }
    case 'guard.write_denied':
      return `write denied: ${firstString(p, ['path']) ?? '?'}`;
    case 'guard.override_toggled':
      return `guard override ${p['enabled'] === false ? 'disabled' : 'enabled'} for brick "${firstString(p, ['brick_id', 'id']) ?? '?'}"`;
    default:
      return `${event.type} #${event.seq}`;
  }
}

export interface RevisionSummary {
  readonly baseRevision: number;
  readonly currentRevision: number;
  /** Events strictly after `baseRevision` and up to `currentRevision`. */
  readonly events: readonly EventSummaryEntry[];
  readonly totalChanges: number;
  readonly truncated: boolean;
  readonly byType: Readonly<Record<string, number>>;
}

/**
 * The blueprint revision an event belongs to.
 *
 * `revision` and `seq` are **decoupled** counters: `seq` counts every appended event (proposals,
 * guard denials, mock verifications ...), while `revision` only counts blueprint mutations. Every
 * event carries the revision it was written at in `payload.revision`; side events therefore repeat
 * the *current* revision and must never be attributed to a new one. Only for a record that omits
 * the field do we fall back to `seq` (the legacy 1:1 convention for primary events).
 */
export function eventRevision(event: BricksEvent): number {
  const declared = event.payload['revision'];
  return typeof declared === 'number' && Number.isSafeInteger(declared) ? declared : event.seq;
}

/**
 * Build the `base_revision -> current_revision` change digest attached to `REVISION_CONFLICT`.
 *
 * Selects the events whose *revision* falls in `(baseRevision, currentRevision]`. Filtering on
 * `seq` instead would (a) silently drop real revision bumps once side events push `seq` ahead of
 * `revision`, and (b) mix stale side events of an older revision into the digest — both make the
 * conflict report lie about what actually changed.
 */
export function summarizeRevisionRange(
  events: readonly BricksEvent[],
  baseRevision: number,
  currentRevision: number,
): RevisionSummary {
  const relevant = events.filter((e) => {
    const revision = eventRevision(e);
    return revision > baseRevision && revision <= currentRevision;
  });
  const byType: Record<string, number> = {};
  for (const e of relevant) byType[e.type] = (byType[e.type] ?? 0) + 1;

  const capped = relevant.slice(0, SUMMARY_LIMIT);
  return {
    baseRevision,
    currentRevision,
    events: capped.map((e) => ({ seq: e.seq, type: e.type, summary: describeEvent(e) })),
    totalChanges: relevant.length,
    truncated: relevant.length > capped.length,
    byType,
  };
}

// ---------------------------------------------------------------------------
// Deterministic projection rebuild
// ---------------------------------------------------------------------------

export type ProposalStatus = 'pending' | 'approved' | 'rejected';

export interface ProposalState {
  readonly proposalId: string;
  readonly editModeAtCreation: string | null;
  readonly baseRevision: number | null;
  readonly status: ProposalStatus;
  readonly createdSeq: number;
  readonly lastEditedSeq: number | null;
  readonly decidedSeq: number | null;
  readonly decidedBy: ActorKind | null;
}

export interface MockVerificationState {
  readonly siblingId: string;
  /** `true` once `sibling.mock_verified` succeeded, `false` once the sibling's contract went breaking. */
  readonly valid: boolean;
  readonly lastSeq: number;
  readonly contractIds: readonly string[];
}

export interface BrickProjection {
  readonly status: BrickStatus | null;
  readonly blockedFrom: BrickStatus | null;
  readonly lastSeq: number;
}

export interface ContractProjection {
  readonly status: ContractStatus | null;
  readonly specHash: string | null;
  readonly lastSeq: number;
}

export interface ProjectionState {
  readonly lastSeq: number;
  readonly lastRevision: number;
  readonly structureId: string | null;
  readonly bricks: Readonly<Record<string, BrickProjection>>;
  readonly contracts: Readonly<Record<string, ContractProjection>>;
  readonly proposals: Readonly<Record<string, ProposalState>>;
  readonly mockVerification: Readonly<Record<string, MockVerificationState>>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asBrickStatus(value: unknown): BrickStatus | null {
  return typeof value === 'string' ? (value as BrickStatus) : null;
}

function asContractStatus(value: unknown): ContractStatus | null {
  return typeof value === 'string' ? (value as ContractStatus) : null;
}

/**
 * Pure, deterministic fold of the event stream into the control-plane projection.
 *
 * Rebuilding twice from the same events yields deep-equal results, and replaying a prefix then
 * the suffix yields the same state as replaying the whole stream in one pass (that is the
 * property tests assert).
 */
export function projectEvents(events: readonly BricksEvent[]): ProjectionState {
  const bricks = new Map<string, { status: BrickStatus | null; blockedFrom: BrickStatus | null; lastSeq: number }>();
  const contracts = new Map<string, { status: ContractStatus | null; specHash: string | null; lastSeq: number }>();
  const proposals = new Map<string, ProposalState>();
  const mockVerification = new Map<string, MockVerificationState>();
  let structureId: string | null = null;
  let lastSeq = 0;
  let lastRevision = 0;

  /**
   * Invalidate the recorded verification of the given sibling mocks.
   *
   * Driven by an explicit `invalidated_sibling_mocks` list when present (that is what
   * `proposal.approved` / `contract.breaking_bumped` / `blueprint.external_sync` carry), plus the
   * contract `provider` as a fallback for `contract.breaking_bumped` records written by older
   * callers. A sibling that never reported a mock has no state here — nothing to invalidate, and
   * certainly no error (mock is optional by design).
   */
  const invalidateMocks = (siblingIds: readonly string[], seq: number): void => {
    for (const siblingId of siblingIds) {
      const mock = mockVerification.get(siblingId);
      if (!mock) continue;
      mockVerification.set(siblingId, {
        siblingId,
        valid: false,
        lastSeq: seq,
        contractIds: mock.contractIds,
      });
    }
  };

  const asStringArray = (value: unknown): string[] =>
    Array.isArray(value) ? (value as unknown[]).filter((v): v is string => typeof v === 'string') : [];

  const brickEntry = (id: string) => {
    const existing = bricks.get(id);
    if (existing) return existing;
    const created = { status: null as BrickStatus | null, blockedFrom: null as BrickStatus | null, lastSeq: 0 };
    bricks.set(id, created);
    return created;
  };

  const contractEntry = (id: string) => {
    const existing = contracts.get(id);
    if (existing) return existing;
    const created = { status: null as ContractStatus | null, specHash: null as string | null, lastSeq: 0 };
    contracts.set(id, created);
    return created;
  };

  for (const event of events) {
    const p = event.payload;
    if (event.seq > lastSeq) lastSeq = event.seq;
    // Blueprint-mutating events carry the revision they committed; side events carry the
    // unchanged current revision. Either way the max is the live blueprint revision.
    const declaredRevision = p['revision'];
    if (typeof declaredRevision === 'number' && Number.isSafeInteger(declaredRevision) && declaredRevision > lastRevision) {
      lastRevision = declaredRevision;
    }

    switch (event.type) {
      case 'structure.init': {
        structureId = asString(p['structure_id']) ?? asString(p['id']) ?? structureId;
        break;
      }
      case 'blueprint.layers_set': {
        // Layers carry no independent projection state; listed for exhaustiveness.
        break;
      }
      case 'blueprint.brick_upserted': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        if (id) {
          const entry = brickEntry(id);
          entry.lastSeq = event.seq;
          const explicit = asBrickStatus(p['status']);
          entry.status = explicit ?? entry.status ?? 'proposed';
          if (entry.status !== 'blocked') entry.blockedFrom = null;
        }
        break;
      }
      case 'blueprint.brick_removed': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        if (id) bricks.delete(id);
        break;
      }
      case 'brick.transition': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        const to = asBrickStatus(p['to']);
        const from = asBrickStatus(p['from']);
        if (id && to) {
          const entry = brickEntry(id);
          entry.lastSeq = event.seq;
          entry.status = to;
          entry.blockedFrom = to === 'blocked' ? (from ?? asBrickStatus(p['blocked_from'])) : null;
        }
        break;
      }
      case 'brick.blocked': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        const from = asBrickStatus(p['blocked_from']) ?? asBrickStatus(p['from']);
        if (id) {
          const entry = brickEntry(id);
          entry.lastSeq = event.seq;
          entry.status = 'blocked';
          entry.blockedFrom = from;
        }
        break;
      }
      case 'brick.unblocked': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        const to = asBrickStatus(p['resumed_to']) ?? asBrickStatus(p['to']) ?? asBrickStatus(p['blocked_from']);
        if (id) {
          const entry = brickEntry(id);
          entry.lastSeq = event.seq;
          if (to) entry.status = to;
          entry.blockedFrom = null;
        }
        break;
      }
      case 'brick.drifted': {
        const id = asString(p['brick_id']) ?? asString(p['id']);
        if (id) {
          const entry = brickEntry(id);
          entry.lastSeq = event.seq;
          entry.status = 'drifted';
          entry.blockedFrom = null;
        }
        break;
      }
      case 'contract.defined':
      case 'contract.frozen':
      case 'contract.breaking_bumped': {
        const id = asString(p['contract_id']) ?? asString(p['id']);
        if (id) {
          const entry = contractEntry(id);
          entry.lastSeq = event.seq;
          if (event.type === 'contract.frozen') {
            entry.status = 'frozen';
            const hash = asString(p['spec_hash']);
            if (hash) entry.specHash = hash;
          } else if (event.type === 'contract.breaking_bumped') {
            entry.status = 'breaking';
            entry.specHash = null;
            // Breaking an upstream contract invalidates any already-verified sibling mock.
            const explicit = asStringArray(p['invalidated_sibling_mocks']);
            const provider = asString(p['provider']);
            invalidateMocks(explicit.length > 0 ? explicit : provider ? [provider] : [], event.seq);
          } else {
            const status = asContractStatus(p['status']);
            if (status) entry.status = status;
            else entry.status = entry.status ?? 'draft';
            const hash = asString(p['spec_hash']);
            if (hash) entry.specHash = hash;
          }
        }
        break;
      }
      case 'contract.verified': {
        const id = asString(p['contract_id']) ?? asString(p['id']);
        if (id) {
          const entry = contractEntry(id);
          entry.lastSeq = event.seq;
        }
        break;
      }
      case 'sibling.mock_verified': {
        const id = asString(p['sibling_id']) ?? asString(p['id']);
        if (id) {
          const contractIds = Array.isArray(p['contract_ids'])
            ? (p['contract_ids'] as unknown[]).filter((v): v is string => typeof v === 'string')
            : [];
          mockVerification.set(id, {
            siblingId: id,
            valid: p['valid'] !== false,
            lastSeq: event.seq,
            contractIds,
          });
        }
        break;
      }
      case 'proposal.created': {
        const id = asString(p['proposal_id']) ?? asString(p['id']);
        if (id) {
          proposals.set(id, {
            proposalId: id,
            editModeAtCreation: asString(p['edit_mode']),
            baseRevision: typeof p['base_revision'] === 'number' ? (p['base_revision'] as number) : null,
            status: 'pending',
            createdSeq: event.seq,
            lastEditedSeq: null,
            decidedSeq: null,
            decidedBy: null,
          });
        }
        break;
      }
      case 'proposal.edited': {
        const id = asString(p['proposal_id']) ?? asString(p['id']);
        const existing = id ? proposals.get(id) : undefined;
        if (id && existing) {
          proposals.set(id, { ...existing, lastEditedSeq: event.seq, status: 'pending' });
        }
        break;
      }
      case 'proposal.approved':
      case 'proposal.rejected': {
        const id = asString(p['proposal_id']) ?? asString(p['id']);
        const existing = id ? proposals.get(id) : undefined;
        if (id && existing) {
          proposals.set(id, {
            ...existing,
            status: event.type === 'proposal.approved' ? 'approved' : 'rejected',
            decidedSeq: event.seq,
            decidedBy: event.actor.kind,
          });
        }
        // An approved proposal that carried breaking contract changes records the sibling mocks
        // it invalidated; fold that in so the projection agrees with the applied blueprint.
        if (event.type === 'proposal.approved') {
          invalidateMocks(asStringArray(p['invalidated_sibling_mocks']), event.seq);
        }
        break;
      }
      case 'blueprint.external_sync': {
        // External spec drift breaks frozen contracts too: their sibling mocks go stale.
        invalidateMocks(asStringArray(p['invalidated_sibling_mocks']), event.seq);
        break;
      }
      default:
        break;
    }
  }

  return {
    lastSeq,
    lastRevision,
    structureId,
    bricks: Object.fromEntries(bricks),
    contracts: Object.fromEntries(contracts),
    proposals: Object.fromEntries(proposals),
    mockVerification: Object.fromEntries(mockVerification),
  };
}

/** Convenience: status of a brick in the projection, falling back to `null`. */
export function projectedBrickStatus(state: ProjectionState, brickId: string): BrickStatus | null {
  return state.bricks[brickId]?.status ?? null;
}

/** Convenience: origin recorded for a currently-blocked brick, or `null`. */
export function projectedBlockedFrom(state: ProjectionState, brickId: string): BrickStatus | null {
  const entry = state.bricks[brickId];
  return entry && entry.status === 'blocked' ? entry.blockedFrom : null;
}

// ---------------------------------------------------------------------------
// Supervisor reports (g-029): which `directive.reported` events the Master has consumed
// ---------------------------------------------------------------------------

/** The kinds `brick_report_brick` accepts (host/tools.ts). Kept as plain strings: the log is JSON. */
export type ReportedKind = 'progress' | 'contract-question' | 'blocked' | 'ready';

/** One supervisor report decoded from a `directive.reported` event. */
export interface ReportedReceipt {
  /** The event's `seq`: the stable identity of this report in the log. */
  readonly seq: number;
  readonly ts: string;
  readonly brickId: string;
  readonly kind: string;
  readonly message: string;
  readonly commit: string | null;
  readonly selfCheck: string | null;
  readonly sessionId: string | null;
  readonly directiveId: string | null;
  /** True when a `directive.report_consumed` record names this seq (directly, a range or a watermark). */
  readonly consumed: boolean;
  /** The seq of the consuming record, or `null` while unconsumed. */
  readonly consumedBySeq: number | null;
}

export interface ConsumedReceiptMark {
  readonly seq: number;
  readonly consumedAt: string;
  readonly consumedBy: string | null;
  readonly via: string | null;
  readonly consumedBySeq: number;
}

export interface ReportConsumptionState {
  readonly reports: readonly ReportedReceipt[];
  readonly consumedMarks: readonly ConsumedReceiptMark[];
  /** Highest per-brick watermark across all consuming records (`0` when none). */
  readonly watermark: number;
  readonly unconsumed: readonly ReportedReceipt[];
}

/**
 * Fold the report conversation of the log: every `directive.reported` event, and which of them a
 * `directive.report_consumed` record has marked as consumed.
 *
 * The report is identified by its **event seq** — never by content or position in a separate file —
 * so the audit trail (the original `directive.reported` line) is never rewritten and a consumer can
 * always be traced back to the exact reports it covered. A consuming record marks reports either by
 * explicit seq list (`report_seqs`), by a seq range (`from_seq` / `through_seq`) or by a watermark
 * (`last_seq`: everything at or below it). Unknown event types, a record without a brick id or a
 * consuming record naming no report are skipped without throwing: older logs (written before
 * g-029) simply yield nothing.
 */
export function projectReports(events: readonly BricksEvent[], brickId?: string): ReportConsumptionState {
  const reports: ReportedReceipt[] = [];
  type Consumer = {
    readonly seq: number;
    readonly ts: string;
    readonly brickId: string | null;
    readonly consumedBy: string | null;
    readonly via: string | null;
    readonly seqs: ReadonlySet<number> | null;
    readonly fromSeq: number | null;
    readonly throughSeq: number | null;
    readonly watermark: number | null;
  };
  const consumers: Consumer[] = [];

  const seqNumber = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
  const seqList = (value: unknown): ReadonlySet<number> | null => {
    if (!Array.isArray(value)) return null;
    const out = new Set<number>();
    for (const entry of value) {
      const n = seqNumber(entry);
      if (n !== null) out.add(n);
    }
    return out;
  };
  const optionalText = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 ? value : null;

  for (const event of events) {
    const p = event.payload;
    if (event.type === 'directive.reported') {
      const id = optionalText(p['brick_id']);
      if (id === null) continue;
      const commit = optionalText(p['commit']);
      reports.push({
        seq: event.seq,
        ts: event.ts,
        brickId: id,
        kind: optionalText(p['kind']) ?? 'progress',
        message: typeof p['message'] === 'string' ? p['message'] : '',
        commit,
        selfCheck: typeof p['self_check'] === 'string' ? p['self_check'] : null,
        sessionId: optionalText(p['session_id']) ?? optionalText(event.actor.session_id),
        directiveId: optionalText(p['directive_id']),
        consumed: false,
        consumedBySeq: null,
      });
      continue;
    }
    if (event.type === 'directive.report_consumed') {
      const seqs = seqList(p['report_seqs']);
      const fromSeq = seqNumber(p['from_seq']);
      const throughSeq = seqNumber(p['through_seq']);
      const explicitWatermark = seqNumber(p['last_seq']);
      const derivedWatermark =
        fromSeq !== null && throughSeq !== null && throughSeq >= fromSeq ? throughSeq : null;
      const watermark = explicitWatermark ?? derivedWatermark;
      if ((seqs === null || seqs.size === 0) && fromSeq === null && watermark === null) continue;
      consumers.push({
        seq: event.seq,
        ts: event.ts,
        brickId: optionalText(p['brick_id']),
        consumedBy: optionalText(p['consumed_by']),
        via: optionalText(p['via']),
        seqs,
        fromSeq,
        throughSeq,
        watermark,
      });
    }
  }

  const marks: ConsumedReceiptMark[] = [];
  const consumed = reports.map((report) => {
    let by: Consumer | null = null;
    for (const consumer of consumers) {
      if (consumer.brickId !== null && consumer.brickId !== report.brickId) continue;
      const named =
        consumer.seqs?.has(report.seq) === true ||
        (consumer.fromSeq !== null &&
          report.seq >= consumer.fromSeq &&
          (consumer.throughSeq === null || report.seq <= consumer.throughSeq)) ||
        (consumer.watermark !== null && report.seq <= consumer.watermark);
      if (!named) continue;
      // The first record that named the report is the one that consumed it.
      if (by === null) by = consumer;
      marks.push({
        seq: report.seq,
        consumedAt: consumer.ts,
        consumedBy: consumer.consumedBy,
        via: consumer.via,
        consumedBySeq: consumer.seq,
      });
    }
    return by === null ? report : { ...report, consumed: true, consumedBySeq: by.seq };
  });

  const filtered = brickId === undefined ? consumed : consumed.filter((report) => report.brickId === brickId);
  let watermark = 0;
  for (const consumer of consumers) {
    if (brickId !== undefined && consumer.brickId !== null && consumer.brickId !== brickId) continue;
    if (consumer.watermark !== null && consumer.watermark > watermark) watermark = consumer.watermark;
  }
  return {
    reports: filtered,
    consumedMarks: marks,
    watermark,
    unconsumed: filtered.filter((report) => !report.consumed),
  };
}
