/**
 * `client/components/EdgeLayer.tsx` — the SVG layer that draws dependencies.
 *
 * ## Two rules, both the owner's call (g-021)
 *
 * 1. **Hidden unless you ask.** With nothing focused the layer draws **no** edges at all: the board is
 *    cards and layer bands. Hovering (or selecting, or dragging from) a node draws exactly the edges
 *    that **leave** it and the edges that **arrive** at it, and nothing else. This replaced the older
 *    "draw everything, fade the unrelated ones" contract — fading still leaves a net on screen, which
 *    is the thing the owner objected to.
 * 2. **Straight, always.** Each drawn edge is one segment from the source port to the target port. No
 *    lanes, no obstacle avoidance, no dog-legs: the g-017 router is no longer consulted here (it stays
 *    as a tested module for the dense case, but the canvas does not route).
 *
 * What the two families still say is unchanged, and it is the *contract*: **internal** (`Brick →
 * Brick`) is a solid line falling from the source's bottom port to the target's top port, and
 * **cross-boundary** (`Brick → Sibling`) is **dashed** and leaves the brick's right port for the
 * sibling's left port, so "inside the building" and "calls something next door" never look alike
 * (DESIGN §7.1).
 *
 * The hover machinery itself is g-017's and is kept verbatim: a 14px invisible hit path under each
 * visible line drives `data-hovered`, and {@link edgeAppearance} decides the look for the edge *and*
 * its label together — verified with a real CDP mouse earlier, so it is reused rather than rewritten.
 *
 * `data-edge-kind` / `data-dimmed` / `data-visible` on every edge group are what the interaction tests
 * assert on — the DOM's own declarations rather than a screenshot.
 *
 * @module components/EdgeLayer
 */

import * as React from 'react';
import type { Blueprint } from '../types.ts';
import type { NodeRef } from '../canvas-model.ts';
import { edgeDirection, edgeTouchesFocus, indexBlueprint, isDimmed, straightEdgeMidpoint, straightEdgePath } from '../canvas-model.ts';
import type { TranslateFn } from '../i18n.ts';
import { EXTERNAL_EDGE_DASH, TOKENS } from '../theme.ts';


export interface EdgeGeometry {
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

/** A node's laid-out box (computed by LayeredCanvas and fed in; this module only draws). */
export interface NodeBox {
  readonly id: string;
  readonly kind: 'brick' | 'sibling';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly layerLevel?: number;
}

export interface EdgeStyleProps {
  readonly blueprint: Blueprint;
  readonly boxes: ReadonlyMap<string, NodeBox>;
  /**
   * The node whose edges are on screen — the hovered / selected / drag-source node, or `null`.
   *
   * This is `NodeRef | null`, not the old transitive `focusSet`: drawing the closure is what made the
   * board a net (see the module doc). `null` means **nothing is drawn**.
   */
  readonly focusNode: NodeRef | null;
  /**
   * The transitive focus closure, used only to decide `data-dimmed` for edges the "show every edge"
   * toggle puts back on screen. It never decides *whether* an edge is drawn — {@link isEdgeVisible}
   * does, and it uses the direct neighbourhood only.
   */
  readonly focus?: ReadonlySet<string> | null;
  /**
   * Show every edge (the owner's opt-in escape hatch, C in the goal). Off by default; when on, the
   * straight lines are restored for the whole blueprint so a reader can still survey the topology.
   */
  readonly showAllEdges?: boolean;
  readonly t: TranslateFn;
  readonly width: number;
  readonly height: number;
}

/**
 * The ports of one edge: internal exits the source's bottom-centre and enters the target's top-centre;
 * cross-boundary leaves the brick's right edge and enters the sibling's left edge.
 *
 * Ports are a **contract** (the drag affordances are drawn at those exact spots), so they are computed
 * here and nowhere else. The interior is a single straight segment: {@link straightEdgePath}.
 */
export function buildEdgeGeometry(blueprint: Blueprint, boxes: ReadonlyMap<string, NodeBox>, t: TranslateFn): readonly EdgeGeometry[] {
  const index = indexBlueprint(blueprint);
  const out: EdgeGeometry[] = [];
  for (const edge of blueprint.edges) {
    const source = boxes.get(edge.from);
    const target = boxes.get(edge.to);
    if (source === undefined || target === undefined) continue;
    const kind: 'internal' | 'external' = target.kind === 'sibling' ? 'external' : 'internal';
    const fromLayer = index.levelOfBrick.get(edge.from) ?? 0;
    const toLayer = index.levelOfBrick.get(edge.to) ?? null;
    const label = t('edge.contract', { contract: edge.contract_id, range: edge.version_range });
    if (kind === 'internal') {
      out.push({
        edgeId: edge.id,
        kind,
        from: edge.from,
        to: edge.to,
        fromLayer,
        toLayer,
        x1: source.x + source.width / 2,
        y1: source.y + source.height,
        x2: target.x + target.width / 2,
        y2: target.y,
        label,
      });
    } else {
      out.push({
        edgeId: edge.id,
        kind,
        from: edge.from,
        to: edge.to,
        fromLayer,
        toLayer,
        x1: source.x + source.width,
        y1: source.y + source.height / 2,
        x2: target.x,
        y2: target.y + target.height / 2,
        label,
      });
    }
  }
  return out;
}

/**
 * The drawn form of every edge: its straight `d`, and its label position at the segment's midpoint.
 *
 * Exported so the geometry suites can assert on the exact strings the SVG receives without a DOM — the
 * component and the tests consume the same numbers.
 */
export interface StraightEdge {
  readonly edgeId: string;
  readonly d: string;
  readonly labelX: number;
  readonly labelY: number;
}

export function straightEdgeGeometry(geometry: readonly EdgeGeometry[]): readonly StraightEdge[] {
  return geometry.map((edge) => {
    const start = { x: edge.x1, y: edge.y1 };
    const end = { x: edge.x2, y: edge.y2 };
    const mid = straightEdgeMidpoint(start, end);
    return { edgeId: edge.edgeId, d: straightEdgePath(start, end), labelX: mid.x, labelY: mid.y };
  });
}

/** How much a hover is allowed to lift a line's weight. */
const HOVER_STROKE_BOOST = 1.2;
/** Pointer-catcher width: a 1.5px line is far too thin to hit reliably with a mouse. */
const HIT_STROKE_WIDTH = 14;

/** The presentation an edge gets for a given interaction state. */
export interface EdgeAppearance {
  readonly hovered: boolean;
  readonly opacity: number;
  readonly strokeWidth: number;
  readonly color: string;
  readonly labelFill: string;
  readonly labelWeight: number;
}

/**
 * Decide how one edge looks.
 *
 * Pulled out of the component on purpose: "the hovered edge and its label highlight together, the
 * rest fade" is the goal's first requirement, and a rule that only exists inside a JSX tree can only
 * be tested by driving a real browser. As a pure function it is asserted directly, for every edge,
 * with no DOM — and the component uses this exact function, so the test cannot drift from the UI.
 *
 * `dimmed` keeps its g-017 meaning for the edges that *are* on screen: an edge is dimmed only when
 * neither endpoint belongs to the hovered brick's neighbourhood. An edge that is not on screen at all
 * never reaches this function — visibility is decided before appearance, by
 * {@link edgeTouchesFocus}.
 */
export function edgeAppearance(input: {
  readonly edgeId: string;
  readonly kind: 'internal' | 'external';
  readonly dimmed: boolean;
  readonly hoveredEdge: string | null;
}): EdgeAppearance {
  const hovered = input.hoveredEdge === input.edgeId;
  // Hovering one edge fades the others that are *on screen*: the point of the gesture is to answer
  // "which line is this?".
  const fadedByHover = input.hoveredEdge !== null && !hovered;
  const base = input.kind === 'external' ? 1.25 : 1.5;
  return {
    hovered,
    opacity: input.dimmed ? 0.18 : fadedByHover ? 0.22 : 1,
    strokeWidth: base * (hovered ? HOVER_STROKE_BOOST : 1),
    color: hovered ? TOKENS.link : input.kind === 'external' ? TOKENS.business : TOKENS.labelTertiary,
    labelFill: hovered ? TOKENS.labelPrimary : TOKENS.labelTertiary,
    labelWeight: hovered ? 700 : 400,
  };
}

/**
 * Is this edge on screen?
 *
 * True only when the edge touches the focus node (leaves it or arrives at it), or when the reader has
 * switched "show every edge" on. With no focus and the toggle off, **nothing is drawn** — the default
 * state of the board.
 */
export function isEdgeVisible(input: {
  readonly focusId: string | null;
  readonly showAllEdges: boolean;
  readonly edge: { readonly from: string; readonly to: string };
}): boolean {
  return input.showAllEdges || edgeTouchesFocus(input.focusId, input.edge);
}

export function EdgeLayer(props: EdgeStyleProps): React.ReactElement {
  // Which edge the pointer is over, or `null`. Purely local — hovering an edge is a reading aid, not a
  // selection, so it never reaches the parent's state or the store.
  const [hoveredEdge, setHoveredEdge] = React.useState<string | null>(null);

  const geometry = React.useMemo(
    () => buildEdgeGeometry(props.blueprint, props.boxes, props.t),
    [props.blueprint, props.boxes, props.t],
  );
  const straightById = React.useMemo(
    () => new Map(straightEdgeGeometry(geometry).map((edge) => [edge.edgeId, edge])),
    [geometry],
  );
  const focusId = props.focusNode?.id ?? null;

  // Moving the pointer from a brick to its line, or leaving the board, must not leave a highlight
  // stranded on a line that is about to be hidden.
  React.useEffect(() => {
    if (hoveredEdge === null) return;
    const stillVisible = isEdgeVisible({
      focusId,
      showAllEdges: props.showAllEdges === true,
      edge: geometry.find((edge) => edge.edgeId === hoveredEdge) ?? { from: '', to: '' },
    });
    if (!stillVisible) setHoveredEdge(null);
  }, [focusId, props.showAllEdges, geometry, hoveredEdge]);

  return React.createElement(
    'svg',
    {
      'data-testid': 'canvas-edges',
      width: props.width,
      height: props.height,
      viewBox: `0 0 ${props.width} ${props.height}`,
      // The layer itself is inert so it never blocks the cards underneath; the individual hit paths
      // switch pointer events back on for themselves (see below).
      style: { position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' },
      'aria-hidden': 'true',
      ...(hoveredEdge === null ? {} : { 'data-hovered-edge': hoveredEdge }),
    },
    React.createElement(
      'defs',
      null,
      React.createElement(
        'marker',
        { id: 'db-arrow-internal', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto', markerUnits: 'userSpaceOnUse' },
        React.createElement('path', { d: 'M0,0 L8,4 L0,8 z', fill: 'currentColor' }),
      ),
      React.createElement(
        'marker',
        { id: 'db-arrow-external', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto', markerUnits: 'userSpaceOnUse' },
        React.createElement('path', { d: 'M0,0 L8,4 L0,8 z', fill: 'currentColor' }),
      ),
    ),
    ...geometry.map((edge) => {
      const dashed = edge.kind === 'external';
      const visible = isEdgeVisible({ focusId: props.focusNode?.id ?? null, showAllEdges: props.showAllEdges === true, edge });
      // `dimmed` keeps its g-017 meaning for what *is* drawn: an edge is dimmed only when neither end
      // belongs to the hovered brick's direct neighbourhood. A fan-in/out edge always has one end on
      // the focused brick, so it is never dimmed — the dim branch survives for edges the "show every
      // edge" toggle puts back on screen.
      const dimmed = isDimmed(props.focus ?? null, edge.from) && isDimmed(props.focus ?? null, edge.to);
      const straight = straightById.get(edge.edgeId);
      const d = straight === undefined ? '' : straight.d;
      const look = edgeAppearance({ edgeId: edge.edgeId, kind: edge.kind, dimmed, hoveredEdge });
      return React.createElement(
        'g',
        {
          key: edge.edgeId,
          'data-testid': `edge-${edge.edgeId}`,
          'data-edge-kind': edge.kind,
          // The g-021 contract: an edge that is not drawn declares itself hidden *and* carries no hit
          // path, so it cannot be hovered, clicked or tabbed into.
          'data-visible': visible ? 'true' : 'false',
          'data-dimmed': dimmed ? 'true' : 'false',
          'data-hovered': look.hovered ? 'true' : 'false',
          // Which way this edge runs relative to the hovered brick: `out` = it leaves the brick (the
          // brick depends on the target), `in` = it arrives (something depends on the brick).
          'data-direction': edgeDirection(focusId, edge),
          style: {
            color: look.color,
            opacity: look.opacity,
            transition: 'opacity 120ms ease',
            // Hidden, not removed: the group keeps its node identity across hover changes so React
            // never has to tear down and rebuild the SVG, and `display: none` keeps it out of the
            // hit-test, the accessibility tree and any layout.
            display: visible ? undefined : 'none',
          },
        },
        // The invisible, wide hit path is drawn first so it sits *under* the visible line and never
        // hides it, but it is what receives the pointer.
        React.createElement('path', {
          d,
          'data-testid': `edge-hit-${edge.edgeId}`,
          fill: 'none',
          stroke: 'transparent',
          strokeWidth: HIT_STROKE_WIDTH,
          style: { pointerEvents: 'stroke', cursor: 'pointer' },
          onMouseEnter: () => setHoveredEdge(edge.edgeId),
          onMouseLeave: () => setHoveredEdge((current) => (current === edge.edgeId ? null : current)),
        }),
        React.createElement('path', {
          d,
          'data-testid': `edge-path-${edge.edgeId}`,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: look.strokeWidth,
          strokeDasharray: dashed ? EXTERNAL_EDGE_DASH : undefined,
          markerEnd: dashed ? 'url(#db-arrow-external)' : 'url(#db-arrow-internal)',
          style: { pointerEvents: 'none' },
        }),
        React.createElement(
          'text',
          {
            x: straight === undefined ? edge.x2 : straight.labelX,
            y: straight === undefined ? edge.y2 : straight.labelY,
            'data-testid': `edge-label-${edge.edgeId}`,
            textAnchor: 'middle',
            // The bg-coloured halo keeps a label readable where it crosses its own line.
            dominantBaseline: 'middle',
            fontSize: 9,
            fontWeight: look.labelWeight,
            fill: look.labelFill,
            stroke: TOKENS.bgBase,
            strokeWidth: 2.5,
            paintOrder: 'stroke',
            style: { pointerEvents: 'none', opacity: visible ? 1 : 0 },
          },
          edge.label,
        ),
      );
    }),
  );
}

/**
 * Live guidance while a drag is in progress.
 *
 * Renders the legal targets ("可连接") and, when the pointer is over an illegal one, the reason the
 * host would reject it. This is the "防违规连线" affordance: the rule is explained *at the moment* the
 * user tries to break it, not as an error toast after the fact.
 */
export function DragHintLayer(props: {
  readonly blueprint: Blueprint;
  readonly source: NodeRef | null;
  readonly targets: readonly NodeRef[];
  readonly hoveredTarget: NodeRef | null;
  readonly violation: string | null;
  readonly boxes: ReadonlyMap<string, NodeBox>;
  readonly t: TranslateFn;
  readonly width: number;
  readonly height: number;
}): React.ReactElement | null {
  if (props.source === null) return null;
  const sourceBox = props.boxes.get(props.source.id);
  if (sourceBox === undefined) return null;
  const startX = sourceBox.x + sourceBox.width / 2;
  const startY = sourceBox.y + sourceBox.height;
  return React.createElement(
    'svg',
    {
      'data-testid': 'drag-hints',
      width: props.width,
      height: props.height,
      viewBox: `0 0 ${props.width} ${props.height}`,
      style: { position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' },
    },
    ...props.targets.map((target) => {
      const box = props.boxes.get(target.id);
      if (box === undefined) return null;
      return React.createElement('rect', {
        key: `target-${target.id}`,
        'data-testid': `connectable-${target.id}`,
        x: box.x - 2,
        y: box.y - 2,
        width: box.width + 4,
        height: box.height + 4,
        rx: 8,
        fill: 'none',
        stroke: TOKENS.success,
        strokeWidth: 1.5,
        strokeDasharray: '3 3',
      });
    }),
    ...(props.hoveredTarget !== null
      ? (() => {
          const box = props.boxes.get(props.hoveredTarget!.id);
          if (box === undefined) return [];
          return [React.createElement('line', {
            key: 'drag-line',
            x1: startX,
            y1: startY,
            x2: box.x + box.width / 2,
            y2: box.y + box.height / 2,
            stroke: props.violation === null ? TOKENS.success : TOKENS.error,
            strokeWidth: 1.5,
            strokeDasharray: '4 3',
          })];
        })()
      : []),
  );
}
