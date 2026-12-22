/**
 * `client/components/BrickCard.tsx` — one equal-height brick card.
 *
 * Visual contract (DESIGN §7.1): a status colour band, a runtime light, a pending-approval badge, the
 * kind and version chips. The card is a `<button role=…>`-free `div` with `tabIndex`/`onKeyDown` so it
 * is keyboard-selectable without pretending to be a control (it selects, it does not submit).
 *
 * @module components/BrickCard
 */

import * as React from 'react';
import type { Brick, BindingRecord, PendingApproval, PendingQuestion, SupervisorActivity } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Badge, Chip, Dot } from '../ui.tsx';
import { FONT, RADIUS, RUNTIME_LIGHT, SPACE, STATUS_BAND, TOKENS } from '../theme.ts';
import { runtimeLight, type DegreeLabel } from '../canvas-model.ts';

/**
 * How a card relates to the brick the pointer is on (g-021).
 *
 * With every line hidden by default the hover has to carry the relation *itself*: the hovered brick
 * states what it is, and each one-hop neighbour states which way the arrow would run.
 */
export type CardRelation = 'self' | 'out' | 'in' | 'both' | 'other';

export interface BrickCardProps {
  readonly brick: Brick;
  readonly binding: BindingRecord | null;
  readonly activity: SupervisorActivity | null;
  readonly approvals: readonly PendingApproval[];
  readonly questions: readonly PendingQuestion[];
  /** g-033: dsh-graph supervision state for this brick (optional — older hosts send none). */
  readonly graphWarning?: string | null | undefined;
  readonly graphState?: 'not-required' | 'claimed' | 'unclaimed' | 'binding-inconsistent' | undefined;
  readonly selected: boolean;
  readonly dimmed: boolean;
  /** In/out degree, shown on the card so connectivity survives the default "no lines" state. */
  readonly degree?: DegreeLabel;
  /** Relation to the currently hovered/selected brick, if any. */
  readonly relation?: CardRelation;
  readonly t: TranslateFn;
  readonly onSelect: (brickId: string) => void;
  readonly onHover: (brickId: string | null) => void;
  readonly onBadgeClick?: (brickId: string, kind: 'approval' | 'question') => void;
  /** Starts a dependency drag from this brick's bottom port. */
  readonly onStartConnect?: (brickId: string) => void;
  /** Test hook: the card's measured DOM node (canvas measures for edge routing). */
  readonly innerRef?: (node: HTMLElement | null) => void;
}

export function BrickCard(props: BrickCardProps): React.ReactElement {
  const { brick, t } = props;
  const light = runtimeLight(props.binding, props.activity);
  const band = STATUS_BAND[brick.status] ?? TOKENS.labelTertiary;
  const dimmed = props.dimmed;
  const relation = props.relation ?? 'other';
  const degree = props.degree;
  // A neighbour of the hovered brick gets a coloured ring; the hovered brick itself gets the selection
  // ring. `out`/`in` differ so the direction is readable without a single line being drawn.
  const relationColor = relation === 'self' ? TOKENS.business : relation === 'other' ? null : TOKENS.link;
  // g-035: delivery semantics for the chip — explicit `delivery.build` wins; omitted ⇒ inferred
  // (dist-extract + build_cmd = recompilable, everything else frozen), same rule as core/model.
  const deliveryBuild: 'frozen' | 'recompilable' | null =
    brick.delivery === undefined
      ? null
      : brick.delivery.build ??
        (brick.delivery.mode === 'dist-extract' && brick.delivery.build_cmd !== undefined && brick.delivery.build_cmd.length > 0
          ? 'recompilable'
          : 'frozen');
  const borderColor = props.selected || relation === 'self'
    ? TOKENS.business
    : relationColor !== null
      ? relationColor
      : TOKENS.borderL2;
  return React.createElement(
    'div',
    {
      ref: props.innerRef,
      'data-testid': `brick-${brick.id}`,
      'data-brick-id': brick.id,
      'data-selected': props.selected ? 'true' : 'false',
      'data-dimmed': dimmed ? 'true' : 'false',
      'data-relation': relation,
      tabIndex: 0,
      role: 'button',
      'aria-pressed': props.selected,
      onClick: () => props.onSelect(brick.id),
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          props.onSelect(brick.id);
        }
      },
      onMouseEnter: () => props.onHover(brick.id),
      onMouseLeave: () => props.onHover(null),
      onFocus: () => props.onHover(brick.id),
      onBlur: () => props.onHover(null),
      style: {
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.xs,
        // Equal height is a canvas invariant: the grid row fixes height, so no card can jog the band.
        height: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        // Longhands only, never the `padding` shorthand: mixing the two lets one side reset the others
        // (the bottom padding collapsed to 0, which is why the brick id text sat flush against the card
        // edge and the out-port overlapped it).
        paddingTop: SPACE.sm,
        paddingRight: SPACE.md,
        // Extra room at the bottom for the brick id line and the port dot that hangs below it.
        paddingBottom: SPACE.md + 6,
        paddingLeft: SPACE.md + 4,
        borderRadius: RADIUS.md,
        border: `${relation === 'self' || relationColor !== null ? 2 : 1}px solid ${borderColor}`,
        // A neighbour lifts above the unrelated cards instead of merely tinting: at nine cards the
        // border alone is easy to miss, and the ring must still read when the card is on a busy band.
        boxShadow: relation === 'out' || relation === 'in' || relation === 'both'
          ? `0 0 0 2px ${TOKENS.link}, 0 2px 10px ${TOKENS.bgMask}`
          : undefined,
        background: TOKENS.bgLayer2,
        color: TOKENS.labelPrimary,
        cursor: 'pointer',
        opacity: dimmed ? 0.4 : 1,
        transition: 'opacity 120ms ease, border-color 120ms ease',
        overflow: 'hidden',
      },
    },
    // Status colour band down the left edge.
    React.createElement('span', {
      'data-testid': `brick-band-${brick.id}`,
      'aria-hidden': 'true',
      style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 3, background: band },
    }),
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm } },
      React.createElement(Dot, { color: RUNTIME_LIGHT[light] ?? TOKENS.labelTertiary, label: t(`brick.${light}`), testId: `runtime-${brick.id}` }),
      React.createElement('span', {
        style: { fontSize: FONT.title, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' },
        title: brick.title,
      }, brick.title),
      React.createElement(Badge, {
        count: props.approvals.length,
        kind: 'approval',
        label: t('brick.approvalBadge', { count: props.approvals.length }),
        testId: `approval-badge-${brick.id}`,
        ...(props.onBadgeClick === undefined ? {} : { onClick: () => props.onBadgeClick?.(brick.id, 'approval') }),
      }),
      React.createElement(Badge, {
        count: props.questions.length,
        kind: 'question',
        label: t('brick.questionBadge', { count: props.questions.length }),
        testId: `question-badge-${brick.id}`,
        ...(props.onBadgeClick === undefined ? {} : { onClick: () => props.onBadgeClick?.(brick.id, 'question') }),
      }),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: SPACE.xs, fontSize: FONT.small } },
      React.createElement(Chip, { tone: 'neutral', testId: `brick-kind-${brick.id}` },
        t(brick.kind === 'local' ? 'brick.kind.local' : 'brick.kind.externalPublished')),
      React.createElement(Chip, { tone: 'accent', testId: `brick-status-${brick.id}` }, t(`status.${brick.status}`)),
      React.createElement(Chip, { tone: 'neutral' }, `v${brick.version}`),
      // g-035: the delivery semantics are visible at a glance — `frozen` (integrator only mounts the
      // committed artifact, never builds) vs `recompilable` (integrator may rebuild in a closed
      // scratch tree). Backward compatible: a brick without `delivery` shows no chip.
      deliveryBuild !== null
        ? React.createElement(
            Chip,
            {
              tone: deliveryBuild === 'frozen' ? 'neutral' : 'accent',
              testId: `brick-delivery-${brick.id}`,
              title: `${t('brick.deliveryBuild')}: ${t('brick.deliveryBuild.frozen')} / ${t('brick.deliveryBuild.recompilable')}`,
            },
            t(`brick.deliveryBuild.${deliveryBuild}`),
          )
        : null,
      // g-033: a brick whose dsh-graph handoff is required but missing (or names another session)
      // carries a visible warning — a Brick `ready` must not read as Graph delivery.
      props.graphState === 'unclaimed' || props.graphState === 'binding-inconsistent'
        ? React.createElement(
            Chip,
            {
              tone: 'warn',
              testId: `brick-graph-warning-${brick.id}`,
              title: props.graphWarning ?? undefined,
            },
            t('brick.graphNotClaimed'),
          )
        : null,
    ),
    React.createElement(
      'div',
      { style: { marginTop: 'auto', display: 'flex', alignItems: 'center', gap: SPACE.sm, minWidth: 0 } },
      React.createElement(
        'span',
        {
          style: { fontSize: FONT.small, color: TOKENS.labelTertiary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto' },
          title: brick.id,
        },
        brick.id,
      ),
      // `↗out ↙in` — the answer to "who is this brick connected to?" without spending a hover. Omitted
      // entirely for an isolated brick so the card does not advertise a meaningless `↗0 ↙0`.
      degree !== undefined && degree.text !== ''
        ? React.createElement(
            'span',
            {
              'data-testid': `brick-degree-${brick.id}`,
              'data-degree-in': String(degree.in),
              'data-degree-out': String(degree.out),
              title: t('canvas.edge.degree', { out: degree.out, in: degree.in }),
              style: {
                flex: '0 0 auto',
                fontSize: FONT.small,
                fontVariantNumeric: 'tabular-nums',
                color: TOKENS.labelSecondary,
                background: TOKENS.bgLayer1,
                border: `1px solid ${TOKENS.borderL1}`,
                borderRadius: RADIUS.sm,
                padding: '0 4px',
                whiteSpace: 'nowrap',
              },
            },
            degree.text,
          )
        : null,
    ),
    // Bottom consume port: the only legal drag origin for a down-edge.
    React.createElement('span', {
      'data-testid': `port-out-${brick.id}`,
      title: t('edge.internal'),
      onPointerDown: (event: React.PointerEvent) => {
        // The port starts a connection; it must not also select the card.
        event.stopPropagation();
        props.onStartConnect?.(brick.id);
      },
      style: {
        position: 'absolute',
        left: '50%',
        bottom: -5,
        width: 10,
        height: 10,
        marginLeft: -5,
        borderRadius: RADIUS.pill,
        border: `1.5px solid ${TOKENS.borderL3}`,
        background: TOKENS.bgBase,
        cursor: 'crosshair',
      },
    }),
  );
}
