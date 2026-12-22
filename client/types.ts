/**
 * `client/types.ts` — the client-side view of the host contract.
 *
 * These types are **transcribed from the host**, never re-declared with new semantics:
 * `GET /api/dsh-bricks/state` is `BricksService.getState()` (`host/service.ts`), and the domain
 * entities are the core model. Importing the core model types directly (type-only, erased at build
 * time) is deliberate: a hand-copied DTO would be a second truth that silently drifts the moment the
 * engine adds a field.
 *
 * Why not import `host/service.ts` / `host/http.ts` for these? Those modules reach for `node:fs`,
 * `node:path` and `child_process`; a browser bundle must never touch them. The core model is pure
 * data, so a `import type` is erased by esbuild and leaves zero runtime dependency.
 *
 * @module client/types
 */

import type { Blueprint, Brick, Contract, Edge, Layer, Sibling } from '../core/model.ts';

export type { Blueprint, Brick, Contract, Edge, Layer, Sibling };

/** `BrickStatus` / `ContractStatus` / `SiblingProtocol`, as wire strings. */
export type BrickStatus = Brick['status'];
export type ContractStatus = Contract['status'];
export type SiblingProtocol = Sibling['protocol'];
export type EditMode = 'direct' | 'proposal-on-breaking' | 'proposal-always';

/** One brick's runtime binding record (`.dsh-bricks/.dsh-brick/runtime/bindings.json`). */
export interface BindingRecord {
  readonly workspace_id: string | null;
  readonly supervisor_session_id: string | null;
  readonly write_guard_unlocked_until: string | null;
  readonly write_guard_unlocked_by: string | null;
}

export interface BindingsFile {
  readonly master_session_id: string | null;
  readonly bricks: Readonly<Record<string, BindingRecord>>;
}

/** A pending approval observed on a bound supervisor session. */
export interface PendingApproval {
  readonly id: string;
  readonly brickId: string;
  readonly sessionId: string;
  readonly toolName?: string | null;
  readonly callId?: string | null;
  readonly reason?: string | null;
  readonly askedAt: string;
}

/** A pending user question observed on a bound supervisor session. */
export interface PendingQuestion {
  readonly id: string;
  readonly brickId: string;
  readonly sessionId: string;
  readonly askedAt: string;
}

/** Live supervisor activity aggregated from session events. */
export interface SupervisorActivity {
  readonly sessionId: string;
  readonly brickId?: string | null;
  readonly state: 'running' | 'idle' | 'unknown';
  readonly lastEventAt?: string | null;
  readonly summary?: string | null;
}

/**
 * One entry of a proposal's `preview.diff.changes` (shape owned by `core/diff.ts`).
 *
 * Transcribed field-for-field from `core/diff.ts`'s `BlueprintChange`; `client/` never imports `core/`
 * at runtime, so this is a *view* mirror, not a re-export.
 */
export interface BlueprintDiffChange {
  readonly kind: string;
  readonly entityId: string;
  readonly fields: readonly string[];
  readonly destructive: boolean;
  readonly reason?: string;
}

/**
 * The structured diff `core/diff.ts` attaches to a proposal's preview (g-016).
 *
 * Every collection is optional: a proposal written by an older/leaner host must still be *readable*,
 * so the UI degrades with an explicit sentence instead of rendering an empty box. The index signature
 * keeps old fixtures (`diff: {}`) assignable while typed access stays checked for the known keys.
 */
export interface BlueprintDiff {
  readonly fromRevision?: number;
  readonly toRevision?: number;
  readonly changes?: readonly BlueprintDiffChange[];
  readonly destructive?: boolean;
  readonly destructiveChanges?: readonly BlueprintDiffChange[];
  readonly addedBrickIds?: readonly string[];
  readonly removedBrickIds?: readonly string[];
  readonly modifiedBrickIds?: readonly string[];
  readonly addedSiblingIds?: readonly string[];
  readonly removedSiblingIds?: readonly string[];
  readonly modifiedSiblingIds?: readonly string[];
  readonly addedEdgeIds?: readonly string[];
  readonly removedEdgeIds?: readonly string[];
  readonly modifiedEdgeIds?: readonly string[];
  readonly addedLayerIds?: readonly string[];
  readonly removedLayerIds?: readonly string[];
  readonly modifiedLayerIds?: readonly string[];
  readonly addedContractIds?: readonly string[];
  readonly removedContractIds?: readonly string[];
  readonly modifiedContractIds?: readonly string[];
  readonly breakingContractIds?: readonly string[];
  readonly affectedBrickIds?: readonly string[];
  readonly [key: string]: unknown;
}

export interface ProposalPreview {
  /** Absent only for a hand-written or very old proposal; the UI must still answer, not go blank. */
  readonly diff?: BlueprintDiff | null | undefined;
  readonly driftedBrickIds: readonly string[];
  readonly invalidatedSiblingMocks: readonly {
    readonly siblingId: string;
    readonly mockPath: string;
    readonly contractIds: readonly string[];
  }[];
}

/** A pending (or decided) blueprint-change proposal. */
export interface Proposal {
  readonly schema_version: 1;
  readonly id: string;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly edit_mode: EditMode;
  readonly base_revision: number;
  readonly created_at: string;
  readonly created_by: { readonly kind: string };
  readonly updated_at: string;
  readonly title: string;
  readonly note?: string;
  readonly blueprint: Blueprint;
  readonly preview: ProposalPreview;
  /**
   * The blueprint as of `base_revision`, captured at creation. Present so the *browser* can show how
   * far the proposal has drifted without a second round-trip, and so the approval check has a base
   * to diff against. Absent on proposals written before the field existed.
   */
  readonly base_snapshot?: Blueprint;
  readonly decided_at?: string;
  readonly decision_note?: string;
  readonly applied_revision?: number;
}

/** Where a proposal actually landed, as returned by the approve route (g-019). */
export interface ProposalDrift {
  readonly proposal_base_revision: number;
  readonly applied_on_revision: number;
  readonly drift_span: number;
  readonly stale: boolean;
  readonly base_snapshot: boolean;
}

export interface WriteGuardConfig {
  readonly enabled: boolean;
  readonly allow_paths: readonly string[];
}

export interface BricksConfig {
  readonly schema_version: 1;
  readonly edit_mode: EditMode;
  readonly write_guard: WriteGuardConfig;
  readonly supervisor: { readonly default_agent_preset: string | null; readonly auto_init_dsh_graph: boolean };
  readonly registry: { readonly local_dir: string };
  readonly integration: { readonly allow_workspace_link_on_release: boolean };
}

/** The exact body of `GET /api/dsh-bricks/state`. */
export interface BricksState {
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
   * Contract id → is its on-disk spec drifted from the frozen hash?
   *
   * Additive host field (`BricksService.getState()`), computed read-only from files already on disk.
   * Optional here so an older host that does not send it still type-checks; the UI treats absence as
   * "no drift information" rather than "no drift".
   */
  readonly contractDrift?: Readonly<Record<string, boolean>> | undefined;
  /**
   * g-033: dsh-graph handoff projection. Optional so an older host that does not send it still
   * type-checks; absence means "no Graph information", never "Graph is fine".
   */
  readonly graph?: {
    readonly master: {
      readonly graph_dir_present: boolean;
      readonly graph_project_present: boolean;
      readonly supervisor_session: string | null;
      readonly master_session: string | null;
      readonly signal: 'claimed' | 'unclaimed' | 'absent';
      readonly supervisor_claimed_event: boolean;
      readonly reason: string;
    };
    readonly bricks: Readonly<
      Record<
        string,
        {
          readonly brickId: string;
          readonly required: boolean;
          readonly master_signal: 'claimed' | 'unclaimed' | 'absent';
          readonly graph_dir_present: boolean;
          readonly supervisor_session: string | null;
          readonly bound_session: string | null;
          readonly state: 'not-required' | 'claimed' | 'unclaimed' | 'binding-inconsistent';
          readonly warning: string | null;
          readonly ready_without_claim: boolean;
        }
      >
    >;
  } | undefined;
}

/** The error body every failed route returns (`host/errors.ts`). */
export interface BricksErrorBody {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/** One SSE frame after parsing: `event:` name + JSON `data:`. */
export interface BricksEvent {
  readonly type: string;
  readonly at?: string;
  readonly revision?: number;
  readonly brickId?: string | null;
  readonly payload?: Readonly<Record<string, unknown>>;
}

/** A verification report (`POST /verify`). */
export interface VerifyReport {
  readonly ok: boolean;
  readonly mode: 'mock' | 'live';
  readonly blueprintRevision: number;
  readonly summary: string;
  readonly contracts: readonly {
    readonly contractId: string;
    readonly provider: string;
    readonly ok: boolean;
    readonly specHashOk: boolean;
    readonly exitCode: number | null;
    readonly reason?: string | null;
  }[];
  readonly mocks: readonly {
    readonly siblingId: string;
    readonly ok: boolean;
    readonly strategy?: string | null;
    readonly exitCode?: number | null;
    readonly reason?: string | null;
  }[];
}

/** One brick's entry in `bricks.lock.json`. */
export interface BrickLockEntry {
  readonly kind: string;
  readonly version: string;
  readonly commit: string | null;
  readonly mount_to?: string;
  readonly artifact_sha256?: string;
  readonly contracts?: Readonly<Record<string, { readonly version: string; readonly spec_hash?: string }>>;
}

/** One sibling's entry in `bricks.lock.json`. */
export interface SiblingLockEntry {
  readonly kind: string;
  readonly protocol: string;
  readonly endpoint_env?: string | null;
  readonly mock_strategy?: string | null;
  /** Present only when the mock was verified in this run; `null` under `sibling_mode: 'live'`. */
  readonly mock_sha256?: string | null;
  /** `false` when no mock was verified (live mode, `verify:false`, or a failed mock). */
  readonly mock_verified?: boolean;
  readonly contracts?: Readonly<Record<string, { readonly version: string; readonly spec_hash?: string }>>;
}

/** `bricks.lock.json` snapshot. */
export interface BricksLock {
  readonly schema_version: 1;
  readonly generated_at: string;
  readonly blueprint_revision: number;
  readonly structure_version: string;
  readonly release: boolean;
  readonly bricks: Readonly<Record<string, BrickLockEntry>>;
  readonly siblings: Readonly<Record<string, SiblingLockEntry>>;
  readonly integration_verify?: {
    readonly command?: string | null;
    readonly sibling_mode?: string;
    readonly exit_code?: number | null;
    readonly verified_at?: string;
  };
}

/** `POST /integrate` result. */
export interface IntegrateResult {
  readonly ok: boolean;
  readonly release?: boolean;
  readonly siblingMode?: 'mock' | 'live';
  readonly bricks?: readonly { readonly brickId: string; readonly mode?: string; readonly mountTo?: string }[];
  readonly failures?: readonly { readonly code: string; readonly subject: string; readonly message: string }[];
  readonly lock?: BricksLock | null;
}

/** `POST /bricks/:id/write-guard` result. */
export interface WriteGuardResult {
  readonly brickId?: string;
  readonly enabled?: boolean;
  readonly unlockedUntil?: string | null;
  readonly [key: string]: unknown;
}

/**
 * The lock-vs-working-copy comparison the Integration panel renders.
 *
 * Computed on the client from `bricks.lock.json` (carried in the last integrate result) plus the
 * live blueprint, because the host exposes no dedicated lock-diff route — see
 * {@link computeLockComparison} for why that is honest rather than a gap being papered over.
 */
export interface LockComparisonRow {
  readonly id: string;
  readonly title: string;
  readonly version: string;
  readonly lockedVersion: string | null;
  readonly status: 'in-sync' | 'version-drift' | 'stale' | 'unlocked';
}

/** A layout.json-shaped view order (local UI only; never bumps `revision`). */
export interface LayerLayout {
  readonly layerId: string;
  readonly brickIds: readonly string[];
}
