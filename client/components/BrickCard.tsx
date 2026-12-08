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
import { runtimeLight } from '../canvas-model.ts';

export interface BrickCardProps {
  readonly brick: Brick;
  readonly binding: BindingRecord | null;
  readonly activity: SupervisorActivity | null;
  readonly approvals: readonly PendingApproval[];
  readonly questions: readonly PendingQuestion[];
  readonly selected: boolean;
  readonly dimmed: boolean;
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
  return React.createElement(
    'div',
    {
      ref: props.innerRef,
      'data-testid': `brick-${brick.id}`,
      'data-brick-id': brick.id,
      'data-selected': props.selected ? 'true' : 'false',
      'data-dimmed': dimmed ? 'true' : 'false',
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
        border: `1px solid ${props.selected ? TOKENS.business : TOKENS.borderL2}`,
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
    ),
    React.createElement(
      'span',
      {
        style: { marginTop: 'auto', fontSize: FONT.small, color: TOKENS.labelTertiary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: brick.id,
      },
      brick.id,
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
