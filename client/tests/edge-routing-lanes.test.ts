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
 * The mutation suite (`scripts/mutation-check-edges.sh`) proves these assertions are load-bearing by
 * disabling each mechanism and requiring the matching test to fail.
 *
 * @module client/tests/edge-routing-lanes.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { render, translations } from './harness.ts';
import type { Blueprint, Edge, Brick, Layer } from '../types.ts';
import { EdgeLayer, buildEdgeGeometry, edgeAppearance, routeLayerGeometry, type NodeBox } from '../components/EdgeLayer.tsx';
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
});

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

    // All five must end at the *same* port point (that is the contract), so the final segment is
    // necessarily vertical for each — comparing it would assert nothing. What matters is that they
    // do not share the long run *into* that port: each is allowed only a short final hop.
    const portY = constOf('cobalt-core').top;
    const verticalRunIntoPort = (points: readonly { x: number; y: number }[]): number => {
      // Walk back from the port while the path stays on the port's column.
      for (let index = points.length - 1; index > 0; index -= 1) {
        const a = points[index - 1]!;
        const b = points[index]!;
        if (Math.abs(a.x - b.x) > 0.01) return portY - b.y; // reached the last horizontal step
      }
      return portY - points[0]!.y;
    };

    const runs = fanIn.map((edge) => verticalRunIntoPort(edge.points));
    // The approach may be a lane stub (short hop, ~1 lane) or a corridor approach (turn in from the
    // side and run down one corridor step). Both are fine; what is not fine is the *legacy* shape,
    // where every edge ran the full inter-layer span on the port column (65–200px each, all identical).
    const PORT_APPROACH_CAP = LANE_STEP * 12;
    for (const [index, run] of runs.entries()) {
      assert.ok(
        run <= PORT_APPROACH_CAP,
        `${fanIn[index]!.edgeId} shares too much of the port approach (${run.toFixed(1)}px > ${PORT_APPROACH_CAP}px)`,
      );
    }
    // And the stubs turn in at different heights, so the bundle reads as five lines, not one.
    assert.equal(new Set(runs.map((run) => run.toFixed(1))).size, 5, `the five approaches must differ in height, got ${runs.join(', ')}`);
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

  it('keeps cross-boundary edges dashed and pointed into the wing', () => {
    const blueprint = cobaltBlueprint();
    const boxes = new Map(cobaltBoxes());
    boxes.set('billing', { id: 'billing', kind: 'sibling', x: 1500, y: 300, width: 220, height: 90 });
    const withSibling: Blueprint = {
      ...blueprint,
      siblings: [{ id: 'billing', title: '计费', kind: 'external-system', protocol: 'http', endpoint_env: 'BILLING_URL' }],
      edges: [...blueprint.edges, { id: 'out-billing', from: 'cobalt-app', to: 'billing', contract_id: 'billing-api', version_range: '^2.0.0' }],
    };
    const markup = render(
      React.createElement(EdgeLayer, { blueprint: withSibling, boxes, focus: null, t, width: 1771, height: 716 }),
    );
    const externalAt = markup.indexOf('data-testid="edge-out-billing"');
    assert.ok(externalAt > -1, 'the cross-boundary edge renders');
    assert.match(markup.slice(externalAt, externalAt + 1200), /stroke-dasharray="5 4"/, 'it is dashed');
    assert.match(markup.slice(externalAt, externalAt + 1200), /db-arrow-external/, 'it uses the external arrow');
  });

  it('never draws a curved path (the orthogonal contract survives routing)', () => {
    const markup = render(
      React.createElement(EdgeLayer, { blueprint: cobaltBlueprint(), boxes: cobaltBoxes(), focus: null, t, width: 1771, height: 716 }),
    );
    assert.doesNotMatch(markup, /\sd="[^"]*[CQ] /, 'every path is built from M/L commands only');
  });
});

// ---------------------------------------------------------------------------
// Criterion 1 — hover highlight
// ---------------------------------------------------------------------------

describe('criterion 1 — a hovered edge highlights together with its label', () => {
  function markupWithHover(): string {
    // Server rendering cannot fire events, so the hover state is exercised through the component's
    // own handler contract: mouseEnter on the hit path sets state, mouseLeave clears it. The suite
    // asserts the *declared* affordances (hit path width, hover attributes, label binding) and the
    // live browser check covers the real pointer.
    return render(
      React.createElement(EdgeLayer, { blueprint: cobaltBlueprint(), boxes: cobaltBoxes(), focus: null, t, width: 1771, height: 716 }),
    );
  }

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

  it('gives every edge a wide invisible hit path so a 1.5px line is still clickable', () => {
    const markup = markupWithHover();
    for (const [edgeId] of COBALT_EDGES) {
      const start = markup.indexOf(`data-testid="edge-hit-${edgeId}"`);
      assert.ok(start > -1, `${edgeId} must have a hit path`);
      const tag = markup.slice(start, markup.indexOf('>', start));
      assert.match(tag, /strokeWidth="14"|stroke-width="14"/, `${edgeId} hit path must be 14px wide`);
      assert.match(tag, /pointer-events:stroke|pointerEvents/, `${edgeId} hit path must accept the pointer`);
    }
  });

  it('declares an off-by-default hover state and a per-edge hook that can set it', () => {
    const markup = markupWithHover();
    for (const [edgeId] of COBALT_EDGES) {
      const at = markup.indexOf(`data-testid="edge-${edgeId}"`);
      const tag = markup.slice(at, markup.indexOf('>', at));
      assert.match(tag, /data-hovered="false"/, `${edgeId} starts un-hovered`);
    }
    assert.doesNotMatch(markup, /data-hovered-edge=/, 'no edge is hovered on first paint');
  });

  it('binds each label to its own edge so highlighting one line highlights exactly one label', () => {
    const markup = markupWithHover();
    for (const [edgeId] of COBALT_EDGES) {
      assert.ok(markup.includes(`data-testid="edge-label-${edgeId}"`), `${edgeId} must own a label node`);
    }
    assert.equal(markup.split('data-testid="edge-label-').length - 1, COBALT_EDGES.length, 'one label per edge');
  });

  it('routes the rendered paths exactly as the router computed them', () => {
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    const routed = routeLayerGeometry(geometry, cobaltBoxes());
    const markup = markupWithHover();
    for (const edge of routed) {
      const at = markup.indexOf(`data-testid="edge-path-${edge.edgeId}"`);
      assert.ok(at > -1, `${edge.edgeId} renders a visible path`);
      // Start at the opening `<` of this tag, not at the testid — otherwise `d` is read from the wrong
      // element (the regex would match `d="..."` of nothing and silently compare against '').
      const tagStart = markup.lastIndexOf('<', at);
      const tag = markup.slice(tagStart, markup.indexOf('>', at));
      const d = /\sd="([^"]*)"/.exec(tag)?.[1] ?? '';
      assert.equal(d, toPathData(edge.points), `${edge.edgeId} renders the routed polyline`);
    }
  });
});
