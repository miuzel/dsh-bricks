/**
 * `BricksService` — the **only** business orchestration layer of the dsh-bricks host half.
 *
 * DESIGN.md §5 calls this the *One Operation, Two Callers* split: every operation is implemented
 * **once**, here, over the pure `core/` engine; the Agent tool surface (`host/tools.ts`) and the
 * HTTP surface (`host/http.ts`) are thin adapters that both call the same method. Nothing in this
 * file knows about cordis, tools, or HTTP — it is testable with plain objects, and the Mock Host
 * suite exercises both callers against one implementation.
 *
 * Responsibilities kept here (and nowhere else), so the two surfaces cannot drift apart:
 *
 * 1. **Workspace resolution** — which `brick master repo root` an operation applies to.
 * 2. **Actor attribution** — agent calls are `master`/`supervisor`, HTTP calls carry the user actor;
 *    the engine's User-Only gates (`assertUserActor`) then work uniformly for both.
 * 3. **CAS (hard constraint #4)** — every blueprint write carries `base_revision`; the engine
 *    rejects with `REVISION_CONFLICT` and this layer never retries silently on the caller's behalf.
 * 4. **Event broadcast** — after a mutation the service publishes a domain event to subscribers
 *    (the SSE stream and the prompt layer subscribe); the event log itself stays the engine's.
 * 5. **Runtime aggregation** — pending approvals/questions observed from session events, live
 *    supervisor activity, and the pending-proposal list surfaced in the Master's situational prompt.
 *
 * Honest boundary: the engine owns *durability and invariants*; this service owns *orchestration
 * and observation*. It never writes `blueprint.yaml` directly.
 *
 * @module host/service
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  Blueprint,
  Brick,
  BrickDelivery,
  Contract,
  Edge,
  Layer,
  Sibling,
} from '../core/model.ts';
import type { Actor, BricksEvent } from '../core/events.ts';
import {
  BRICKS_PATHS,
  approveProposal,
  editProposal,
  getProposal,
  initStructure,
  listProposals,
  pathIn,
  parseConfig,
  readBindings,
  readBlueprintYaml,
  readConfig,
  rejectProposal,
  serializeConfig,
  submitBlueprintChange,
  writeBindings,
  type BindingRecord,
  type BindingsFile,
  type BricksConfig,
  type BlueprintChangeOutcome,
  type Proposal,
  type ProposalDrift,
  type ReportConsumptionState,
  type ReportedReceipt,
} from '../core/index.ts';
import { evaluateContractDispatch, type ContractDispatchReport } from '../core/machine.ts';
import { isLegacyBrickPath } from '../core/layout.ts';
import { diffBlueprints, type BlueprintDiff } from '../core/diff.ts';
import {
  assertImportReadOnly,
  assertUserActor,
  approvePublish,
  BricksError,
  appendNextEvent,
  computeSpecHash,
  diagnoseBrickRepo,
  ensureSiblingMockDirs,
  freezeContract,
  resolveSpecPath,
  syncExternalChanges,
  toggleBrickWriteGuard,
  verifyContracts,
  integrate,
  importBrick,
  listRegistry,
  packBrick,
  resolveRegistryRoot,
  type ExternalSyncReport,
  type ImportResult,
  type IntegrateResult,
  type PackResult,
  type PublishResult,
  type VerifyMode,
  type VerifyReport,
} from '../core/index.ts';
import { readEvents, projectReports } from '../core/events.ts';
import {
  brickDirectoryOf,
  deriveBrickPaths,
  migrateLegacyLayout,
  planLegacyMigration,
  type LegacyMigrationPlan,
  type LegacyMigrationResult,
} from '../core/layout.ts';
import { HostError } from './errors.ts';

// ---------------------------------------------------------------------------
// Public value types
// ---------------------------------------------------------------------------

/** A live-domain event pushed to SSE subscribers and consumed by the prompt layer. */
export interface BricksServiceEvent {
  readonly type:
    | 'state/changed'
    | 'blueprint/changed'
    | 'proposal/changed'
    | 'acceptance/asked'
    | 'acceptance/decided'
    | 'question/asked'
    | 'question/cleared'
    | 'supervisor/activity'
    | 'workspace/provisioned'
    | 'supervisor/bound'
    | 'directive/dispatched'
    | 'report/received';
  readonly at: string;
  readonly revision: number;
  /** Brick scope of the event when it concerns one brick. */
  readonly brickId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type BricksServiceListener = (event: BricksServiceEvent) => void;

/** A pending approval observed on a bound supervisor session (DESIGN.md §6.4). */
export interface PendingApproval {
  readonly id: string;
  readonly brickId: string;
  readonly sessionId: string;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly reason: string | null;
  readonly askedAt: string;
}

/** A pending `user-questions/request` observed on a bound supervisor session. */
export interface PendingQuestion {
  readonly id: string;
  readonly brickId: string;
  readonly sessionId: string;
  readonly prompt: string | null;
  readonly askedAt: string;
}

/** Live activity of a bound supervisor session, derived from durable session events. */
export interface SupervisorActivity {
  readonly sessionId: string;
  readonly brickId: string;
  readonly state: 'idle' | 'working';
  readonly lastEventAt: string;
  readonly lastEventType: string;
  readonly lastSummary: string | null;
}

/**
 * One supervisor report as the inspection surface shows it (g-029): snake_case mirrors the
 * `directive.reported` payload the Master reads in the event log.
 */
export interface InspectedReport {
  readonly seq: number;
  readonly ts: string;
  readonly brick_id: string;
  readonly kind: string;
  readonly message: string;
  readonly commit: string | null;
  readonly self_check: string | null;
  readonly session_id: string | null;
  readonly directive_id: string | null;
  readonly consumed: boolean;
  readonly consumed_by_seq: number | null;
}

/**
 * The explicit, testable signal that this brick project **has dsh-graph enabled and the Brick
 * Master has claimed itself as supervisor** (g-033; 负责人裁决 2026-12-21):
 *
 * > 简单起见，先设计成 brick master 如启用了 dsh-graph 并 claim 成主管，则让子工作区内主管都
 * > claim 主管。
 *
 * So the signal is the **main workspace's** Graph supervision claim, never the
 * `auto_init_dsh_graph` config knob (a stale, unused flag) and never "a `.dsh-graph/` directory
 * exists" (any tool may have created one):
 *
 * - `claimed`: `project.yaml → supervisor.session` equals the repo's bound `master_session_id`
 *   (bindings.json) — the Master claimed Graph supervision;
 * - `unclaimed`: Graph is enabled there (`.dsh-graph/` with `events.jsonl` or `project.yaml`, i.e. an
 *   initialised graph project) but the Master has not claimed it;
 * - `absent`: no graph project at the master repo root (`events.jsonl`/`project.yaml` absent).
 *
 * Children follow the parent: only `claimed` turns the fixed start-up sequence on.
 */
export type MasterGraphSignal = 'claimed' | 'unclaimed' | 'absent';

/** The Master-side (main repo root) dsh-graph state (g-033). */
export interface MasterGraphStatus {
  /** `.dsh-graph/` exists at the brick master repo root. */
  readonly graph_dir_present: boolean;
  /** An initialised graph project is present (`events.jsonl` or `project.yaml` under `.dsh-graph/`). */
  readonly graph_project_present: boolean;
  /** `project.yaml → supervisor.session` in the main workspace's graph, or `null`. */
  readonly supervisor_session: string | null;
  /** The repo's bound Brick Master session (`bindings.json`), or `null`. */
  readonly master_session: string | null;
  /** The signal children follow. */
  readonly signal: MasterGraphSignal;
  /**
   * Has a `supervisor.claimed` event been recorded for the current supervisor session? Informational
   * only (the state file is the truth); dsh-graph emits `{ details: { supervisor_session } }`.
   */
  readonly supervisor_claimed_event: boolean;
  /** A short human-readable reason for the signal (diagnostics / prompts). */
  readonly reason: string;
}

/** One brick's dsh-graph supervision status (g-033). */
export interface GraphSupervisionStatus {
  readonly brickId: string;
  /**
   * Does this brick require dsh-graph supervision? True iff the **Master** has claimed Graph
   * supervision in the main workspace (`MasterGraphStatus.signal === 'claimed'`).
   */
  readonly required: boolean;
  /** The main workspace's graph signal at the moment of reading. */
  readonly master_signal: MasterGraphSignal;
  /** Does the brick workspace carry a `.dsh-graph/` directory? (Informational, never authorising.) */
  readonly graph_dir_present: boolean;
  /** `project.yaml → supervisor.session` in the brick workspace's graph, or `null`. */
  readonly supervisor_session: string | null;
  /** The session dsh-bricks bound to this brick, or `null` before bind. */
  readonly bound_session: string | null;
  /**
   * `not-required` | `claimed` (brick's supervisor.session === bound session) |
   * `binding-inconsistent` (supervisor.session names another session; dsh-bricks never writes
   * project.yaml itself) | `unclaimed` (required by the master signal, but no claim yet).
   */
  readonly state: 'not-required' | 'claimed' | 'unclaimed' | 'binding-inconsistent';
  /**
   * A visible warning when a brick requires Graph but the formal handoff is incomplete: unclaimed,
   * an inconsistent session identity, or a ready report that must not be read as Graph delivery.
   */
  readonly warning: string | null;
  /**
   * True when the brick's blueprint status is `ready` while Graph supervision is required and not
   * (yet) formally claimed — a Brick `ready` receipt is **not** Graph acceptance/delivery.
   */
  readonly ready_without_claim: boolean;
}

/**
 * Fold the dsh-graph handoff facts for one brick into a projection (g-033).
 *
 * Pure on purpose: the same judgement is rendered in the Master's situation prompt, returned by
 * `brick_inspect_brick`, and attached to `brick_report_brick` receipts — one implementation, no
 * second softer opinion.
 *
 * The requirement comes from the **master signal** (`masterSignal === 'claimed'`), confirming the
 * direction: "如启用了 dsh-graph 并 claim 成主管，则让子工作区内主管都 claim 主管". When the master
 * has not claimed, the status is informational (`state: 'not-required'`) and a child
 * `supervisor.session` that names another session is still reported as `binding-inconsistent`:
 * dsh-bricks never writes `project.yaml` itself, and a foreign supervisor is worth seeing.
 */
export function computeGraphSupervisionStatus(input: {
  readonly brickId: string;
  readonly masterSignal: MasterGraphSignal;
  readonly graphDiscovered: boolean;
  readonly graphDirPresent: boolean;
  readonly supervisorSession: string | null;
  readonly boundSession: string | null;
  readonly brickStatus: string;
}): GraphSupervisionStatus {
  const { brickId, masterSignal, graphDiscovered, graphDirPresent, supervisorSession, boundSession, brickStatus } = input;
  const required = masterSignal === 'claimed';
  const ready = brickStatus === 'ready';
  // A Brick `ready` that coincides with Graph supervision required but not claimed **by the bound
  // session**: no supervisor.session at all, or one naming another session (both are "not claimed
  // by the bound supervisor" — the handoff is incomplete either way).
  const ready_without_claim = required && ready && supervisorSession !== boundSession;

  let state: GraphSupervisionStatus['state'];
  let warning: string | null = null;
  if (supervisorSession !== null && supervisorSession === boundSession) {
    state = 'claimed';
  } else if (supervisorSession !== null) {
    state = 'binding-inconsistent';
  } else if (!required) {
    state = 'not-required';
  } else {
    state = 'unclaimed';
  }

  if (state === 'binding-inconsistent') {
    warning =
      `dsh-graph supervisor.session=「${supervisorSession}」与 dsh-bricks 绑定会话「${boundSession ?? '(无)'}」不一致` +
      `：正式 Graph 主管身份未建立（Brick ${ready ? 'ready' : brickStatus} 不代表 Graph 交付/验收完成）。`;
  } else if (state === 'unclaimed') {
    warning =
      '主工作区 Brick Master 已启用 dsh-graph 并 claim 为主管，但本砖块尚未完成正式接管：' +
      `未发现 supervisor.session（绑定会话「${boundSession ?? '(无)'}」）。` +
      '请由该绑定会话加载 dsh-graph-supervisor 技能并调用 graph_claim_supervisor' +
      (graphDiscovered ? '；Brick ready 不代表 Graph 交付/验收完成。' : '（本砖块尚无 .dsh-graph/ 目录，须先在砖块工作区初始化 graph 项目）；Brick ready 不代表 Graph 交付/验收完成。');
  } else if (state === 'claimed' && !graphDiscovered) {
    warning = 'supervisor.session 已指向绑定会话，但未发现 .dsh-graph/ 目录：请确认 Graph 已初始化。';
  }

  return {
    brickId,
    required,
    master_signal: masterSignal,
    graph_dir_present: graphDirPresent,
    supervisor_session: supervisorSession,
    bound_session: boundSession,
    state,
    warning,
    ready_without_claim,
  };
}

/**
 * Compute the **Master-side** dsh-graph state of one brick master repo (g-033).
 *
 * The graph project lives at the repo root's `.dsh-graph/` (dsh-graph's `DEFAULT_GRAPH_DIR_NAME`,
 * `events.jsonl` + `project.yaml`); the Master's own graph root is that directory — the same
 * convention `host/workspaces.ts` already notes ("aligned with `.dsh-graph/`").
 *
 * The claim facts are dsh-graph's own on-disk truth: `supervisor.session` in `project.yaml` is the
 * latest-wins state, and `supervisor.claimed` in `events.jsonl` is the audit record (`claimSupervisor`
 * appends it with `{ details: { supervisor_session } }`). The state file decides; the event is
 * informational.
 */
export function readMasterGraphStatus(input: {
  readonly rootDir: string;
  readonly masterSession: string | null;
  /** Optional override for the graph directory name (dsh-graph allows a per-workspace name). */
  readonly graphDirName?: string | undefined;
}): MasterGraphStatus {
  const graphDir = join(input.rootDir, input.graphDirName ?? '.dsh-graph');
  const graphDirPresent = existsSync(graphDir);
  const projectFile = join(graphDir, 'project.yaml');
  const eventsFile = join(graphDir, 'events.jsonl');
  const graphProjectPresent = graphDirPresent && (existsSync(projectFile) || existsSync(eventsFile));
  const supervisorSession = readGraphSupervisorSession(graphDir);
  const masterSession = input.masterSession;
  const claimedEvent = findSupervisorClaimedEvent(eventsFile, supervisorSession);

  let signal: MasterGraphSignal;
  let reason: string;
  if (supervisorSession !== null && masterSession !== null && supervisorSession === masterSession) {
    signal = 'claimed';
    reason = `master session ${masterSession} is supervisor.session of ${graphDir}/project.yaml`;
  } else if (graphProjectPresent) {
    signal = 'unclaimed';
    reason =
      supervisorSession === null
        ? `${graphDir} is a graph project but no supervisor.session is set`
        : `${graphDir} supervisor.session=${supervisorSession} is not the master session ${masterSession ?? '(none)'}`;
  } else if (supervisorSession !== null) {
    // A project.yaml naming a supervisor but no events.jsonl: still not the master's claim.
    signal = 'unclaimed';
    reason = `${graphDir} supervisor.session=${supervisorSession} is not the master session ${masterSession ?? '(none)'}`;
  } else {
    signal = 'absent';
    reason = `no dsh-graph project at ${graphDir}`;
  }

  return {
    graph_dir_present: graphDirPresent,
    graph_project_present: graphProjectPresent,
    supervisor_session: supervisorSession,
    master_session: masterSession,
    signal,
    supervisor_claimed_event: claimedEvent,
    reason,
  };
}

/**
 * Does `events.jsonl` record a `supervisor.claimed` for the given session (dsh-graph
 * `writeSupervisorSession` → `{ event: "supervisor.claimed", details: { supervisor_session } }`)?
 *
 * Line-wise scan: the event log belongs to dsh-graph, may be large, and one boolean is all that is
 * needed. A malformed line is skipped (never throws); a missing file answers `false`.
 */
export function findSupervisorClaimedEvent(eventsFile: string, sessionId: string | null): boolean {
  if (sessionId === null) return false;
  try {
    if (!existsSync(eventsFile)) return false;
    const lines = readFileSync(eventsFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.includes('supervisor.claimed')) continue;
      try {
        const parsed = JSON.parse(line) as { event?: unknown; details?: { supervisor_session?: unknown } };
        if (parsed.event === 'supervisor.claimed' && parsed.details?.supervisor_session === sessionId) return true;
      } catch {
        // A corrupt line cannot prove a claim.
      }
    }
  } catch {
    // An unreadable event log is "no claim evidence", never a crash.
  }
  return false;
}

/**
 * Read `project.yaml → supervisor.session` the way dsh-graph defines it (`readSupervisorSession`:
 * a top-level `supervisor:` block with an indented `session:` scalar).
 *
 * Deliberately a narrow line-reading parser (not a general YAML parse): the file belongs to
 * dsh-graph and may carry comments and keys this plugin has no business understanding; all that is
 * needed is the one scalar. Returns `null` for missing/unreadable/unconfigured.
 */
export function readGraphSupervisorSession(graphDir: string): string | null {
  try {
    const file = join(graphDir, 'project.yaml');
    if (!existsSync(file)) return null;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const start = lines.findIndex((line) => /^supervisor:\s*(#.*)?$/.test(line));
    if (start < 0) return null;
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!/^[ \t]/.test(line)) break;
      const match = /^[ \t]+session:\s*(.*?)\s*(#.*)?$/.exec(line);
      if (match === null) continue;
      const value = (match[1] ?? '').trim().replace(/^["']|["']$/g, '');
      return value.length > 0 && value !== 'null' && value !== '~' ? value : null;
    }
  } catch {
    // An unreadable graph directory is reported as "no supervisor session", never a crash.
  }
  return null;
}

/** Structural snapshot handed to the Master's dynamic situational prompt (DESIGN.md §4.2.1). */
export interface BlueprintSituation {
  readonly initialized: boolean;
  readonly structureId: string | null;
  readonly revision: number;
  readonly editMode: string;
  readonly writeGuardEnabled: boolean;
  /** g-033: is dsh-graph supervision required for this project (Master claimed Graph)? */
  readonly graphRequired: boolean;
  /** g-033: the main workspace's dsh-graph claim signal (`MasterGraphStatus`). */
  readonly masterGraph: MasterGraphStatus;
  readonly layers: readonly { readonly id: string; readonly level: number; readonly title: string }[];
  readonly bricks: readonly {
    readonly id: string;
    readonly title: string;
    readonly layer: string;
    readonly status: string;
    readonly supervisorSessionId: string | null;
    readonly workspaceId: string | null;
    readonly activity: SupervisorActivity['state'] | null;
    /** g-033: dsh-graph supervision status (per brick). */
    readonly graph: GraphSupervisionStatus;
  }[];
  readonly siblings: readonly { readonly id: string; readonly title: string; readonly mock: string | null }[];
  readonly contracts: readonly {
    readonly id: string;
    readonly status: string;
    readonly provider: string;
    readonly drift: boolean;
  }[];
  readonly pendingProposalIds: readonly string[];
  readonly pendingApprovals: readonly PendingApproval[];
  readonly pendingQuestions: readonly PendingQuestion[];
}

/** Contract context injected into a bound supervisor's session (DESIGN.md §4.2.3). */
export interface SupervisorContractContext {
  readonly brickId: string;
  readonly brickTitle: string;
  readonly structureId: string;
  readonly layer: string;
  readonly workspacePath: string;
  readonly providedContracts: readonly {
    readonly id: string;
    readonly version: string;
    readonly specPath: string;
    readonly absoluteSpecPath: string | null;
    readonly verifyCmd: string | null;
  }[];
  readonly consumedContracts: readonly {
    readonly id: string;
    /**
     * Who **provides** the consumed contract: an upstream brick id or a Sibling id.
     *
     * Named `provider` (it used to be `from`, which read as "the edge's source" — i.e. this very
     * brick, the consumer — and was routinely mistaken for the consumer end). It is the edge's
     * `to`, and now agrees with `contract.provider` / `providedContracts[].provider`.
     */
    readonly provider: string;
    readonly versionRange: string;
    readonly specPath: string;
    readonly absoluteSpecPath: string | null;
    readonly siblingId: string | null;
    readonly mockPath: string | null;
    readonly endpointEnv: string | null;
  }[];
  /** Internal upstream brick ids this brick consumes contracts from (for "who owns the interface"). */
  readonly upstreamBrickIds: readonly string[];
  /**
   * g-033: the main workspace's dsh-graph claim signal. `claimed` (the Brick Master claimed Graph
   * supervision) turns the fixed start-up sequence on in the supervisor prompt and directive; any
   * other value keeps Graph optional.
   */
  readonly masterGraphSignal: MasterGraphSignal;
  /** g-033: does the brick's own workspace carry a `.dsh-graph/` directory? */
  readonly brickGraphDirPresent: boolean;
  /** g-035: the brick's delivery declaration (semantics + build policy), for the prompt template. */
  readonly delivery?: BrickDelivery | undefined;
}

/** Options accepted by the orchestrator-facing mutators (never by the raw engine). */
export interface ChangeOptions {
  readonly baseRevision: number;
  readonly actor: Actor;
  readonly proposalTitle?: string | undefined;
  readonly proposalNote?: string | undefined;
  readonly forceProposal?: boolean | undefined;
}


/**
 * g-026: rewrite every brick still declaring the pre-g-026 flat `bricks/<id>` path to the layered
 * path derived from the blueprint (`L1-base/L1-1-db/database-service`). Used by `brick_init` so a
 * fresh project never starts on the legacy container; explicit non-legacy paths are honoured.
 */
export function migrateFlatPaths(blueprint: Blueprint, actor: Actor): Blueprint {
  const legacy = blueprint.bricks.filter((brick) => isLegacyBrickPath(brick.path));
  if (legacy.length === 0) return blueprint;
  const derived = deriveBrickPaths(blueprint.bricks, blueprint.layers);
  void actor;
  return {
    ...blueprint,
    bricks: blueprint.bricks.map((brick) => {
      if (!isLegacyBrickPath(brick.path)) return brick;
      const target = derived.get(brick.id);
      return target === undefined ? brick : { ...brick, path: target };
    }),
  };
}

// ---------------------------------------------------------------------------
// Actor helpers
// ---------------------------------------------------------------------------

/** Directory (under `.dsh-brick/packages/`) holding artifacts staged for an approval. */
export const PUBLISH_REQUESTS_DIR = 'requests';

/** A request to publish one brick version, awaiting a human decision (User-Only gate). */
export interface PublishRequest {
  readonly id: string;
  readonly brick_id: string;
  readonly version: string;
  readonly registry: 'local-registry';
  /** Digest of the exact artifact the human is approving. */
  readonly artifact_sha256: string;
  readonly size_bytes: number;
  readonly contracts: readonly string[];
  readonly requested_at: string;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly decided_at?: string;
  readonly decided_by?: string;
  readonly decision_note?: string;
}

export interface ImportBrickOptions {
  readonly brickId: string;
  readonly layer: string;
  readonly actor: Actor;
  readonly version?: string | undefined;
  readonly integrity?: string | undefined;
  readonly initialStatus?: 'proposed' | 'active' | 'published' | undefined;
  readonly localDir?: string | undefined;
}

/** What the import picker shows: every `<brick-id>` with its published versions. */
export interface RegistryListing {
  readonly registryRoot: string;
  readonly bricks: readonly { readonly brickId: string; readonly versions: readonly string[] }[];
}

export const MASTER_ACTOR: Actor = { kind: 'master' };
export const USER_ACTOR: Actor = { kind: 'user' };

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Construction options; `now` is injectable so tests control timestamps deterministically. */
export interface BricksServiceOptions {
  readonly rootDir: string;
  readonly now?: (() => Date) | undefined;
}

/**
 * The orchestration service. One instance per brick master repo root.
 *
 * Instances are cheap; they hold **no** durable state (the repo is the state). Only in-memory
 * observation caches (pending approvals / questions / activity) live here, and they are rebuilt
 * from the durable event stream when needed — see {@link BricksService.markApprovalAsked}.
 */
export class BricksService {
  readonly rootDir: string;
  private readonly now: () => Date;
  private readonly listeners = new Set<BricksServiceListener>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly activity = new Map<string, SupervisorActivity>();
  /** Pending/decided publish requests (session-scoped: a restart forgets them, as it should). */
  private readonly publishRequests = new Map<string, PublishRequest>();

  constructor(options: BricksServiceOptions) {
    this.rootDir = options.rootDir;
    this.now = options.now ?? (() => new Date());
  }

  // -- lifecycle ------------------------------------------------------------

  /** Whether `blueprint.yaml` exists (the glue between "repo present" and "structure initialized"). */
  get initialized(): boolean {
    return existsSync(pathIn(this.rootDir, BRICKS_PATHS.blueprint));
  }

  /** The metadata root of this project: `<rootDir>/.dsh-bricks` (g-026). */
  get metadataRootDir(): string {
    return pathIn(this.rootDir, BRICKS_PATHS.metadata);
  }

  /** Fail closed with a precise code instead of a raw ENOENT from a deeper layer. */
  assertInitialized(): void {
    if (!this.initialized) {
      throw new HostError(
        'NOT_INITIALIZED',
        `No "${BRICKS_PATHS.blueprint}" under ${this.rootDir}. Run brick_init first.`,
        { rootDir: this.rootDir },
      );
    }
  }

  // -- broadcast ------------------------------------------------------------

  /** Subscribe to domain events (SSE + prompt layer). Returns an unsubscribe function. */
  subscribe(listener: BricksServiceListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Publish one domain event to every subscriber.
   *
   * A subscriber failure must **never** fail the caller's mutation: the blueprint write already
   * committed, so rethrowing here would report failure for a durable success. Listener errors are
   * therefore contained (the SSE stream re-synchronises from `state` on reconnect).
   */
  emit(
    type: BricksServiceEvent['type'],
    payload: Readonly<Record<string, unknown>> = {},
    brickId: string | null = null,
  ): void {
    const event: BricksServiceEvent = {
      type,
      at: this.now().toISOString(),
      revision: this.safeRevision(),
      brickId,
      payload,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Contained on purpose; see the method contract above.
      }
    }
  }

  private safeRevision(): number {
    try {
      return this.readBlueprint().revision;
    } catch {
      return 0;
    }
  }

  // -- reads ----------------------------------------------------------------

  /**
   * A still-un-migrated pre-g-026 project (g-026): its metadata is in `.dsh-brick-project/` and
   * every write against the new layout is refused. Read-only diagnosis of what a migration would
   * move, or `null` when the project is already in the new layout (or uninitialized).
   */
  legacyLayoutPlan(): LegacyMigrationPlan | null {
    if (this.initialized) return null;
    return planLegacyMigration(this.rootDir); // non-empty only when a legacy root exists
  }

  /**
   * Migrate this project from the pre-g-026 layout (`.dsh-brick-project/`, flat `bricks/<id>`) to
   * the split layout: brick directories at the project root by blueprint layer, metadata in
   * `.dsh-bricks/`, blueprint `brick.path` rewritten. Idempotent; the call is recorded as a
   * `layout.migrated` event; a full backup of the legacy root is kept before any move.
   */
  migrateLegacyLayout(actor: Actor): LegacyMigrationResult {
    const result = migrateLegacyLayout({ rootDir: this.rootDir, actor });
    if (result.migrated) {
      this.emit('state/changed', { op: 'migrate_layout', migrated: true, legacyRemoved: result.legacyRemoved });
    }
    return result;
  }

  readBlueprint(): Blueprint {
    this.assertInitialized();
    return readBlueprintYaml(this.rootDir);
  }

  readConfig(): BricksConfig {
    return readConfig(this.rootDir);
  }

  readBindings(): BindingsFile {
    return readBindings(this.rootDir);
  }

  readBinding(brickId: string): BindingRecord | null {
    return this.readBindings().bricks[brickId] ?? null;
  }

  /** Full `GET /state` projection: everything the UI needs in one round trip. */
  getState(): {
    readonly initialized: boolean;
    readonly rootDir: string;
    readonly blueprint: Blueprint | null;
    readonly config: BricksConfig | null;
    readonly bindings: BindingsFile | null;
    readonly proposals: readonly Proposal[];
    readonly pendingApprovals: readonly PendingApproval[];
    readonly pendingQuestions: readonly PendingQuestion[];
    readonly activity: readonly SupervisorActivity[];
    /**
     * Contract id → has its on-disk spec drifted from the frozen hash? Read-only (`specDrifted`).
     *
     * Additive, never null: the blueprint view needs this to colour a contract light and to tell the
     * user *which* consumers a re-freeze would actually move. It is a pure function of files already on
     * disk, so exposing it here changes no write behaviour and bumps no revision.
     */
    readonly contractDrift: Readonly<Record<string, boolean>>;
    /**
     * g-026: present only for a still-un-migrated pre-g-026 project — what the migration will move.
     * `null` for a project in the new layout (`.dsh-bricks/`), so the UI can prompt the human.
     */
    readonly legacyLayout: LegacyMigrationPlan | null;
    /**
     * g-033: dsh-graph handoff projection for the view — the Master-side signal and each brick's
     * supervision status (with a visible warning when a required handoff is missing). Read-only and
     * additive; the UI shows "not claimed" instead of presenting Brick `ready` as Graph delivery.
     */
    readonly graph: {
      readonly master: MasterGraphStatus;
      readonly bricks: Readonly<Record<string, GraphSupervisionStatus>>;
    };
  } {
    if (!this.initialized) {
      const master = readMasterGraphStatus({ rootDir: this.rootDir, masterSession: null });
      return {
        initialized: false,
        rootDir: this.rootDir,
        blueprint: null,
        config: null,
        bindings: null,
        proposals: [],
        pendingApprovals: [],
        pendingQuestions: [],
        activity: [],
        contractDrift: {},
        legacyLayout: this.legacyLayoutPlan(),
        graph: { master, bricks: {} },
      };
    }
    const blueprint = this.readBlueprint();
    const masterGraph = this.getMasterGraphStatus();
    const bindings = this.readBindings();
    return {
      initialized: true,
      rootDir: this.rootDir,
      blueprint,
      config: this.readConfig(),
      bindings,
      proposals: listProposals(this.rootDir),
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingQuestions: [...this.pendingQuestions.values()],
      activity: [...this.activity.values()],
      contractDrift: Object.fromEntries(
        blueprint.contracts.map((contract) => [contract.id, specDrifted(this.rootDir, contract)]),
      ),
      legacyLayout: null,
      graph: {
        master: masterGraph,
        bricks: Object.fromEntries(
          blueprint.bricks.map((brick) => [brick.id, this.graphStatusFor(brick, masterGraph, bindings)] as const),
        ),
      },
    };
  }

  /** Compact situational summary for the Master's per-step system-prompt injection. */
  getSituation(): BlueprintSituation {
    if (!this.initialized) {
      const masterGraph = readMasterGraphStatus({ rootDir: this.rootDir, masterSession: null });
      return {
        initialized: false,
        structureId: null,
        revision: 0,
        editMode: 'unknown',
        // g-032: an uninitialized repo has no config file yet; a new project's default is `off`.
        writeGuardEnabled: false,
        graphRequired: false,
        masterGraph,
        layers: [],
        bricks: [],
        siblings: [],
        contracts: [],
        pendingProposalIds: [],
        pendingApprovals: [],
        pendingQuestions: [],
      };
    }
    const blueprint = this.readBlueprint();
    const config = this.readConfig();
    const bindings = this.readBindings();
    const proposals = listProposals(this.rootDir);
    const masterGraph = this.getMasterGraphStatus();
    const graphRequired = masterGraph.signal === 'claimed';

    const contracts = blueprint.contracts.map((contract) => ({
      id: contract.id,
      status: contract.status,
      provider: contract.provider,
      drift: specDrifted(this.rootDir, contract),
    }));

    return {
      initialized: true,
      structureId: blueprint.structure.id,
      revision: blueprint.revision,
      editMode: config.edit_mode,
      writeGuardEnabled: config.write_guard.enabled,
      graphRequired,
      masterGraph,
      layers: blueprint.layers.map((l) => ({ id: l.id, level: l.level, title: l.title })),
      bricks: blueprint.bricks.map((brick) => ({
        id: brick.id,
        title: brick.title,
        layer: brick.layer,
        status: brick.status,
        supervisorSessionId: bindings.bricks[brick.id]?.supervisor_session_id ?? null,
        workspaceId: bindings.bricks[brick.id]?.workspace_id ?? null,
        activity: this.activity.get(bindings.bricks[brick.id]?.supervisor_session_id ?? '')?.state ?? null,
        graph: this.graphStatusFor(brick, masterGraph, bindings),
      })),
      siblings: blueprint.siblings.map((s) => ({ id: s.id, title: s.title, mock: s.mock?.path ?? null })),
      contracts,
      pendingProposalIds: proposals.filter((p) => p.status === 'pending').map((p) => p.id),
      pendingApprovals: [...this.pendingApprovals.values()],
      pendingQuestions: [...this.pendingQuestions.values()],
    };
  }

  /**
   * The **Master-side** dsh-graph status of this repo (g-033): is `.dsh-graph/` a graph project at
   * the repo root, who does its `project.yaml` name as `supervisor.session`, and does that equal
   * this repo's bound Brick Master session (`bindings.json → master_session_id`)?
   *
   * This is the signal children follow: `claimed` ⇒ brick supervisors must claim too.
   */
  getMasterGraphStatus(): MasterGraphStatus {
    let masterSession: string | null = null;
    try {
      masterSession = this.readBindings().master_session_id;
    } catch {
      masterSession = null;
    }
    return readMasterGraphStatus({ rootDir: this.rootDir, masterSession });
  }

  /**
   * dsh-graph supervision status for one brick (g-033): pure read over the brick's workspace.
   *
   * The Graph directory is the brick's **canonical** workspace (`brickDirectoryOf`, honouring
   * `brick.path`) — the same workspace the supervisor session's cwd is. `project.yaml` is read, never
   * written: dsh-bricks is a read-only neighbour of dsh-graph (DESIGN.md §3 #6).
   */
  private graphStatusFor(
    brick: Brick,
    masterGraph: MasterGraphStatus,
    bindings: BindingsFile = this.readBindings(),
  ): GraphSupervisionStatus {
    const brickDir = brickDirectoryOf(this.rootDir, brick);
    const graphDir = join(brickDir, '.dsh-graph');
    const graphDirPresent = existsSync(graphDir);
    const graphDiscovered = graphDirPresent || existsSync(join(graphDir, 'project.yaml'));
    const supervisorSession = readGraphSupervisorSession(graphDir);
    const boundSession = bindings.bricks[brick.id]?.supervisor_session_id ?? null;
    return computeGraphSupervisionStatus({
      brickId: brick.id,
      masterSignal: masterGraph.signal,
      graphDiscovered,
      graphDirPresent,
      supervisorSession,
      boundSession,
      brickStatus: brick.status,
    });
  }

  /**
   * Public facade of {@link graphStatusFor} for callers that already hold the brick (the orchestrator
   * renders the start-up sequence and the report tool's handoff note from the same judgement).
   */
  getGraphSupervisionStatus(brickId: string): GraphSupervisionStatus {
    const blueprint = this.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
    return this.graphStatusFor(brick, this.getMasterGraphStatus());
  }

  // -- initialization -------------------------------------------------------

  /**
   * `brick_init` (DESIGN.md §5.1): create the two-layer layout plus the standalone scripts.
   *
   * `mocks/` is **on demand only** — a zero-sibling structure legitimately has no `mocks/`, so the
   * default is `ensureMocksDir: false` and the engine creates the directory only when a sibling
   * actually declares a mock. This is the single place that decision is made for both callers.
   */
  init(options: {
    readonly blueprint: Blueprint;
    readonly actor: Actor;
    readonly ensureMocksDir?: boolean | undefined;
    readonly failIfExists?: boolean | undefined;
  }): { readonly revision: number; readonly createdFiles: readonly string[]; readonly createdDirs: readonly string[] } {
    const result = initStructure({
      rootDir: this.rootDir,
      blueprint: migrateFlatPaths(options.blueprint, options.actor),
      actor: options.actor,
      ensureMocksDir: options.ensureMocksDir === true,
      failIfExists: options.failIfExists === true,
    });
    this.emit('blueprint/changed', { op: 'init', revision: result.revision });
    return result;
  }

  // -- CAS-guarded blueprint mutations --------------------------------------
  //
  // Every mutator below funnels through `submitBlueprintChange`, which applies `edit_mode`
  // routing (direct / proposal-on-breaking / proposal-always) *and* the CAS check. The service
  // deliberately does not re-implement either: a second implementation would be a second truth.

  /**
   * Apply a candidate blueprint through the edit-mode router (hard constraints #2 + #4).
   *
   * @returns either the applied write or the created proposal — callers must surface which.
   */
  applyChange(
    op: string,
    mutate: (current: Blueprint) => Blueprint,
    options: ChangeOptions,
  ): { readonly outcome: BlueprintChangeOutcome; readonly revision: number } {
    const current = this.readBlueprint();
    const next = mutate(current);
    // Hard constraint (§8.2): an imported `external-published` node is a reference to somebody
    // else's published artifact. Enforced here — not in the tool bodies — so the Agent tool and the
    // User-Only HTTP route share one rule and neither can drift past it.
    assertImportReadOnly(current, next);
    const outcome = submitBlueprintChange({
      rootDir: this.rootDir,
      next,
      baseRevision: options.baseRevision,
      actor: options.actor,
      type: eventTypeFor(op),
      payload: { op },
      ...(options.proposalTitle !== undefined ? { proposalTitle: options.proposalTitle } : {}),
      ...(options.proposalNote !== undefined ? { proposalNote: options.proposalNote } : {}),
      ...(options.forceProposal === true ? { forceProposal: true } : {}),
    });
    this.afterChange(op, outcome);
    return { outcome, revision: this.readBlueprint().revision };
  }

  private afterChange(op: string, outcome: BlueprintChangeOutcome): void {
    if (outcome.kind === 'applied') {
      this.emit('blueprint/changed', { op, revision: outcome.result.revision, applied: true });
      return;
    }
    this.emit(
      'proposal/changed',
      { op, proposalId: outcome.proposal.id, status: outcome.proposal.status, destructive: outcome.destructive },
      null,
    );
  }

  setLayers(layers: readonly Layer[], options: ChangeOptions) {
    return this.applyChange('set_layers', (b) => ({ ...b, layers }), {
      ...options,
      proposalTitle: options.proposalTitle ?? `Set layers (${layers.length})`,
    });
  }

  upsertBrick(brick: Brick, options: ChangeOptions) {
    return this.applyChange(
      'upsert_brick',
      (b) => ({
        ...b,
        bricks: b.bricks.some((x) => x.id === brick.id)
          ? b.bricks.map((x) => (x.id === brick.id ? brick : x))
          : [...b.bricks, brick],
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Upsert brick ${brick.id}` },
    );
  }

  removeBrick(brickId: string, options: ChangeOptions) {
    this.assertBrickExists(brickId);
    return this.applyChange(
      'remove_brick',
      (b) => ({
        ...b,
        bricks: b.bricks.filter((x) => x.id !== brickId),
        edges: b.edges.filter((e) => e.from !== brickId && e.to !== brickId),
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Remove brick ${brickId}` },
    );
  }

  upsertSibling(sibling: Sibling, options: ChangeOptions) {
    return this.applyChange(
      'upsert_sibling',
      (b) => ({
        ...b,
        siblings: b.siblings.some((x) => x.id === sibling.id)
          ? b.siblings.map((x) => (x.id === sibling.id ? sibling : x))
          : [...b.siblings, sibling],
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Upsert sibling ${sibling.id}` },
    );
  }

  removeSibling(siblingId: string, options: ChangeOptions) {
    return this.applyChange(
      'remove_sibling',
      (b) => ({
        ...b,
        siblings: b.siblings.filter((x) => x.id !== siblingId),
        edges: b.edges.filter((e) => e.to !== siblingId),
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Remove sibling ${siblingId}` },
    );
  }

  setEdge(edge: Edge, options: ChangeOptions) {
    return this.applyChange(
      'set_edge',
      (b) => ({
        ...b,
        edges: b.edges.some((x) => x.id === edge.id)
          ? b.edges.map((x) => (x.id === edge.id ? edge : x))
          : [...b.edges, edge],
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Set edge ${edge.id}` },
    );
  }

  removeEdge(edgeId: string, options: ChangeOptions) {
    return this.applyChange(
      'remove_edge',
      (b) => ({ ...b, edges: b.edges.filter((x) => x.id !== edgeId) }),
      { ...options, proposalTitle: options.proposalTitle ?? `Remove edge ${edgeId}` },
    );
  }

  defineContract(contract: Contract, options: ChangeOptions) {
    return this.applyChange(
      'define_contract',
      (b) => ({
        ...b,
        contracts: b.contracts.some((x) => x.id === contract.id)
          ? b.contracts.map((x) => (x.id === contract.id ? contract : x))
          : [...b.contracts, contract],
      }),
      { ...options, proposalTitle: options.proposalTitle ?? `Define contract ${contract.id}` },
    );
  }

  /** `brick_propose_changes`: always a proposal, regardless of `edit_mode` (explicit batch review). */
  proposeChanges(mutate: (current: Blueprint) => Blueprint, options: ChangeOptions) {
    return this.applyChange('propose_changes', mutate, {
      ...options,
      forceProposal: true,
      proposalTitle: options.proposalTitle ?? 'Batch architecture change',
    });
  }

  // -- diff / preview -------------------------------------------------------

  /** Current-vs-candidate diff, used by the UI overlay and by `brick_propose_changes` previews. */
  previewDiff(mutate: (current: Blueprint) => Blueprint): BlueprintDiff {
    const current = this.readBlueprint();
    return diffBlueprints(current, mutate(current));
  }

  // -- proposals (User-Only at the HTTP boundary) ---------------------------

  listProposals(): readonly Proposal[] {
    this.assertInitialized();
    return listProposals(this.rootDir);
  }

  getProposal(id: string): Proposal {
    this.assertInitialized();
    return getProposal(this.rootDir, id);
  }

  /**
   * Approve a pending proposal. **User-Only** (hard constraint #6): the HTTP layer supplies a user
   * actor, and the engine's `assertUserActor` rejects anything else. No agent tool exposes this.
   */
  approveProposal(
    id: string,
    actor: Actor,
    options: { readonly note?: string | undefined; readonly baseRevision?: number | undefined } = {},
  ): { readonly proposal: Proposal; readonly revision: number; readonly drift: ProposalDrift } {
    assertUserActor(actor, 'approve_proposal');
    const result = approveProposal({
      rootDir: this.rootDir,
      id,
      actor,
      ...(options.note !== undefined ? { note: options.note } : {}),
      ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
    });
    this.emit('proposal/changed', { proposalId: id, status: 'approved' });
    this.emit('blueprint/changed', { op: 'approve_proposal', proposalId: id });
    return { proposal: result.proposal, revision: result.revision, drift: result.drift };
  }

  /** Reject a pending proposal. **User-Only**; the comment travels back to the Master. */
  rejectProposal(id: string, actor: Actor, comment?: string): Proposal {
    assertUserActor(actor, 'reject_proposal');
    const proposal = rejectProposal({
      rootDir: this.rootDir,
      id,
      actor,
      ...(comment !== undefined ? { note: comment } : {}),
    });
    this.emit('proposal/changed', { proposalId: id, status: 'rejected' });
    return proposal;
  }

  /** Save user micro-adjustments on a pending proposal before approving it (canvas edit). */
  editProposal(id: string, actor: Actor, mutate: (current: Blueprint) => Blueprint): Proposal {
    assertUserActor(actor, 'edit_proposal');
    const base = this.readBlueprint();
    const next = mutate(base);
    const proposal = editProposal({
      rootDir: this.rootDir,
      id,
      actor,
      blueprint: next,
    });
    this.emit('proposal/changed', { proposalId: id, status: proposal.status, edited: true });
    return proposal;
  }

  // -- config (User-Only at the HTTP boundary) ------------------------------

  /** `PUT /config` — User-Only. Writes `.dsh-brick/config.yaml`; never touches the blueprint. */
  updateConfig(actor: Actor, patch: Partial<BricksConfig>): BricksConfig {
    assertUserActor(actor, 'update_config');
    this.assertInitialized();
    const current = readConfig(this.rootDir);
    const merged: BricksConfig = {
      ...current,
      ...patch,
      write_guard: { ...current.write_guard, ...(patch.write_guard ?? {}) },
      supervisor: { ...current.supervisor, ...(patch.supervisor ?? {}) },
      registry: { ...current.registry, ...(patch.registry ?? {}) },
    };
    const file = pathIn(this.rootDir, BRICKS_PATHS.config);
    // Round-trip through parseConfig so an invalid patch is rejected *before* touching the file.
    const normalized = parseConfig(serializeConfig(merged), BRICKS_PATHS.config);
    writeFileSync(file, serializeConfig(normalized), 'utf8');
    this.emit('state/changed', { op: 'update_config', editMode: normalized.edit_mode });
    return normalized;
  }

  /** `POST /bricks/:id/write-guard` — User-Only temporary unlock of one brick's write guard. */
  setWriteGuardUnlock(brickId: string, actor: Actor, unlocked: boolean, minutes = 30) {
    assertUserActor(actor, 'toggle_write_guard');
    this.assertBrickExists(brickId);
    const result = toggleBrickWriteGuard({
      rootDir: this.rootDir,
      brickId,
      actor,
      enabled: unlocked,
      ...(unlocked ? { ttlSeconds: Math.max(1, Math.round(minutes * 60)) } : {}),
      now: this.now(),
    });
    this.emit('state/changed', { op: 'toggle_write_guard', brickId, unlocked });
    return result;
  }

  // -- contracts & dispatch gate (hard constraint #3) -----------------------

  /** Is every contract touching `brickId` frozen with an intact spec hash? */
  evaluateDispatch(brickId: string): ContractDispatchReport {
    const blueprint = this.readBlueprint();
    return evaluateContractDispatch(blueprint, brickId, {
      readSpecHash: (contract) => this.specHashOf(contract),
    });
  }

  /**
   * `brick_freeze_contract`: compute `spec_hash` from the spec file and commit it (CAS-guarded).
   *
   * The hash is taken from the **file on disk**, never from caller input: a caller-supplied hash
   * could freeze a contract against content that does not exist, which would defeat gate #3.
   */
  freezeContract(contractId: string, options: ChangeOptions): { readonly revision: number; readonly specHash: string } {
    const blueprint = this.readBlueprint();
    const contract = blueprint.contracts.find((c) => c.id === contractId);
    if (!contract) throw new BricksError('INVALID_INPUT', `Unknown contract "${contractId}".`, { contractId });
    const result = freezeContract({
      rootDir: this.rootDir,
      contractId,
      baseRevision: options.baseRevision,
      actor: options.actor,
      now: this.now(),
    });
    this.emit('blueprint/changed', { op: 'freeze_contract', contractId, specHash: result.specHash });
    return { revision: result.revision, specHash: result.specHash };
  }

  private specHashOf(contract: Contract): string | null {
    const absolute = resolveSpecPath(this.rootDir, contract.spec_path);
    return absolute === null ? null : computeSpecHash(absolute);
  }

  /**
   * `brick_inspect_brick`: read-only diagnostic bundle for one brick.
   *
   * Composed from the engine's own diagnostics (git status/HEAD, dispatch gate) plus this service's
   * runtime view, so the agent sees exactly what the gates will see — no second, softer judgement.
   */
  inspectBrick(
    brickId: string,
    options: {
      /** g-029: mark this brick's unconsumed reports consumed (Master's explicit read). */
      readonly consumeReports?: boolean | undefined;
      readonly consumedBy?: string | undefined;
      readonly via?: string | undefined;
      readonly actor?: Actor | undefined;
    } = {},
  ): {
    readonly brick: Brick;
    readonly binding: BindingRecord | null;
    readonly git: unknown;
    readonly dispatchable: boolean;
    readonly dispatch: ContractDispatchReport;
    readonly activity: SupervisorActivity | null;
    readonly directives: readonly string[];
    /** g-029: supervisor reports of this brick (`directive.reported`), oldest first. */
    readonly reports: readonly InspectedReport[];
    /** g-029: the subset of {@link reports} the Master has not consumed yet. */
    readonly unconsumed_reports: readonly InspectedReport[];
    /** g-029: seqs of the unconsumed reports this call marked consumed (empty unless consuming). */
    readonly consumed_reports: readonly number[];
    /**
     * g-033: dsh-graph supervision status — whether the project requires Graph, whether the formal
     * handoff (`supervisor.session === bound session`) is in place, and a visible warning when a
     * required handoff is missing. A Brick `ready` receipt is **not** Graph acceptance.
     */
    readonly graph: GraphSupervisionStatus;
  } {
    const blueprint = this.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
    const binding = this.readBinding(brickId);
    const graph = this.graphStatusFor(brick, this.getMasterGraphStatus());
    let git: unknown = null;
    try {
      git = diagnoseBrickRepo(this.rootDir, brick);
    } catch (error) {
      git = { error: error instanceof Error ? error.message : String(error) };
    }
    const dispatch = this.evaluateDispatch(brickId);
    const activity =
      binding?.supervisor_session_id !== null && binding?.supervisor_session_id !== undefined
        ? this.getActivity(binding.supervisor_session_id)
        : null;
    let reports: readonly ReportedReceipt[] = [];
    try {
      const state = this.readReports(brickId);
      reports = state.reports;
    } catch {
      // A log that cannot be decoded must not make inspection impossible; the Master sees no reports.
      reports = [];
    }
    const unconsumedBefore = reports.filter((report) => !report.consumed);
    let consumedReports: readonly number[] = [];
    if (options.consumeReports === true) {
      const unconsumedSeqs = unconsumedBefore.map((report) => report.seq);
      if (unconsumedSeqs.length > 0) {
        const consumed = this.consumeReports({
          brickId,
          reportSeqs: unconsumedSeqs,
          consumedBy: options.consumedBy ?? 'master',
          via: options.via ?? 'brick_inspect_brick',
          actor: options.actor ?? { kind: 'master', ...(options.consumedBy !== undefined ? { session_id: options.consumedBy } : {}) },
        });
        consumedReports = consumed.consumedSeqs;
        if (consumed.seq !== null) {
          const consumedSet = new Set(consumed.consumedSeqs);
          reports = reports.map((report) =>
            consumedSet.has(report.seq) ? { ...report, consumed: true, consumedBySeq: consumed.seq } : report,
          );
        }
      }
    }
    return {
      brick,
      binding,
      git,
      dispatchable: dispatch.dispatchable,
      dispatch,
      activity,
      directives: this.listDirectivesFor(brickId),
      reports: reports.map(toInspectedReport),
      // The reports that were unconsumed when this call started — what the Master is being shown.
      // After a consuming call they are marked consumed in `reports` (and listed in `consumed_reports`).
      unconsumed_reports: unconsumedBefore.map(toInspectedReport),
      consumed_reports: consumedReports,
      graph,
    };
  }

  /** Directive ids that mention this brick, newest last (cheap filename scan of the header). */
  private listDirectivesFor(brickId: string): readonly string[] {
    const dir = pathIn(this.rootDir, BRICKS_PATHS.directives);
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const text = readFileSync(join(dir, name), 'utf8');
      if (text.includes(`\`${brickId}\``)) out.push(`${BRICKS_PATHS.directives}/${name}`);
    }
    return out.sort();
  }

  // -- verification / integration / sync ------------------------------------

  async verify(mode: VerifyMode, contractIds?: readonly string[], writeReport = true): Promise<VerifyReport> {
    this.assertInitialized();
    const report = await verifyContracts({
      rootDir: this.rootDir,
      actor: { kind: 'master' },
      mode,
      writeReport,
      ...(contractIds !== undefined ? { contractIds } : {}),
    });
    this.emit('state/changed', { op: 'verify', ok: report.ok, mode });
    return report;
  }

  async integrate(options: {
    readonly siblingMode?: VerifyMode | undefined;
    readonly release?: boolean | undefined;
    /** g-036: run each `recompilable` brick's `build_cmd` in the scratch tree (default `true`). */
    readonly build?: boolean | undefined;
    /** g-036: accept a sub-repo HEAD that differs from the locked commit and rebase the lock. */
    readonly acceptHead?: boolean | undefined;
  }): Promise<IntegrateResult> {
    this.assertInitialized();
    const result = await integrate({
      rootDir: this.rootDir,
      ...(options.siblingMode !== undefined ? { siblingMode: options.siblingMode } : {}),
      ...(options.release === true ? { release: true } : {}),
      ...(options.build !== undefined ? { build: options.build } : {}),
      ...(options.acceptHead === true ? { acceptHead: true } : {}),
    });
    this.emit('state/changed', {
      op: 'integrate',
      ok: result.ok,
      ...(options.build !== undefined ? { build: options.build } : {}),
      ...(options.acceptHead === true ? { acceptHead: true } : {}),
      ...(result.lockRebased.length > 0
        ? { lockRebased: result.lockRebased.map((r) => ({ brickId: r.brickId, from: r.from, to: r.to })) }
        : {}),
    });
    return result;
  }

  // -- cross-project reuse (DESIGN.md §8.2) ---------------------------------

  /**
   * Pack one brick into a `.brick.tgz` (no lifecycle change, no registry write).
   *
   * Safe for an Agent to call: a package is a local artifact. Publishing — the step that makes a
   * version visible to every other project on this machine — is the gated one below.
   */
  packBrick(brickId: string, options: { readonly build?: boolean | undefined } = {}): PackResult {
    this.assertInitialized();
    const result = packBrick({
      rootDir: this.rootDir,
      brickId,
      ...(options.build !== undefined ? { build: options.build } : {}),
      now: this.now(),
    });
    this.emit('state/changed', { op: 'pack_brick', brickId, artifact: result.artifactRelPath, sha256: result.artifactSha256 }, brickId);
    return result;
  }

  /**
   * Register a **pending** publish request and return its id (the Agent's only publishing move).
   *
   * This function deliberately cannot push. It records what the Agent wants published, and the push
   * happens only when a human approves through {@link approvePublishRequest}, which is reachable
   * from the User-Only HTTP route alone (hard constraint #6: an Agent must not be able to publish
   * on its own, and "Agent tool exists but asks nicely first" would not be a gate).
   *
   * Registering a request for a brick that cannot be packed fails **now**, not at approval time:
   * the Agent gets the real reason (unfrozen contract, dirty sub-repo, wrong status) while it still
   * has the context to fix it, and the human is never asked to approve something impossible.
   */
  requestPublish(
    brickId: string,
    options: { readonly registry?: 'local-registry' | undefined; readonly build?: boolean | undefined } = {},
  ): PublishRequest {
    this.assertInitialized();
    const brick = this.readBlueprint().bricks.find((b) => b.id === brickId);
    if (!brick) throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
    // Package now, into the request scratch directory: this both proves the brick can actually be
    // published (frozen contracts, clean sub-repo, legal status) and gives the human the exact
    // artifact hash they are approving. The approval re-packs into the same deterministic bytes.
    const preview = packBrick({
      rootDir: this.rootDir,
      brickId,
      build: options.build === true,
      outDir: join(BRICKS_PATHS.control, 'packages', PUBLISH_REQUESTS_DIR),
      now: this.now(),
    });
    const request: PublishRequest = {
      id: `pub-${String(this.publishRequests.size + 1).padStart(4, '0')}`,
      brick_id: brickId,
      version: preview.version,
      registry: options.registry ?? 'local-registry',
      artifact_sha256: preview.artifactSha256,

      size_bytes: preview.sizeBytes,
      contracts: preview.contracts.map((c) => c.id),
      requested_at: this.now().toISOString(),
      status: 'pending',
    };
    this.publishRequests.set(request.id, request);
    this.emit('state/changed', { op: 'publish_requested', requestId: request.id, brickId, version: request.version }, brickId);
    return request;
  }

  listPublishRequests(): readonly PublishRequest[] {
    return [...this.publishRequests.values()];
  }

  getPublishRequest(id: string): PublishRequest {
    const request = this.publishRequests.get(id);
    if (request === undefined) {
      throw new BricksError('INVALID_INPUT', `Unknown publish request "${id}".`, { requestId: id });
    }
    return request;
  }

  /**
   * **User-Only**: approve a pending publish request and perform the push.
   *
   * The actor gate is checked here *and* again in the engine (`approvePublish` → `assertUserActor`):
   * the service is the only caller of the push, so a bypass would have to be added in one of these
   * two places, and both are covered by the negative test `an agent cannot publish without a human`.
   */
  approvePublishRequest(id: string, actor: Actor): PublishResult {
    assertUserActor(actor, 'publish_brick');
    const request = this.getPublishRequest(id);
    if (request.status !== 'pending') {
      throw new BricksError('INVALID_INPUT', `Publish request "${id}" is ${request.status}.`, {
        requestId: id,
        status: request.status,
      });
    }
    const result = approvePublish({
      rootDir: this.rootDir,
      brickId: request.brick_id,
      registry: request.registry,
      actor,
      now: this.now(),
    });
    this.publishRequests.set(id, { ...request, status: 'approved', decided_at: this.now().toISOString(), decided_by: actor.kind });
    this.emit('state/changed', { op: 'publish_approved', requestId: id, brickId: request.brick_id, ref: result.ref }, request.brick_id);
    this.emit('blueprint/changed', { op: 'publish_brick', ref: result.ref, revision: result.revision }, request.brick_id);
    return result;
  }

  /** **User-Only**: reject a pending publish request without pushing anything. */
  rejectPublishRequest(id: string, actor: Actor, comment?: string): PublishRequest {
    assertUserActor(actor, 'publish_brick');
    const request = this.getPublishRequest(id);
    if (request.status !== 'pending') {
      throw new BricksError('INVALID_INPUT', `Publish request "${id}" is ${request.status}.`, {
        requestId: id,
        status: request.status,
      });
    }
    const rejected: PublishRequest = {
      ...request,
      status: 'rejected',
      decided_at: this.now().toISOString(),
      decided_by: actor.kind,
      ...(comment !== undefined ? { decision_note: comment } : {}),
    };
    this.publishRequests.set(id, rejected);
    this.emit('state/changed', { op: 'publish_rejected', requestId: id, brickId: request.brick_id }, request.brick_id);
    return rejected;
  }

  /**
   * Import `<brick-id>@<version>` from the registry as a read-only `external-published` node.
   *
   * Not gated: importing *consumes* somebody else's published artifact and only ever adds to this
   * Structure. The dangerous direction is publishing, which is gated above.
   */
  importBrick(options: ImportBrickOptions): ImportResult {
    this.assertInitialized();
    const result = importBrick({
      rootDir: this.rootDir,
      brickId: options.brickId,
      layer: options.layer,
      actor: options.actor,
      ...(options.version !== undefined ? { version: options.version } : {}),
      ...(options.integrity !== undefined ? { integrity: options.integrity } : {}),
      ...(options.initialStatus !== undefined ? { initialStatus: options.initialStatus } : {}),
      ...(options.localDir !== undefined ? { localDir: options.localDir } : {}),
      now: this.now(),
    });
    this.emit('blueprint/changed', { op: 'import_brick', ref: result.ref, revision: result.revision }, result.brickId);
    return result;
  }

  /** Registry listing for the import picker / a human browsing what is installed. */
  listRegistry(): RegistryListing {
    this.assertInitialized();
    return listRegistry(resolveRegistryRoot(this.rootDir));
  }

  syncExternal(apply: boolean): ExternalSyncReport {
    this.assertInitialized();
    const report = syncExternalChanges({ rootDir: this.rootDir, actor: { kind: 'system' }, apply });
    if (apply && report.externalChangesDetected) {
      this.emit('blueprint/changed', { op: 'external_sync', driftedBrickIds: report.driftedBrickIds });
    }
    return report;
  }

  /** Create `mocks/<sibling-id>/` for siblings declaring a mock (idempotent, on demand). */
  ensureMockDirs(): string[] {
    const created = ensureSiblingMockDirs(this.rootDir, this.readBlueprint());
    if (created.length > 0) this.emit('state/changed', { op: 'ensure_mock_dirs', created });
    return created;
  }

  // -- runtime bindings ----------------------------------------------------

  /** Persist one brick's runtime binding record (workspace / supervisor session / unlock window). */
  writeBinding(brickId: string, patch: Partial<BindingRecord>): BindingRecord {
    const current = this.readBindings();
    const previous = current.bricks[brickId] ?? {
      workspace_id: null,
      supervisor_session_id: null,
      write_guard_unlocked_until: null,
      write_guard_unlocked_by: null,
    };
    const next: BindingRecord = { ...previous, ...patch };
    writeBindings(this.rootDir, { ...current, bricks: { ...current.bricks, [brickId]: next } });
    return next;
  }

  /** Bind (or rebind) the brick master session for this repo. */
  bindMaster(sessionId: string): BindingsFile {
    const current = this.readBindings();
    const next: BindingsFile = { ...current, master_session_id: sessionId };
    writeBindings(this.rootDir, next);
    this.emit('state/changed', { op: 'claim_master', sessionId });
    return next;
  }

  /** Append one orchestration audit event to `.dsh-brick/events.jsonl` (engine-allocated seq). */
  appendEvent(
    type:
      | 'workspace.provisioned'
      | 'supervisor.bound'
      | 'directive.dispatched'
      | 'directive.reported'
      | 'directive.report_consumed'
      | 'brick.relocated',
    payload: Readonly<Record<string, unknown>>,
    actor: Actor,
  ): BricksEvent {
    this.assertInitialized();
    const event = appendNextEvent({
      file: pathIn(this.rootDir, BRICKS_PATHS.events),
      actor,
      type,
      // Side events share the log with blueprint revisions but never bump `revision`; the engine
      // still requires the *current* revision on every event, so it is stamped here once rather
      // than left for each caller to remember.
      payload: { revision: this.readBlueprint().revision, ...payload },
      now: this.now(),
    });
    return event;
  }

  // -- supervisor reports (g-029) -------------------------------------------

  /**
   * Record a supervisor's report: append exactly one `directive.reported` event and announce it on
   * the live domain bus (`report/received`). Returns the event seq, the report's identity inside the
   * log.
   *
   * The event is the durable truth; the bus event is only a live notification (SSE listeners and the
   * prompt layer). Nothing else is written here: whether a report has been consumed is derived from
   * a separate `directive.report_consumed` record (see {@link consumeReports}), never from the
   * report line itself.
   */
  recordReport(input: {
    readonly brickId: string;
    readonly kind: string;
    readonly message: string;
    readonly commit: string | null;
    readonly selfCheck: string | null;
    readonly sessionId: string | null;
    readonly directiveId?: string | null;
  }): { readonly seq: number; readonly event: ReportedReceipt; readonly graph?: GraphSupervisionStatus } {
    const actor: Actor = input.sessionId !== null ? { kind: 'supervisor', session_id: input.sessionId } : { kind: 'supervisor' };
    const payload: Record<string, unknown> = {
      brick_id: input.brickId,
      kind: input.kind,
      message: input.message,
      commit: input.commit,
      self_check: input.selfCheck,
      session_id: input.sessionId,
      ...(input.directiveId !== undefined && input.directiveId !== null ? { directive_id: input.directiveId } : {}),
    };
    const durable = this.appendEvent('directive.reported', payload, actor);
    const seq = durable.seq;
    const reported: ReportedReceipt = {
      seq,
      ts: durable.ts,
      brickId: input.brickId,
      kind: input.kind,
      message: input.message,
      commit: input.commit,
      selfCheck: input.selfCheck,
      sessionId: input.sessionId,
      directiveId: input.directiveId ?? null,
      consumed: false,
      consumedBySeq: null,
    };
    this.emit('report/received', { ...payload, seq }, input.brickId);
    // g-033: attach the dsh-graph handoff projection so a receipt reader sees whether the formal
    // claim exists — and never mistakes a Brick `ready` for Graph acceptance.
    let graph: GraphSupervisionStatus | undefined;
    try {
      graph = this.getGraphSupervisionStatus(input.brickId);
    } catch {
      graph = undefined;
    }
    return { seq, event: reported, ...(graph !== undefined ? { graph } : {}) };
  }

  /**
   * Fold the event log into the report conversation (every `directive.reported`, minus the ones a
   * `directive.report_consumed` record has marked). Read-only; a missing log yields an empty state.
   *
   * A corrupt log throws `EVENT_LOG_CORRUPT` from the engine, exactly like every other log reader;
   * callers that must survive it (the background scanner, `inspectBrick`) catch around the call.
   */
  readReports(brickId?: string): ReportConsumptionState {
    const events = readEvents({ file: pathIn(this.rootDir, BRICKS_PATHS.events) });
    return projectReports(events, brickId);
  }

  /**
   * Mark supervisor reports as consumed by appending one `directive.report_consumed` record; the
   * original `directive.reported` lines are never modified, so the audit trail is kept intact and a
   * consumer is traceable to the exact reports it covered.
   *
   * Refuses (no write) when nothing is unconsumed, so a repeated call is a no-op rather than a
   * stream of empty records. Only reports that exist in the log can be consumed; the ids given are
   * intersected with the brick's unconsumed reports.
   */
  consumeReports(input: {
    readonly brickId?: string | undefined;
    readonly reportSeqs?: readonly number[] | undefined;
    readonly untilSeq?: number | undefined;
    readonly consumedBy: string;
    readonly via: string;
    readonly actor: Actor;
  }): { readonly consumedSeqs: readonly number[]; readonly seq: number | null } {
    const state = this.readReports(input.brickId);
    const candidates = input.brickId === undefined ? state.reports : state.reports.filter((r) => r.brickId === input.brickId);
    const unconsumed = candidates.filter((r) => !r.consumed);
    let targets: ReportedReceipt[];
    if (input.reportSeqs !== undefined) {
      const wanted = new Set(input.reportSeqs);
      targets = unconsumed.filter((r) => wanted.has(r.seq));
    } else if (input.untilSeq !== undefined) {
      targets = unconsumed.filter((r) => r.seq <= input.untilSeq!);
    } else {
      targets = unconsumed;
    }
    if (targets.length === 0) return { consumedSeqs: [], seq: null };
    const seqs = targets.map((r) => r.seq);
    const payload: Record<string, unknown> = {
      report_seqs: seqs,
      consumed_by: input.consumedBy,
      via: input.via,
      ...(input.brickId !== undefined ? { brick_id: input.brickId } : {}),
    };
    const seq = this.appendEvent('directive.report_consumed', payload, input.actor).seq;
    return { consumedSeqs: seqs, seq };
  }

  // -- directive artifacts -------------------------------------------------

  /**
   * Write `.dsh-brick/directives/dir-NNNN.md` and return the repo-relative path.
   *
   * The sequence is allocated from the same `next-seq` allocator the engine uses for proposals, so
   * directive ids never collide with proposal ids even under concurrent dispatches.
   */
  writeDirective(markdown: string): { readonly id: string; readonly relativePath: string; readonly absolutePath: string } {
    this.assertInitialized();
    const dir = pathIn(this.rootDir, BRICKS_PATHS.directives);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const id = this.allocateDirectiveId();
    const relativePath = `${BRICKS_PATHS.directives}/${id}.md`;
    const absolutePath = pathIn(this.rootDir, relativePath);
    writeFileSync(absolutePath, markdown, 'utf8');
    return { id, relativePath, absolutePath };
  }

  private allocateDirectiveId(): string {
    const counterFile = pathIn(this.rootDir, BRICKS_PATHS.nextSeq);
    let state = { dir: 1, prop: 1, int: 1 };
    if (existsSync(counterFile)) {
      try {
        const parsed = JSON.parse(readFileSync(counterFile, 'utf8')) as Partial<typeof state>;
        state = {
          dir: typeof parsed.dir === 'number' ? parsed.dir : 1,
          prop: typeof parsed.prop === 'number' ? parsed.prop : 1,
          int: typeof parsed.int === 'number' ? parsed.int : 1,
        };
      } catch {
        state = { dir: 1, prop: 1, int: 1 };
      }
    }
    const id = `dir-${String(state.dir).padStart(4, '0')}`;
    state.dir = state.dir + 1;
    writeFileSync(counterFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return id;
  }

  readDirective(relativePath: string): string | null {
    const absolute = pathIn(this.rootDir, relativePath);
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : null;
  }

  // -- supervisor contract context -----------------------------------------

  /**
   * Build the read-only contract boundary context for a bound supervisor session.
   *
   * Edge direction follows DESIGN.md §4 (`from` = consumer, `to` = provider), so `consumedContracts`
   * and `upstreamBrickIds` are derived from this brick's **outgoing** edges, while ownership of a
   * provided contract comes from `contract.provider` (never from an edge: a brick owns its interface
   * before anyone wires to it).
   *
   * Sibling / mock are **optional at every step**: a structure with no siblings yields empty
   * `consumedContracts` mock fields and no reminder instead of an error, and a sibling whose
   * `mock` is unconfigured still contributes its `endpoint_env` wiring.
   */
  getSupervisorContext(brickId: string): SupervisorContractContext {
    const blueprint = this.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
    const contractById = new Map(blueprint.contracts.map((c) => [c.id, c] as const));
    const siblingById = new Map(blueprint.siblings.map((s) => [s.id, s] as const));
    const edges = blueprint.edges.filter((e) => e.from === brickId || e.to === brickId);

    // Ownership is declared by `contract.provider`, not by an edge: a brick owns the interfaces it
    // provides even before any consumer wires an edge to them (and often before it is dispatched),
    // so this is a plain scan of the contract list and nothing else. There is deliberately **no**
    // edge-based "compensation" pass: an edge-derived provider would need `contract.provider ===
    // brickId`, which the scan above has already covered, and edge direction only adds the
    // *consumer* end (see `consumed` below).
    const providedIds = new Set<string>();
    for (const contract of blueprint.contracts) {
      if (contract.provider === brickId) providedIds.add(contract.id);
    }
    const provided = [...providedIds]
      .map((id) => contractById.get(id))
      .filter((c): c is Contract => c !== undefined)
      .map((contract) => ({
        id: contract.id,
        version: contract.version,
        specPath: contract.spec_path,
        absoluteSpecPath: resolveSpecPath(this.rootDir, contract.spec_path),
        verifyCmd: contract.verify_cmd ?? null,
      }));

    // Consumption is edge-based: it exists only where this brick depends on something else.
    // Edge direction (DESIGN.md §4 "edges"): `from` is the **consumer**, `to` is the **provider**.
    // What this brick consumes is therefore declared by its *outgoing* edges, and the provider named
    // by the edge is the other end (`e.to`) — for an internal edge that is an upstream brick, for a
    // cross-structure edge it is a Sibling. Reading incoming edges instead would leave every brick
    // with an empty consumer list and report its own consumers as its upstream.
    const consumed = edges
      .filter((e) => e.from === brickId && contractById.get(e.contract_id)?.provider !== brickId)
      .flatMap((e) => {
        const contract = contractById.get(e.contract_id);
        if (contract === undefined) return [];
        // The provider end of the edge carries the mock / endpoint wiring when it is a Sibling;
        // for an internal edge the lookup simply misses and the sibling fields stay null.
        const sibling = siblingById.get(e.to) ?? null;
        return [
          {
            id: contract.id,
            provider: e.to,
            versionRange: e.version_range,
            specPath: contract.spec_path,
            absoluteSpecPath: resolveSpecPath(this.rootDir, contract.spec_path),
            siblingId: sibling?.id ?? null,
            mockPath: sibling?.mock?.path ?? null,
            endpointEnv: sibling?.endpoint_env ?? null,
          },
        ];
      });

    // Upstream bricks are the internal targets of this brick's outgoing edges. A cross-structure
    // edge (`to: sibling`) contributes to `consumedContracts` above but is not an upstream *brick*,
    // so it is filtered out here — the two views agree on direction, not on scope.
    const upstreamBrickIds = [
      ...new Set(
        edges
          .filter((e) => e.from === brickId && blueprint.bricks.some((b) => b.id === e.to))
          .map((e) => e.to),
      ),
    ];
    const workspacePath = brickDirectoryOf(this.rootDir, brick);
    const masterGraph = this.getMasterGraphStatus();
    const brickGraphDirPresent = existsSync(join(workspacePath, '.dsh-graph'));

    return {
      brickId,
      brickTitle: brick.title,
      structureId: blueprint.structure.id,
      layer: brick.layer,
      // The brick's own directory, as recorded in `brick.path` (g-013 problem 3).
      workspacePath,
      providedContracts: provided,
      consumedContracts: consumed,
      upstreamBrickIds,
      masterGraphSignal: masterGraph.signal,
      brickGraphDirPresent,
      ...(brick.delivery !== undefined ? { delivery: brick.delivery } : {}),
    };
  }

  // -- observation caches (DESIGN.md §6.4) ---------------------------------

  /** Record `approval/asked`; broadcasts an `acceptance/asked` event for the SSE badge. */
  markApprovalAsked(input: {
    readonly id: string;
    readonly brickId: string;
    readonly sessionId: string;
    readonly toolName?: string | null;
    readonly callId?: string | null;
    readonly reason?: string | null;
  }): PendingApproval {
    const pending: PendingApproval = {
      id: input.id,
      brickId: input.brickId,
      sessionId: input.sessionId,
      toolName: input.toolName ?? null,
      callId: input.callId ?? null,
      reason: input.reason ?? null,
      askedAt: this.now().toISOString(),
    };
    this.pendingApprovals.set(input.id, pending);
    this.emit('acceptance/asked', { ...pending }, input.brickId);
    return pending;
  }

  /** Record `approval/decided`; broadcasts `acceptance/decided` so the badge clears immediately. */
  markApprovalDecided(id: string, outcome: string): void {
    const existing = this.pendingApprovals.get(id);
    this.pendingApprovals.delete(id);
    this.emit('acceptance/decided', { id, outcome }, existing?.brickId ?? null);
  }

  /** Clear every outstanding approval of one session (the `turn/end` zombie-badge sweep). */
  clearApprovalsForSession(sessionId: string): number {
    let cleared = 0;
    for (const [id, pending] of [...this.pendingApprovals]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingApprovals.delete(id);
      cleared += 1;
      this.emit('acceptance/decided', { id, outcome: 'turn-ended' }, pending.brickId);
    }
    return cleared;
  }

  markPendingQuestion(input: {
    readonly id: string;
    readonly brickId: string;
    readonly sessionId: string;
    readonly prompt?: string | null;
  }): PendingQuestion {
    const pending: PendingQuestion = {
      id: input.id,
      brickId: input.brickId,
      sessionId: input.sessionId,
      prompt: input.prompt ?? null,
      askedAt: this.now().toISOString(),
    };
    this.pendingQuestions.set(input.id, pending);
    this.emit('question/asked', { ...pending }, input.brickId);
    return pending;
  }

  clearPendingQuestion(id: string): void {
    const existing = this.pendingQuestions.get(id);
    this.pendingQuestions.delete(id);
    this.emit('question/cleared', { id }, existing?.brickId ?? null);
  }

  /** Update a bound supervisor's activity from a durable session event (never polls `agent/status`). */
  recordActivity(input: {
    readonly sessionId: string;
    readonly brickId: string;
    readonly state: SupervisorActivity['state'];
    readonly eventType: string;
    readonly summary?: string | null;
  }): SupervisorActivity {
    const activity: SupervisorActivity = {
      sessionId: input.sessionId,
      brickId: input.brickId,
      state: input.state,
      lastEventAt: this.now().toISOString(),
      lastEventType: input.eventType,
      lastSummary: input.summary ?? null,
    };
    this.activity.set(input.sessionId, activity);
    this.emit('supervisor/activity', { ...activity }, input.brickId);
    return activity;
  }

  getActivity(sessionId: string): SupervisorActivity | null {
    return this.activity.get(sessionId) ?? null;
  }

  pendingApprovalList(): readonly PendingApproval[] {
    return [...this.pendingApprovals.values()];
  }

  pendingQuestionList(): readonly PendingQuestion[] {
    return [...this.pendingQuestions.values()];
  }

  /** Brick id bound to a supervisor session, or null (used to scope passive observers). */
  brickForSupervisorSession(sessionId: string): string | null {
    const bindings = this.readBindings();
    for (const [brickId, record] of Object.entries(bindings.bricks)) {
      if (record.supervisor_session_id === sessionId) return brickId;
    }
    return null;
  }

  // -- internal helpers ----------------------------------------------------

  private assertBrickExists(brickId: string): void {
    const blueprint = this.readBlueprint();
    if (!blueprint.bricks.some((b) => b.id === brickId)) {
      throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
    }
  }
}

// ---------------------------------------------------------------------------
// Module helpers
// ---------------------------------------------------------------------------

/** Tool op -> event log type. Keeping the map here avoids a second switch in each surface. */
function eventTypeFor(op: string): Parameters<typeof submitBlueprintChange>[0]['type'] {
  switch (op) {
    case 'set_layers':
      return 'blueprint.layers_set';
    case 'upsert_brick':
      return 'blueprint.brick_upserted';
    case 'remove_brick':
      return 'blueprint.brick_removed';
    case 'upsert_sibling':
      return 'blueprint.sibling_upserted';
    case 'remove_sibling':
      return 'blueprint.sibling_removed';
    case 'set_edge':
    case 'remove_edge':
      return 'blueprint.edge_set';
    case 'define_contract':
      return 'contract.defined';
    default:
      return 'blueprint.brick_upserted';
  }
}

/** Has the on-disk spec drifted from the frozen hash? (Read-only; never mutates.) */
function specDrifted(rootDir: string, contract: Contract): boolean {
  if (contract.status !== 'frozen' || contract.spec_hash === undefined) return false;
  const absolute = resolveSpecPath(rootDir, contract.spec_path);
  if (absolute === null) return true;
  try {
    return computeSpecHash(absolute) !== contract.spec_hash;
  } catch {
    return true;
  }
}

/** Map one folded report to the snake_case inspection shape (mirrors the event payload). */
function toInspectedReport(report: ReportedReceipt): InspectedReport {
  return {
    seq: report.seq,
    ts: report.ts,
    brick_id: report.brickId,
    kind: report.kind,
    message: report.message,
    commit: report.commit,
    self_check: report.selfCheck,
    session_id: report.sessionId,
    directive_id: report.directiveId,
    consumed: report.consumed,
    consumed_by_seq: report.consumedBySeq,
  };
}
