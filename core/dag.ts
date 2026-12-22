import {
  parseAndValidateModel,
  type Blueprint,
  type ParsedBlueprintModel,
  type ValidationDiagnostic,
} from './model.ts';
import { isValidSemver, isValidSemverRange, satisfiesSemverRange } from './semver.ts';

export interface TopologyLayerGroup {
  readonly layerId: string;
  readonly level: number;
  readonly title: string;
  readonly brickIds: readonly string[];
}

export interface TopologySummary {
  /** Layers sorted strictly ascending by level (bottom-up: L0 -> L1 -> L2 ...). */
  readonly layers: readonly TopologyLayerGroup[];
  /** Bottom-up deterministic topological order of bricks (dependencies appear before dependents). */
  readonly topologicalOrder: readonly string[];
  /** Edge IDs connecting an internal brick to a strictly lower-layer brick. */
  readonly internalEdges: readonly string[];
  /** Subset of internalEdges that skip at least one intermediate declared layer (e.g. L2 -> L0). */
  readonly crossLayerEdges: readonly string[];
  /** Edge IDs connecting an internal brick to an external sibling. */
  readonly siblingEdges: readonly string[];
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly blueprint?: Blueprint;
  readonly diagnostics: readonly ValidationDiagnostic[];
  readonly topology?: TopologySummary;
}

/**
 * Validate edge endpoints, bottom-up layering direction, unidirectional Brick -> Sibling boundary,
 * and contract provider/status/SemVer consistency against a parsed blueprint model.
 */
export function validateBlueprintRelations(
  parsed: ParsedBlueprintModel,
): ValidationDiagnostic[] {
  const diagnostics: ValidationDiagnostic[] = [];

  for (const { path: edgePath, value: edge } of parsed.indexedEdges) {
    const fromId = edge.from;
    const toId = edge.to;

    const fromBrick = fromId ? parsed.brickById.get(fromId) : undefined;
    const fromSibling = fromId ? parsed.siblingById.get(fromId) : undefined;
    const toBrick = toId ? parsed.brickById.get(toId) : undefined;
    const toSibling = toId ? parsed.siblingById.get(toId) : undefined;

    const fromIsConflicted = fromId ? parsed.conflictedEntityIds.has(fromId) : false;
    const toIsConflicted = toId ? parsed.conflictedEntityIds.has(toId) : false;

    // 1. Source endpoint check
    if (fromId) {
      if (fromSibling && !fromIsConflicted) {
        diagnostics.push({
          code: 'SIBLING_AS_EDGE_SOURCE',
          severity: 'error',
          path: `${edgePath}.from`,
          message: `Edge "${edge.id || edgePath}" cannot originate from sibling "${fromId}" (cross-building edges must be unidirectional Brick -> Sibling).`,
          details: { edgeId: edge.id, from: fromId, to: toId },
        });
      } else if (!fromBrick && !fromSibling) {
        diagnostics.push({
          code: 'MISSING_EDGE_SOURCE',
          severity: 'error',
          path: `${edgePath}.from`,
          message: `Edge "${edge.id || edgePath}" references undeclared source "${fromId}".`,
          details: { edgeId: edge.id, from: fromId },
        });
      }
    }

    // 2. Target endpoint check
    if (toId && !toBrick && !toSibling) {
      diagnostics.push({
        code: 'MISSING_EDGE_TARGET',
        severity: 'error',
        path: `${edgePath}.to`,
        message: `Edge "${edge.id || edgePath}" references undeclared target "${toId}".`,
        details: { edgeId: edge.id, to: toId },
      });
    }

    // 3. Self-loop check
    if (fromId && toId && fromId === toId) {
      diagnostics.push({
        code: 'SELF_LOOP_EDGE',
        severity: 'error',
        path: `${edgePath}.to`,
        message: `Edge "${edge.id || edgePath}" creates a self-loop on "${fromId}".`,
        details: { edgeId: edge.id, nodeId: fromId },
      });
    }

    // 4. Strictly downward internal layering check: layer(from).level > layer(to).level
    if (
      fromBrick &&
      toBrick &&
      !fromIsConflicted &&
      !toIsConflicted &&
      fromId !== toId
    ) {
      const fromLayer = parsed.layerById.get(fromBrick.value.layer);
      const toLayer = parsed.layerById.get(toBrick.value.layer);

      if (fromLayer && toLayer) {
        const fromLevel = fromLayer.value.level;
        const toLevel = toLayer.value.level;

        if (fromLevel === toLevel) {
          diagnostics.push({
            code: 'SAME_LAYER_DEPENDENCY',
            severity: 'error',
            path: `${edgePath}.to`,
            message: `Edge "${edge.id || edgePath}" violates strict bottom-up layering: "${fromId}" (layer "${fromLayer.value.id}", level ${fromLevel}) cannot depend on same-layer brick "${toId}" (layer "${toLayer.value.id}", level ${toLevel}).`,
            details: {
              edgeId: edge.id,
              from: fromId,
              to: toId,
              fromLayer: fromLayer.value.id,
              toLayer: toLayer.value.id,
              level: fromLevel,
            },
          });
        } else if (fromLevel < toLevel) {
          diagnostics.push({
            code: 'UPWARD_LAYER_DEPENDENCY',
            severity: 'error',
            path: `${edgePath}.to`,
            message: `Edge "${edge.id || edgePath}" violates strict bottom-up layering: lower-layer brick "${fromId}" (layer "${fromLayer.value.id}", level ${fromLevel}) cannot depend on higher-layer brick "${toId}" (layer "${toLayer.value.id}", level ${toLevel}).`,
            details: {
              edgeId: edge.id,
              from: fromId,
              to: toId,
              fromLayer: fromLayer.value.id,
              toLayer: toLayer.value.id,
              fromLevel,
              toLevel,
            },
          });
        }
      }
    }

    // 5. Contract reference, provider alignment, deprecation, and SemVer range check
    if (edge.contract_id) {
      const indexedContract = parsed.contractById.get(edge.contract_id);
      if (!indexedContract) {
        diagnostics.push({
          code: 'MISSING_CONTRACT',
          severity: 'error',
          path: `${edgePath}.contract_id`,
          message: `Edge "${edge.id || edgePath}" references undeclared contract "${edge.contract_id}".`,
          details: { edgeId: edge.id, contractId: edge.contract_id },
        });
      } else {
        const contract = indexedContract.value;

        if (contract.status === 'deprecated') {
          diagnostics.push({
            code: 'DEPRECATED_CONTRACT_REFERENCE',
            severity: 'error',
            path: `${edgePath}.contract_id`,
            message: `Edge "${edge.id || edgePath}" references deprecated contract "${contract.id}".`,
            details: {
              edgeId: edge.id,
              contractId: contract.id,
              contractPath: `${indexedContract.path}.status`,
            },
          });
        }

        if (toId && contract.provider && contract.provider !== toId) {
          diagnostics.push({
            code: 'CONTRACT_PROVIDER_MISMATCH',
            severity: 'error',
            path: `${edgePath}.contract_id`,
            message: `Edge "${edge.id || edgePath}" targets "${toId}", but contract "${contract.id}" is provided by "${contract.provider}" (at ${indexedContract.path}.provider).`,
            details: {
              edgeId: edge.id,
              edgeTo: toId,
              contractId: contract.id,
              contractProvider: contract.provider,
              contractPath: `${indexedContract.path}.provider`,
            },
          });
        }

        if (
          contract.version &&
          edge.version_range &&
          isValidSemver(contract.version) &&
          isValidSemverRange(edge.version_range) &&
          !satisfiesSemverRange(contract.version, edge.version_range)
        ) {
          diagnostics.push({
            code: 'CONTRACT_VERSION_MISMATCH',
            severity: 'error',
            path: `${edgePath}.version_range`,
            message: `Contract "${contract.id}" version "${contract.version}" does not satisfy edge "${edge.id || edgePath}" version_range "${edge.version_range}".`,
            details: {
              edgeId: edge.id,
              contractId: contract.id,
              contractVersion: contract.version,
              versionRange: edge.version_range,
              contractPath: `${indexedContract.path}.version`,
            },
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Compute deterministic bottom-up layer groups, edge classifications,
 * and topological order (dependencies before dependents) for a validated Blueprint.
 */
export function computeLayerTopology(blueprint: Blueprint): {
  readonly topology?: TopologySummary;
  readonly cycleDiagnostic?: ValidationDiagnostic;
} {
  const sortedLayers = [...blueprint.layers].sort((a, b) => a.level - b.level);
  const layerOrderIndex = new Map<string, number>();
  const bricksByLayer = new Map<string, string[]>();

  for (let i = 0; i < sortedLayers.length; i++) {
    const layer = sortedLayers[i]!;
    layerOrderIndex.set(layer.id, i);
    bricksByLayer.set(layer.id, []);
  }

  const brickById = new Map(blueprint.bricks.map((b) => [b.id, b] as const));
  const siblingIds = new Set(blueprint.siblings.map((s) => s.id));

  for (const brick of blueprint.bricks) {
    bricksByLayer.get(brick.layer)?.push(brick.id);
  }

  const layerGroups: TopologyLayerGroup[] = sortedLayers.map((layer) => ({
    layerId: layer.id,
    level: layer.level,
    title: layer.title,
    brickIds: bricksByLayer.get(layer.id) ?? [],
  }));

  const internalEdges: string[] = [];
  const crossLayerEdges: string[] = [];
  const siblingEdges: string[] = [];

  // Dependency graph for bottom-up topological order:
  // If edge is (from -> to), then `to` must come before `from`.
  const dependents = new Map<string, string[]>();
  const dependencyCount = new Map<string, number>();
  for (const brick of blueprint.bricks) {
    dependents.set(brick.id, []);
    dependencyCount.set(brick.id, 0);
  }

  for (const edge of blueprint.edges) {
    if (siblingIds.has(edge.to)) {
      siblingEdges.push(edge.id);
      continue;
    }

    const fromBrick = brickById.get(edge.from);
    const toBrick = brickById.get(edge.to);
    if (!fromBrick || !toBrick) {
      continue;
    }

    internalEdges.push(edge.id);
    const fromIdx = layerOrderIndex.get(fromBrick.layer);
    const toIdx = layerOrderIndex.get(toBrick.layer);
    if (fromIdx !== undefined && toIdx !== undefined && fromIdx - toIdx > 1) {
      crossLayerEdges.push(edge.id);
    }

    dependents.get(toBrick.id)!.push(fromBrick.id);
    dependencyCount.set(fromBrick.id, (dependencyCount.get(fromBrick.id) ?? 0) + 1);
  }

  // Kahn's algorithm ordered by ascending layer level, then blueprint declaration order
  const declarationOrder = new Map(blueprint.bricks.map((b, idx) => [b.id, idx] as const));
  const compareBricks = (aId: string, bId: string): number => {
    const aBrick = brickById.get(aId)!;
    const bBrick = brickById.get(bId)!;
    const aRank = layerOrderIndex.get(aBrick.layer) ?? 0;
    const bRank = layerOrderIndex.get(bBrick.layer) ?? 0;
    if (aRank !== bRank) return aRank - bRank;
    return (declarationOrder.get(aId) ?? 0) - (declarationOrder.get(bId) ?? 0);
  };

  const readyQueue = blueprint.bricks
    .map((b) => b.id)
    .filter((id) => (dependencyCount.get(id) ?? 0) === 0)
    .sort(compareBricks);

  const topologicalOrder: string[] = [];
  while (readyQueue.length > 0) {
    const current = readyQueue.shift()!;
    topologicalOrder.push(current);

    for (const dependent of dependents.get(current) ?? []) {
      const nextCount = (dependencyCount.get(dependent) ?? 1) - 1;
      dependencyCount.set(dependent, nextCount);
      if (nextCount === 0) {
        readyQueue.push(dependent);
        readyQueue.sort(compareBricks);
      }
    }
  }

  if (topologicalOrder.length !== blueprint.bricks.length) {
    return {
      cycleDiagnostic: {
        code: 'DEPENDENCY_CYCLE',
        severity: 'error',
        path: 'edges',
        message: 'Dependency graph contains a cycle; topological ordering failed.',
      },
    };
  }

  return {
    topology: {
      layers: layerGroups,
      topologicalOrder,
      internalEdges,
      crossLayerEdges,
      siblingEdges,
    },
  };
}

/**
 * Primary offline entry point for validating a blueprint object.
 *
 * - Pure TypeScript, zero DSH runtime dependencies, zero side effects.
 * - Never executes any shell commands declared in the blueprint.
 * - Returns structured diagnostics with exact field paths on any violation.
 */
export function validateBlueprint(input: unknown): ValidationResult {
  const parsed = parseAndValidateModel(input);
  const relationDiagnostics = validateBlueprintRelations(parsed);
  const diagnostics: ValidationDiagnostic[] = [...parsed.diagnostics, ...relationDiagnostics];
  // g-035: warnings are advisory (e.g. a recompilable build_cmd that reaches into the parent
  // building). They do not make the blueprint invalid; the hard refusal happens in the
  // integration gate (CROSS_BUILD_DEPENDENCY) and `brick_validate` surfaces them as warnings.
  const errors = diagnostics.filter((d) => d.severity === 'error');

  if (errors.length > 0 || !parsed.blueprint) {
    return {
      valid: false,
      diagnostics: diagnostics.filter((d) => d.severity === 'error' || !parsed.blueprint),
    };
  }

  const { topology, cycleDiagnostic } = computeLayerTopology(parsed.blueprint);
  if (cycleDiagnostic || !topology) {
    return {
      valid: false,
      diagnostics: cycleDiagnostic ? [cycleDiagnostic] : diagnostics,
    };
  }

  return {
    valid: true,
    blueprint: parsed.blueprint,
    diagnostics,
    topology,
  };
}
