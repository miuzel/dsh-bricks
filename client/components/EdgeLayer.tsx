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

function pathFor(geometry: EdgeGeometry): string {
  if (geometry.kind === 'external') {
    // Horizontal S-curve across the boundary: the "calls next door" gesture.
    const midX = (geometry.x1 + geometry.x2) / 2;
    return `M ${geometry.x1} ${geometry.y1} C ${midX} ${geometry.y1}, ${midX} ${geometry.y2}, ${geometry.x2} ${geometry.y2}`;
  }
  // Vertical dog-leg: never leaves the band between source bottom and target top.
  const midY = (geometry.y1 + geometry.y2) / 2;
  return `M ${geometry.x1} ${geometry.y1} L ${geometry.x1} ${midY} L ${geometry.x2} ${midY} L ${geometry.x2} ${geometry.y2}`;
}

export function EdgeLayer(props: EdgeStyleProps): React.ReactElement {
  const geometry = React.useMemo(
    () => buildEdgeGeometry(props.blueprint, props.boxes, props.t),
    [props.blueprint, props.boxes, props.t],
  );
  return React.createElement(
    'svg',
    {
      'data-testid': 'canvas-edges',
      width: props.width,
      height: props.height,
      viewBox: `0 0 ${props.width} ${props.height}`,
      style: { position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' },
      'aria-hidden': 'true',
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
      return React.createElement(
        'g',
        {
          key: edge.edgeId,
          'data-testid': `edge-${edge.edgeId}`,
          'data-edge-kind': edge.kind,
          'data-dimmed': dimmed ? 'true' : 'false',
          style: {
            color: dashed ? TOKENS.business : TOKENS.labelTertiary,
            opacity: dimmed ? 0.18 : 1,
          },
        },
        React.createElement('path', {
          d: pathFor(edge),
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: dashed ? 1.25 : 1.5,
          strokeDasharray: dashed ? EXTERNAL_EDGE_DASH : undefined,
          markerEnd: dashed ? 'url(#db-arrow-external)' : 'url(#db-arrow-internal)',
        }),
        React.createElement(
          'text',
          {
            x: dashed ? (edge.x1 + edge.x2) / 2 : (edge.x1 + edge.x2) / 2,
            y: dashed ? (edge.y1 + edge.y2) / 2 - 4 : (edge.y1 + edge.y2) / 2 - 3,
            textAnchor: 'middle',
            fontSize: 9,
            fill: TOKENS.labelTertiary,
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
