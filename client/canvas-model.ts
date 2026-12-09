/**
 * `client/canvas-model.ts` — the *pure* half of the blueprint canvas.
 *
 * Everything here is a plain function over plain data: layer ordering, barycenter tidy-up, the
 * connectability rules, focus sets and hover state. Keeping them out of the React components is what
 * makes the hard invariants testable without a renderer:
 *
 * - **Bottom-up order**: layers render L0 (foundation) at the *bottom* of the visual stack, so the
 *   array handed to CSS is `level DESC` (highest layer first in DOM = visually on top).
 * - **Strict one-way edges**: an internal edge is legal only when `layer(from).level >
 *   layer(to).level`; a cross-boundary edge is legal only when it is `Brick → Sibling`. Anything else
 *   is rejected *before* it can reach the host, with a reason the UI can show.
 * - **Sibling is optional**: a structure with zero siblings is fully legal. {@link siblingWingState}
 *   encodes that so the wing can default to hidden instead of occupying canvas space.
 *
 * @module client/canvas-model
 */

import type { Blueprint, Brick, Layer, Sibling } from './types.ts';

/** Why a proposed connection is illegal. `null` means legal. */
export type ConnectionViolation =
  | 'self'
  | 'sameLayer'
  | 'upward'
  | 'siblingReverse'
  | 'duplicate'
  | 'unknownNode';

export interface NodeRef {
  readonly kind: 'brick' | 'sibling';
  readonly id: string;
}

/** One connectable endpoint (a brick's consume/provide port or a sibling's capability port). */
export interface ConnectionCandidate {
  readonly from: NodeRef;
  readonly to: NodeRef;
}

export interface LayerBand {
  readonly layer: Layer;
  readonly bricks: readonly Brick[];
}

/** Indexed lookup used by the canvas and the inspector. */
export interface BlueprintIndex {
  readonly layerById: ReadonlyMap<string, Layer>;
  readonly brickById: ReadonlyMap<string, Brick>;
  readonly siblingById: ReadonlyMap<string, Sibling>;
  readonly levelOfBrick: ReadonlyMap<string, number>;
}

export function indexBlueprint(blueprint: Blueprint | null): BlueprintIndex {
  const layerById = new Map<string, Layer>();
  const brickById = new Map<string, Brick>();
  const siblingById = new Map<string, Sibling>();
  const levelOfBrick = new Map<string, number>();
  if (blueprint !== null) {
    for (const layer of blueprint.layers) layerById.set(layer.id, layer);
    for (const brick of blueprint.bricks) brickById.set(brick.id, brick);
    for (const sibling of blueprint.siblings) siblingById.set(sibling.id, sibling);
    for (const brick of blueprint.bricks) {
      const level = layerById.get(brick.layer)?.level;
      if (level !== undefined) levelOfBrick.set(brick.id, level);
    }
  }
  return { layerById, brickById, siblingById, levelOfBrick };
}

/**
 * Group bricks into layer bands, **top layer first** so that a plain vertical stack renders L0 at the
 * bottom (the building's foundation).
 *
 * @param order optional `layout.json` view order: brick ids per layer. It only reorders *within* a
 *   band; ids missing from it keep their blueprint order (a stale layout must never hide a brick).
 */
export function buildLayerBands(
  blueprint: Blueprint | null,
  order: readonly { readonly layerId: string; readonly brickIds: readonly string[] }[] = [],
): readonly LayerBand[] {
  if (blueprint === null) return [];
  const orderByLayer = new Map(order.map((entry) => [entry.layerId, entry.brickIds]));
  const sortedLayers = [...blueprint.layers].sort((a, b) => b.level - a.level);
  return sortedLayers.map((layer) => {
    const inLayer = blueprint.bricks.filter((brick) => brick.layer === layer.id);
    const preferred = orderByLayer.get(layer.id) ?? [];
    const rank = new Map(preferred.map((id, i) => [id, i]));
    const sorted = [...inLayer].sort((a, b) => {
      const ra = rank.get(a.id);
      const rb = rank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      // Stable fallback: blueprint declaration order — never `Array.sort`'s unspecified ties.
      return inLayer.indexOf(a) - inLayer.indexOf(b);
    });
    return { layer, bricks: sorted };
  });
}

/** The bottom-up level of a layer id; `null` when the layer is unknown. */
export function levelOfLayer(blueprint: Blueprint | null, layerId: string): number | null {
  const layer = blueprint?.layers.find((candidate) => candidate.id === layerId);
  return layer === undefined ? null : layer.level;
}

/**
 * **The** connectability rule (single implementation for canvas + inspector + tests).
 *
 * Internal edge: `from` and `to` must both be bricks and `level(from) > level(to)`.
 * Cross-boundary edge: `from` must be a brick and `to` a sibling (never the reverse).
 */
export function validateConnection(
  blueprint: Blueprint | null,
  candidate: ConnectionCandidate,
): ConnectionViolation | null {
  if (blueprint === null) return 'unknownNode';
  const { from, to } = candidate;
  if (from.kind === 'brick' && to.kind === 'brick') {
    if (from.id === to.id) return 'self';
    const fromLevel = levelOfBrick(blueprint, from.id);
    const toLevel = levelOfBrick(blueprint, to.id);
    if (fromLevel === null || toLevel === null) return 'unknownNode';
    if (fromLevel === toLevel) return 'sameLayer';
    if (fromLevel < toLevel) return 'upward';
    // Duplicate detection is the caller's job for *existing* edges, but a route that already exists
    // must not be drawn twice; the engine would reject it as a schema duplicate.
    const exists = blueprint.edges.some((edge) => edge.from === from.id && edge.to === to.id);
    return exists ? 'duplicate' : null;
  }
  if (from.kind === 'brick' && to.kind === 'sibling') {
    if (!blueprint.bricks.some((brick) => brick.id === from.id)) return 'unknownNode';
    if (!blueprint.siblings.some((sibling) => sibling.id === to.id)) return 'unknownNode';
    const exists = blueprint.edges.some((edge) => edge.from === from.id && edge.to === to.id);
    return exists ? 'duplicate' : null;
  }
  // sibling → brick, sibling → sibling: always a reverse/invalid direction.
  if (from.kind === 'sibling') return 'siblingReverse';
  return 'unknownNode';
}

function levelOfBrick(blueprint: Blueprint, brickId: string): number | null {
  const brick = blueprint.bricks.find((candidate) => candidate.id === brickId);
  if (brick === undefined) return null;
  return levelOfLayer(blueprint, brick.layer);
}

/**
 * Which targets may a drag that started at `from` legally connect to?
 *
 * This is what "亮起可连接提示" means concretely: the canvas asks this once per drag and renders the
 * answer, instead of the component re-deriving the rule inline (which is how UI and engine drift).
 */
export function connectableTargets(
  blueprint: Blueprint | null,
  from: NodeRef,
): readonly NodeRef[] {
  if (blueprint === null) return [];
  const targets: NodeRef[] = [];
  if (from.kind === 'brick') {
    for (const brick of blueprint.bricks) {
      if (brick.id === from.id) continue;
      if (validateConnection(blueprint, { from, to: { kind: 'brick', id: brick.id } }) === null) {
        targets.push({ kind: 'brick', id: brick.id });
      }
    }
    for (const sibling of blueprint.siblings) {
      if (validateConnection(blueprint, { from, to: { kind: 'sibling', id: sibling.id } }) === null) {
        targets.push({ kind: 'sibling', id: sibling.id });
      }
    }
  }
  // A sibling has no legal outgoing direction: it may never pull a line back into the structure.
  return targets;
}

/**
 * The closure of nodes to highlight for a focus.
 *
 * For a brick: its **downstream chain** (what it depends on, transitively) and every **reverse
 * dependent** (what would be affected if it changed). For a sibling: every brick that calls it, and
 * through them their own dependencies. This is the "向下依赖链 + 跨建筑外调链 + 向上受影响链路" set.
 */
export function focusSet(blueprint: Blueprint | null, focus: NodeRef | null): ReadonlySet<string> {
  const set = new Set<string>();
  if (blueprint === null || focus === null) return set;
  set.add(focus.id);

  const edges = blueprint.edges;
  if (focus.kind === 'brick') {
    // Downstream: follow edges from → to.
    const queue = [focus.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const edge of edges) {
        if (edge.from !== current) continue;
        if (!set.has(edge.to)) {
          set.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    // Upstream: follow edges to → from.
    const up = [focus.id];
    const seenUp = new Set<string>([focus.id]);
    while (up.length > 0) {
      const current = up.shift()!;
      for (const edge of edges) {
        if (edge.to !== current) continue;
        if (!seenUp.has(edge.from)) {
          seenUp.add(edge.from);
          set.add(edge.from);
          up.push(edge.from);
        }
      }
    }
  } else {
    // Sibling: every caller, then each caller's own downstream dependencies.
    for (const edge of edges) {
      if (edge.to !== focus.id) continue;
      set.add(edge.from);
      const queue = [edge.from];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const inner of edges) {
          if (inner.from !== current || set.has(inner.to)) continue;
          set.add(inner.to);
          queue.push(inner.to);
        }
      }
    }
  }
  return set;
}

/** Should `nodeId` be dimmed while `focus` is active? */
export function isDimmed(focus: ReadonlySet<string> | null, nodeId: string): boolean {
  if (focus === null || focus.size === 0) return false;
  return !focus.has(nodeId);
}

// ---------------------------------------------------------------------------
// Edges: when to draw one, and how.
//
// The owner's call (g-021) was to stop optimising the router and simplify the diagram instead:
// **no line unless you ask for one, and a straight line when you do**. Both halves live here so the
// rule is asserted as data, not only through a rendered DOM.
// ---------------------------------------------------------------------------

/**
 * Where the pointer/selection sits on one brick — the *direct* neighbourhood that gets drawn.
 *
 * This is deliberately **not** {@link focusSet}: that set is the transitive closure (downstream chain
 * plus every reverse dependent) and is the right answer for "what is affected if this changes". A
 * direct-neighbourhood edge set is what answers the much smaller question the owner asked when
 * hovering a card — "who does *this* brick talk to?" — and drawing the closure instead is how the
 * board ended up looking like a net.
 */
export interface EdgeIncidence {
  /** Bricks the focus reach directly (`from = focus`, i.e. its out-edges). */
  readonly out: ReadonlySet<string>;
  /** Bricks that reach the focus directly (`to = focus`, i.e. its in-edges). */
  readonly in: ReadonlySet<string>;
}

export function incidenceOf(blueprint: Blueprint | null, focusId: string): EdgeIncidence {
  const out = new Set<string>();
  const incoming = new Set<string>();
  if (blueprint === null) return { out, in: incoming };
  for (const edge of blueprint.edges) {
    if (edge.from === focusId && edge.to !== focusId) out.add(edge.to);
    if (edge.to === focusId && edge.from !== focusId) incoming.add(edge.from);
  }
  return { out, in: incoming };
}

/**
 * Does this edge touch the focus at all — either leaving it or arriving at it?
 *
 * With no focus (`null`) the answer is `false` for every edge: that is the default state of the
 * canvas, where **no edge is drawn at all**. The negation is the whole point — "dimmed" was the old
 * contract and it kept the net on screen; "hidden" is the new one.
 */
export function edgeTouchesFocus(focusId: string | null, edge: { readonly from: string; readonly to: string }): boolean {
  if (focusId === null) return false;
  return edge.from === focusId || edge.to === focusId;
}

/** Which way an edge runs relative to the focused node: it leaves it, or it arrives at it. */
export type EdgeDirection = 'out' | 'in' | 'none';

/**
 * The direction of one edge relative to a focus.
 *
 * Defined on the edge's own endpoints rather than on neighbour sets: for an edge that touches the
 * focus it is simply "does it start here". Anything that does not touch the focus is `none` (and is
 * not drawn anyway), and with no focus everything is `none`.
 *
 * The earlier attempt asked "is the far end an out-neighbour, else an in-neighbour", which reports
 * `none` for exactly the in-edges it was supposed to classify — an in-edge's far end is the *source*,
 * which is by definition a member of the in-set, not the out-set.
 */
export function edgeDirection(
  focusId: string | null,
  edge: { readonly from: string; readonly to: string },
): EdgeDirection {
  if (focusId === null) return 'none';
  if (edge.from === focusId) return 'out';
  if (edge.to === focusId) return 'in';
  return 'none';
}

/** One end of a dependency, in canvas coordinates. */
export interface EdgePoint {
  readonly x: number;
  readonly y: number;
}

/**
 * The drawn shape of an edge: a **single straight segment** from one port to the other.
 *
 * There is no middle point, no lane offset and no detour — that is the contract, and the rendered
 * `d` must be exactly `M x1 y1 L x2 y2`. Called out as its own function so a test can compare against
 * the exact string the SVG gets, instead of eyeballing a box.
 */
export function straightEdgePath(from: EdgePoint, to: EdgePoint): string {
  return `M ${from.x} ${from.y} L ${to.x} ${to.y}`;
}

/**
 * The midpoint of a straight edge — where its label goes.
 *
 * On a straight segment the midpoint is the unique point equidistant from both ports, so labels of a
 * fan-in spread out along their own lines instead of collapsing on one coordinate.
 */
export function straightEdgeMidpoint(from: EdgePoint, to: EdgePoint): EdgePoint {
  return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
}

/** How a brick card should present its own in/out degree without a hover. */
export interface DegreeLabel {
  readonly in: number;
  readonly out: number;
  /** Already-human text, e.g. `↗3 ↙2`; empty for an isolated brick. */
  readonly text: string;
}

/**
 * In-degree / out-degree of one node, in the compact `↗out ↙in` form.
 *
 * This is the owner's option **B**: the canvas hides every line by default, so without this a brick
 * that talks to five others looks exactly like an isolated one. The arrows point the way the reader
 * thinks: `↗` = "what I depend on is drawn upward", `↙` = "what depends on me is drawn downward".
 */
export function degreeLabel(blueprint: Blueprint | null, nodeId: string): DegreeLabel {
  const incidence = incidenceOf(blueprint, nodeId);
  const out = incidence.out.size;
  const inCount = incidence.in.size;
  const parts: string[] = [];
  if (out > 0) parts.push(`↗${out}`);
  if (inCount > 0) parts.push(`↙${inCount}`);
  return { in: inCount, out, text: parts.join(' ') };
}

/**
 * Barycenter tidy-up: order each layer's bricks by the mean horizontal rank of their lower neighbors.
 *
 * The algorithm (Sugiyama's barycenter pass, one downward sweep) is deliberately minimal: it has no
 * randomness, it is stable, and it is idempotent after convergence — a "一键极简重排" that reshuffles
 * differently on every click would be worse than no button at all. The result is returned as
 * `layout.json`-shaped order and **never** touches the blueprint (no `revision` bump).
 */
export function computeTidyOrder(
  blueprint: Blueprint | null,
  currentOrder: readonly { readonly layerId: string; readonly brickIds: readonly string[] }[] = [],
): readonly { readonly layerId: string; readonly brickIds: readonly string[] }[] {
  if (blueprint === null) return [];
  const bands = buildLayerBands(blueprint, currentOrder); // top-first
  const rankOf = new Map<string, number>();
  // Assign ranks bottom-up: the bottom band keeps its current order, upper bands are pulled toward
  // the horizontal centre of the bricks they depend on.
  const result: { layerId: string; brickIds: string[] }[] = [];
  for (let bandIndex = bands.length - 1; bandIndex >= 0; bandIndex -= 1) {
    const band = bands[bandIndex]!;
    const withKey = band.bricks.map((brick) => {
      const lowerNeighbors = blueprint.edges
        .filter((edge) => edge.from === brick.id)
        .filter((edge) => rankOf.has(edge.to))
        .map((edge) => rankOf.get(edge.to)!);
      const key = lowerNeighbors.length === 0
        ? Number.POSITIVE_INFINITY
        : lowerNeighbors.reduce((sum, value) => sum + value, 0) / lowerNeighbors.length;
      return { brick, key, originalIndex: band.bricks.indexOf(brick) };
    });
    // Bricks with no lower neighbour sort to the right (Infinity), preserving their current order.
    withKey.sort((a, b) => {
      if (a.key === b.key) return a.originalIndex - b.originalIndex;
      if (a.key === Number.POSITIVE_INFINITY) return 1;
      if (b.key === Number.POSITIVE_INFINITY) return -1;
      return a.key - b.key;
    });
    withKey.forEach((entry, index) => rankOf.set(entry.brick.id, index));
    result.push({ layerId: band.layer.id, brickIds: withKey.map((entry) => entry.brick.id) });
  }
  return result.reverse();
}

/** Sibling wing visibility: hidden by default whenever the structure declares no sibling. */
export interface SiblingWingState {
  /** Whether siblings exist at all — controls whether the add-entry is the *only* affordance. */
  readonly hasSiblings: boolean;
  /** Whether the wing is expanded right now. */
  readonly expanded: boolean;
}

export function siblingWingState(
  blueprint: Blueprint | null,
  userExpanded: boolean | null,
): SiblingWingState {
  const hasSiblings = (blueprint?.siblings.length ?? 0) > 0;
  // No user choice yet: show the wing only when there is something to show. This is the "无 Sibling
  // 时默认折叠/隐藏，仅保留轻量新增入口" rule, expressed as a single decision.
  const expanded = userExpanded === null ? hasSiblings : userExpanded;
  return { hasSiblings, expanded };
}

/**
 * Mock health for a sibling.
 *
 * **The misleading-alert trap**: a sibling with no `mock` must read as `none` (grey "No mock"), never
 * as `failed`. Reporting "Mock failed" for a sibling that never declared one would train users to
 * ignore the red light, which is the expensive failure mode.
 */
export type MockHealth = 'ready' | 'drifted' | 'failed' | 'none';

export function mockHealth(
  sibling: Sibling,
  verification?: { readonly ok: boolean; readonly reason?: string | null } | null,
): MockHealth {
  if (sibling.mock === undefined || sibling.mock === null) return 'none';
  if (verification === undefined || verification === null) {
    // Configured but never verified: "ready" would overstate; grey "No mock" would understate.
    // Report `ready` only once verified, so an unverified mock is visually neutral.
    return 'none';
  }
  if (verification.ok) return 'ready';
  return verification.reason === 'drifted' ? 'drifted' : 'failed';
}

/** Brick runtime light: running / idle / unbound, from activity + binding. */
export type RuntimeLight = 'running' | 'idle' | 'offline';

export function runtimeLight(
  binding: { readonly supervisor_session_id: string | null } | null | undefined,
  activity: { readonly state: string } | null | undefined,
): RuntimeLight {
  if (binding === null || binding === undefined || binding.supervisor_session_id === null) return 'offline';
  return activity?.state === 'running' ? 'running' : 'idle';
}

/** Counts shown on the header badge / approval banner. */
export interface BadgeCounts {
  readonly approvals: number;
  readonly questions: number;
  readonly proposals: number;
  readonly drifted: number;
}

export function badgeCounts(input: {
  readonly blueprint: Blueprint | null;
  readonly proposals: readonly { readonly status: string }[];
  readonly pendingApprovals: readonly unknown[];
  readonly pendingQuestions: readonly unknown[];
}): BadgeCounts {
  return {
    approvals: input.pendingApprovals.length,
    questions: input.pendingQuestions.length,
    proposals: input.proposals.filter((proposal) => proposal.status === 'pending').length,
    drifted: input.blueprint?.bricks.filter((brick) => brick.status === 'drifted').length ?? 0,
  };
}
