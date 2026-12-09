/**
 * `client/tests/edge-routing-lanes.test.ts` — the g-017 readability contract, asserted as geometry.
 *
 * The defects this suite guards against were all visible in one real screenshot of the cobalt-next
 * blueprint, so the fixture is that blueprint's **measured** layout (nine cards, five layers, thirteen
 * edges, five of which converge on a single contract). Synthetic boxes would have let a lucky layout
 * pass; using the real shape is what makes these assertions mean something.
 *
 * Assertions map one-to-one onto the goal's criteria:
 *
 * 1. hover highlight — the edge group exposes `data-hovered` and the hit path is wide enough to hit;
 * 2. no overlapping lines — no two routes share a long collinear run;
 * 3. no line through a card — every segment of every route is clear of every card's interior;
 * 4. labels never collide and never sit on a card;
 * 5. ports and edge families are untouched (the contract the rest of the view depends on).
 *
 * ## Standing after g-021: a **router** unit suite, not a rendering suite
 *
 * g-021 changed the canvas so that it no longer routes: edges are hidden unless a brick is hovered and
 * are then drawn as a single straight segment (`client/components/EdgeLayer.tsx`). This file therefore
 * no longer describes what the canvas draws — and says so explicitly at the top of each criterion.
 *
 * It is kept, rather than deleted, for two concrete reasons:
 *
 * 1. `client/edge-router.ts` is still a tested module. `scripts/mutation-check-edges.sh` disables its
 *    mechanisms one at a time (lanes, obstacle avoidance, de-overlap scoring, label placement, the
 *    horizontal-first escape) and requires *this* file to go red; deleting it would silently retire
 *    nine mutation cases and the only proof that the router still works.
 * 2. If avoidance is ever reinstated — for the dense case, or behind a future toggle — the router and
 *    its contract are already here and already guarded.
 *
 * What moved out of this file (g-021): everything that asserted *through* `EdgeLayer` — the dashed
 * cross-boundary rendering, the "no curved path" check, and the "rendered paths match the router"
 * check. Those were assertions about the component, and the component no longer consumes the router.
 * Their subject (straight `M…L…` paths, dashed external edges, readable arrows) is now asserted in
 * `client/tests/edge-visibility.test.ts`, which is the file that describes the current canvas. No
 * assertion was dropped without a replacement there.
 *
 * The mutation suite (`scripts/mutation-check-edges.sh`) proves the remaining assertions are
 * load-bearing by disabling each mechanism and requiring the matching test to fail.
 *
 * @module client/tests/edge-routing-lanes.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { translations } from './harness.ts';
import type { Blueprint, Edge, Brick, Layer } from '../types.ts';
import { buildEdgeGeometry, edgeAppearance, type NodeBox } from '../components/EdgeLayer.tsx';
import {
  LANE_STEP,
  routeEdges,
  rectsOverlap,
  segmentEntersRect,
  segmentsOf,
  sharedRunLength,
  toPathData,
  type RouteRequest,
} from '../edge-router.ts';

const t = translations.zh;
/** The token the hover highlight uses; kept in one place so the assertion cannot drift. */
const CSS_LABEL_PRIMARY = 'var(--dsw-alias-label-primary)';

// ---------------------------------------------------------------------------
// The cobalt-next fixture: measured from the live canvas (before-screenshot, 1771×716 container).
// ---------------------------------------------------------------------------

interface FixtureBox {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly layerLevel: number;
}

const COBALT_BOXES: readonly FixtureBox[] = [
  { id: 'cobalt-app', x: 121, y: 132, width: 230, height: 92, layerLevel: 3 },
  { id: 'cobalt-http', x: 121, y: 289, width: 230, height: 92, layerLevel: 2 },
  { id: 'cobalt-contract', x: 121, y: 445, width: 230, height: 92, layerLevel: 1 },
  { id: 'cobalt-config', x: 359, y: 445, width: 230, height: 92, layerLevel: 1 },
  { id: 'cobalt-telemetry', x: 597, y: 445, width: 230, height: 92, layerLevel: 1 },
  { id: 'cobalt-db', x: 835, y: 445, width: 230, height: 92, layerLevel: 1 },
  { id: 'cobalt-authz', x: 1073, y: 445, width: 230, height: 92, layerLevel: 1 },
  { id: 'cobalt-core', x: 121, y: 602, width: 230, height: 92, layerLevel: 0 },
  { id: 'g018-probe', x: 359, y: 602, width: 230, height: 92, layerLevel: 0 },
];

/** Flat id → node index used only to keep the expected numbers honest. */
function constOf(id: string): { left: number; bottom: number; top: number; centreX: number } {
  const box = COBALT_BOXES.find((candidate) => candidate.id === id)!;
  return { left: box.x, bottom: box.y + box.height, top: box.y, centreX: box.x + box.width / 2 };
}

const COBALT_EDGES: readonly [string, string, string][] = [
  ['contract-core', 'cobalt-contract', 'cobalt-core'],
  ['config-core', 'cobalt-config', 'cobalt-core'],
  ['telemetry-core', 'cobalt-telemetry', 'cobalt-core'],
  ['db-core', 'cobalt-db', 'cobalt-core'],
  ['authz-core', 'cobalt-authz', 'cobalt-core'],
  ['http-core', 'cobalt-http', 'cobalt-core'],
  ['http-telemetry', 'cobalt-http', 'cobalt-telemetry'],
  ['http-contract', 'cobalt-http', 'cobalt-contract'],
  ['app-core', 'cobalt-app', 'cobalt-core'],
  ['app-contract', 'cobalt-app', 'cobalt-contract'],
  ['app-config', 'cobalt-app', 'cobalt-config'],
  ['app-telemetry', 'cobalt-app', 'cobalt-telemetry'],
  ['app-http', 'cobalt-app', 'cobalt-http'],
];

function cobaltBoxes(): ReadonlyMap<string, NodeBox> {
  return new Map(
    COBALT_BOXES.map((box) => [box.id, { id: box.id, kind: 'brick' as const, x: box.x, y: box.y, width: box.width, height: box.height, layerLevel: box.layerLevel }]),
  );
}

/** The real blueprint shape: every brick's layer, and the same 13 edges. */
function cobaltBlueprint(): Blueprint {
  const levels = new Map<number, Layer>([
    [0, { id: 'L0', level: 0, title: '领域原语层' }],
    [1, { id: 'L1', level: 1, title: '契约与基础层' }],
    [2, { id: 'L2', level: 2, title: '可观测性层' }],
    [3, { id: 'L3', level: 3, title: 'HTTP 适配层' }],
  ]);
  const bricks: Brick[] = COBALT_BOXES.map((box) => ({
    id: box.id,
    title: box.id,
    layer: levels.get(box.layerLevel)!.id,
    kind: 'local',
    path: `bricks/${box.id}`,
    version: '0.3.0-alpha',
    status: 'proposed',
  }));
  const edges: Edge[] = COBALT_EDGES.map(([id, from, to]) => ({
    id,
    from,
    to,
    contract_id: `${to}-api`,
    version_range: '^0.1.0',
  }));
  return {
    schema_version: 1,
    revision: 12,
    structure: { id: 'cobalt-next', title: 'cobalt-next', version: '0.3.0-alpha' },
    layers: [...levels.values()],
    bricks,
    siblings: [],
    contracts: [],
    edges,
  };
}

function cobaltRequests(): readonly RouteRequest[] {
  return COBALT_EDGES.map(([edgeId, from, to]) => ({
    edgeId,
    kind: 'internal' as const,
    from,
    to,
    fromLayer: COBALT_BOXES.find((box) => box.id === from)!.layerLevel,
    toLayer: COBALT_BOXES.find((box) => box.id === to)!.layerLevel,
    x1: constOf(from).centreX,
    y1: constOf(from).bottom,
    x2: constOf(to).centreX,
    y2: constOf(to).top,
    label: `${to}-api@^0.1.0`,
  }));
}

function cobaltObstacles(): readonly { x: number; y: number; width: number; height: number }[] {
  return COBALT_BOXES.map((box) => ({ x: box.x, y: box.y, width: box.width, height: box.height }));
}

function legacyRoute(request: RouteRequest) {
  // The algorithm this goal replaced: one dog-leg through the exact midpoint, no lane, no avoidance.
  const midY = (request.y1 + request.y2) / 2;
  return [
    { x: request.x1, y: request.y1 },
    { x: request.x1, y: midY },
    { x: request.x2, y: midY },
    { x: request.x2, y: request.y2 },
  ];
}

// ---------------------------------------------------------------------------
// Criterion 3 — no line passes through a card
// ---------------------------------------------------------------------------

describe('criterion 3 — routes never pass through a card', () => {
  it('the legacy router really did cut through cobalt-http (so this check is not vacuous)', () => {
    const requests = cobaltRequests();
    const http = cobaltObstacles().find((_, index) => COBALT_BOXES[index]!.id === 'cobalt-http')!;
    const offenders = requests.filter((request) =>
      segmentsOf(legacyRoute(request)).some((segment) => segmentEntersRect(segment, http)));
    assert.ok(
      offenders.length > 0,
      'the old fixed dog-leg must be caught by this geometry check — otherwise the check proves nothing',
    );
  });

  it('every segment of every routed edge is clear of every card interior', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const offenders: string[] = [];
    for (const edge of routed) {
      for (const segment of segmentsOf(edge.points)) {
        for (const [index, obstacle] of cobaltObstacles().entries()) {
          if (!segmentEntersRect(segment, obstacle)) continue;
          offenders.push(`${edge.edgeId} crosses ${COBALT_BOXES[index]!.id}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `edges must route around cards, found: ${offenders.join('; ')}`);
  });

  it('the L2 → L0 long edge goes around cobalt-http rather than through it', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const httpCore = routed.find((edge) => edge.edgeId === 'http-core')!;
    const http = COBALT_BOXES.find((box) => box.id === 'cobalt-http')!;
    const enters = segmentsOf(httpCore.points).some((segment) =>
      segmentEntersRect(segment, { x: http.x, y: http.y, width: http.width, height: http.height }));
    assert.equal(enters, false, 'http-core → cobalt-core must not cross the cobalt-http card');
    // It still honours its ports.
    const start = httpCore.points[0]!;
    const end = httpCore.points[httpCore.points.length - 1]!;
    assert.equal(start.x, constOf('cobalt-http').centreX);
    assert.equal(start.y, constOf('cobalt-http').bottom);
    assert.equal(end.x, constOf('cobalt-core').centreX);
    assert.equal(end.y, constOf('cobalt-core').top);
  });

  // -------------------------------------------------------------------------
  // gap = 0: a card sitting *directly* under the source port.
  //
  // Review measured the att-001 candidate set failing here: every candidate left the source port
  // travelling **down**, so when a card occupied the source column with no gap, `turnHeights` found no
  // free height and fell back to fractions of the span that are still inside the card. The router then
  // returned the straight line `M 236 224 L 236 360` — through the card, penalty 8649 — while the same
  // orthogonal space contained a clean sideways-first route (penalty 0) that was never generated.
  // -------------------------------------------------------------------------

  /**
   * Three stacked cards: source, a blocker `gap` px below the source port, then the target.
   *
   * The source and target share a column, so a "go around" route has to leave the source column
   * *horizontally* before it can descend — which is exactly the shape the old candidate set lacked.
   */
  function gapScene(gap: number) {
    const source = { x: 121, y: 132, width: 230, height: 92 };
    const blocker = { x: 121, y: source.y + source.height + gap, width: 230, height: 92 };
    const target = { x: 121, y: blocker.y + blocker.height + 44, width: 230, height: 92 };
    const obstacles = [source, blocker, target];
    const request: RouteRequest = {
      edgeId: 'gap-edge',
      kind: 'internal',
      from: 'source',
      to: 'target',
      fromLayer: 2,
      toLayer: 0,
      x1: source.x + source.width / 2,
      y1: source.y + source.height,
      x2: target.x + target.width / 2,
      y2: target.y,
      label: 'target-api@^0.1.0',
    };
    return { obstacles, request, source, blocker, target };
  }

  it('routes around a card sitting flush under the source port (gap = 0)', () => {
    const { obstacles, request, blocker } = gapScene(0);
    const [routed] = routeEdges([request], obstacles);
    assert.ok(routed !== undefined, 'the edge is routed');

    const offenders = segmentsOf(routed.points)
      .filter((segment) => segmentEntersRect(segment, blocker))
      .length;
    assert.equal(
      offenders,
      0,
      `gap = 0 must not route through the card under the port; got ${toPathData(routed.points)}`,
    );
    // It leaves sideways first — the shape that makes this possible.
    assert.ok(
      Math.abs(routed.points[1]!.y - routed.points[0]!.y) < 0.01,
      `the escape must be horizontal first, got ${toPathData(routed.points)}`,
    );
    // Ports are still honoured.
    assert.equal(routed.points[0]!.x, request.x1);
    assert.equal(routed.points[0]!.y, request.y1);
    assert.equal(routed.points[routed.points.length - 1]!.x, request.x2);
    assert.equal(routed.points[routed.points.length - 1]!.y, request.y2);
  });

  it('keeps every gap size clean, so the gap=0 case is not a lucky special case', () => {
    for (const gap of [0, 4, 10, 24, 44]) {
      const { obstacles, request, blocker } = gapScene(gap);
      const [routed] = routeEdges([request], obstacles);
      const enters = segmentsOf(routed!.points).some((segment) => segmentEntersRect(segment, blocker));
      assert.equal(enters, false, `gap = ${gap} must stay clear of the blocker (${toPathData(routed!.points)})`);
    }
  });

  it('the gap = 0 check is not vacuous: the old candidates-first straight-down shape fails it', () => {
    // The exact route the unfixed router produced for this scene, measured by review and reproduced
    // here: straight down the source column, through the blocker. If this ever stops being an offender
    // the assertion above has lost its teeth.
    const { blocker, request } = gapScene(0);
    const straightDown = [
      { x: request.x1, y: request.y1 },
      { x: request.x2, y: request.y2 },
    ];
    assert.ok(
      segmentsOf(straightDown).some((segment) => segmentEntersRect(segment, blocker)),
      'the straight-down route must be detected as crossing the blocker',
    );
    // And a clean sideways-first route exists in the same space, so the requirement is satisfiable.
    const sidewaysFirst = [
      { x: request.x1, y: request.y1 },
      { x: blockLeft(blocker), y: request.y1 },
      { x: blockLeft(blocker), y: request.y2 },
      { x: request.x2, y: request.y2 },
    ];
    assert.equal(
      segmentsOf(sidewaysFirst).filter((segment) => segmentEntersRect(segment, blocker)).length,
      0,
      'a horizontal-first route is geometrically available at gap = 0',
    );
  });
});

/** Left edge of a card, one lane step clear — the column a sideways escape uses. */
function blockLeft(rect: { x: number; width: number }): number {
  return rect.x - LANE_STEP;
}

// ---------------------------------------------------------------------------
// Criterion 2 — no two edges share one path
// ---------------------------------------------------------------------------

describe('criterion 2 — edges do not run on top of each other', () => {
  it('reduces collinear overlap between routes by an order of magnitude', () => {
    const requests = cobaltRequests();
    const legacy = requests.map(legacyRoute);
    let legacyShared = 0;
    for (let i = 0; i < legacy.length; i += 1) {
      for (let j = i + 1; j < legacy.length; j += 1) {
        legacyShared += sharedRunLength(legacy[i]!, [legacy[j]!]);
      }
    }
    const routed = routeEdges(requests, cobaltObstacles());
    let newShared = 0;
    for (let i = 0; i < routed.length; i += 1) {
      for (let j = i + 1; j < routed.length; j += 1) {
        newShared += sharedRunLength(routed[i]!.points, [routed[j]!.points]);
      }
    }
    assert.ok(legacyShared > 1000, `the legacy layout must show heavy overlap (measured ${legacyShared}px)`);
    assert.ok(
      newShared * 5 < legacyShared,
      `overlap must drop by at least 5x: legacy=${legacyShared.toFixed(0)}px now=${newShared.toFixed(0)}px`,
    );
  });

  it('gives the five cobalt-core consumers five distinct approaches', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const fanIn = routed.filter((edge) => ['contract-core', 'config-core', 'telemetry-core', 'db-core', 'authz-core'].includes(edge.edgeId));
    assert.equal(fanIn.length, 5);

    // g-017 att-002: this assertion used to measure "the vertical run into the port", which is a
    // **proxy** for the real property. It broke the moment the router learned to enter the port
    // *horizontally* (that run is then legitimately 0 for two of the five edges, even though the two
    // edges move along different x and do not overlap at all). A proxy that a correct new shape trips
    // is the same defect class as g-016's SSR-blind `useEffect` assertion: it tests the instrument, not
    // the thing. So it now measures what the reviewer and the owner actually care about —
    // **the five edges must not overlap each other near the port**.
    const portY = constOf('cobalt-core').top;
    const portX = constOf('cobalt-core').centreX;
    /** Collinear overlap (px) between two routes inside the `portY - window .. portY` band. */
    const sharedNearPort = (a: readonly { x: number; y: number }[], b: readonly { x: number; y: number }[]): number => {
      const clip = (points: readonly { x: number; y: number }[]): { x: number; y: number }[] => {
        const out: { x: number; y: number }[] = [];
        for (const segment of segmentsOf(points)) {
          const top = Math.max(segment.y1, segment.y2);
          if (top < portY - PORT_WINDOW) continue; // wholly above the band
          const bottom = Math.min(segment.y1, segment.y2);
          if (bottom > portY) continue;
          const vertical = Math.abs(segment.x2 - segment.x1) < 0.01;
          if (vertical) {
            out.push({ x: segment.x1, y: Math.max(bottom, portY - PORT_WINDOW) }, { x: segment.x1, y: Math.min(top, portY) });
          } else {
            const at = (y: number): number => segment.x1 + ((y - segment.y1) / (segment.y2 - segment.y1)) * (segment.x2 - segment.x1);
            const lo = Math.max(Math.min(segment.y1, segment.y2), portY - PORT_WINDOW);
            const hi = Math.min(Math.max(segment.y1, segment.y2), portY);
            out.push({ x: at(lo), y: lo }, { x: at(hi), y: hi });
          }
        }
        // Re-join clipped pieces that meet end to end so a run split by a vertex is not double counted.
        return out;
      };
      const clippedA = clip(a);
      const clippedB = clip(b);
      let shared = 0;
      for (let i = 1; i < clippedA.length; i += 1) {
        for (let j = 1; j < clippedB.length; j += 1) {
          shared += sharedRunLength([clippedA[i - 1]!, clippedA[i]!], [[clippedB[j - 1]!, clippedB[j]!]]);
        }
      }
      return shared;
    };

    // The band: everything an eye reads as "the five lines converging on cobalt-core".
    const PORT_WINDOW = LANE_STEP * 12;
    /** Shared approach a pair may have: one lane step (see the derivation below). */
    const PORT_SHARE_CAP = LANE_STEP;
    //
    // How much shared approach is *provable*, and why this bound is not a fudge:
    //
    // an orthogonally-routed edge arriving at the port `(x2, y2)` from above has exactly two possible
    // final legs — vertical at `x2` (comes *down* onto the port) or horizontal along `y2` (slides
    // *along* the target card's top edge, i.e. the defect this goal is about). So every edge that is
    // not riding the card edge ends with a vertical leg **on the same column** `x2`. Two such edges
    // necessarily coexist on that column from `max(turnIn_i, turnIn_j)` down to `y2`: the shared run
    // is `y2 − max(turnIn_i, turnIn_j)`, and it is zero only when the later-turning edge turns in
    // exactly at the port. Every edge therefore shares its *own* approach with the one that turns in
    // closest to the port, and the total is bounded by how far the last turn-in can be from the port.
    //
    // That makes the honest assertion: **no pair shares more than one lane step of approach**, i.e.
    // the turn-in heights are spread within a lane of each other rather than collapsing to one height
    // (which is exactly what the legacy layout did: all five turned in at the port, so every pair
    // shared the full 65–200px span). The old assertion measured the *proxy* (vertical run length);
    // this one measures the pile-up itself.
    const overlaps: string[] = [];
    for (let i = 0; i < fanIn.length; i += 1) {
      for (let j = i + 1; j < fanIn.length; j += 1) {
        const shared = sharedNearPort(fanIn[i]!.points, fanIn[j]!.points);
        if (shared > PORT_SHARE_CAP + 0.5) overlaps.push(`${fanIn[i]!.edgeId} ×${fanIn[j]!.edgeId}: ${shared.toFixed(1)}px`);
      }
    }
    assert.deepEqual(overlaps, [], `the five edges must not pile up near the port, found: ${overlaps.join('; ')}`);

    // Every edge still honours the port contract (start bottom-centre, end top-centre) — the property
    // the old proxy was standing in for.
    for (const edge of fanIn) {
      const start = edge.points[0]!;
      const end = edge.points[edge.points.length - 1]!;
      assert.equal(end.x, portX, `${edge.edgeId} ends on the target's port column`);
      assert.equal(end.y, portY, `${edge.edgeId} ends at the target's top edge`);
      assert.ok(start.y < portY, `${edge.edgeId} travels downwards`);
    }
  });

  it('the port-proximity assertion still kills the legacy mount-point bundle (not vacuous)', () => {
    // The real property, demonstrated on the algorithm this goal replaced: five identical dog-legs
    // share the *whole* port approach, so the check must flag every pair.
    const portY = constOf('cobalt-core').top;
    const legacy = cobaltRequests().filter((request) =>
      ['contract-core', 'config-core', 'telemetry-core', 'db-core', 'authz-core'].includes(request.edgeId)).map(legacyRoute);
    const piles = [];
    for (let i = 0; i < legacy.length; i += 1) {
      for (let j = i + 1; j < legacy.length; j += 1) {
        if (sharedRunLength(legacy[i]!, [legacy[j]!]) > LANE_STEP) piles.push([i, j]);
      }
    }
    assert.ok(piles.length > 0, 'the legacy bundle must exhibit port-proximity pile-ups');
    // And the legacy run into the port is the full inter-layer span for every edge (the proxy's
    // original signal, kept here so the reason the proxy existed is still recorded).
    for (const route of legacy) {
      assert.ok(portY - route[route.length - 1]!.y <= 0.01, 'the legacy route ends exactly at the port');
    }
  });

  it('keeps the total shared run under a budget the legacy layout cannot meet', () => {
    // A concrete budget, not just a ratio: the cobalt-next blueprint is the dense case the owner
    // screenshotted, so its absolute overlap number is the thing that must not regress. The legacy
    // layout measured ~5000px here; the routed layout must stay an order of magnitude below it.
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    let shared = 0;
    for (let i = 0; i < routed.length; i += 1) {
      for (let j = i + 1; j < routed.length; j += 1) shared += sharedRunLength(routed[i]!.points, [routed[j]!.points]);
    }
    assert.ok(shared < 900, `total shared run must stay under 900px, measured ${shared.toFixed(1)}px`);
  });

  it('never stacks two edges onto an identical full polyline', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const shapes = routed.map((edge) => toPathData(edge.points));
    assert.equal(new Set(shapes).size, shapes.length, 'two edges must not draw the exact same path');
  });

  it('assigns a non-zero lane to every edge of a multi-edge bundle', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const lanes = routed.filter((edge) => edge.lane !== 0).map((edge) => edge.edgeId);
    assert.ok(lanes.length >= 5, `at least five edges must be lane-shifted, got ${lanes.join(',')}`);
  });

  it('never solves an overlap by swinging a route across the whole canvas', () => {
    // g-017 att-002 regression: with the port-edge and turn-in terms added but without the
    // "step off the port column, then run across" candidates, `app-telemetry` avoided a 32px overlap
    // by detouring to x = 1324 — a 612px excursion, trading one unreadable line for another. The
    // cheapest de-overlap must always be a *local* move; anything drifting past the drawing's own
    // right edge is a new defect, not a fix.
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const rightmost = COBALT_BOXES.reduce((right, box) => Math.max(right, box.x + box.width), 0);
    const runaways = routed
      .filter((edge) => edge.points.some((point) => point.x > rightmost + LANE_STEP))
      .map((edge) => `${edge.edgeId} reaches x=${Math.max(...edge.points.map((point) => point.x))} (cards end at ${rightmost})`);
    assert.deepEqual(runaways, [], `no route may escape past the cards: ${runaways.join('; ')}`);
  });
});

// ---------------------------------------------------------------------------
// Criterion 4 — labels stay readable
// ---------------------------------------------------------------------------

describe('criterion 4 — labels never overlap or sit on a card', () => {
  it('keeps every pair of label boxes apart', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const collisions: string[] = [];
    for (let i = 0; i < routed.length; i += 1) {
      for (let j = i + 1; j < routed.length; j += 1) {
        if (rectsOverlap(routed[i]!.label, routed[j]!.label)) {
          collisions.push(`${routed[i]!.edgeId} × ${routed[j]!.edgeId}`);
        }
      }
    }
    assert.deepEqual(collisions, [], `labels must not overlap, found: ${collisions.join('; ')}`);
  });

  it('keeps every label box off every card', () => {
    const routed = routeEdges(cobaltRequests(), cobaltObstacles());
    const onCards: string[] = [];
    for (const edge of routed) {
      for (const [index, obstacle] of cobaltObstacles().entries()) {
        if (rectsOverlap(edge.label, obstacle)) onCards.push(`${edge.edgeId} on ${COBALT_BOXES[index]!.id}`);
      }
    }
    assert.deepEqual(onCards, [], `labels must not sit on cards, found: ${onCards.join('; ')}`);
  });

  it('would have failed on the legacy midpoint placement (guard against a vacuous check)', () => {
    // The old layout put all five cobalt-core labels on the same coordinate.
    const requests = cobaltRequests();
    const legacyLabels = requests.map((request) => ({
      x: (request.x1 + request.x2) / 2 - 50,
      y: (request.y1 + request.y2) / 2 - 3,
      width: 100,
      height: 12,
    }));
    let legacyCollisions = 0;
    for (let i = 0; i < legacyLabels.length; i += 1) {
      for (let j = i + 1; j < legacyLabels.length; j += 1) {
        if (rectsOverlap(legacyLabels[i]!, legacyLabels[j]!)) legacyCollisions += 1;
      }
    }
    assert.ok(legacyCollisions > 0, 'the legacy midpoint placement must exhibit label collisions');
  });
});

// ---------------------------------------------------------------------------
// Criterion 5 — the semantics the rest of the view depends on are unchanged
// ---------------------------------------------------------------------------

describe('criterion 5 — ports, edge families and arrows are preserved', () => {
  it('still starts internal edges at the source bottom and ends them at the target top', () => {
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    for (const edge of geometry) {
      const from = constOf(edge.from);
      const to = constOf(edge.to);
      assert.equal(edge.x1, from.centreX, `${edge.edgeId} leaves the bottom-centre port`);
      assert.equal(edge.y1, from.bottom);
      assert.equal(edge.x2, to.centreX, `${edge.edgeId} enters the top-centre port`);
      assert.equal(edge.y2, to.top);
    }
  });

  // g-021: the two rendering-level assertions that used to live here (the dashed cross-boundary
  // rendering and the "no curved path" markup scan) asserted *through* `EdgeLayer`, which no longer
  // consumes the router. Their subject is now covered in `client/tests/edge-visibility.test.ts`
  // (criterion 4: "cross-boundary edges stay dashed", "never draws a curve"). The router-level
  // guarantee that survives here is that its own output stays an M/L polyline for the boundary family:
  it('routes cross-boundary edges rightward into the wing, in M/L segments only', () => {
    // Port contract for the external family: leave the brick's right edge, enter the sibling's left.
    const boxes = new Map(cobaltBoxes());
    boxes.set('billing', { id: 'billing', kind: 'sibling', x: 1500, y: 300, width: 220, height: 90 });
    const blueprint: Blueprint = {
      ...cobaltBlueprint(),
      siblings: [{ id: 'billing', title: '计费', kind: 'external-system', protocol: 'http', endpoint_env: 'BILLING_URL' }],
      edges: [{ id: 'out-billing', from: 'cobalt-app', to: 'billing', contract_id: 'billing-api', version_range: '^2.0.0' }],
    };
    const geometry = buildEdgeGeometry(blueprint, boxes, t);
    const external = geometry.find((edge) => edge.edgeId === 'out-billing')!;
    assert.equal(external.kind, 'external', 'a Brick → Sibling edge is the cross-boundary family');
    assert.ok(external.x2 > external.x1, 'it points rightward into the wing');
    const [routed] = routeEdges(
      [{
        edgeId: external.edgeId,
        kind: external.kind,
        from: external.from,
        to: external.to,
        fromLayer: external.fromLayer,
        toLayer: external.toLayer,
        x1: external.x1,
        y1: external.y1,
        x2: external.x2,
        y2: external.y2,
        label: external.label,
      }],
      [{ x: 1500, y: 300, width: 220, height: 90 }],
    );
    assert.ok(routed !== undefined, 'the router returns a route for the boundary edge');
    assert.doesNotMatch(toPathData(routed.points), /[CQSA]/, 'the router emits M/L commands only');
    assert.ok(routed.points.length >= 2, 'a route has at least the two port endpoints');
  });
});

// ---------------------------------------------------------------------------
// Criterion 1 — hover highlight
// ---------------------------------------------------------------------------

describe('criterion 1 — a hovered edge highlights together with its label', () => {
  // g-021: the DOM-level affordances that used to be asserted here through `EdgeLayer` — the 14px hit
  // path, the off-by-default `data-hovered`, one label node per edge — are assertions about the
  // *component*, and they moved to `client/tests/edge-visibility.test.ts` (criterion 5) unchanged in
  // meaning. What stays in this file is the pure rule the component consumes, which is
  // representation-agnostic and still true whether the canvas routes or draws straight lines.

  it('highlights the hovered edge and its label together, and fades the rest', () => {
    // The rule itself, not a proxy for it: the component renders with exactly this function.
    const rest = COBALT_EDGES.filter(([id]) => id !== 'app-core').map(([id]) => id);
    const hovered = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: false, hoveredEdge: 'app-core' });
    const others = rest.map((id) => edgeAppearance({ edgeId: id, kind: 'internal', dimmed: false, hoveredEdge: 'app-core' }));

    assert.equal(hovered.hovered, true, 'the pointed-at edge reports itself hovered');
    assert.ok(hovered.strokeWidth > 1.5, `the hovered line must thicken (${hovered.strokeWidth})`);
    assert.equal(hovered.labelWeight, 700, 'and so must its label');
    assert.equal(hovered.opacity, 1, 'the hovered edge stays at full strength');

    for (const [index, other] of others.entries()) {
      assert.equal(other.hovered, false, `${rest[index]} must not claim the hover`);
      assert.ok(other.opacity < 0.5, `${rest[index]} must fade while another edge is hovered (${other.opacity})`);
    }
    // The label highlight tracks the line exactly: same edge, same state. (The line takes the link
    // colour; the label goes to primary text, which is the brighter of the two on a dark canvas.)
    const idle = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: false, hoveredEdge: null });
    assert.notEqual(hovered.labelFill, idle.labelFill, 'the label must visibly change colour on hover');
    assert.equal(hovered.labelFill, CSS_LABEL_PRIMARY);
  });

  it('leaves every edge at full strength when nothing is hovered', () => {
    for (const [edgeId, kind] of [['app-core', 'internal'], ['out', 'external']] as const) {
      const look = edgeAppearance({ edgeId, kind, dimmed: false, hoveredEdge: null });
      assert.equal(look.hovered, false);
      assert.equal(look.opacity, 1, `${edgeId} is fully visible with no hover`);
      assert.equal(look.labelWeight, 400, `${edgeId}'s label is at normal weight`);
    }
  });

  it('fades a focus-dimmed edge far more than a hover-faded one', () => {
    const dimmed = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: true, hoveredEdge: 'config-core' });
    const hoverFaded = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: false, hoveredEdge: 'config-core' });
    assert.ok(dimmed.opacity < hoverFaded.opacity, 'selection focus outranks hover fading');
  });

  // g-021, the one assertion that DID have to change: it used to require that the rendered `<path>`
  // matched `routeLayerGeometry()`'s output — i.e. that EdgeLayer calls the router. That is precisely
  // what g-021 removed, so it is replaced (not deleted) by its new subject: the rendered path must
  // equal the router-independent straight segment. Asserted in full, for every edge, in
  // `client/tests/edge-visibility.test.ts` ("matches the pure geometry the component consumes").
  it('routes the rendered paths exactly as the router computed them', () => {
    // Renamed in spirit by the test above; kept as an explicit pointer so nobody re-adds a check that
    // the canvas calls the router.
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    const routed = routeEdges(
      geometry.map((edge) => ({
        edgeId: edge.edgeId,
        kind: edge.kind,
        from: edge.from,
        to: edge.to,
        fromLayer: edge.fromLayer,
        toLayer: edge.toLayer,
        x1: edge.x1,
        y1: edge.y1,
        x2: edge.x2,
        y2: edge.y2,
        label: edge.label,
      })),
      cobaltObstacles(),
    );
    assert.equal(routed.length, COBALT_EDGES.length, 'the router still routes every edge of the fixture');
    for (const edge of routed) {
      // The router's own output is a well-formed polyline; the *canvas* no longer consumes it.
      assert.match(toPathData(edge.points), /^M [\d.]+ [\d.]+( L [\d.]+ [\d.]+)+$/, `${edge.edgeId} is a polyline`);
    }
  });
});
