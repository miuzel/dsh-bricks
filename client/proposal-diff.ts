/**
 * `client/proposal-diff.ts` — turn a proposal's `preview.diff` into something a human can decide on.
 *
 * **Why this module exists (g-016).** The proposal panel used to render only "based on revision N" plus
 * two optional chips, so the person approving a Human-Gate decision could not see *what* would change
 * or whether it was dangerous — the Master had written a complete `preview.diff` all along and nobody
 * displayed it. A gate whose information never reaches the decider is a rubber stamp.
 *
 * Two-layer answer, because three pending proposals each carrying a diff must not push the canvas off
 * screen:
 *
 * - {@link summarizeProposalDiff} produces the **glanceable** band — revision span, destructive verdict,
 *   and a tally per entity category. It is always visible.
 * - {@link describeProposalChanges} produces the **readable** rows — one row per change with localized
 *   category, entity, affected fields and (for destructive changes) the Master's reason. Rows live
 *   inside a collapsed `<details>`, so the reader opts in to the detail; the dangerous ones are named
 *   in the always-visible summary line.
 *
 * Pure and React-free on purpose: it is unit-testable without a renderer, and the component stays a thin
 * projection of these two functions.
 *
 * The translation contract is data-shaped: every label the module emits is a
 * `{ key, params }` pair resolved by the caller's `t`, so nothing here captures a language.
 *
 * @module client/proposal-diff
 */

import type { BlueprintDiff, BlueprintDiffChange } from './types.ts';

/** A pending translation: the caller resolves it against the live locale. */
export interface LabelRef {
  readonly key: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

/** The six entity categories a diff can touch. */
export type DiffEntity = 'brick' | 'sibling' | 'edge' | 'layer' | 'contract' | 'structure' | 'integration';

/** What kind of move a row describes, regardless of entity. */
export type DiffAction = 'added' | 'removed' | 'modified';

export interface DiffTally {
  readonly entity: DiffEntity;
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  /** How many of this category's rows are destructive. */
  readonly destructive: number;
}

/** The always-visible summary band. */
export interface ProposalDiffSummary {
  /** `true` when the diff could not be read at all (null/undefined/not an object). */
  readonly unavailable: boolean;
  /** `true` when the diff parsed but changes nothing (a no-op proposal). */
  readonly empty: boolean;
  readonly fromRevision: number | null;
  readonly toRevision: number | null;
  readonly destructive: boolean;
  readonly totalChanges: number;
  readonly destructiveCount: number;
  /** Non-zero tallies only, in a stable category order. */
  readonly tallies: readonly DiffTally[];
  /**
   * Ids named in the destructive half of the diff, deduplicated and in first-seen order. This is the
   * "what is dangerous" line: it names entities without opening the detail list.
   */
  readonly destructiveEntityIds: readonly string[];
  /** Contracts that were frozen/breaking before and are touched destructively. */
  readonly breakingContractIds: readonly string[];
}

/** One readable row inside the detail list. */
export interface ProposalChangeRow {
  readonly key: string;
  readonly kind: string;
  readonly entity: DiffEntity;
  readonly action: DiffAction;
  readonly entityId: string;
  readonly fields: readonly string[];
  readonly destructive: boolean;
  /** The Master's own justification, verbatim (kept untranslated: it is data, not UI copy). */
  readonly reason: string | null;
  readonly categoryLabel: LabelRef;
  readonly actionLabel: LabelRef;
}

/** The full readable projection: summary + rows. */
export interface ProposalDiffDescription {
  readonly summary: ProposalDiffSummary;
  readonly rows: readonly ProposalChangeRow[];
}

const ENTITY_ORDER: readonly DiffEntity[] = ['brick', 'sibling', 'edge', 'layer', 'contract', 'structure', 'integration'];

/**
 * Map `BlueprintChangeKind` → `[entity, action]`.
 *
 * Written as an explicit switch (not a `startsWith` heuristic) so an unknown kind from a future core
 * fails *visibly* here instead of being silently folded into the wrong bucket.
 */
function classify(kind: string): { readonly entity: DiffEntity; readonly action: DiffAction } | null {
  switch (kind) {
    case 'brick_added': return { entity: 'brick', action: 'added' };
    case 'brick_removed': return { entity: 'brick', action: 'removed' };
    case 'brick_modified': return { entity: 'brick', action: 'modified' };
    case 'sibling_added': return { entity: 'sibling', action: 'added' };
    case 'sibling_removed': return { entity: 'sibling', action: 'removed' };
    case 'sibling_modified': return { entity: 'sibling', action: 'modified' };
    case 'edge_added': return { entity: 'edge', action: 'added' };
    case 'edge_removed': return { entity: 'edge', action: 'removed' };
    case 'edge_modified': return { entity: 'edge', action: 'modified' };
    case 'layer_added': return { entity: 'layer', action: 'added' };
    case 'layer_removed': return { entity: 'layer', action: 'removed' };
    case 'layer_modified': return { entity: 'layer', action: 'modified' };
    case 'contract_added': return { entity: 'contract', action: 'added' };
    case 'contract_removed': return { entity: 'contract', action: 'removed' };
    case 'contract_modified': return { entity: 'contract', action: 'modified' };
    case 'contract_status_changed': return { entity: 'contract', action: 'modified' };
    case 'structure_modified': return { entity: 'structure', action: 'modified' };
    case 'integration_modified': return { entity: 'integration', action: 'modified' };
    default: return null;
  }
}

function isChange(value: unknown): value is BlueprintDiffChange {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.kind === 'string' && typeof candidate.entityId === 'string';
}

/** Coerce an unknown id list to strings, dropping non-strings and empties. */
function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item !== '');
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function categoryLabel(entity: DiffEntity): LabelRef {
  return { key: `proposal.diff.category.${entity}` };
}

function actionLabel(action: DiffAction): LabelRef {
  return { key: `proposal.diff.action.${action}` };
}

/**
 * Read `proposal.preview.diff` into rows + a summary.
 *
 * Degradation rules (the reason the panel never goes blank):
 * - `diff` null/undefined/not an object → `unavailable: true`, zero rows;
 * - `changes` absent or empty → `empty: true`, zero rows (callers show an explicit sentence);
 * - an entry without `kind`/`entityId` is skipped rather than rendered as `undefined`;
 * - an entry with an *unknown* kind is still shown, under the raw kind, so nothing hides.
 *
 * Destructiveness is read from the entry's own `destructive` flag — **not** recomputed. The Master's
 * verdict is the authority being reviewed here; re-deriving it in the UI could disagree with what
 * `storage.ts` actually gates on.
 */
export function describeProposalChanges(diff: BlueprintDiff | null | undefined): ProposalDiffDescription {
  const unavailable = typeof diff !== 'object' || diff === null || Array.isArray(diff);
  if (unavailable) {
    return {
      summary: {
        unavailable: true,
        empty: false,
        fromRevision: null,
        toRevision: null,
        destructive: false,
        totalChanges: 0,
        destructiveCount: 0,
        tallies: [],
        destructiveEntityIds: [],
        breakingContractIds: [],
      },
      rows: [],
    };
  }

  const source = diff as Record<string, unknown>;
  const rawChanges = Array.isArray(source['changes']) ? (source['changes'] as readonly unknown[]) : [];
  const rows: ProposalChangeRow[] = [];
  for (const [index, entry] of rawChanges.entries()) {
    if (!isChange(entry)) continue;
    const mapping = classify(entry.kind);
    const fields = Array.isArray(entry.fields)
      ? entry.fields.filter((field): field is string => typeof field === 'string')
      : [];
    const entity = mapping?.entity ?? classifyEntityFallback(entry.kind);
    const action = mapping?.action ?? 'modified';
    rows.push({
      key: `${index}:${entry.kind}:${entry.entityId}`,
      kind: entry.kind,
      entity,
      action,
      entityId: entry.entityId,
      fields,
      destructive: entry.destructive === true,
      reason: typeof entry.reason === 'string' && entry.reason.trim() !== '' ? entry.reason : null,
      categoryLabel: mapping === null ? { key: 'proposal.diff.category.unknown', params: { kind: entry.kind } } : categoryLabel(entity),
      actionLabel: actionLabel(action),
    });
  }

  // -- tallies --------------------------------------------------------------
  const tallyMap = new Map<DiffEntity, { added: number; removed: number; modified: number; destructive: number }>();
  for (const row of rows) {
    const tally = tallyMap.get(row.entity) ?? { added: 0, removed: 0, modified: 0, destructive: 0 };
    tally[row.action] += 1;
    if (row.destructive) tally.destructive += 1;
    tallyMap.set(row.entity, tally);
  }
  const tallies: DiffTally[] = ENTITY_ORDER
    .filter((entity) => tallyMap.has(entity))
    .map((entity) => ({ entity, ...tallyMap.get(entity)! }));

  // -- destructive names ----------------------------------------------------
  // The destructive list is sourced from `destructiveChanges` when the host sent it (that is core's own
  // verdict), else from the flagged rows — never from both, so nothing is double counted.
  const flagged = rows.filter((row) => row.destructive);
  const declaredDestructive = Array.isArray(source['destructiveChanges'])
    ? (source['destructiveChanges'] as readonly unknown[]).filter(isChange)
    : null;
  const destructiveNames: string[] = [];
  const niceName = (change: BlueprintDiffChange): string | null => {
    if (typeof change.entityId !== 'string' || change.entityId === '' || change.entityId === '*') return null;
    return change.entityId;
  };
  for (const change of declaredDestructive ?? []) {
    const name = niceName(change);
    if (name !== null && !destructiveNames.includes(name)) destructiveNames.push(name);
  }
  for (const row of flagged) {
    if (row.entityId !== '*' && !destructiveNames.includes(row.entityId)) destructiveNames.push(row.entityId);
  }
  // A `destructive: true` verdict with no enumerable name still has to be visible as "dangerous".
  const declaredDestructiveFlag = source['destructive'] === true;
  const destructive = declaredDestructiveFlag || flagged.length > 0 || (declaredDestructive?.length ?? 0) > 0;

  return {
    summary: {
      unavailable: false,
      empty: rows.length === 0,
      fromRevision: finiteOrNull(source['fromRevision']),
      toRevision: finiteOrNull(source['toRevision']),
      destructive,
      totalChanges: rows.length,
      destructiveCount: flagged.length,
      tallies,
      destructiveEntityIds: destructiveNames,
      breakingContractIds: idList(source['breakingContractIds']),
    },
    rows,
  };
}

/**
 * Fallback bucket for a kind this build does not know: derived from the `*_<action>` suffix, else
 * `structure`. Never guessed silently — the row shows the raw kind next to the generic label.
 */
function classifyEntityFallback(kind: string): DiffEntity {
  const prefix = kind.split('_')[0]!;
  return (ENTITY_ORDER as readonly string[]).includes(prefix) ? (prefix as DiffEntity) : 'structure';
}

/**
 * Category counts as one glanceable line, e.g. `砖块 +1 / ~2`, in {@link ENTITY_ORDER}.
 *
 * Returns parts (not a joined string) so the caller's `t` resolves each category name in the active
 * language — escaping a string template here would capture the locale at call time.
 */
export function tallyParts(tally: DiffTally): readonly LabelRef[] {
  const parts: LabelRef[] = [];
  if (tally.added > 0) parts.push({ key: 'proposal.diff.tally.added', params: { count: tally.added } });
  if (tally.removed > 0) parts.push({ key: 'proposal.diff.tally.removed', params: { count: tally.removed } });
  if (tally.modified > 0) parts.push({ key: 'proposal.diff.tally.modified', params: { count: tally.modified } });
  return parts;
}

/** Fields list as text for a row; `[]` renders as the localized "no field detail" marker. */
export function fieldsLabel(row: ProposalChangeRow): LabelRef {
  return row.fields.length === 0
    ? { key: 'proposal.diff.noFields' }
    : { key: 'proposal.diff.fields', params: { fields: row.fields.join(', ') } };
}
