/**
 * Closed-set lifecycle state machines and the Contract-Before-Dispatch gate.
 *
 * Sources of truth (never duplicated by hand — derived from `core/model.ts`):
 * - `BRICK_STATUSES` / `CONTRACT_STATUSES` are the closed sets.
 * - `BRICK_TRANSITIONS` / `CONTRACT_TRANSITIONS` below are the only edges; every check here
 *   is a pure function with **zero side effects**: illegal transitions throw
 *   `BricksError('INVALID_TRANSITION')` without touching the filesystem or the caller's object.
 */

import { BricksError } from './errors.ts';
import {
  BRICK_STATUSES,
  CONTRACT_STATUSES,
  type Blueprint,
  type BrickStatus,
  type Contract,
  type ContractStatus,
  type Edge,
  type Sibling,
} from './model.ts';

// ---------------------------------------------------------------------------
// Brick lifecycle (DESIGN.md §3.1)
// ---------------------------------------------------------------------------

/**
 * Legal Brick transitions — an exact transcription of the DESIGN.md §3.1 closed edge set.
 *
 * Do not add edges that §3.1 does not draw: `published` is terminal (`brick_publish` is the last
 * lifecycle step), and only `scaffolded` / `active` / `verifying` may enter `blocked`.
 * Recovery (`blocked -> X`) is *not* enumerated here: it is validated against the recorded
 * `blocked_from` origin instead (see {@link assertBrickTransition}).
 */
export const BRICK_TRANSITIONS: Readonly<Record<BrickStatus, readonly BrickStatus[]>> = {
  proposed: ['scaffolded', 'archived'],
  scaffolded: ['active', 'blocked'],
  active: ['verifying', 'drifted', 'blocked'],
  verifying: ['ready', 'active', 'blocked'],
  ready: ['integrated', 'published', 'drifted', 'archived'],
  integrated: ['published', 'drifted'],
  published: [],
  drifted: ['active'],
  // Terminal-by-default for archival; an archived brick is re-provisioned, not silently revived.
  archived: [],
  // Recovery targets are resolved dynamically against blocked_from.
  blocked: [],
};

/** Statuses whose code lives in `bricks/<id>/**` and therefore can drift / be written-guarded. */
export const POST_SCAFFOLD_BRICK_STATUSES: readonly BrickStatus[] = [
  'scaffolded',
  'active',
  'verifying',
  'ready',
  'integrated',
  'published',
  'drifted',
  'blocked',
];

/** Consumer statuses that a breaking upstream contract change must knock into `drifted`. */
export const DRIFTABLE_BRICK_STATUSES: readonly BrickStatus[] = ['active', 'ready', 'integrated'];

/** Statuses in which a brick may legally enter `blocked` with a reason. */
export const BLOCKABLE_BRICK_STATUSES: readonly BrickStatus[] = BRICK_STATUSES.filter(
  (s) => BRICK_TRANSITIONS[s].includes('blocked'),
);

/**
 * Legal recovery targets when leaving `blocked`.
 *
 * Strict semantics: recovery must return to the *recorded* `blocked_from`. Without a recorded
 * origin we cannot prove legality, so recovery is refused (fail closed) rather than guessing —
 * the projection can always supply it because every `blocked` entry writes `blocked_from`.
 */
export function legalRecoveryTargets(blockedFrom: BrickStatus | undefined | null): readonly BrickStatus[] {
  if (blockedFrom === undefined || blockedFrom === null) return [];
  const origins = BRICK_STATUSES.filter((s) => BRICK_TRANSITIONS[s].includes('blocked'));
  return origins.includes(blockedFrom) ? [blockedFrom] : [];
}

export interface BrickTransitionInput {
  readonly from: BrickStatus;
  readonly to: BrickStatus;
  /** Required when `to === 'blocked'`; ignored otherwise. */
  readonly reason?: string | undefined;
  /** Recorded origin status, used to validate `blocked -> ?` recovery. */
  readonly blockedFrom?: BrickStatus | undefined;
}

export interface BrickTransitionResult {
  readonly from: BrickStatus;
  readonly to: BrickStatus;
  /** Status recorded in `blocked_from` (only when entering `blocked`). */
  readonly blockedFrom: BrickStatus | null;
  /** Status recorded in `resumed_from` (only when recovering from `blocked`). */
  readonly resumedFrom: BrickStatus | null;
  readonly reason: string | null;
}

function assertKnownBrickStatus(status: unknown, label: string): asserts status is BrickStatus {
  if (typeof status !== 'string' || !(BRICK_STATUSES as readonly string[]).includes(status)) {
    throw new BricksError('INVALID_INPUT', `Unknown ${label} "${String(status)}".`, {
      status,
      allowed: BRICK_STATUSES,
    });
  }
}

/**
 * Pure validation + normalization of a Brick status transition.
 * Throws `BricksError('INVALID_TRANSITION')` for anything not in the closed transition table.
 */
export function assertBrickTransition(input: BrickTransitionInput): BrickTransitionResult {
  const { from, to } = input;
  assertKnownBrickStatus(from, 'brick status');
  assertKnownBrickStatus(to, 'brick target status');

  if (from === to) {
    throw new BricksError('INVALID_TRANSITION', `Brick is already in status "${from}".`, {
      from,
      to,
    });
  }

  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

  if (to === 'blocked') {
    if (reason.length === 0) {
      throw new BricksError(
        'INVALID_TRANSITION',
        'Entering "blocked" requires a non-empty reason so the origin status can be recorded.',
        { from, to, reason: input.reason },
      );
    }
    const allowed = BRICK_TRANSITIONS[from].includes('blocked');
    if (!allowed) {
      throw new BricksError('INVALID_TRANSITION', `Illegal brick transition "${from}" -> "blocked".`, {
        from,
        to,
        allowed: BRICK_TRANSITIONS[from],
      });
    }
    return { from, to, blockedFrom: from, resumedFrom: null, reason };
  }

  if (from === 'blocked') {
    const targets = legalRecoveryTargets(input.blockedFrom);
    if (!targets.includes(to)) {
      throw new BricksError(
        'INVALID_TRANSITION',
        input.blockedFrom === undefined || input.blockedFrom === null
          ? `Recovering a blocked brick requires its recorded blocked_from origin (attempted "${to}").`
          : `Blocked brick recorded blocked_from "${input.blockedFrom}" and must recover to that status, not "${to}".`,
        { from, to, blockedFrom: input.blockedFrom ?? null, allowed: targets },
      );
    }
    return { from, to, blockedFrom: null, resumedFrom: from, reason: reason.length > 0 ? reason : null };
  }

  const allowed = BRICK_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new BricksError('INVALID_TRANSITION', `Illegal brick transition "${from}" -> "${to}".`, {
      from,
      to,
      allowed,
    });
  }

  return { from, to, blockedFrom: null, resumedFrom: null, reason: reason.length > 0 ? reason : null };
}

/** Non-throwing companion of {@link assertBrickTransition}. */
export function canTransitionBrick(input: BrickTransitionInput): boolean {
  try {
    assertBrickTransition(input);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Contract lifecycle (DESIGN.md §3.2)
// ---------------------------------------------------------------------------

export const CONTRACT_TRANSITIONS: Readonly<Record<ContractStatus, readonly ContractStatus[]>> = {
  draft: ['frozen', 'deprecated'],
  frozen: ['breaking', 'deprecated'],
  breaking: ['frozen', 'deprecated'],
  deprecated: ['frozen'],
};

export interface ContractTransitionInput {
  readonly from: ContractStatus;
  readonly to: ContractStatus;
}

export function assertContractTransition(
  input: ContractTransitionInput,
): { readonly from: ContractStatus; readonly to: ContractStatus } {
  const { from, to } = input;
  if (
    typeof from !== 'string' ||
    !(CONTRACT_STATUSES as readonly string[]).includes(from) ||
    typeof to !== 'string' ||
    !(CONTRACT_STATUSES as readonly string[]).includes(to)
  ) {
    throw new BricksError('INVALID_INPUT', `Unknown contract status transition.`, {
      from,
      to,
      allowed: CONTRACT_STATUSES,
    });
  }
  if (from === to) {
    throw new BricksError('INVALID_TRANSITION', `Contract is already in status "${from}".`, {
      from,
      to,
    });
  }
  const allowed = CONTRACT_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new BricksError('INVALID_TRANSITION', `Illegal contract transition "${from}" -> "${to}".`, {
      from,
      to,
      allowed,
    });
  }
  return { from, to };
}

export function canTransitionContract(input: ContractTransitionInput): boolean {
  try {
    assertContractTransition(input);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Contract-Before-Dispatch (DESIGN.md §4.1 gate #3)
// ---------------------------------------------------------------------------

export interface ContractDispatchBlock {
  readonly contractId: string;
  readonly status: ContractStatus;
  readonly specPath: string;
  readonly reason:
    | 'not-frozen'
    | 'missing-spec-hash'
    | 'spec-file-missing'
    | 'spec-hash-mismatch';
  readonly edgeIds: readonly string[];
  /** `provider` when the brick owns the contract, `consumer` when it depends on it, `both`. */
  readonly role: 'provider' | 'consumer' | 'both';
  readonly siblingId: string | null;
  readonly message: string;
}

export interface MockAlignmentReminder {
  readonly siblingId: string;
  readonly mockPath: string;
  readonly contractIds: readonly string[];
  readonly verifyCmd: string | null;
  readonly message: string;
}

export interface ContractDispatchReport {
  readonly brickId: string;
  readonly dispatchable: boolean;
  readonly blocks: readonly ContractDispatchBlock[];
  /** Only siblings that both provide a related contract *and* declare a mock. Empty when none. */
  readonly mockReminders: readonly MockAlignmentReminder[];
  /** Related contracts that passed every gate. */
  readonly readyContractIds: readonly string[];
}

export interface ContractDispatchOptions {
  /**
   * Optional hook returning the real on-disk `spec_hash` for a contract, enabling the
   * "spec file drift" half of the gate. Pure callers (and `storage` validation) omit it.
   * Must return `null` when the spec file is absent/unreadable.
   */
  readonly readSpecHash?: ((contract: Contract) => string | null) | undefined;
}

function normalizeSpecHash(value: string | undefined): string {
  if (value === undefined) return '';
  const trimmed = value.trim();
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length).toLowerCase() : trimmed.toLowerCase();
}

/**
 * Evaluate whether `brickId` may be dispatched to development, i.e. whether every contract on
 * every edge touching it (as provider *or* consumer, internal Brick -> Brick and Brick -> Sibling)
 * is `frozen` with an intact `spec_hash`.
 *
 * Pure: never throws on a merely-undispatchable brick (returns a structured report); throws
 * `BricksError('INVALID_INPUT')` only for an unknown brick. Callers that want fail-closed
 * behaviour should use {@link assertContractsFrozenForDispatch}.
 *
 * Sibling / mock are **optional**: with zero siblings the report has no reminders; a sibling
 * without `mock` produces no reminder and never blocks dispatch.
 */
export function evaluateContractDispatch(
  blueprint: Blueprint,
  brickId: string,
  options: ContractDispatchOptions = {},
): ContractDispatchReport {
  const brick = blueprint.bricks.find((b) => b.id === brickId);
  if (!brick) {
    throw new BricksError('INVALID_INPUT', `Cannot dispatch unknown brick "${brickId}".`, { brickId });
  }

  const contractById = new Map(blueprint.contracts.map((c) => [c.id, c] as const));
  const siblingById = new Map(blueprint.siblings.map((s) => [s.id, s] as const));

  const related = new Map<string, string[]>(); // contractId -> edge ids
  const relatedSiblingIds = new Set<string>();
  for (const edge of blueprint.edges) {
    if (edge.from !== brickId && edge.to !== brickId) continue;
    const ids = related.get(edge.contract_id);
    if (ids) ids.push(edge.id);
    else related.set(edge.contract_id, [edge.id]);
    const otherEnd = edge.from === brickId ? edge.to : edge.from;
    if (siblingById.has(otherEnd)) relatedSiblingIds.add(otherEnd);
    if (siblingById.has(edge.from)) relatedSiblingIds.add(edge.from);
  }
  const blocks: ContractDispatchBlock[] = [];
  const readyContractIds: string[] = [];
  const siblingReminderContracts = new Map<string, string[]>();

  for (const [contractId, edgeIds] of related) {
    const contract = contractById.get(contractId);
    const role: 'provider' | 'consumer' | 'both' =
      contract !== undefined && contract.provider === brickId ? 'provider' : 'consumer';
    const providerSibling = contract ? siblingById.get(contract.provider) : undefined;
    const siblingId = providerSibling ? providerSibling.id : null;

    if (!contract) {
      blocks.push({
        contractId,
        status: 'draft',
        specPath: '',
        reason: 'not-frozen',
        edgeIds,
        role,
        siblingId,
        message: `Edge ${edgeIds.join(', ')} references undeclared contract "${contractId}".`,
      });
      continue;
    }

    const fail = (block: Omit<ContractDispatchBlock, 'contractId' | 'status' | 'specPath' | 'edgeIds' | 'role' | 'siblingId'>) => {
      blocks.push({
        contractId,
        status: contract.status,
        specPath: contract.spec_path,
        edgeIds,
        role,
        siblingId,
        ...block,
      });
    };

    if (contract.status !== 'frozen') {
      fail({
        reason: 'not-frozen',
        message: `Contract "${contractId}" is in status "${contract.status}"; only "frozen" contracts may be dispatched against.`,
      });
      continue;
    }

    if (!normalizeSpecHash(contract.spec_hash)) {
      fail({
        reason: 'missing-spec-hash',
        message: `Contract "${contractId}" is frozen but has no spec_hash; freeze it before dispatching.`,
      });
      continue;
    }

    if (options.readSpecHash) {
      const actual = options.readSpecHash(contract);
      if (actual === null) {
        fail({
          reason: 'spec-file-missing',
          message: `Contract "${contractId}" spec file "${contract.spec_path}" is missing on disk.`,
        });
        continue;
      }
      if (normalizeSpecHash(actual) !== normalizeSpecHash(contract.spec_hash)) {
        fail({
          reason: 'spec-hash-mismatch',
          message: `Contract "${contractId}" spec file "${contract.spec_path}" changed since it was frozen (hash drift); re-freeze before dispatching.`,
        });
        continue;
      }
    }

    readyContractIds.push(contractId);
    if (siblingId !== null) {
      const ids = siblingReminderContracts.get(siblingId);
      if (ids) ids.push(contractId);
      else siblingReminderContracts.set(siblingId, [contractId]);
    }
  }

  // Siblings reachable through edges that carry no related contract id (defensive; normally
  // every edge has one) still qualify for a reminder when they declare a mock.
  const mockReminders: MockAlignmentReminder[] = [];
  for (const [siblingId, contractIds] of siblingReminderContracts) {
    const sibling = siblingById.get(siblingId);
    const mock = sibling?.mock;
    if (!sibling || !mock) continue; // No mock configured => nothing to align, never an error.
    mockReminders.push({
      siblingId,
      mockPath: mock.path,
      contractIds,
      verifyCmd: mock.verify_cmd ?? null,
      message: `Brick "${brickId}" depends on sibling "${siblingId}"; align and re-verify its mock at "${mock.path}"${mock.verify_cmd ? ` (\`${mock.verify_cmd}\`)` : ''}.`,
    });
  }
  for (const siblingId of relatedSiblingIds) {
    if (siblingReminderContracts.has(siblingId)) continue;
    const sibling: Sibling | undefined = siblingById.get(siblingId);
    const mock = sibling?.mock;
    if (!sibling || !mock) continue;
    mockReminders.push({
      siblingId,
      mockPath: mock.path,
      contractIds: [],
      verifyCmd: mock.verify_cmd ?? null,
      message: `Brick "${brickId}" calls sibling "${siblingId}"; align its mock at "${mock.path}".`,
    });
  }

  return {
    brickId,
    dispatchable: blocks.length === 0,
    blocks,
    mockReminders,
    readyContractIds,
  };
}

/**
 * Fail-closed Contract-Before-Dispatch gate.
 *
 * Throws `BricksError('CONTRACT_NOT_FROZEN')` (zero side effects) when any contract related to
 * `brickId` is not usable, with the full report in `details` so the Host can surface exactly
 * which sibling mock must be aligned. Returns the report when dispatch is allowed.
 */
export function assertContractsFrozenForDispatch(
  blueprint: Blueprint,
  brickId: string,
  options: ContractDispatchOptions = {},
): ContractDispatchReport {
  const report = evaluateContractDispatch(blueprint, brickId, options);
  if (report.dispatchable) return report;

  const summary = report.blocks.map((b) => `${b.contractId} (${b.reason})`).join(', ');
  throw new BricksError(
    'CONTRACT_NOT_FROZEN',
    `Contract-Before-Dispatch rejected brick "${brickId}": ${summary}. Freeze the contracts before dispatching; sibling mocks (when configured) must stay aligned.`,
    {
      brickId,
      blocks: report.blocks,
      mockReminders: report.mockReminders,
      readyContractIds: report.readyContractIds,
    },
  );
}

/** Edges touching a brick where the brick is the consumer (out-bound) or provider (in-bound). */
export function edgesTouchingBrick(blueprint: Blueprint, brickId: string): readonly Edge[] {
  return blueprint.edges.filter((e) => e.from === brickId || e.to === brickId);
}
