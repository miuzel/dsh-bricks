/**
 * `client/components/HeaderBadge.tsx` — the light-weight status markers rendered in the host's
 * session header and session rows.
 *
 * These surfaces are mounted in *other* plugins' chrome, so they must be:
 *
 * - **tiny** — a chip, never a panel;
 * - **honest when empty** — no chip at all when there is nothing to report (an always-on "0" badge is
 *   noise the user learns to ignore);
 * - **clickable only when useful** — the approval count jumps to the blocked session, everything else
 *   just opens the blueprint view.
 *
 * The badge renders from a *passed-in* snapshot rather than fetching: the owning view owns the store,
 * and a header badge that opened its own EventSource would double every event handler.
 *
 * @module components/HeaderBadge
 */

import * as React from 'react';
import type { BadgeCounts } from '../canvas-model.ts';
import type { TranslateFn } from '../i18n.ts';
import { Chip } from '../ui.tsx';
import { FONT, SPACE, TOKENS } from '../theme.ts';
import { useLocaleRevision, type LocaleSourceLike } from '../hooks.ts';

export interface HeaderBadgeProps {
  readonly counts: BadgeCounts;
  readonly role: 'master' | 'brick' | null;
  readonly t: TranslateFn;
  /** Live i18n runtime; the badge is mounted in *another plugin's* chrome and must follow the language. */
  readonly i18n?: LocaleSourceLike | null;
  readonly onApproveJump?: () => void;
  readonly onOpenView?: () => void;
}

export function HeaderBadge(props: HeaderBadgeProps): React.ReactElement | null {
  useLocaleRevision(props.i18n ?? null);
  const { counts } = props;
  const t = props.i18n?.t ?? props.t;
  const empty = counts.approvals === 0 && counts.proposals === 0 && counts.drifted === 0 && props.role === null;
  if (empty) return null;
  return React.createElement(
    'span',
    {
      'data-testid': 'header-badge',
      style: { display: 'inline-flex', alignItems: 'center', gap: SPACE.sm, fontSize: FONT.small, color: TOKENS.labelSecondary },
    },
    props.role !== null
      ? React.createElement(Chip, { tone: 'neutral', testId: 'header-role' },
          t(props.role === 'master' ? 'header.master' : 'header.brick'))
      : null,
    counts.approvals > 0
      ? React.createElement('span', {
          'data-testid': 'header-approvals',
          role: props.onApproveJump === undefined ? undefined : 'button',
          tabIndex: props.onApproveJump === undefined ? undefined : 0,
          onClick: () => props.onApproveJump?.(),
          onKeyDown: (event: React.KeyboardEvent) => {
            if (props.onApproveJump !== undefined && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              props.onApproveJump();
            }
          },
          style: { cursor: props.onApproveJump === undefined ? 'default' : 'pointer' },
        }, React.createElement(Chip, { tone: 'warn', testId: 'header-approvals-chip' }, t('header.approvals', { count: counts.approvals })))
      : null,
    counts.proposals > 0
      ? React.createElement('span', {
          'data-testid': 'header-proposals',
          onClick: () => props.onOpenView?.(),
          style: { cursor: props.onOpenView === undefined ? 'default' : 'pointer' },
        }, React.createElement(Chip, { tone: 'accent' }, t('header.proposals', { count: counts.proposals })))
      : null,
    counts.drifted > 0
      ? React.createElement('span', { 'data-testid': 'header-drifted' },
          React.createElement(Chip, { tone: 'warn' }, t('header.drifted', { count: counts.drifted })))
      : null,
  );
}

/**
 * The left sidebar session-row marker.
 *
 * `position` mirrors the two host seats: `leading` paints a role dot before the title, `trailing` a
 * count after it. Anything else renders nothing — an unknown seat must not guess a layout.
 */
export function SessionRowMarker(props: {
  readonly position: 'leading' | 'trailing' | string;
  readonly role: 'master' | 'brick' | null;
  readonly approvals: number;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
}): React.ReactElement | null {
  useLocaleRevision(props.i18n ?? null);
  if (props.position !== 'leading' && props.position !== 'trailing') return null;
  if (props.role === null && props.approvals === 0) return null;
  const t = props.i18n?.t ?? props.t;
  const dot = React.createElement('span', {
    'data-testid': `session-row-${props.position}`,
    'data-role': props.role ?? 'none',
    title: props.role === null ? undefined : t(props.role === 'master' ? 'header.master' : 'header.brick'),
    style: {
      display: 'inline-block',
      width: 6,
      height: 6,
      borderRadius: '999px',
      marginInline: SPACE.xs,
      flex: 'none',
      background: props.approvals > 0
        ? TOKENS.warn
        : props.role === 'master'
          ? TOKENS.business
          : TOKENS.labelTertiary,
    },
  });
  if (props.position === 'trailing' && props.approvals > 0) {
    return React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: SPACE.xs } },
      dot,
      React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.warnLabel } }, String(props.approvals)));
  }
  return dot;
}
