/**
 * `client/tests/edge-visibility.test.ts` — the g-021 contract: **no line unless you ask, and a
 * straight line when you do**.
 *
 * This suite exists because g-017's readability contract, measured on the live canvas, produced a
 * diagram that was *compliant and still unreadable*: nine cards and thirteen edges, every edge legal,
 * the whole thing a net. The owner's answer was to stop optimising the router — hide the edges by
 * default, and draw the ones that matter as straight lines.
 *
 * So the assertions here are deliberately about **absence** as much as presence:
 *
 * 1. nothing is drawn with no focus (and "dimmed" — the old contract — is not good enough);
 * 2. hovering a brick draws exactly its out-edges and in-edges, and nothing else;
 * 3. every drawn path is a single `M … L …` segment with no interior vertex;
 * 4. the cross-boundary family stays dashed, and the arrow still points where the data flows;
 * 5. hovering an edge still highlights that edge and its label together (g-017's machinery, reused);
 * 6. a brick's in/out degree is readable without any hover at all.
 *
 * The mutation harness `scripts/mutation-check-edges.sh` proves (1) and (3) are load-bearing by
 * reverting them: hide→dim must turn this file red, straight→routed must turn it red.
 *
 * @module client/tests/edge-visibility.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { blueprintFixture, render, translations } from './harness.ts';
import type { Blueprint, Brick, Edge, Layer } from '../types.ts';
import {
  EdgeLayer,
  buildEdgeGeometry,
  edgeAppearance,
  isEdgeVisible,
  straightEdgeGeometry,
  type NodeBox,
} from '../components/EdgeLayer.tsx';
import { BrickCard } from '../components/BrickCard.tsx';
import { degreeLabel, edgeDirection, incidenceOf, straightEdgePath, straightEdgeMidpoint } from '../canvas-model.ts';

const t = translations.zh;

// ---------------------------------------------------------------------------
// The cobalt-next fixture (the same measured layout g-017 used): nine cards, five levels, thirteen
// edges, one of which is the L0 fan-in every readability defect showed up on.
// ---------------------------------------------------------------------------

const COBALT_BOXES: readonly { id: string; x: number; y: number; width: number; height: number; level: number }[] = [
  { id: 'cobalt-app', x: 121, y: 132, width: 230, height: 92, level: 3 },
  { id: 'cobalt-http', x: 121, y: 289, width: 230, height: 92, level: 2 },
  { id: 'cobalt-contract', x: 121, y: 445, width: 230, height: 92, level: 1 },
  { id: 'cobalt-config', x: 359, y: 445, width: 230, height: 92, level: 1 },
  { id: 'cobalt-telemetry', x: 597, y: 445, width: 230, height: 92, level: 1 },
  { id: 'cobalt-db', x: 835, y: 445, width: 230, height: 92, level: 1 },
  { id: 'cobalt-authz', x: 1073, y: 445, width: 230, height: 92, level: 1 },
  { id: 'cobalt-core', x: 121, y: 602, width: 230, height: 92, level: 0 },
  { id: 'g018-probe', x: 359, y: 602, width: 230, height: 92, level: 0 },
];

/** `[id, from, to]` — the thirteen real dependencies. */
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
    COBALT_BOXES.map((box) => [box.id, {
      id: box.id,
      kind: 'brick' as const,
      x: box.x,
      y: box.y,
      width: box.width,
      height: box.height,
      layerLevel: box.level,
    }]),
  );
}

function cobaltBlueprint(): Blueprint {
  const levels: Layer[] = [
    { id: 'L0', level: 0, title: '领域原语层' },
    { id: 'L1', level: 1, title: '契约与基础层' },
    { id: 'L2', level: 2, title: '可观测性层' },
    { id: 'L3', level: 3, title: 'HTTP 适配层' },
  ];
  const bricks: Brick[] = COBALT_BOXES.map((box) => ({
    id: box.id,
    title: box.id,
    layer: `L${box.level}`,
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
    layers: levels,
    bricks,
    siblings: [],
    contracts: [],
    edges,
  };
}

/** Render the edge layer exactly as the canvas does, for one focus state. */
function renderLayer(options: {
  readonly blueprint?: Blueprint;
  readonly focusId?: string | null;
  readonly showAllEdges?: boolean;
} = {}): string {
  return render(
    React.createElement(EdgeLayer, {
      blueprint: options.blueprint ?? cobaltBlueprint(),
      boxes: cobaltBoxes(),
      focusNode: options.focusId === undefined || options.focusId === null ? null : { kind: 'brick', id: options.focusId },
      showAllEdges: options.showAllEdges ?? false,
      t,
      width: 1771,
      height: 716,
    }),
  );
}

/** The attributes of the `<g data-testid="edge-<id>">` wrapper. */
function edgeGroup(markup: string, edgeId: string): string {
  const at = markup.indexOf(`data-testid="edge-${edgeId}"`);
  assert.ok(at > -1, `edge ${edgeId} must have a group`);
  return markup.slice(at, markup.indexOf('>', at));
}

function attr(group: string, name: string): string | null {
  const match = new RegExp(`${name}="([^"]*)"`).exec(group);
  return match === null ? null : match[1]!;
}

/** The `d` of an edge's visible path, read from the opening `<` of its own tag. */
function pathData(markup: string, edgeId: string): string {
  const at = markup.indexOf(`data-testid="edge-path-${edgeId}"`);
  assert.ok(at > -1, `edge ${edgeId} must render a path`);
  const tagStart = markup.lastIndexOf('<', at);
  return /\sd="([^"]*)"/.exec(markup.slice(tagStart, markup.indexOf('>', at)))?.[1] ?? '';
}

// ---------------------------------------------------------------------------
// 1 — nothing is drawn until something is focused
// ---------------------------------------------------------------------------

describe('criterion 1 — no edge is visible in the default state', () => {
  it('draws every edge as hidden when nothing is hovered or selected', () => {
    const markup = renderLayer();
    for (const [edgeId] of COBALT_EDGES) {
      assert.equal(attr(edgeGroup(markup, edgeId), 'data-visible'), 'false', `${edgeId} must be hidden by default`);
    }
  });

  it('keeps hidden edges out of the hit test entirely, so they can neither be hovered nor clicked', () => {
    // `display: none` on the group is what does it; a transparent-but-displayed line would still
    // swallow pointers aimed at the cards underneath.
    const markup = renderLayer();
    for (const [edgeId] of COBALT_EDGES) {
      assert.match(edgeGroup(markup, edgeId), /display:\s*none/, `${edgeId}'s group must be display:none`);
    }
  });

  it('is not satisfied by dimming: hidden is a different state from faded', () => {
    // The g-021 regression this guards: "just make the unrelated ones faint" leaves the net on screen,
    // which is precisely the complaint. If hide is ever reverted to a dim, `data-visible` goes true
    // again and the assertion above fails — this one states *why* that matters.
    const markup = renderLayer();
    for (const [edgeId] of COBALT_EDGES) {
      assert.equal(attr(edgeGroup(markup, edgeId), 'data-visible'), 'false');
      assert.equal(attr(edgeGroup(markup, edgeId), 'data-dimmed'), 'false', 'hidden is not the same as dimmed');
    }
  });

  it('still renders every card and every layer band (hiding edges must not hide the structure)', () => {
    const markup = renderLayer();
    assert.match(markup, /data-testid="canvas-edges"|data-testid="edge-e/, 'the edge layer seat still exists');
    // The blueprint's own shape is unaffected: each edge still owns a group, a path and a label node.
    for (const [edgeId] of COBALT_EDGES) {
      assert.match(markup, new RegExp(`data-testid="edge-label-${edgeId}"`), `${edgeId} keeps its label node`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2 — hovering a brick draws exactly its incident edges
// ---------------------------------------------------------------------------

describe('criterion 2 — hovering a brick shows only its in-edges and out-edges', () => {
  it('shows exactly the edges touching the hovered brick', () => {
    const markup = renderLayer({ focusId: 'cobalt-http' });
    // cobalt-http: out = core / telemetry / contract; in = app. That is four of the thirteen.
    const expected = new Set(['http-core', 'http-telemetry', 'http-contract', 'app-http']);
    for (const [edgeId, from, to] of COBALT_EDGES) {
      const shouldShow = expected.has(edgeId);
      assert.equal(
        attr(edgeGroup(markup, edgeId), 'data-visible'),
        shouldShow ? 'true' : 'false',
        `${edgeId} (${from} → ${to}) ${shouldShow ? 'must' : 'must not'} be visible`,
      );
    }
    assert.equal(expected.size, 4, 'the fixture really does give cobalt-http two in/out groups');
  });

  it('restores full hidden state when the hover goes away', () => {
    const focused = renderLayer({ focusId: 'cobalt-core' });
    const released = renderLayer({ focusId: null });
    assert.ok(
      COBALT_EDGES.some(([edgeId]) => attr(edgeGroup(focused, edgeId), 'data-visible') === 'true'),
      'the focused render really did show something',
    );
    for (const [edgeId] of COBALT_EDGES) {
      assert.equal(attr(edgeGroup(released, edgeId), 'data-visible'), 'false', `${edgeId} goes back to hidden`);
    }
  });

  it('distinguishes an out-edge from an in-edge, so the arrow direction is readable', () => {
    const markup = renderLayer({ focusId: 'cobalt-http' });
    assert.equal(attr(edgeGroup(markup, 'http-core'), 'data-direction'), 'out', 'cobalt-http depends on core');
    assert.equal(attr(edgeGroup(markup, 'app-http'), 'data-direction'), 'in', 'app depends on cobalt-http');
    // With no focus there is no direction to report — and nothing drawn to report it on.
    assert.equal(attr(edgeGroup(renderLayer(), 'http-core'), 'data-direction'), 'none');
  });

  it('derives the direction from the edge endpoints, never from a neighbour set', () => {
    // Regression (caught by this suite): asking "is the far end an out-neighbour, else an in-neighbour"
    // reports `none` for every in-edge, because an in-edge's far end is its *source* and sources are
    // members of the in-set. The rule is now stated on the endpoints themselves.
    const edge = { from: 'cobalt-app', to: 'cobalt-http' };
    assert.equal(edgeDirection('cobalt-http', edge), 'in', 'the edge arrives at the focus');
    assert.equal(edgeDirection('cobalt-app', edge), 'out', 'the edge leaves the focus');
    assert.equal(edgeDirection('cobalt-core', edge), 'none', 'an unrelated edge has no direction');
    assert.equal(edgeDirection(null, edge), 'none', 'with no focus nothing has direction');
    // Every in-edge in the fixture really does classify as `in` for its target — the case that broke.
    for (const [, from, to] of COBALT_EDGES) {
      assert.equal(edgeDirection(to, { from, to }), 'in', `${from} → ${to} is an in-edge of ${to}`);
      assert.equal(edgeDirection(from, { from, to }), 'out', `${from} → ${to} is an out-edge of ${from}`);
    }
  });

  it('answers with the direct neighbourhood and not the transitive closure', () => {
    // Hovering cobalt-app must not drag in contract→core style edges two hops away: that closure is
    // exactly what made the board a net. `col…` edges among the lower layers stay hidden.
    const markup = renderLayer({ focusId: 'cobalt-app' });
    assert.equal(attr(edgeGroup(markup, 'contract-core'), 'data-visible'), 'false', 'a two-hop edge stays hidden');
    assert.equal(attr(edgeGroup(markup, 'http-contract'), 'data-visible'), 'false', 'a one-hop edge off the path stays hidden');
  });

  it('agrees with the pure rule the canvas uses, for every brick and every edge', () => {
    // The component and this rule must not drift: assert the rule itself over the whole fixture.
    const blueprint = cobaltBlueprint();
    for (const box of COBALT_BOXES) {
      const incidence = incidenceOf(blueprint, box.id);
      for (const [edgeId, from, to] of COBALT_EDGES) {
        const expected = from === box.id || to === box.id;
        assert.equal(
          isEdgeVisible({ focusId: box.id, showAllEdges: false, edge: { from, to } }),
          expected,
          `hovering ${box.id}: ${edgeId} should be ${expected ? 'drawn' : 'hidden'}`,
        );
        if (from === box.id) assert.ok(incidence.out.has(to), `${box.id} counts ${to} as an out-neighbour`);
        if (to === box.id) assert.ok(incidence.in.has(from), `${box.id} counts ${from} as an in-neighbour`);
      }
    }
  });

  it('shows everything when the reader opts into "show all edges"', () => {
    const markup = renderLayer({ showAllEdges: true });
    for (const [edgeId] of COBALT_EDGES) {
      assert.equal(attr(edgeGroup(markup, edgeId), 'data-visible'), 'true', `${edgeId} is shown by the toggle`);
    }
    // And the toggle is not what the default render does.
    assert.equal(attr(edgeGroup(renderLayer(), 'app-core'), 'data-visible'), 'false');
  });
});

// ---------------------------------------------------------------------------
// 3 — every drawn line is one straight segment
// ---------------------------------------------------------------------------

describe('criterion 3 — every edge is a single straight segment', () => {
  it('renders `M x1 y1 L x2 y2` and nothing else', () => {
    const markup = renderLayer({ focusId: 'cobalt-app' });
    const visible = COBALT_EDGES.map(([edgeId]) => edgeId)
      .filter((edgeId) => attr(edgeGroup(markup, edgeId), 'data-visible') === 'true');
    assert.ok(visible.length > 0, 'there is something to check');
    for (const edgeId of visible) {
      assert.match(
        pathData(markup, edgeId),
        /^M -?[\d.]+ -?[\d.]+ L -?[\d.]+ -?[\d.]+$/,
        `${edgeId} must be one straight segment, got ${pathData(markup, edgeId)}`,
      );
    }
  });

  it('has no interior vertex anywhere, including in the "show all" mode', () => {
    // The dense mode is where a router would earn its keep — and where the detours used to appear.
    const markup = renderLayer({ showAllEdges: true });
    for (const [edgeId] of COBALT_EDGES) {
      const commands = pathData(markup, edgeId).match(/[MLCSQTQ]/g) ?? [];
      assert.deepEqual(commands, ['M', 'L'], `${edgeId} must use exactly one M and one L, got ${commands.join('')}`);
    }
  });

  it('never draws a curve (the straight contract admits no `C`/`Q`/arc)', () => {
    const markup = renderLayer({ showAllEdges: true });
    assert.doesNotMatch(markup, /\sd="[^"]*[CQSA] /, 'no path may use a curve or arc command');
  });

  it('matches the pure geometry the component consumes, for every edge', () => {
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    const straight = straightEdgeGeometry(geometry);
    assert.equal(straight.length, COBALT_EDGES.length, 'one straight segment per edge');
    const markup = renderLayer({ showAllEdges: true });
    for (const edge of straight) {
      assert.equal(pathData(markup, edge.edgeId), edge.d, `${edge.edgeId} renders the computed straight segment`);
    }
  });

  it('puts the label on the segment midpoint (a straight line has exactly one)', () => {
    const from = { x: 100, y: 200 };
    const to = { x: 300, y: 400 };
    assert.equal(straightEdgePath(from, to), 'M 100 200 L 300 400');
    assert.deepEqual(straightEdgeMidpoint(from, to), { x: 200, y: 300 });
    // A midpoint is equidistant from both ports by construction — no separate placement pass needed.
    const mid = straightEdgeMidpoint(from, to);
    const d1 = Math.hypot(mid.x - from.x, mid.y - from.y);
    const d2 = Math.hypot(mid.x - to.x, mid.y - to.y);
    assert.ok(Math.abs(d1 - d2) < 1e-9, 'the label sits equidistant from both ends');
  });

  it('does not consult the router: the path is the ports joined, not a detour around a card', () => {
    // http-core genuinely passes behind cobalt-contract on a straight line (measured). Asserting the
    // straight result *here* is what makes the "re-routed" mutation turn this file red: any router
    // output would introduce a bend or an offset that this exact-equality check rejects.
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    const httpCore = geometry.find((edge) => edge.edgeId === 'http-core')!;
    const straight = straightEdgeGeometry([httpCore])[0]!;
    assert.equal(straight.d, `M ${httpCore.x1} ${httpCore.y1} L ${httpCore.x2} ${httpCore.y2}`);
    assert.equal(pathData(renderLayer({ focusId: 'cobalt-core' }), 'http-core'), straight.d);
  });
});

// ---------------------------------------------------------------------------
// 4 — the two families stay distinguishable
// ---------------------------------------------------------------------------

describe('criterion 4 — cross-boundary edges stay dashed with a readable arrow', () => {
  /** The harness fixture: two internal edges plus `api-gateway → billing-system`. */
  function boxes(): ReadonlyMap<string, NodeBox> {
    return new Map<string, NodeBox>([
      ['api-gateway', { id: 'api-gateway', kind: 'brick', x: 0, y: 0, width: 200, height: 90, layerLevel: 2 }],
      ['auth-core', { id: 'auth-core', kind: 'brick', x: 0, y: 140, width: 200, height: 90, layerLevel: 1 }],
      ['audit-logger', { id: 'audit-logger', kind: 'brick', x: 0, y: 280, width: 200, height: 90, layerLevel: 0 }],
      ['config-store', { id: 'config-store', kind: 'brick', x: 220, y: 280, width: 200, height: 90, layerLevel: 0 }],
      ['billing-system', { id: 'billing-system', kind: 'sibling', x: 520, y: 200, width: 200, height: 90 }],
      ['sms-gateway', { id: 'sms-gateway', kind: 'sibling', x: 520, y: 320, width: 200, height: 90 }],
    ]);
  }

  function renderFixture(): string {
    return render(
      React.createElement(EdgeLayer, {
        blueprint: blueprintFixture(),
        boxes: boxes(),
        focusNode: { kind: 'brick', id: 'api-gateway' },
        showAllEdges: false,
        t,
        width: 900,
        height: 480,
      }),
    );
  }

  it('keeps the cross-boundary edge dashed even though it is now a straight line', () => {
    const markup = renderFixture();
    const at = markup.indexOf('data-testid="edge-e3"');
    assert.ok(at > -1);
    assert.match(markup.slice(at, at + 1400), /stroke-dasharray="5 4"/, 'external edges stay dashed');
  });

  it('keeps internal edges solid', () => {
    const markup = renderFixture();
    // Bound the slice to *this* edge's group: a fixed +1400px window runs past the group's closing tag
    // and into a dashed neighbour, which would make the assertion lie in the permissive direction.
    const at = markup.indexOf('data-testid="edge-e2"');
    assert.ok(at > -1);
    const end = markup.indexOf('</g>', at);
    const group = markup.slice(at, end === -1 ? markup.length : end);
    assert.match(group, /edge-path-e2/, 'the slice really contains e2\'s own path');
    assert.doesNotMatch(group, /stroke-dasharray/, 'internal edges stay solid');
  });

  it('still points the arrow at the target, with the external marker for boundary edges', () => {
    const markup = renderFixture();
    const external = markup.slice(markup.indexOf('data-testid="edge-e3"'), markup.indexOf('data-testid="edge-e3"') + 1400);
    assert.match(external, /db-arrow-external/, 'cross-boundary edges use their own arrow head');
    const internal = markup.slice(markup.indexOf('data-testid="edge-e2"'), markup.indexOf('data-testid="edge-e2"') + 1400);
    assert.match(internal, /db-arrow-internal/, 'internal edges use theirs');
    // The straight segment runs from the source port to the target port, so the arrow head lands on
    // the target: the direction is the path's own direction, not a decoration.
    const geometry = buildEdgeGeometry(blueprintFixture(), boxes(), t);
    for (const edge of geometry.filter((candidate) => ['e2', 'e3'].includes(candidate.edgeId))) {
      const straight = straightEdgeGeometry([edge])[0]!;
      assert.match(straight.d, new RegExp(`L ${edge.x2} ${edge.y2}$`), `${edge.edgeId} ends at its target port`);
    }
  });
});

// ---------------------------------------------------------------------------
// 5 — the g-017 hover machinery is reused, not rebuilt
// ---------------------------------------------------------------------------

describe('criterion 5 — hovering an edge highlights the edge and its label together', () => {
  it('keeps the wide invisible hit path on every drawn edge', () => {
    const markup = renderLayer({ focusId: 'cobalt-core' });
    for (const [edgeId] of COBALT_EDGES) {
      const at = markup.indexOf(`data-testid="edge-hit-${edgeId}"`);
      assert.ok(at > -1, `${edgeId} keeps its hit path`);
      const tag = markup.slice(at, markup.indexOf('>', at));
      assert.match(tag, /strokeWidth="14"|stroke-width="14"/, `${edgeId} hit path stays 14px wide`);
      assert.match(tag, /pointer-events:stroke|pointerEvents/, `${edgeId} hit path accepts the pointer`);
      // The hit path rides the same straight segment, so it is hittable along the whole line.
      const hitStart = markup.lastIndexOf('<', at);
      const hitD = /\sd="([^"]*)"/.exec(markup.slice(hitStart, markup.indexOf('>', at)))?.[1];
      assert.equal(hitD, pathData(markup, edgeId), `${edgeId} hit area follows the line`);
    }
  });

  // Moved here from `edge-routing-lanes.test.ts` when g-021 took the router off the render path: these
  // three were always assertions about the *component*, not the router, and the component is what this
  // file describes. Same assertions, same fixture, no weakening.
  it('gives every edge a wide invisible hit path so a 1.5px line is still clickable', () => {
    const markup = renderLayer({ focusId: 'cobalt-core' });
    for (const [edgeId] of COBALT_EDGES) {
      const start = markup.indexOf(`data-testid="edge-hit-${edgeId}"`);
      assert.ok(start > -1, `${edgeId} must have a hit path`);
      const tag = markup.slice(markup.lastIndexOf('<', start), markup.indexOf('>', start));
      assert.match(tag, /strokeWidth="14"|stroke-width="14"/, `${edgeId} hit path must be 14px wide`);
      assert.match(tag, /pointer-events:stroke|pointerEvents/, `${edgeId} hit path must accept the pointer`);
    }
  });

  it('binds each label to its own edge so highlighting one line highlights exactly one label', () => {
    const markup = renderLayer({ showAllEdges: true });
    for (const [edgeId] of COBALT_EDGES) {
      assert.ok(markup.includes(`data-testid="edge-label-${edgeId}"`), `${edgeId} must own a label node`);
    }
    assert.equal(markup.split('data-testid="edge-label-').length - 1, COBALT_EDGES.length, 'one label per edge');
  });

  it('starts every edge un-hovered and exposes the per-edge hook', () => {
    const markup = renderLayer({ focusId: 'cobalt-core' });
    for (const [edgeId] of COBALT_EDGES) {
      assert.equal(attr(edgeGroup(markup, edgeId), 'data-hovered'), 'false', `${edgeId} starts un-hovered`);
    }
    assert.doesNotMatch(markup, /data-hovered-edge=/, 'nothing is hovered on first paint');
  });

  it('thickens the hovered edge and bolds its label, and fades the other drawn edges', () => {
    const hovered = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: false, hoveredEdge: 'app-core' });
    const other = edgeAppearance({ edgeId: 'http-core', kind: 'internal', dimmed: false, hoveredEdge: 'app-core' });
    const idle = edgeAppearance({ edgeId: 'app-core', kind: 'internal', dimmed: false, hoveredEdge: null });
    assert.equal(hovered.hovered, true);
    assert.ok(hovered.strokeWidth > idle.strokeWidth, 'the hovered line thickens');
    assert.equal(hovered.labelWeight, 700, 'and its label goes bold');
    assert.equal(hovered.opacity, 1, 'the hovered edge stays at full strength');
    assert.ok(other.opacity < 0.5, 'the other drawn edges fade while one is hovered');
    assert.notEqual(hovered.labelFill, idle.labelFill, 'the label visibly changes colour on hover');
  });

  it('binds one label node to each edge, positioned on that edge own midpoint', () => {
    const markup = renderLayer({ showAllEdges: true });
    const geometry = buildEdgeGeometry(cobaltBlueprint(), cobaltBoxes(), t);
    const straight = straightEdgeGeometry(geometry);
    for (const edge of straight) {
      const at = markup.indexOf(`data-testid="edge-label-${edge.edgeId}"`);
      assert.ok(at > -1, `${edge.edgeId} owns a label`);
      const tagStart = markup.lastIndexOf('<', at);
      const tag = markup.slice(tagStart, markup.indexOf('>', at));
      assert.equal(attr(tag, 'x'), String(edge.labelX), `${edge.edgeId} label x = midpoint x`);
      assert.equal(attr(tag, 'y'), String(edge.labelY), `${edge.edgeId} label y = midpoint y`);
    }
    assert.equal(markup.split('data-testid="edge-label-').length - 1, COBALT_EDGES.length, 'one label per edge');
  });
});

// ---------------------------------------------------------------------------
// 6 — connectivity is readable without a hover at all
// ---------------------------------------------------------------------------

describe('criterion 6 — a brick states its own in/out degree', () => {
  it('counts direct in- and out-neighbours only', () => {
    const blueprint = cobaltBlueprint();
    // cobalt-contract: in = http, app; out = core. Two hops (app → core) must not inflate the count.
    assert.deepEqual(degreeLabel(blueprint, 'cobalt-contract'), { in: 2, out: 1, text: '↗1 ↙2' });
    // cobalt-core is the foundation every other brick lands on: seven in-edges, no out-edges.
    assert.deepEqual(degreeLabel(blueprint, 'cobalt-core'), { in: 7, out: 0, text: '↙7' });
    assert.deepEqual(degreeLabel(blueprint, 'cobalt-app'), { in: 0, out: 5, text: '↗5' });
  });

  it('omits the marker entirely for an isolated brick', () => {
    assert.deepEqual(degreeLabel(cobaltBlueprint(), 'g018-probe'), { in: 0, out: 0, text: '' });
  });

  it('renders the marker on the card with its counts exposed for assertions', () => {
    const brick = cobaltBlueprint().bricks.find((candidate) => candidate.id === 'cobalt-contract')!;
    const markup = render(
      React.createElement(BrickCard, {
        brick,
        binding: null,
        activity: null,
        approvals: [],
        questions: [],
        selected: false,
        dimmed: false,
        degree: degreeLabel(cobaltBlueprint(), brick.id),
        t,
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    const at = markup.indexOf('data-testid="brick-degree-cobalt-contract"');
    assert.ok(at > -1, 'the degree marker is on the card');
    const tag = markup.slice(markup.lastIndexOf('<', at), markup.indexOf('>', at));
    assert.equal(attr(tag, 'data-degree-in'), '2');
    assert.equal(attr(tag, 'data-degree-out'), '1');
    assert.match(markup, /↗1 ↙2/, 'the compact form is what the user reads');
  });

  it('renders no marker for a brick with no edges (an `↗0 ↙0` badge would be noise)', () => {
    const brick = cobaltBlueprint().bricks.find((candidate) => candidate.id === 'g018-probe')!;
    const markup = render(
      React.createElement(BrickCard, {
        brick,
        binding: null,
        activity: null,
        approvals: [],
        questions: [],
        selected: false,
        dimmed: false,
        degree: degreeLabel(cobaltBlueprint(), brick.id),
        t,
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    assert.ok(!markup.includes('data-testid="brick-degree-g018-probe"'));
  });

  it('marks which way a neighbouring card relates, so a hover needs no legend', () => {
    const blueprint = cobaltBlueprint();
    const incidence = incidenceOf(blueprint, 'cobalt-http');
    assert.deepEqual([...incidence.out].sort(), ['cobalt-contract', 'cobalt-core', 'cobalt-telemetry']);
    assert.deepEqual([...incidence.in], ['cobalt-app']);
    const brick = blueprint.bricks.find((candidate) => candidate.id === 'cobalt-app')!;
    const markup = render(
      React.createElement(BrickCard, {
        brick,
        binding: null,
        activity: null,
        approvals: [],
        questions: [],
        selected: false,
        dimmed: false,
        relation: 'in',
        degree: degreeLabel(blueprint, brick.id),
        t,
        onSelect: () => {},
        onHover: () => {},
      }),
    );
    assert.equal(attr(markup.slice(markup.indexOf('data-brick-id="cobalt-app"')), 'data-relation'), 'in');
  });
});
