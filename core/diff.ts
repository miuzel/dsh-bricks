/**
 * Blueprint diffing and destructive-change classification (DESIGN.md §4.1 gates #2/#4, §5.3).
 *
 * Pure: takes two validated blueprints (or plain objects) and produces a structured change set
 * plus a `destructive` verdict that drives `edit_mode` routing in `storage.ts`.
 *
 * A change is *destructive* when it:
 * - removes a brick or a sibling (and thus every edge that touched it);
 * - removes an edge;
 * - removes a layer, or reorders layers such that the bottom-up ordering of retained layers changes;
 * - removes, renames (`spec_path` changes), or semantically widens/changes a `frozen` contract
 *   (status change away from `frozen`, version major bump, provider change, spec file swap);
 * - lowers a brick's lifecycle status below its current one in the declared order.
 */

import type { Blueprint, Brick, Contract, Edge, Layer, Sibling } from './model.ts';

export type BlueprintChangeKind =
  | 'brick_added'
  | 'brick_removed'
  | 'brick_modified'
  | 'sibling_added'
  | 'sibling_removed'
  | 'sibling_modified'
  | 'edge_added'
  | 'edge_removed'
  | 'edge_modified'
  | 'layer_added'
  | 'layer_removed'
  | 'layer_modified'
  | 'contract_added'
  | 'contract_removed'
  | 'contract_modified'
  | 'contract_status_changed'
  | 'structure_modified'
  | 'integration_modified';

export interface BlueprintChange {
  readonly kind: BlueprintChangeKind;
  readonly entityId: string;
  readonly fields: readonly string[];
  readonly destructive: boolean;
  readonly reason?: string;
}

export interface BlueprintDiff {
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly changes: readonly BlueprintChange[];
  readonly destructive: boolean;
  readonly destructiveChanges: readonly BlueprintChange[];
  readonly addedBrickIds: readonly string[];
  readonly removedBrickIds: readonly string[];
  readonly modifiedBrickIds: readonly string[];
  readonly addedSiblingIds: readonly string[];
  readonly removedSiblingIds: readonly string[];
  readonly modifiedSiblingIds: readonly string[];
  readonly addedEdgeIds: readonly string[];
  readonly removedEdgeIds: readonly string[];
  readonly modifiedEdgeIds: readonly string[];
  readonly addedLayerIds: readonly string[];
  readonly removedLayerIds: readonly string[];
  readonly modifiedLayerIds: readonly string[];
  readonly addedContractIds: readonly string[];
  readonly removedContractIds: readonly string[];
  readonly modifiedContractIds: readonly string[];
  /** Contracts that were `frozen` before and are touched destructively. */
  readonly breakingContractIds: readonly string[];
  /** Every brick that disappears or whose declared status regresses. */
  readonly affectedBrickIds: readonly string[];
}

const BRICK_STATUS_RANK: Readonly<Record<string, number>> = {
  proposed: 0,
  scaffolded: 1,
  blocked: 1,
  active: 2,
  drifted: 2,
  verifying: 3,
  ready: 4,
  integrated: 5,
  published: 6,
  archived: 7,
};

function changedFields<T extends object>(a: T, b: T): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const av = (a as Record<string, unknown>)[key];
    const bv = (b as Record<string, unknown>)[key];
    if (JSON.stringify(av) !== JSON.stringify(bv)) out.push(key);
  }
  return out.sort();
}

function idMap<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((i) => [i.id, i] as const));
}

function parseMajor(version: string): number | null {
  const m = /^(\d+)\./.exec(version);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

function isContractBreakingChange(before: Contract, after: Contract): { destructive: boolean; reason?: string } {
  if (before.status !== 'frozen') return { destructive: false };
  if (after.status !== 'frozen' && after.status !== 'breaking') {
    return { destructive: true, reason: `status ${before.status} -> ${after.status}` };
  }
  if (after.spec_path !== before.spec_path) {
    return { destructive: true, reason: `spec_path ${before.spec_path} -> ${after.spec_path}` };
  }
  if (after.provider !== before.provider) {
    return { destructive: true, reason: `provider ${before.provider} -> ${after.provider}` };
  }
  const beforeMajor = parseMajor(before.version);
  const afterMajor = parseMajor(after.version);
  if (beforeMajor !== null && afterMajor !== null && afterMajor > beforeMajor) {
    return { destructive: true, reason: `major version ${before.version} -> ${after.version}` };
  }
  // Any content-affecting field change on a frozen contract requires re-freezing => proposal.
  if (after.version !== before.version) {
    return { destructive: true, reason: `frozen version ${before.version} -> ${after.version}` };
  }
  return { destructive: false };
}

function layerOrderRegressed(before: readonly Layer[], after: readonly Layer[]): boolean {
  const beforeOrder = [...before].sort((a, b) => a.level - b.level).map((l) => l.id);
  const afterIds = new Set(after.map((l) => l.id));
  const retained = beforeOrder.filter((id) => afterIds.has(id));
  const afterOrder = [...after].sort((a, b) => a.level - b.level).map((l) => l.id).filter((id) => retained.includes(id));
  return JSON.stringify(retained) !== JSON.stringify(afterOrder);
}

/**
 * Compute a structured, order-independent diff between two blueprints.
 * `before` is the current on-disk blueprint; `after` is the candidate.
 */
export function diffBlueprints(before: Blueprint, after: Blueprint): BlueprintDiff {
  const changes: BlueprintChange[] = [];
  const breakingContracts: string[] = [];

  const beforeBricks = idMap(before.bricks);
  const afterBricks = idMap(after.bricks);
  const beforeSiblings = idMap(before.siblings);
  const afterSiblings = idMap(after.siblings);
  const beforeEdges = idMap(before.edges);
  const afterEdges = idMap(after.edges);
  const beforeLayers = idMap(before.layers);
  const afterLayers = idMap(after.layers);
  const beforeContracts = idMap(before.contracts);
  const afterContracts = idMap(after.contracts);

  const added: Record<'brick' | 'sibling' | 'edge' | 'layer' | 'contract', string[]> = {
    brick: [],
    sibling: [],
    edge: [],
    layer: [],
    contract: [],
  };
  const removed: typeof added = { brick: [], sibling: [], edge: [], layer: [], contract: [] };
  const modified: typeof added = { brick: [], sibling: [], edge: [], layer: [], contract: [] };
  const affectedBricks = new Set<string>();

  // --- bricks ---------------------------------------------------------------
  for (const [id, b] of afterBricks) {
    if (!beforeBricks.has(id)) {
      added.brick.push(id);
      changes.push({ kind: 'brick_added', entityId: id, fields: [], destructive: false });
      continue;
    }
    const prev = beforeBricks.get(id)!;
    const fields = changedFields<Brick>(prev, b);
    if (fields.length === 0) continue;
    modified.brick.push(id);
    const prevRank = BRICK_STATUS_RANK[prev.status] ?? 0;
    const nextRank = BRICK_STATUS_RANK[b.status] ?? 0;
    const statusRegression = fields.includes('status') && nextRank < prevRank;
    if (fields.includes('status')) affectedBricks.add(id);
    changes.push({
      kind: 'brick_modified',
      entityId: id,
      fields,
      destructive: statusRegression,
      ...(statusRegression ? { reason: `status ${prev.status} -> ${b.status}` } : {}),
    });
  }
  for (const [id, b] of beforeBricks) {
    if (afterBricks.has(id)) continue;
    removed.brick.push(id);
    affectedBricks.add(id);
    changes.push({
      kind: 'brick_removed',
      entityId: id,
      fields: [],
      destructive: true,
      reason: `brick "${b.id}" removed`,
    });
  }

  // --- siblings -------------------------------------------------------------
  for (const [id, s] of afterSiblings) {
    if (!beforeSiblings.has(id)) {
      added.sibling.push(id);
      changes.push({ kind: 'sibling_added', entityId: id, fields: [], destructive: false });
      continue;
    }
    const fields = changedFields<Sibling>(beforeSiblings.get(id)!, s);
    if (fields.length === 0) continue;
    modified.sibling.push(id);
    changes.push({
      kind: 'sibling_modified',
      entityId: id,
      fields,
      destructive: fields.includes('mock') && beforeSiblings.get(id)!.mock !== undefined,
      ...(fields.includes('mock') ? { reason: 'sibling mock redefined' } : {}),
    });
  }
  for (const [id, s] of beforeSiblings) {
    if (afterSiblings.has(id)) continue;
    removed.sibling.push(id);
    changes.push({
      kind: 'sibling_removed',
      entityId: id,
      fields: [],
      destructive: true,
      reason: `sibling "${s.id}" removed`,
    });
  }

  // --- edges ----------------------------------------------------------------
  for (const [id, e] of afterEdges) {
    if (!beforeEdges.has(id)) {
      added.edge.push(id);
      changes.push({ kind: 'edge_added', entityId: id, fields: [], destructive: false });
      continue;
    }
    const fields = changedFields<Edge>(beforeEdges.get(id)!, e);
    if (fields.length === 0) continue;
    modified.edge.push(id);
    changes.push({
      kind: 'edge_modified',
      entityId: id,
      fields,
      destructive: false,
    });
  }
  for (const [id] of beforeEdges) {
    if (afterEdges.has(id)) continue;
    removed.edge.push(id);
    changes.push({ kind: 'edge_removed', entityId: id, fields: [], destructive: true, reason: `edge "${id}" removed` });
  }

  // --- layers ---------------------------------------------------------------
  for (const [id] of afterLayers) {
    if (!beforeLayers.has(id)) {
      added.layer.push(id);
      changes.push({ kind: 'layer_added', entityId: id, fields: [], destructive: false });
      continue;
    }
    const fields = changedFields<Layer>(beforeLayers.get(id)!, afterLayers.get(id)!);
    if (fields.length === 0) continue;
    modified.layer.push(id);
    changes.push({
      kind: 'layer_modified',
      entityId: id,
      fields,
      destructive: fields.includes('level'),
      ...(fields.includes('level') ? { reason: 'layer level changed' } : {}),
    });
  }
  for (const [id] of beforeLayers) {
    if (afterLayers.has(id)) continue;
    removed.layer.push(id);
    changes.push({
      kind: 'layer_removed',
      entityId: id,
      fields: [],
      destructive: true,
      reason: `layer "${id}" removed`,
    });
  }
  if (layerOrderRegressed(before.layers, after.layers) && removed.layer.length === 0) {
    changes.push({
      kind: 'layer_modified',
      entityId: '*',
      fields: ['level'],
      destructive: true,
      reason: 'bottom-up layer ordering changed',
    });
  }

  // --- contracts ------------------------------------------------------------
  for (const [id, c] of afterContracts) {
    if (!beforeContracts.has(id)) {
      added.contract.push(id);
      changes.push({ kind: 'contract_added', entityId: id, fields: [], destructive: false });
      continue;
    }
    const prev = beforeContracts.get(id)!;
    const fields = changedFields<Contract>(prev, c);
    if (fields.length === 0) continue;
    modified.contract.push(id);
    const verdict = isContractBreakingChange(prev, c);
    if (verdict.destructive) breakingContracts.push(id);
    if (fields.includes('status')) {
      changes.push({
        kind: 'contract_status_changed',
        entityId: id,
        fields: ['status'],
        destructive: verdict.destructive,
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
      });
    }
    const nonStatusFields = fields.filter((f) => f !== 'status');
    if (nonStatusFields.length > 0) {
      changes.push({
        kind: 'contract_modified',
        entityId: id,
        fields: nonStatusFields,
        destructive: verdict.destructive,
        ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
      });
    }
  }
  for (const [id] of beforeContracts) {
    if (afterContracts.has(id)) continue;
    removed.contract.push(id);
    changes.push({
      kind: 'contract_removed',
      entityId: id,
      fields: [],
      destructive: true,
      reason: `contract "${id}" removed`,
    });
  }

  // --- structure / integration ---------------------------------------------
  const structureFields = changedFields(before.structure, after.structure);
  if (structureFields.length > 0) {
    changes.push({ kind: 'structure_modified', entityId: after.structure.id, fields: structureFields, destructive: false });
  }
  if (JSON.stringify(before.integration ?? null) !== JSON.stringify(after.integration ?? null)) {
    changes.push({ kind: 'integration_modified', entityId: '*', fields: ['integration'], destructive: false });
  }

  const destructiveChanges = changes.filter((c) => c.destructive);

  return {
    fromRevision: before.revision,
    toRevision: after.revision,
    changes,
    destructive: destructiveChanges.length > 0,
    destructiveChanges,
    addedBrickIds: added.brick,
    removedBrickIds: removed.brick,
    modifiedBrickIds: modified.brick,
    addedSiblingIds: added.sibling,
    removedSiblingIds: removed.sibling,
    modifiedSiblingIds: modified.sibling,
    addedEdgeIds: added.edge,
    removedEdgeIds: removed.edge,
    modifiedEdgeIds: modified.edge,
    addedLayerIds: added.layer,
    removedLayerIds: removed.layer,
    modifiedLayerIds: modified.layer,
    addedContractIds: added.contract,
    removedContractIds: removed.contract,
    modifiedContractIds: modified.contract,
    breakingContractIds: breakingContracts,
    affectedBrickIds: [...affectedBricks].sort(),
  };
}

/**
 * Direct consumers of a contract: bricks that own an edge whose `contract_id` matches and that
 * sit strictly below/above the provider (i.e. the edge's `from` endpoint). Sibling providers are
 * never consumers.
 */
export function contractConsumers(blueprint: Blueprint, contractId: string): readonly Edge[] {
  return blueprint.edges.filter((e) => e.contract_id === contractId);
}
