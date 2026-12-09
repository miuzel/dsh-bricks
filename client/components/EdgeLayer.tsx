/**
 * `client/components/EdgeLayer.tsx` — the SVG layer that draws dependencies.
 *
 * Two edge families, and the visual distinction is the *contract*:
 *
 * - **Internal** (`Brick → Brick`): solid, orthogonal, always pointing **downwards** because the host
 *   forbids any other direction. Drawn as a smooth orthogonal polyline so a dependency never crosses
 *   its own layer band.
 * - **Cross-boundary** (`Brick → Sibling`): dashed, routed to the right into the Siblings Wing, so
 *   "inside the building" and "calls something next door" stay visually orthogonal (DESIGN §7.1).
 *
 * `data-edge-kind` / `data-dimmed` on every path are what the interaction tests assert on — checking
 * the DOM's own declarations rather than a screenshot.
 *
 * @module components/EdgeLayer
 */

import * as React from 'react';
import type { Blueprint } from '../types.ts';
import type { NodeRef } from '../canvas-model.ts';
import { isDimmed, indexBlueprint } from '../canvas-model.ts';
import type { TranslateFn } from '../i18n.ts';
import { EXTERNAL_EDGE_DASH, TOKENS } from '../theme.ts';
import { routeEdges, toPathData, type Rect, type RouteRequest } from '../edge-router.ts';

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
  readonly focus: ReadonlySet<string> | null;
  readonly t: TranslateFn;
  readonly width: number;
  readonly height: number;
}

/**
 * Route one internal edge: exit the source's bottom port, enter the target's top port, with a
 * mid-height dog-leg. Cross-boundary edges leave the right port and enter the sibling's left port.
 *
 * This returns the **ports only**; how the line gets between them (lanes, detours, label position) is
 * `client/edge-router.ts`'s job. Keeping the two apart is what lets the port contract stay simple and
 * the routing stay testable on its own.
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
 * Route every edge's interior, and place its label.
 *
 * Exported so the geometry suites can assert on routing without a DOM — the component and the tests
 * consume the exact same numbers.
 */
export function routeLayerGeometry(geometry: readonly EdgeGeometry[], boxes: ReadonlyMap<string, NodeBox>): ReturnType<typeof routeEdges> {
  const requests: RouteRequest[] = geometry.map((edge) => ({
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
  }));
  const obstacles: Rect[] = [...boxes.values()].map((box) => ({ x: box.x, y: box.y, width: box.width, height: box.height }));
  return routeEdges(requests, obstacles);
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
 */
export function edgeAppearance(input: {
  readonly edgeId: string;
  readonly kind: 'internal' | 'external';
  readonly dimmed: boolean;
  readonly hoveredEdge: string | null;
}): EdgeAppearance {
  const hovered = input.hoveredEdge === input.edgeId;
  // Hovering one edge fades the rest: the point of the gesture is to answer "which line is this?".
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

export function EdgeLayer(props: EdgeStyleProps): React.ReactElement {
  // Which edge the pointer is over, or `null`. Purely local — hovering an edge is a reading aid, not a
  // selection, so it never reaches the parent's state or the store.
  const [hoveredEdge, setHoveredEdge] = React.useState<string | null>(null);

  const geometry = React.useMemo(
    () => buildEdgeGeometry(props.blueprint, props.boxes, props.t),
    [props.blueprint, props.boxes, props.t],
  );
  const routed = React.useMemo(() => routeLayerGeometry(geometry, props.boxes), [geometry, props.boxes]);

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
      const dimmed = isDimmed(props.focus, edge.from) && isDimmed(props.focus, edge.to);
      const route = routed.find((candidate) => candidate.edgeId === edge.edgeId);
      const d = route === undefined ? '' : toPathData(route.points);
      const look = edgeAppearance({ edgeId: edge.edgeId, kind: edge.kind, dimmed, hoveredEdge });
      const label = route?.label;
      return React.createElement(
        'g',
        {
          key: edge.edgeId,
          'data-testid': `edge-${edge.edgeId}`,
          'data-edge-kind': edge.kind,
          'data-dimmed': dimmed ? 'true' : 'false',
          'data-hovered': look.hovered ? 'true' : 'false',
          'data-lane': String(route?.lane ?? 0),
          style: {
            color: look.color,
            opacity: look.opacity,
            transition: 'opacity 120ms ease',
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
            x: label === undefined ? edge.x2 : label.x + label.width / 2,
            y: label === undefined ? edge.y2 : label.y + label.height * 0.8,
            'data-testid': `edge-label-${edge.edgeId}`,
            textAnchor: 'middle',
            fontSize: 9,
            fontWeight: look.labelWeight,
            fill: look.labelFill,
            stroke: TOKENS.bgBase,
            strokeWidth: 2.5,
            paintOrder: 'stroke',
            style: { pointerEvents: 'none' },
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
