/**
 * `client/components/LayeredCanvas.tsx` — the bottom-up layered blueprint canvas.
 *
 * Layout contract:
 *
 * - Layer bands are stacked **top layer first in DOM order**, so the foundation (L0) sits visually at
 *   the bottom. That single decision is what makes the diagram read as a building elevation rather
 *   than an inverted org chart, and it is asserted in the interaction test by reading band order.
 * - Bricks inside a band are a single grid row with a fixed height ⇒ cards are equal height.
 * - The Siblings Wing is a right-hand column behind a dashed boundary. **With no siblings the wing
 *   collapses to a one-line "add" affordance** and the main canvas takes the full width.
 * - Edges are drawn in an absolutely-positioned SVG whose coordinates come from measured card boxes.
 *   Measuring (rather than guessing) means the edge labelling stays correct at any card width.
 *
 * The measurement effect degrades safely: with no `getBoundingClientRect` (jsdom-less tests) the canvas
 * still renders cards and bands; only the SVG edge geometry is absent. Tests therefore assert *edge
 * records* (`data-testid="edge-<id>"`) from a supplied layout when measuring is unavailable.
 *
 * @module components/LayeredCanvas
 */

import * as React from 'react';
import type { Blueprint, BindingRecord, PendingApproval, PendingQuestion, SupervisorActivity } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Button, Chip, Notice } from '../ui.tsx';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import { BrickCard } from './BrickCard.tsx';
import { SiblingCard } from './SiblingCard.tsx';
import { EdgeLayer, DragHintLayer, type NodeBox } from './EdgeLayer.tsx';
import type { ConnectionViolation, NodeRef } from '../canvas-model.ts';
import {
  buildLayerBands,
  connectableTargets,
  degreeLabel,
  focusSet,
  incidenceOf,
  isDimmed,
  levelOfLayer,
  siblingWingState,
  validateConnection,
} from '../canvas-model.ts';

export const BRICK_CARD_HEIGHT = 92;
export const BAND_GAP = 44;
export const BAND_PADDING = 10;
export const BRICK_MIN_WIDTH = 190;
export const BRICK_MAX_WIDTH = 230;

export interface LayeredCanvasProps {
  readonly blueprint: Blueprint;
  readonly bindings: Readonly<Record<string, BindingRecord>>;
  readonly activity: readonly SupervisorActivity[];
  readonly approvals: readonly PendingApproval[];
  readonly questions: readonly PendingQuestion[];
  /** g-033: per-brick dsh-graph supervision status (optional — older hosts send none). */
  readonly graphBricks?: Readonly<
    Record<string, { readonly state: string; readonly warning: string | null }>
  > | undefined;
  /** `layout.json`-shaped view order (local only). */
  readonly order?: readonly { readonly layerId: string; readonly brickIds: readonly string[] }[];
  readonly selected: NodeRef | null;
  readonly t: TranslateFn;
  readonly onSelect: (node: NodeRef | null) => void;
  readonly onOpenBadge?: (brickId: string, kind: 'approval' | 'question') => void;
  readonly onTidy?: () => void;
  readonly onAddSibling?: () => void;
  readonly onVerifySibling?: (siblingId: string) => void;
  readonly mockResults?: Readonly<Record<string, { readonly ok: boolean; readonly reason?: string | null }>>;
  /** Persisted wing expansion (null ⇒ follow the "hidden when empty" default). */
  readonly wingExpanded?: boolean | null;
  readonly onWingExpandedChange?: (expanded: boolean) => void;
  /** Called when a drop resolves a legal connection; the parent performs the CAS write. */
  readonly onConnection?: (candidate: { readonly from: NodeRef; readonly to: NodeRef }) => void;
  /**
   * "显示全部连线" (default off). Edges are hidden unless a node is hovered/selected, so this is the
   * opt-in way to survey the whole topology at once.
   */
  readonly showAllEdges?: boolean;
  readonly onShowAllEdgesChange?: (show: boolean) => void;
}

/** The drag state machine, kept tiny: idle → dragging(src) → hovering(target, violation). */
interface DragState {
  readonly source: NodeRef;
  readonly hovered: NodeRef | null;
  readonly violation: ConnectionViolation | null;
}

const VIOLATION_KEY: Readonly<Record<ConnectionViolation, string>> = {
  self: 'edge.invalid.self',
  sameLayer: 'edge.invalid.sameLayer',
  upward: 'edge.invalid.upward',
  siblingReverse: 'edge.invalid.siblingReverse',
  duplicate: 'edge.invalid.duplicate',
  unknownNode: 'error.notFound',
};

export function LayeredCanvas(props: LayeredCanvasProps): React.ReactElement {
  const { blueprint, t } = props;
  const [hovered, setHovered] = React.useState<NodeRef | null>(null);
  const [drag, setDrag] = React.useState<DragState | null>(null);
  const [boxes, setBoxes] = React.useState<ReadonlyMap<string, NodeBox>>(new Map());
  // Uncontrolled fallback: the toggle works even when the parent does not persist a preference.
  const [showAllLocal, setShowAllLocal] = React.useState(false);
  const showAllEdges = props.showAllEdges ?? showAllLocal;
  const [canvasSize, setCanvasSize] = React.useState<{ width: number; height: number }>({ width: 900, height: 480 });
  const containerRef = React.useRef<HTMLElement | null>(null);
  const nodeRefs = React.useRef(new Map<string, HTMLElement>());

  const bands = React.useMemo(() => buildLayerBands(blueprint, props.order ?? []), [blueprint, props.order]);
  const wing = siblingWingState(blueprint, props.wingExpanded ?? null);
  // The node whose edges are on screen. Hover wins over selection so moving the pointer around answers
  // "who is this brick connected to?" without disturbing what the user has selected; a drag pins the
  // edge set to the node being connected *from*.
  const focusNode = drag?.source ?? hovered ?? props.selected;
  const focus = React.useMemo(() => (focusNode === null ? null : focusSet(blueprint, focusNode)), [blueprint, focusNode]);
  // The *direct* neighbourhood of the focus — the bricks that are one hop away. These are the ones the
  // hover gets to advertise, so "hover a brick" answers "who does it talk to?" at a glance.
  const neighbors = React.useMemo(
    () => (focusNode === null ? { out: new Set<string>(), in: new Set<string>() } : incidenceOf(blueprint, focusNode.id)),
    [blueprint, focusNode],
  );
  const relationOf = React.useCallback(
    (id: string): 'self' | 'out' | 'in' | 'both' | 'other' => {
      if (focusNode === null) return 'other';
      if (id === focusNode.id) return 'self';
      const isOut = neighbors.out.has(id);
      const isIn = neighbors.in.has(id);
      if (isOut && isIn) return 'both';
      if (isOut) return 'out';
      if (isIn) return 'in';
      return 'other';
    },
    [focusNode, neighbors],
  );
  const connectTargets = React.useMemo(
    () => (drag === null ? [] : connectableTargets(blueprint, drag.source)),
    [blueprint, drag],
  );

  const registerNode = React.useCallback((id: string) => (node: HTMLElement | null) => {
    if (node === null) nodeRefs.current.delete(id);
    else nodeRefs.current.set(id, node);
  }, []);

  /**
   * Measure every card relative to the canvas container.
   *
   * `useLayoutEffect` + a `ResizeObserver` (when present) keeps edges glued to the cards on resize;
   * without a browser environment this simply never populates `boxes`, which is the documented
   * degradation for tests.
   */
  React.useLayoutEffect(() => {
    const measure = (): void => {
      const container = containerRef.current;
      if (container === null || typeof container.getBoundingClientRect !== 'function') return;
      const origin = container.getBoundingClientRect();
      const next = new Map<string, NodeBox>();
      for (const [id, node] of nodeRefs.current) {
        if (typeof node.getBoundingClientRect !== 'function') continue;
        const rect = node.getBoundingClientRect();
        const sibling = blueprint.siblings.some((candidate) => candidate.id === id);
        const brick = blueprint.bricks.find((candidate) => candidate.id === id);
        const layerLevel = brick === undefined ? undefined : (levelOfLayer(blueprint, brick.layer) ?? undefined);
        next.set(id, {
          id,
          kind: sibling ? 'sibling' : 'brick',
          x: rect.left - origin.left,
          y: rect.top - origin.top,
          width: rect.width,
          height: rect.height,
          ...(layerLevel === undefined ? {} : { layerLevel }),
        });
      }
      setBoxes(next);
      setCanvasSize({ width: container.clientWidth, height: container.scrollHeight });
    };
    measure();
    if (typeof ResizeObserver !== 'undefined' && containerRef.current !== null) {
      const observer = new ResizeObserver(() => measure());
      observer.observe(containerRef.current);
      return () => observer.disconnect();
    }
    return undefined;
  }, [blueprint, bands.length, wing.expanded]);

  const startConnect = React.useCallback((brickId: string) => {
    setDrag({ source: { kind: 'brick', id: brickId }, hovered: null, violation: null });
  }, []);

  const hoverTarget = React.useCallback(
    (node: NodeRef | null) => {
      setDrag((current) => {
        if (current === null) return current;
        if (node === null) return { ...current, hovered: null, violation: null };
        return {
          ...current,
          hovered: node,
          violation: validateConnection(blueprint, { from: current.source, to: node }),
        };
      });
    },
    [blueprint],
  );

  const finishConnect = React.useCallback(() => {
    setDrag((current) => {
      if (current === null) return null;
      if (current.hovered !== null && current.violation === null) {
        props.onConnection?.({ from: current.source, to: current.hovered });
      }
      return null;
    });
  }, [props]);

  return React.createElement(
    'div',
    {
      'data-testid': 'layered-canvas',
      style: { display: 'flex', flexDirection: 'column', gap: SPACE.md, minWidth: 0, height: '100%' },
    },
    // -- toolbar -------------------------------------------------------------
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.md, flexWrap: 'wrap' } },
      React.createElement(Button, {
        onClick: () => props.onTidy?.(),
        testId: 'tidy-layout',
        title: t('canvas.tidy'),
      }, t('canvas.tidy')),
      // "Show every edge" — OFF by default. Edges appear by hovering a brick; this is only for the
      // rare moment a reader wants the whole topology at once.
      React.createElement(Button, {
        onClick: () => {
          const next = !showAllEdges;
          if (props.onShowAllEdgesChange === undefined) setShowAllLocal(next);
          props.onShowAllEdgesChange?.(next);
        },
        testId: 'toggle-all-edges',
        title: t(showAllEdges ? 'canvas.edgesAll.hide' : 'canvas.edgesAll.show'),
        active: showAllEdges,
      }, t(showAllEdges ? 'canvas.edgesAll.hide' : 'canvas.edgesAll.show')),
      React.createElement('span', { style: { flex: '1 1 auto' } }),
      React.createElement(Chip, { testId: 'canvas-hint', tone: 'neutral' }, t('canvas.selectHint')),
    ),
    // Violation feedback while dragging.
    drag !== null && drag.violation !== null
      ? React.createElement(Notice, { tone: 'warn', testId: 'connect-violation' }, t(VIOLATION_KEY[drag.violation]))
      : null,
    // -- body: bands + wing --------------------------------------------------
    React.createElement(
      'div',
      { style: { display: 'flex', gap: SPACE.md, alignItems: 'stretch', minHeight: 0, flex: '1 1 auto' } },
      React.createElement(
        'div',
        {
          ref: containerRef,
          'data-testid': 'canvas-bands',
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: BAND_GAP,
            flex: '1 1 auto',
            minWidth: 0,
            padding: `${SPACE.md}px 0`,
            background: TOKENS.bgBase,
            borderRadius: RADIUS.md,
            border: `1px solid ${TOKENS.borderL1}`,
          },
        },
        ...bands.map((band) => {
          const brickNodes = band.bricks.map((brick) => {
            const approvals = props.approvals.filter((item) => item.brickId === brick.id);
            const questions = props.questions.filter((item) => item.brickId === brick.id);
            const binding = props.bindings[brick.id] ?? null;
            const activity = props.activity.find((item) => item.brickId === brick.id) ?? null;
            const graph = props.graphBricks?.[brick.id];
            return React.createElement(BrickCard, {
              key: brick.id,
              brick,
              binding,
              activity,
              approvals,
              questions,
              ...(graph === undefined
                ? {}
                : { graphState: graph.state as 'not-required' | 'claimed' | 'unclaimed' | 'binding-inconsistent', graphWarning: graph.warning }),
              selected: props.selected?.kind === 'brick' && props.selected.id === brick.id,
              dimmed: isDimmed(focus, brick.id),
              // g-021 option B: the in/out degree is on the card so connectivity survives the default
              // "no lines at all" state.
              degree: degreeLabel(blueprint, brick.id),
              relation: relationOf(brick.id),
              t,
              innerRef: registerNode(brick.id),
              onSelect: (id: string) => props.onSelect({ kind: 'brick', id }),
              onHover: (id: string | null) => {
                setHovered(id === null ? null : { kind: 'brick', id });
                hoverTarget(id === null ? null : { kind: 'brick', id });
              },
              ...(props.onOpenBadge === undefined ? {} : { onBadgeClick: props.onOpenBadge }),
              onStartConnect: startConnect,
            });
          });
          return React.createElement(
            'div',
            {
              key: band.layer.id,
              'data-testid': `layer-band-${band.layer.id}`,
              'data-level': String(band.layer.level),
              style: {
                display: 'flex',
                gap: SPACE.md,
                alignItems: 'stretch',
                padding: `${BAND_PADDING}px ${SPACE.md}px`,
                borderTop: `1px solid ${TOKENS.borderL1}`,
                background: band.layer.level % 2 === 0 ? TOKENS.bgLayer1 : TOKENS.bgBase,
              },
            },
            // Left scale: L0 / L1 … + title + count.
            React.createElement(
              'div',
              {
                'data-testid': `layer-scale-${band.layer.id}`,
                style: {
                  flex: '0 0 104px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: SPACE.xs,
                  color: TOKENS.labelSecondary,
                  fontSize: FONT.small,
                },
              },
              React.createElement('span', { style: { fontWeight: 700, color: TOKENS.labelPrimary } }, `L${band.layer.level}`),
              React.createElement('span', { title: band.layer.title, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, band.layer.title),
              React.createElement('span', { style: { color: TOKENS.labelTertiary } }, t('canvas.brickCount', { count: band.bricks.length })),
            ),
            React.createElement(
              'div',
              {
                'data-testid': `layer-bricks-${band.layer.id}`,
                style: {
                  display: 'grid',
                  gridAutoFlow: 'column',
                  gridAutoColumns: `minmax(${BRICK_MIN_WIDTH}px, ${BRICK_MAX_WIDTH}px)`,
                  gridAutoRows: `${BRICK_CARD_HEIGHT}px`,
                  gap: SPACE.md,
                  flex: '1 1 auto',
                  minWidth: 0,
                  overflowX: 'auto',
                },
              },
              ...brickNodes,
            ),
          );
        }),
        // Edges sit above the cards' background but below them in pointer terms.
        boxes.size > 0
          ? React.createElement(EdgeLayer, {
              blueprint,
              boxes,
              focusNode,
              focus,
              showAllEdges,
              t,
              width: canvasSize.width,
              height: canvasSize.height,
            })
          : null,
        drag !== null
          ? React.createElement(DragHintLayer, {
              blueprint,
              source: drag.source,
              targets: connectTargets,
              hoveredTarget: drag.hovered,
              violation: drag.violation,
              boxes,
              t,
              width: canvasSize.width,
              height: canvasSize.height,
            })
          : null,
        drag !== null
          ? React.createElement('div', {
              'data-testid': 'drag-catcher',
              style: { position: 'fixed', inset: 0, zIndex: 1 },
              onClick: finishConnect,
              onPointerUp: finishConnect,
            })
          : null,
      ),
      // -- Siblings Wing ----------------------------------------------------
      wing.expanded
        ? React.createElement(
            'div',
            {
              'data-testid': 'siblings-wing',
              style: {
                flex: '0 0 232px',
                display: 'flex',
                flexDirection: 'column',
                gap: SPACE.md,
                paddingLeft: SPACE.md,
                // The boundary: a dashed vertical divider = "this building ends here".
                borderLeft: `1px dashed ${TOKENS.borderL3}`,
              },
            },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, justifyContent: 'space-between' } },
              React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.labelTertiary } }, t('canvas.siblingsWing')),
              React.createElement(Button, {
                onClick: () => props.onWingExpandedChange?.(false),
                title: t('canvas.siblingsWing.hide'),
                testId: 'wing-collapse',
                style: { padding: '0 6px' },
              }, '⟨'),
            ),
            ...blueprint.siblings.map((sibling) => {
              const callerCount = blueprint.edges.filter((edge) => edge.to === sibling.id).length;
              const mockResult = props.mockResults?.[sibling.id] ?? null;
              return React.createElement(SiblingCard, {
                key: sibling.id,
                sibling,
                mockResult,
                callerCount,
                selected: props.selected?.kind === 'sibling' && props.selected.id === sibling.id,
                dimmed: isDimmed(focus, sibling.id),
                relation: relationOf(sibling.id),
                t,
                innerRef: registerNode(sibling.id),
                onSelect: (id: string) => props.onSelect({ kind: 'sibling', id }),
                onHover: (id: string | null) => {
                  setHovered(id === null ? null : { kind: 'sibling', id });
                  hoverTarget(id === null ? null : { kind: 'sibling', id });
                },
                ...(props.onVerifySibling === undefined ? {} : { onVerify: props.onVerifySibling }),
              });
            }),
            blueprint.siblings.length === 0
              ? React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.small } }, t('canvas.siblingsWing.empty'))
              : null,
          )
        : React.createElement(
            'div',
            {
              'data-testid': 'siblings-wing-collapsed',
              style: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: SPACE.sm, alignItems: 'flex-end' },
            },
            React.createElement(Button, {
              onClick: () => (wing.hasSiblings ? props.onWingExpandedChange?.(true) : props.onAddSibling?.()),
              testId: wing.hasSiblings ? 'wing-expand' : 'add-sibling',
              title: wing.hasSiblings ? t('canvas.siblingsWing.show') : t('canvas.siblingsWing.add'),
            }, wing.hasSiblings ? t('canvas.siblingsWing.show') : t('canvas.siblingsWing.add')),
          ),
    ),
  );
}
