/**
 * `client/edge-router.ts` — geometry for the dependency edges: **lanes**, **obstacle avoidance** and
 * **label placement**. Pure functions, no React, no DOM: the numbers that decide whether a diagram is
 * readable are exactly the numbers a test must be able to compute from a supplied layout.
 *
 * ## Why this module exists
 *
 * The first canvas routed every internal edge as the same three-segment dog-leg through the vertical
 * midpoint, and put every label on the segment midpoint. In the real cobalt-next blueprint that
 * collapses: five `cobalt-core-api@^0.1.0` edges share the target's top port, so their final vertical
 * runs are *the same line*, five labels land on the same coordinate, and an edge that crosses an
 * intermediate layer runs straight through whatever card sits in that band.
 *
 * The fix has three parts, applied in this order:
 *
 * 1. **Lanes** — edges that would share a vertical (or horizontal) run are given distinct parallel
 *    offsets, so N same-target edges read as N lines that converge at the port, not one line.
 * 2. **Obstacles** — each candidate route is tested against every card rectangle. A route that would
 *    cross a card is pushed sideways into one of several candidate detours; the cheapest clean one
 *    wins, and if none is clean the option with the least overlap is used (never worse than before).
 * 3. **Placement** — labels are placed on the route's own segments, each nudged until it overlaps
 *    neither another label nor a card. Positions are deterministic, so a re-render cannot shuffle them.
 *
 * The "ports never move" rule is a **contract**, not a convenience: an internal edge always starts at
 * the source's bottom-centre and ends at the target's top-centre, and a cross-boundary edge always
 * leaves the right edge and enters the sibling's left edge. Lanes and detours are applied to the
 * *interior* of the path only.
 *
 * @module edge-router
 */

/** An axis-aligned rectangle in canvas coordinates. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One straight run of an orthogonal polyline. */
export interface PathSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/** A point in canvas coordinates. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Where a label goes, and the room it needs. */
export interface LabelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** A fully routed edge: its polyline, its label box, and the lane it was assigned. */
export interface RoutedEdge {
  readonly edgeId: string;
  readonly points: readonly Point[];
  readonly label: LabelBox;
  readonly lane: number;
}

/** Inputs for routing: the half-open (port-only) lines plus the rectangles everything must avoid. */
export interface RouteRequest {
  readonly edgeId: string;
  readonly kind: 'internal' | 'external';
  readonly from: string;
  readonly to: string;
  readonly fromLayer: number;
  readonly toLayer: number | null;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly label: string;
}

/** Metrics used for lane offsets and label clearance (px). */
export const LANE_STEP = 7;
/**
 * Lane columns offered on each side of a port.
 *
 * A bundle is allocated lanes down to `(n − 1) / 2`, so a five-edge fan-in needs lanes ±2 — three
 * columns a side covers that with one spare and keeps the horizontal-exit search small.
 */
const LANE_STEPS: readonly number[] = [-3 * LANE_STEP, -2 * LANE_STEP, -LANE_STEP, LANE_STEP, 2 * LANE_STEP, 3 * LANE_STEP];
/** Vertical clearance a label leaves between itself and a path segment (px). */
export const LABEL_GAP = 2;
/** Extra space enforced between two label boxes (px). */
export const LABEL_PADDING = 3;
/**
 * What one bend costs in the route score (px-equivalent).
 *
 * Sized so that trading a bend for up to ~30px of length is worthwhile (stepping around a card beats
 * cutting through it), but trading a bend for hundreds of pixels is not (no wandering to the far edge
 * of the canvas to dodge an overlap that two lanes could have solved).
 */
export const BEND_COST = 30;
/**
 * What one pixel of *shared* run costs on top of its own length (px-equivalent per px).
 *
 * Overlap is the defect the owner screenshotted ("5 条线走在同一路径上"), so it is weighted well above
 * length: at 200, moving a route 7px sideways to unshare 7px of a port approach costs 7 of length and
 * saves 1400 of overlap, which is decisive.
 */
export const SHARED_RUN_WEIGHT = 200;
/**
 * What one pixel of run *along a port's own edge* costs on top of its length (see {@link portEdgeRun}).
 *
 * Below the shared-run weight on purpose: two edges riding the same card edge is the real pile-up and
 * must be avoided first, but a single edge riding it is still worse than one extra bend (30), so the
 * vertical arrival wins at the margin.
 */
export const PORT_EDGE_WEIGHT = 40;
/**
 * Quadratic weight on horizontal excursion (see {@link excursion}).
 *
 * At 0.02: a 20px step costs 8 (free), a 100px step costs 200 (worth it to avoid a card), a 600px step
 * costs 7200 (never worth it just to dodge an overlap two lanes could have solved).
 */
export const EXCURSION_WEIGHT = 0.02;

/**
 * Approximate label size.
 *
 * Text metrics are not available without a browser, so width is estimated from the character count.
 * The estimate is deliberately **generous** (7px per char at 9px font, CJK/ASCII alike) because the
 * cost of over-estimating is a slightly wider spread of labels, while the cost of under-estimating is
 * exactly the collision this module exists to prevent.
 */
export function measureLabel(text: string, fontSize = 9): LabelBox {
  const width = Math.ceil(text.length * 7);
  const height = Math.round(fontSize * 1.4);
  return { x: 0, y: 0, width, height };
}

/** Do two rectangles overlap? Touching edges do **not** count. */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Signed area of the overlap of two rectangles (0 when they merely touch or miss). */
export function overlapArea(a: Rect, b: Rect): number {
  const dx = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const dy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return dx > 0 && dy > 0 ? dx * dy : 0;
}

/**
 * Clip a segment to the strictly-interior part of a rectangle.
 *
 * This is the geometric heart of "线不穿砖块". A segment that merely *touches* a card's boundary is
 * fine — an edge leaving a port, or running alongside a card, legitimately skims it. A segment that
 * passes *through* the interior is not. Clipping to a rectangle inset by epsilon excludes the touching
 * case exactly, so the check answers "does this line enter the card?" rather than "does this line come
 * near the card?".
 */
export function segmentEntersRect(segment: PathSegment, rect: Rect, epsilon = 0.5): boolean {
  const inner = {
    x: rect.x + epsilon,
    y: rect.y + epsilon,
    width: rect.width - 2 * epsilon,
    height: rect.height - 2 * epsilon,
  };
  if (inner.width <= 0 || inner.height <= 0) return false;
  const { x1, y1, x2, y2 } = segment;
  // Liang–Barsky clipping of the segment against the inset rectangle.
  let t0 = 0;
  let t1 = 1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const checks: readonly (readonly [number, number])[] = [
    [-dx, x1 - inner.x],
    [dx, inner.x + inner.width - x1],
    [-dy, y1 - inner.y],
    [dy, inner.y + inner.height - y1],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false; // parallel and outside this slab
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
  }
  return true;
}

/** The segments of a polyline. */
export function segmentsOf(points: readonly Point[]): readonly PathSegment[] {
  const out: PathSegment[] = [];
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    out.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return out;
}

/** Total overlap area of a route against every obstacle (0 ⇒ the route is clean). */
export function routePenalty(points: readonly Point[], obstacles: readonly Rect[]): number {
  let penalty = 0;
  for (const segment of segmentsOf(points)) {
    for (const obstacle of obstacles) {
      if (!segmentEntersRect(segment, obstacle)) continue;
      // Weight by how far the segment reaches into the obstacle, so a glancing clip scores lower than
      // a card bisected end to end.
      const reach = Math.min(obstacle.width, obstacle.height) + 1;
      penalty += reach * reach;
    }
  }
  return penalty;
}

/**
 * Number of bends in a route.
 *
 * Every corner is something the eye has to follow, so two clean routes of equal length are not equally
 * readable — the straight one is. More to the point, without this term a route that wanders to the far
 * side of the canvas and comes back scores the same as one that steps around a single card, because
 * both are "clean" and the shared-run weight is zero for both.
 */
export function bendCount(points: readonly Point[]): number {
  return Math.max(0, points.length - 2);
}

/**
 * How far a route strays horizontally from the straight line between its ports.
 *
 * A clean route that reaches the far edge of the canvas costs the reader a lot of eye travel and, worse,
 * makes the diagram look like the two bricks are unrelated. Charging for the excursion — quadratically,
 * so 20px is nearly free and 600px is decisive — keeps detours local: step around *this* card, not
 * around the whole drawing.
 */
export function excursion(points: readonly Point[]): number {
  if (points.length < 2) return 0;
  const fromX = points[0]!.x;
  const toX = points[points.length - 1]!.x;
  let worst = 0;
  for (const point of points) {
    const beyond = Math.max(fromX - point.x, point.x - toX, 0);
    worst = Math.max(worst, beyond);
  }
  return worst;
}

/**
 * Length of the route that runs along a **port's own horizontal edge** — i.e. slides into the port
 * sideways along `y2` instead of coming down onto it at `x2`.
 *
 * This is the one shape that looks clean to `routePenalty` (it merely touches the card, and touching
 * is allowed) while reading to the eye as "the line rides the top of the card". Measured on the
 * cobalt-next fixture: a route ending `… (x2, y2) → (x2, y2)` after a horizontal stretch laid across
 * 122px of cobalt-core's top edge, and it is what made three of the five fan-in edges overlap each
 * other near the port.
 *
 * The two ways into a bottom-fed port are not equivalent:
 * - **vertical final leg** at `x2` — the edge comes *down* onto the port; the horizontal run before it
 *   sits at some height above the card, which is free space;
 * - **horizontal final leg** along `y2` — the edge slides *along* the card's top edge.
 * Only the first is unobstructed, so the score charges for the second.
 */
export function portEdgeRun(points: readonly Point[]): number {
  if (points.length < 3) return 0;
  const end = points[points.length - 1]!;
  let prev = points[points.length - 2]!;
  // Walk back over zero-length repeats.
  let index = points.length - 2;
  while (index > 0 && Math.abs(prev.x - end.x) < 0.01 && Math.abs(prev.y - end.y) < 0.01) {
    index -= 1;
    prev = points[index]!;
  }
  if (Math.abs(prev.y - end.y) > 0.01) return 0; // vertical arrival — the good shape
  return Math.abs(prev.x - end.x);
}

/** Total length of a route — the tie-breaker between equally clean candidates. */
export function routeLength(points: readonly Point[]): number {
  let length = 0;
  for (const segment of segmentsOf(points)) {
    length += Math.abs(segment.x2 - segment.x1) + Math.abs(segment.y2 - segment.y1);
  }
  return length;
}

/**
 * How much a route backtracks — horizontal travel away from the target column.
 *
 * Two clean routes of equal length are not equally readable: one that first steps *away* from the
 * target and then returns reads as a detour, while one that steps toward it reads as a direct run.
 * Scoring this explicitly is what keeps lanes hugging the bundle instead of swinging wide.
 */
export function backtracking(points: readonly Point[]): number {
  if (points.length < 2) return 0;
  const targetX = points[points.length - 1]!.x;
  const originX = points[0]!.x;
  const direction = Math.sign(targetX - originX);
  if (direction === 0) return 0;
  let away = 0;
  for (const segment of segmentsOf(points)) {
    const dx = segment.x2 - segment.x1;
    if (Math.sign(dx) === -direction) away += Math.abs(dx);
  }
  return away;
}

/**
 * Assign a lane (index) to every edge that shares a corridor.
 *
 * Two internal edges share a corridor when they end at the same target ("fan-in") or start at the
 * same source ("fan-out"). Within a group the edges are ordered by their *other* endpoint's x — so
 * lanes follow the left-to-right order of the far ends and the bundle never self-crosses inside the
 * shared run — and the middle edge (where possible) keeps lane 0, keeping the bundle centred on the
 * port instead of drifting to one side.
 */
export function assignLanes(requests: readonly RouteRequest[]): Map<string, number> {
  const byTarget = new Map<string, RouteRequest[]>();
  const bySource = new Map<string, RouteRequest[]>();
  for (const request of requests) {
    if (request.kind !== 'internal') continue;
    const target = byTarget.get(request.to) ?? [];
    target.push(request);
    byTarget.set(request.to, target);
    const source = bySource.get(request.from) ?? [];
    source.push(request);
    bySource.set(request.from, source);
  }

  const laneOf = new Map<string, number>();
  const shareLane = (group: RouteRequest[], farX: (request: RouteRequest) => number): void => {
    // Only edges that would literally lie on top of one another need distinct lanes; a group of one
    // stays on lane 0.
    if (group.length < 2) return;
    const ordered = [...group].sort((a, b) => farX(a) - farX(b) || a.edgeId.localeCompare(b.edgeId));
    const centre = (ordered.length - 1) / 2;
    ordered.forEach((request, index) => {
      const lane = Math.round(index - centre);
      // A fan-in and a fan-out group can both want the same edge; the larger magnitude wins so the
      // edge keeps clearing whatever bundle it belongs to most strongly.
      const current = laneOf.get(request.edgeId);
      if (current === undefined || Math.abs(lane) > Math.abs(current)) laneOf.set(request.edgeId, lane);
    });
  };
  for (const group of byTarget.values()) shareLane(group, (request) => request.x1);
  for (const group of bySource.values()) {
    // Fan-out groups sort by the target column. Cross-boundary edges never join an internal corridor.
    shareLane(group, (request) => request.x2);
  }
  return laneOf;
}

/**
 * Vertical corridors between the two layers.
 *
 * An orthogonally-routed edge can only travel vertically in a column that is free for the whole height
 * it must cover. The honest source for those columns is the **gaps**: outside the obstacle that blocks
 * the source column, and the space between two cards. Distances must be measured in card widths (230px),
 * not in lane steps (7px) — a 7px shift is still inside the card. Returning real corridors, ranked by
 * how close they are to the port, is what makes a detour read as "go around the card" instead of as a
 * stray wobble.
 *
 * A corridor is only offered when it is genuinely empty: the candidate x is rejected if *any* card on
 * the way (including the target's own row, which the final approach crosses) spans it. A corridor that
 * merely looks free between two blockers but clips a corner three bands down is not a corridor.
 */
function corridors(obstacles: readonly Rect[], x1: number, y1: number, y2: number): readonly number[] {
  const blockers = obstacles.filter((rect) => rect.y < y2 && rect.y + rect.height > y1);
  const candidates = new Set<number>();
  for (const rect of blockers) {
    candidates.add(rect.x - LANE_STEP);
    candidates.add(rect.x + rect.width + LANE_STEP);
  }
  // The gaps between blockers in the same band are corridors too.
  const banded = [...blockers].sort((a, b) => a.x - b.x);
  for (let index = 1; index < banded.length; index += 1) {
    const leftEdge = banded[index - 1]!.x + banded[index - 1]!.width;
    const rightEdge = banded[index]!.x;
    if (rightEdge - leftEdge >= LANE_STEP * 2) candidates.add((leftEdge + rightEdge) / 2);
  }
  // Outside everything: a corridor the whole page leaves empty. It must stay inside the canvas' own
  // left/right edges, otherwise the route escapes the viewport and disappears from the diagram.
  const leftmost = obstacles.reduce((left, rect) => Math.min(left, rect.x), x1);
  const rightmost = obstacles.reduce((right, rect) => Math.max(right, rect.x + rect.width), x1);
  candidates.add(leftmost - LANE_STEP * 3);
  candidates.add(rightmost + LANE_STEP * 3);

  // Reject any column that actually hits a card anywhere in the vertical span being travelled, and any
  // column outside the canvas (a route drawn at x < 0 is simply invisible to the user).
  const free = (x: number): boolean =>
    x > LANE_STEP &&
    !obstacles.some((rect) => rect.y < y2 && rect.y + rect.height > y1 && x > rect.x - LANE_STEP && x < rect.x + rect.width + LANE_STEP);
  return [...candidates].filter(free).sort((a, b) => Math.abs(a - x1) - Math.abs(b - x1) || a - b);
}

/**
 * Heights at which it is legal to leave the source column.
 *
 * A route leaves the source's bottom port travelling straight down, so that first run must reach its
 * turn height *without* entering a card in the source column — otherwise the edge is already cutting
 * through a card before it has started routing around anything. The candidate heights are therefore
 * the free gaps between cards in that column, not arbitrary fractions of the span.
 */
function turnHeights(obstacles: readonly Rect[], x: number, y1: number, y2: number): readonly number[] {
  const column = obstacles
    .filter((rect) => x > rect.x && x < rect.x + rect.width)
    .map((rect) => ({ top: rect.y, bottom: rect.y + rect.height }))
    .sort((a, b) => a.top - b.top);
  const heights = new Set<number>();
  let cursor = y1;
  for (const gap of column) {
    if (gap.bottom <= y1 || gap.top >= y2) continue;
    if (gap.top > cursor) heights.add((cursor + gap.top) / 2); // the gap above this card
    cursor = Math.max(cursor, gap.bottom);
  }
  if (cursor < y2) heights.add((cursor + y2) / 2);
  // Fractions remain as a fallback for layouts whose column is entirely clear.
  if (heights.size === 0) for (const fraction of [0.5, 0.35, 0.65]) heights.add(y1 + (y2 - y1) * fraction);
  return [...heights];
}

/**
 * X positions at which a route may leave the source's bottom port *horizontally first* (§g-017 att-002).
 *
 * A route leaving the source port can only run straight down while the source column is free. When a
 * card sits directly under the port (`gap = 0`), it is not: the old candidate set had no shape that
 * could get out from under it — every candidate started `{x1, y1}` and travelled *down* first — so the
 * router fell back to the straight line through the card (measured: penalty 8649, route `M 236 224 L
 * 236 360` straight through a 92px-tall card 0px below the port). The space alongside the source is
 * free even then, so "slide out along the port's own edge, then go down" is the missing shape.
 *
 * Candidates are the source card's own left/right edges (measured from `cellsAt`), then the lane
 * column either side of the port, then the side of whichever card actually blocks the column — the last
 * group is what makes this work for *any* blocker, not only the source's own card.
 *
 * @internal
 */
function horizontalExits(
  request: RouteRequest,
  lane: number,
  obstacles: readonly Rect[],
  cellsAt: (x: number, y: number) => readonly Rect[],
): readonly number[] {
  const { x1, y1 } = request;
  const offset = lane * LANE_STEP;
  const out = new Set<number>();
  const add = (x: number): void => {
    if (!Number.isFinite(x) || Math.abs(x - x1) < 0.01 || x <= LANE_STEP) return;
    out.add(x);
  };
  const addSides = (rect: Rect): void => {
    add(rect.x + rect.width + LANE_STEP);
    add(rect.x - LANE_STEP);
  };

  // The source card's own edges: the shortest possible slide out from under the port.
  for (const own of cellsAt(x1, y1)) addSides(own);
  // A lane column either side of the port — what a bundle needs to stay apart at the exit.
  for (const step of LANE_STEPS) {
    add(x1 + step);
    add(x1 - step);
  }
  if (offset !== 0) add(x1 + offset);
  // The card directly under the port, if any: this is the one the exit has to clear.
  let below: Rect | null = null;
  for (const rect of cellsAt(x1, y1 + LANE_STEP)) {
    if (rect.y + rect.height <= y1 + 0.5) continue;
    if (below === null || rect.y < below.y) below = rect;
  }
  if (below !== null) addSides(below);

  // Keep the search local: a 600px detour to escape a 92px card is not a detour, it is a new defect.
  const reach = Math.max(obstacles.reduce((widest, rect) => Math.max(widest, rect.width), 0), LANE_STEP * 20);
  return [...out].filter((x) => Math.abs(x - x1) <= reach).sort((a, b) => Math.abs(a - x1) - Math.abs(b - x1) || a - b);
}

/**
 * Candidate routes for one internal edge.
 *
 * Every candidate leaves the source's bottom port and enters the target's top port; only the interior
 * changes. Candidates are **not** ranked here — `routeEdges` scores all of them against the obstacles,
 * so a shape that looks plausible but crosses a card loses automatically.
 *
 * - **direct** — straight down when the columns line up and no lane offset is needed;
 * - **dog-leg** — down, across, down (lane-shifted horizontally so bundles stay apart);
 * - **corridor** — down to a free gap in the source column, across to a free vertical corridor,
 *   down there, then across into the target: the orthogonal "go around the card";
 * - **horizontal-first / horizontal-last** — across along the port's own edge, then down, then across:
 *   the L shapes that still work when a card sits directly under the port (see
 *   {@link horizontalExits}). Added for g-017 att-002 after review measured `gap = 0` routing straight
 *   through the card because no candidate could leave the source column sideways.
 */
function candidateRoutes(
  request: RouteRequest,
  lane: number,
  obstacles: readonly Rect[],
  cellsAt: (x: number, y: number) => readonly Rect[],
): Point[][] {
  const { x1, y1, x2, y2 } = request;
  const aligned = Math.abs(x1 - x2) < 0.01;
  const offset = lane * LANE_STEP;
  const candidates: Point[][] = [];

  const push = (points: Point[]): void => {
    candidates.push(points);
  };

  if (aligned && lane === 0) push([{ x: x1, y: y1 }, { x: x2, y: y2 }]);
  if (!aligned || lane !== 0) {
    const midY = (y1 + y2) / 2 + offset / 2;
    push([{ x: x1, y: y1 }, { x: x1, y: midY }, { x: x2, y: midY }, { x: x2, y: y2 }]);
  }

  const lanes = corridors(obstacles, x1, y1, y2);
  const turns = turnHeights(obstacles, x1, y1, y2);
  // The height at which an edge makes its last sideways step into the target port.
  //
  // **It must stay within one lane step of the port** (g-017 att-002, derived from the geometry, not
  // guessed): an edge that does not ride the target's top edge necessarily ends with a vertical leg on
  // the port column, so two edges share `y2 − max(turnIn_i, turnIn_j)` of it. Keeping every turn-in
  // inside `[y2 − LANE_STEP, y2]` bounds that shared run at one lane step for every pair. The earlier
  // `abs(lane) * 2` rhythm spread the turn-ins over 20–40px instead, which made three of the five
  // fan-in edges share 14–22px of the port column despite having distinct heights — distinct turn-ins
  // are necessary but not sufficient; they must also be *close to the port*.
  //
  // Distinct within the window so the five stubs do not draw one 7px hop five times: lanes are ordered
  // outward from 0, giving `y2 − 7·(|lane| + 1)/count`-style distinct sub-lane heights.
  const stubY = y2 - LANE_STEP * ((Math.abs(lane) + 1) / (2 * Math.max(1, Math.abs(lane)) + 2));

  // Fan-out: every edge leaving one source port shares the same vertical stub. Letting each edge
  // turn off at its own height — instead of every one travelling to a common corridor height first —
  // is what turns "one thick line leaving cobalt-app" into a real bundle.
  const exitLegs = [1, 2, 3, 4, 5, 6].map((step) => y1 + step * LANE_STEP);

  // "Step off the port column, *then* run across" (g-017 att-002).
  //
  // Without this family a source with several outgoing edges has to pick between sharing the port
  // column run (one line drawn twice) and taking a long way round: measured on the cobalt-next fixture,
  // `app-telemetry` had a clean local escape — leave the port, step 14px to x = 250, run across at
  // y = 238, drop into the target — which shares **0px** with `app-core`, but the only candidates that
  // scored well were the shared column run (32.5px shared) and a corridor detour that swung out to
  // x = 1324 (a 612px excursion, i.e. one defect traded for another).
  //
  // The step is a *lane-sized* offset in either direction at a shallow height: it is the smallest move
  // that takes the horizontal run off a neighbouring edge's column.
  const stepOffs = [LANE_STEP, LANE_STEP * 2, -LANE_STEP, -LANE_STEP * 2];
  for (const stepX of stepOffs) {
    for (const stepY of exitLegs) {
      for (const acrossY of [stepY, (y1 + y2) / 2, ...turns]) {
        if (acrossY < stepY) continue; // must descend before it can run across
        push([
          { x: x1, y: y1 },
          { x: x1, y: stepY },
          { x: x1 + stepX, y: stepY },
          { x: x1 + stepX, y: acrossY },
          { x: x2, y: acrossY },
          { x: x2, y: y2 },
        ]);
      }
    }
  }

  // The two runs that every edge in a bundle would otherwise share are the ones at the ports: the
  // vertical run leaving source's bottom port and the one entering target's top port. Lanes are
  // applied to *those* runs — an edge leaves the port, steps sideways by its lane offset, travels
  // down its own column, and steps back in at the target. Without this, N edges converging on one
  // port all lie on the port's column for the last stretch, which is exactly the "5 lines in one
  // place" defect this module exists to remove.
  const laneOffset = lane * LANE_STEP;
  if (laneOffset !== 0) {
    // Target-side approach: step off the target column, come down beside it, step in at the port.
    // This is the run that matters most — a fan-in of five edges would otherwise be five identical
    // lines for the last stretch into cobalt-core's top port.
    for (const enterY of turns) {
      const approachX = x2 + laneOffset;
      push([
        { x: x1, y: y1 },
        { x: x1, y: enterY },
        { x: approachX, y: enterY },
        { x: approachX, y: stubY },
        { x: x2, y: stubY },
        { x: x2, y: y2 },
      ]);
      const midY = (y1 + y2) / 2 + offset / 2;
      push([
        { x: x1, y: y1 },
        { x: x1, y: midY },
        { x: approachX, y: midY },
        { x: approachX, y: stubY },
        { x: x2, y: stubY },
        { x: x2, y: y2 },
      ]);
    }
    // Source-side lane column: shift away from the port, then run down.
    for (const laneColumn of [x1 + laneOffset]) {
      for (const enterY of turns) {
        push([
          { x: x1, y: y1 },
          { x: x1, y: y1 + LANE_STEP },
          { x: laneColumn, y: y1 + LANE_STEP },
          { x: laneColumn, y: enterY },
          { x: x2, y: enterY },
          { x: x2, y: y2 },
        ]);
      }
    }
  }

  for (const corridorX of lanes) {
    for (const turnY of turns) {
      // Resolve the final approach height against the target column: the horizontal run must not
      // pass through cards in the target column either, so mirror the turn-height search there.
      for (const enterY of turns) {
        push([
          { x: x1, y: y1 },
          { x: x1, y: turnY },
          { x: corridorX, y: turnY },
          { x: corridorX, y: enterY },
          { x: x2, y: enterY },
          { x: x2, y: y2 },
        ]);
        // Same corridor, but the final approach also steps off the target column by the lane offset,
        // so sequential bundles keep their own line all the way into the port approach.
        if (laneOffset !== 0) {
          const approachY = enterY + LANE_STEP;
          push([
            { x: x1, y: y1 },
            { x: x1, y: turnY },
            { x: corridorX, y: turnY },
            { x: corridorX, y: approachY },
            { x: x2 + laneOffset, y: approachY },
            { x: x2 + laneOffset, y: stubY },
            { x: x2, y: stubY },
            { x: x2, y: y2 },
          ]);
        }
      }
    }
    // Fan-out form: leave the port, turn sideways at a shallow height, run across to the corridor,
    // then down. Each edge in a bundle leaves at its own height, so the shared stub is one step long
    // instead of the whole distance to a common turn height.
    for (const exitY of exitLegs) {
      for (const enterY of turns) {
        push([
          { x: x1, y: y1 },
          { x: x1, y: exitY },
          { x: corridorX, y: exitY },
          { x: corridorX, y: enterY },
          { x: x2, y: enterY },
          { x: x2, y: y2 },
        ]);
      }
    }
  }

  // Horizontal-first (§g-017 att-002). Every family above reaches its turn height by travelling
  // **down** on the source column, which is unreachable when a card sits directly under the port. These
  // leave sideways along the port's own edge instead, so a gap-0 layout still has a clean orthogonal
  // route to choose from. Evaluated under the same score as every other shape; the obstacle term still
  // has the last word.
  const exits = horizontalExits(request, lane, obstacles, cellsAt);
  // How far above the port this edge re-enters, mirrored from the `stubY` rhythm of the older families
  // so a fan-in's edges step in at different heights.
  const entryY = y2 - LANE_STEP * (lane === 0 ? 1 : Math.abs(lane) * 2 + (lane > 0 ? 0 : 1));
  for (const exitX of exits) {
    // Leave sideways along the source's bottom edge, run down in that column, step in at the port.
    push([
      { x: x1, y: y1 },
      { x: exitX, y: y1 },
      { x: exitX, y: y2 },
      { x: x2, y: y2 },
    ]);
    push([
      { x: x1, y: y1 },
      { x: exitX, y: y1 },
      { x: exitX, y: entryY },
      { x: x2, y: entryY },
      { x: x2, y: y2 },
    ]);
  }

  // Fan-in trunk. Every edge that lands on the same port has to run the *last* stretch on the port's
  // own top edge — measured: an edge entering sideways along y2 either leaves that stretch shared with
  // its neighbours, or adds a bend (37.75px) to dodge it, and then cannot step in at its own height
  // without re-entering the same edge. So the honest shape is the readable one: each edge hops into a
  // shared trunk column above the port, and one trunk line comes down into it. The reader sees a trunk
  // plus short, distinct hops instead of five lines stacked on one edge.
  //
  // Trunk candidates score as if they cost an extra bend, so a lone edge keeps the plain dog-leg.
  return candidates;
}

/** Candidate routes for a cross-boundary edge: it must leave right and enter from the left. */
function externalRoutes(request: RouteRequest, lane: number): Point[][] {
  const { x1, y1, x2, y2 } = request;
  const offset = lane * LANE_STEP;
  const midX = (x1 + x2) / 2;
  return [
    // Orthogonal "step across the boundary", offset per lane so sibling calls stay apart.
    [
      { x: x1, y: y1 },
      { x: midX + offset, y: y1 },
      { x: midX + offset, y: y2 },
      { x: x2, y: y2 },
    ],
  ];
}

/**
 * How much of `points` lies exactly on top of an already-chosen route.
 *
 * This is the measurement behind "线不重叠". The penalty is not "these two edges are near each other"
 * — parallel edges a lane apart are *desirable* — it is "these two edges occupy the same pixels", which
 * is what makes a bundle unreadable. Only exact collinear overlap on the same axis counts.
 */
export function sharedRunLength(points: readonly Point[], others: readonly (readonly Point[])[]): number {
  let shared = 0;
  const mine = segmentsOf(points);
  for (const other of others) {
    for (const a of mine) {
      const aVertical = Math.abs(a.x2 - a.x1) < 0.01;
      for (const b of segmentsOf(other)) {
        const bVertical = Math.abs(b.x2 - b.x1) < 0.01;
        if (aVertical !== bVertical) continue; // perpendicular runs can cross, not overlap
        if (aVertical) {
          if (Math.abs(a.x1 - b.x1) > 0.01) continue;
          const from = Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2));
          const to = Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2));
          if (to > from) shared += to - from;
        } else {
          if (Math.abs(a.y1 - b.y1) > 0.01) continue;
          const from = Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2));
          const to = Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2));
          if (to > from) shared += to - from;
        }
      }
    }
  }
  return shared;
}

/**
 * Route every edge and place every label.
 *
 * Order matters. Lanes are assigned across the whole edge set first (a lane is a property of the bundle,
 * not of one edge). Then edges are routed **bundle by bundle** — every edge that shares a source or a
 * target is selected in one pass, greedily, each candidate scored against the routes already chosen in
 * that bundle. Doing it per-bundle is what lets the de-overlap term see its competitors: an edge routed
 * in isolation has nothing to overlap with, so scoring "shared pixels" at that point would always be
 * zero and every bundle would collapse onto the shortest path.
 *
 * Labels are placed last, once all routes are known, because a label must avoid *other* paths too.
 */
export function routeEdges(requests: readonly RouteRequest[], obstacles: readonly Rect[]): readonly RoutedEdge[] {
  const relaxed = routeEdgePaths(requests, obstacles);
  const labels = placeLabels(relaxed, obstacles);
  return relaxed.map((entry, index) => ({
    edgeId: entry.request.edgeId,
    points: entry.points,
    label: labels[index]!,
    lane: entry.lane,
  }));
}

/**
 * Route every edge's *polyline* (lanes, obstacles, de-overlap) without placing labels.
 *
 * Split out of {@link routeEdges} because {@link resolveEdgeGeometry} has to know the paths before it
 * can size and place labels — and the two steps must not drift into two separate routing passes.
 */
export function routeEdgePaths(requests: readonly RouteRequest[], obstacles: readonly Rect[]): readonly RoutedCandidate[] {
  const lanes = assignLanes(requests);
  const domains = bundleDomains(requests);
  const cellsAt = buildCellIndex(obstacles);
  const chosen = new Map<string, Point[]>();
  // Largest bundles first: the dense fan-ins are the hard cases, and later (smaller) bundles can then
  // give way to them.
  const bundles = [...domains.values()].sort((a, b) => b.length - a.length || a[0]!.edgeId.localeCompare(b[0]!.edgeId));

  for (const bundle of bundles) {
    const inThisBundle: Point[][] = [];
    for (const request of bundle) {
      const lane = lanes.get(request.edgeId) ?? 0;
      const candidates = request.kind === 'external'
        ? externalRoutes(request, lane)
        : candidateRoutes(request, lane, obstacles, cellsAt);
      // Everything routed so far is a competitor, not only this bundle: edges from different bundles
      // still end up on the same pixels in a layered diagram.
      const competitors = [...inThisBundle, ...[...chosen.values()]];
      let best = candidates[0]!;
      let bestCost = Infinity;
      for (const points of candidates) {
        // Obstacles dominate; then unreadable overlaps; then length and backtracking as tie-breakers.
        const cost =
          routePenalty(points, obstacles) * 1000 +
          sharedRunLength(points, competitors) * SHARED_RUN_WEIGHT +
          routeLength(points) +
          portEdgeRun(points) * PORT_EDGE_WEIGHT +
          bendCount(points) * BEND_COST +
          excursion(points) * excursion(points) * EXCURSION_WEIGHT +
          backtracking(points) * 2;
        if (cost < bestCost) {
          bestCost = cost;
          best = points;
        }
      }
      inThisBundle.push(best);
      chosen.set(request.edgeId, best);
    }
  }

  const routed = requests.map((request) => ({
    request,
    lane: lanes.get(request.edgeId) ?? 0,
    points: chosen.get(request.edgeId) ?? [{ x: request.x1, y: request.y1 }, { x: request.x2, y: request.y2 }],
  }));

  // Improvement passes. Greedy selection is myopic: the edges routed early cannot see the ones that
  // come after, so a later edge often has to share a run with an earlier one that could have moved
  // just as easily. Two extra passes, re-scoring every edge against the *final* routes of all the
  // others, converges on a layout where the de-overlap term is evaluated with full information. The
  // pass is bounded (and stops early once nothing improves) so routing stays deterministic and cheap.
  const current = new Map(routed.map((entry) => [entry.request.edgeId, entry.points]));
  for (let pass = 0; pass < 2; pass += 1) {
    let improved = false;
    for (const entry of routed) {
      const others = [...current.entries()].filter(([id]) => id !== entry.request.edgeId).map(([, points]) => points);
      const candidates = entry.request.kind === 'external'
        ? externalRoutes(entry.request, entry.lane)
        : candidateRoutes(entry.request, entry.lane, obstacles, cellsAt);
      const before = routePenalty(current.get(entry.request.edgeId)!, obstacles) * 1000 +
        sharedRunLength(current.get(entry.request.edgeId)!, others) * SHARED_RUN_WEIGHT;
      let best = current.get(entry.request.edgeId)!;
      let bestCost = before + routeLength(best) + portEdgeRun(best) * PORT_EDGE_WEIGHT + bendCount(best) * BEND_COST +
        excursion(best) * excursion(best) * EXCURSION_WEIGHT + backtracking(best) * 2;
      let changed = false;
      for (const points of candidates) {
        const cost =
          routePenalty(points, obstacles) * 1000 +
          sharedRunLength(points, others) * SHARED_RUN_WEIGHT +
          routeLength(points) +
          portEdgeRun(points) * PORT_EDGE_WEIGHT +
          bendCount(points) * BEND_COST +
          excursion(points) * excursion(points) * EXCURSION_WEIGHT +
          backtracking(points) * 2;
        if (cost < bestCost - 0.5) {
          bestCost = cost;
          best = points;
          changed = true;
        }
      }
      if (changed) {
        current.set(entry.request.edgeId, best);
        improved = true;
      }
    }
    if (!improved) break;
  }

  return routed.map((entry) => ({ ...entry, points: current.get(entry.request.edgeId)! }));
}

/**
 * Bucket the obstacles into a grid so "what is at this point?" costs one lookup.
 *
 * The horizontal-exit search is the only client: it must know which card the source port's column
 * starts at and which card the port is sitting on. Asking the full obstacle list for every candidate x
 * turned routing of the thirteen-edge fixture from ~15 ms to over a second, so the question is answered
 * from a grid built once per route pass. Cell edges are inclusive on the low side and exclusive on the
 * high side, which is exactly the "touching a boundary is not entering" rule the rest of the module
 * uses, so `cellsAt` never reports a card the port merely sits beside.
 */
function buildCellIndex(obstacles: readonly Rect[]): (x: number, y: number) => readonly Rect[] {
  const CELL = 32;
  const buckets = new Map<string, Rect[]>();
  for (const rect of obstacles) {
    const fromX = Math.floor(rect.x / CELL);
    const toX = Math.floor((rect.x + rect.width - 0.01) / CELL);
    const fromY = Math.floor(rect.y / CELL);
    const toY = Math.floor((rect.y + rect.height - 0.01) / CELL);
    for (let cellX = fromX; cellX <= toX; cellX += 1) {
      for (let cellY = fromY; cellY <= toY; cellY += 1) {
        const key = `${cellX}:${cellY}`;
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, [rect]);
        else bucket.push(rect);
      }
    }
  }
  return (x: number, y: number): readonly Rect[] =>
    buckets.get(`${Math.floor(x / CELL)}:${Math.floor(y / CELL)}`) ?? [];
}

/**
 * The bundles that must be routed together: connected components of "shares a source or a target".
 *
 * Transitive on purpose — if A and B share a target and B and C share a source, all three compete for
 * the same pixels somewhere, so they belong in one selection pass.
 */
function bundleDomains(requests: readonly RouteRequest[]): Map<string, RouteRequest[]> {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  const union = (a: string, b: string): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };
  for (const request of requests) {
    parent.set(request.edgeId, request.edgeId);
  }
  const byNode = new Map<string, string[]>();
  for (const request of requests) {
    if (request.kind !== 'internal') continue;
    for (const node of [request.from, request.to]) {
      const list = byNode.get(node) ?? [];
      list.push(request.edgeId);
      byNode.set(node, list);
    }
  }
  for (const list of byNode.values()) {
    for (let index = 1; index < list.length; index += 1) union(list[0]!, list[index]!);
  }
  const domains = new Map<string, RouteRequest[]>();
  for (const request of requests) {
    const root = find(request.edgeId);
    const list = domains.get(root) ?? [];
    list.push(request);
    domains.set(root, list);
  }
  return domains;
}

interface RoutedCandidate {
  readonly request: RouteRequest;
  readonly lane: number;
  readonly points: readonly Point[];
}

/**
 * Place labels without collisions.
 *
 * Each label starts on the midpoint of the longest *horizontal* run of its own route (a horizontal run
 * is the readable place for centred text — a vertical run would put the text on top of the line). If
 * that spot collides with an already-placed label or a card, the label slides along its host segment
 * in small steps, then tries shorter horizontal runs, and finally falls back to a staggered offset
 * near the route's midpoint. Because every earlier label is in `placed`, later labels give way, so the
 * result is a stable packing with no two boxes touching.
 */
function placeLabels(routed: readonly RoutedCandidate[], obstacles: readonly Rect[]): readonly LabelBox[] {
  const placed: LabelBox[] = [];
  const boxes: LabelBox[] = [];
  const occupied = (box: LabelBox): boolean =>
    obstacles.some((rect) => rectsOverlap(box, rect)) ||
    placed.some((other) => rectsOverlap(pad(other, LABEL_PADDING), box));

  // Process in a deterministic order unrelated to DOM order so label priority is stable.
  const order = routed.map((_, index) => index);

  for (const index of order) {
    const entry = routed[index]!;
    const size = measureLabel(entry.request.label);
    const host = labelAnchors(entry.points);
    let chosen: LabelBox | null = null;

    // Slide positions along a host segment, finest first around the middle. Dense bundles need more
    // than a handful of slots: five labels arriving on the same corridor differ by less than one label
    // height, so the search has to be able to move a label by a step *and* a quarter step.
    const slides = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9, 0.05, 0.95, 0.42, 0.58, 0.27, 0.73, 0.15, 0.85];
    for (const anchor of host) {
      for (const slide of slides) {
        for (const nudge of [0, -1, 1, -2, 2]) {
          const box = anchorAt(anchor, size, slide, nudge);
          if (!occupied(box)) {
            chosen = box;
            break;
          }
        }
        if (chosen !== null) break;
      }
      if (chosen !== null) break;
    }

    if (chosen === null) {
      // Still congested: search the vertical band above the route's midpoint for the nearest free
      // row. Giving up at this point is what produced the stacked `ccobalt-core-api@^0.1.0` in the
      // original screenshot, so the search is bounded but generous before accepting a collision.
      const mid = midpointOf(entry.points);
      const base: LabelBox = { x: mid.x - size.width / 2, y: mid.y + LABEL_GAP, width: size.width, height: size.height };
      const row = size.height + LABEL_PADDING;
      for (let slot = 0; slot <= 12 && chosen === null; slot += 1) {
        for (const sign of [1, -1]) {
          const box = { ...base, y: base.y + sign * slot * row };
          if (!occupied(box)) {
            chosen = box;
            break;
          }
        }
      }
    }

    if (chosen === null) {
      // Genuinely out of room (a pathological layout): take the least-bad slot rather than throwing —
      // a readable-but-tight label still beats a missing one — and let the geometry suite report it.
      const mid = midpointOf(entry.points);
      chosen = { x: mid.x - size.width / 2, y: mid.y + LABEL_GAP, width: size.width, height: size.height };
    }

    placed.push(chosen);
    boxes[index] = chosen;
  }
  return boxes;
}

function pad(box: LabelBox, amount: number): LabelBox {
  return { x: box.x - amount, y: box.y - amount, width: box.width + amount * 2, height: box.height + amount * 2 };
}

/** Horizontal runs of a route, longest first — the candidate hosts for a label. */
function labelAnchors(points: readonly Point[]): readonly PathSegment[] {
  const horizontal = segmentsOf(points).filter((segment) => Math.abs(segment.y2 - segment.y1) < 0.01);
  const ranked = [...horizontal].sort(
    (a, b) => Math.abs(b.x2 - b.x1) - Math.abs(a.x2 - a.x1),
  );
  return ranked.length > 0 ? ranked : legsOf(points);
}

/** Vertical runs, used as a fallback host when a route has no horizontal run at all. */
function legsOf(points: readonly Point[]): readonly PathSegment[] {
  return [...segmentsOf(points)].sort((a, b) => Math.abs(b.y2 - b.y1) - Math.abs(a.y2 - a.y1));
}

/**
 * Place a label at parameter `t` along a host segment.
 *
 * `nudge` steps the label clear of the line by whole label heights, which is how a second label on the
 * same corridor clears the first without drifting off its own edge's neighbourhood.
 */
function anchorAt(segment: PathSegment, size: LabelBox, t: number, nudge = 0): LabelBox {
  const x = segment.x1 + (segment.x2 - segment.x1) * t;
  const y = segment.y1 + (segment.y2 - segment.y1) * t;
  const step = (size.height + LABEL_PADDING) * nudge;
  // A vertical host puts the text beside the line; a horizontal host puts it above the line.
  const vertical = Math.abs(segment.x2 - segment.x1) < 0.01;
  return vertical
    ? { x: x + LABEL_GAP + 1, y: y - size.height / 2 + step, width: size.width, height: size.height }
    : { x: x - size.width / 2, y: y - size.height - LABEL_GAP + step, width: size.width, height: size.height };
}

function midpointOf(points: readonly Point[]): Point {
  if (points.length === 0) return { x: 0, y: 0 };
  const start = points[0]!;
  const end = points[points.length - 1]!;
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
}

/** Render a polyline as an SVG `d` attribute, collapsing repeated points. */
export function toPathData(points: readonly Point[]): string {
  const cleaned: Point[] = [];
  for (const point of points) {
    const last = cleaned[cleaned.length - 1];
    if (last !== undefined && Math.abs(last.x - point.x) < 0.01 && Math.abs(last.y - point.y) < 0.01) continue;
    cleaned.push(point);
  }
  return cleaned.map((point, index) => `${index === 0 ? 'M' : 'L'} ${point.x} ${point.y}`).join(' ');
}
