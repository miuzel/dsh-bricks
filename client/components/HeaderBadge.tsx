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
      ? React.createElement('span', {
          'data-testid': 'header-drifted',
          title: t('header.driftedTooltip', { count: counts.drifted }),
          'aria-label': t('header.driftedTooltip', { count: counts.drifted }),
        },
          React.createElement(Chip, {
            tone: 'warn',
            title: t('header.driftedTooltip', { count: counts.drifted }),
          }, t('header.drifted', { count: counts.drifted })))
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

/**
 * The **bricks-master** badge (target §B) — zh「BRICKS建造者」/ en「BRICKS BUILDER」.
 *
 * Same mechanism and place as dsh-graph's `SupervisorHeaderBadge`
 * (`lib/client.js:6423` in dsh-graph 1.2.0), and the same four constraints that make that one work:
 *
 * 1. **Top-level slot ⇒ no host re-render.** `conversation.session.header.actions` is rendered by
 *    another plugin's chrome and is *not* re-rendered when the locale changes, so this component
 *    subscribes through {@link useLocaleRevision} itself and re-reads the translator on every render.
 * 2. **The session decides, not a global switch.** The badge appears only when the session it is
 *    mounted in **is** the bound master (`bindings.master_session_id === sessionId`). Any other
 *    session — including one that merely loaded the skill — renders `null`, so the chrome never lies
 *    about who the Master is.
 * 3. **Identity comes from props, like dsh-graph reads it.** `props.sessionId` is the documented
 *    session-scope prop (`dsh-client-ui-session` merges `SessionStandardProps.sessionId`); the
 *    `session.sessionId` / `id` fallbacks are kept because that is exactly the ladder dsh-graph ships.
 * 4. **Nothing to say ⇒ nothing rendered.** A `null`/empty session id renders nothing rather than an
 *    empty chip.
 *
 * Rendering is plain React (`createElement`) with inline styles, matching the rest of this file: the
 * packing red line forbids importing the host's private UI packages.
 */
export interface MasterBadgeConnectorProps {
  /** The session this header belongs to. */
  readonly sessionId?: string | null;
  /** `bindings.master_session_id` from `GET /state`; `null` when the repo is uninitialized/unbound. */
  readonly masterSessionId?: string | null;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
}

export function MasterBadge(props: {
  readonly visibleSessionId?: string | null;
  readonly masterSessionId?: string | null;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
}): React.ReactElement | null {
  // Constraint 1: subscribe to the locale *inside* the component that renders translated text.
  useLocaleRevision(props.i18n ?? null);
  const sessionId = props.visibleSessionId ?? null;
  const masterSessionId = props.masterSessionId ?? null;
  // Constraint 2 + 4: only the bound master session shows the badge.
  if (sessionId === null || sessionId === '' || masterSessionId === null || sessionId !== masterSessionId) {
    return null;
  }
  const t = props.i18n?.t ?? props.t;
  return React.createElement(
    'span',
    {
      'data-testid': 'header-master-badge',
      role: 'status',
      title: t('header.master.badgeTooltip'),
      'aria-label': t('header.master.badgeTooltip'),
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        whiteSpace: 'nowrap',
        borderRadius: 6,
        padding: '2px 7px',
        fontSize: 12,
        lineHeight: 1.4,
        flexShrink: 0,
        // A host surface token (never a literal colour — the packing red-line test enforces that):
        // layer-2 reads as a chip against the header in both themes.
        background: TOKENS.bgLayer2,
        color: TOKENS.business,
      },
    },
    t('header.master.badge'),
  );
}

/**
 * Read the session id out of whatever shape the host hands the header slot.
 *
 * Mirrors dsh-graph's ladder (`props?.sessionId ?? props?.session?.sessionId ?? props?.id`) so the
 * badge keeps working if the host moves the identity one level down.
 */
export function sessionIdFromProps(props: Record<string, unknown> | null | undefined): string | null {
  if (props === null || props === undefined) return null;
  const candidates: unknown[] = [
    props['sessionId'],
    (props['session'] as { sessionId?: unknown } | undefined)?.sessionId,
    props['id'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}
