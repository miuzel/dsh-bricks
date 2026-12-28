/**
 * `client/ui.tsx` — the handful of shared atoms every panel reuses.
 *
 * Why a kit instead of per-component styles: the red-line test can then assert the token discipline
 * in one place, and a theme change (or a font-scale change) lands once. Every atom takes `t` as a
 * thunk-provided translator so nothing here captures a language at module load.
 *
 * @module client/ui
 */

import * as React from 'react';
import type { TranslateFn } from './i18n.ts';
import { FONT, RADIUS, SPACE, TOKENS } from './theme.ts';

export const h = React.createElement;

/** Props shared by every surface (the host passes through slot props, so we keep them loose). */
export interface SurfaceProps {
  readonly t: TranslateFn;
  readonly [key: string]: unknown;
}

export function Button(props: {
  readonly onClick?: ((event?: unknown) => void) | undefined;
  readonly children?: React.ReactNode;
  readonly tone?: 'default' | 'primary' | 'danger' | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  readonly testId?: string | undefined;
  readonly style?: React.CSSProperties | undefined;
  /** Toggle state, for buttons that latch something on/off (e.g. "show every edge"). */
  readonly active?: boolean | undefined;
  /** Accessibility hooks for popover-style toggles (e.g. the About version trigger, g-038). */
  readonly popover?: {
    readonly expanded: boolean;
    readonly label: string;
    readonly haspopup: string;
    readonly controls: string;
  } | undefined;
}): React.ReactElement {
  const { tone = 'default' } = props;
  return h(
    'button',
    {
      type: 'button',
      'data-testid': props.testId,
      title: props.title,
      disabled: props.disabled === true,
      ...(props.active === undefined ? {} : { 'data-active': props.active ? 'true' : 'false', 'aria-pressed': props.active }),
      ...(props.popover === undefined
        ? {}
        : {
            'aria-label': props.popover.label,
            'aria-haspopup': props.popover.haspopup,
            'aria-expanded': props.popover.expanded ? 'true' : 'false',
            'aria-controls': props.popover.controls,
          }),
      onClick: props.disabled === true ? undefined : props.onClick,
      style: {
        font: 'inherit',
        fontSize: FONT.body,
        padding: `${SPACE.xs + 1}px ${SPACE.md}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${props.active === true ? TOKENS.business : TOKENS.borderL2}`,
        cursor: props.disabled === true ? 'not-allowed' : 'pointer',
        opacity: props.disabled === true ? 0.55 : 1,
        background: tone === 'primary' ? TOKENS.buttonPrimaryFill : props.active === true ? TOKENS.hover : 'transparent',
        color: tone === 'primary' ? TOKENS.labelPrimaryForeground : tone === 'danger' ? TOKENS.error : TOKENS.labelPrimary,
        ...props.style,
      },
    },
    props.children,
  );
}

export function Chip(props: {
  readonly children?: React.ReactNode;
  readonly tone?: 'neutral' | 'accent' | 'warn' | 'error' | 'success' | undefined;
  readonly title?: string | undefined;
  readonly testId?: string | undefined;
}): React.ReactElement {
  const color = props.tone === 'warn'
    ? TOKENS.warnLabel
    : props.tone === 'error'
      ? TOKENS.error
      : props.tone === 'success'
        ? TOKENS.success
        : props.tone === 'accent'
          ? TOKENS.business
          : TOKENS.labelSecondary;
  return h(
    'span',
    {
      'data-testid': props.testId,
      title: props.title,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: SPACE.xs,
        fontSize: FONT.small,
        lineHeight: 1.5,
        padding: `0 ${SPACE.sm + 2}px`,
        borderRadius: RADIUS.pill,
        border: `1px solid ${TOKENS.borderL2}`,
        color,
        background: TOKENS.bgLayer2,
        whiteSpace: 'nowrap',
      },
    },
    props.children,
  );
}

/** A small circular light (runtime / mock / contract health). */
export function Dot(props: { readonly color: string; readonly label?: string; readonly testId?: string }): React.ReactElement {
  return h('span', {
    'data-testid': props.testId,
    'aria-label': props.label,
    title: props.label,
    role: 'img',
    style: {
      display: 'inline-block',
      width: 7,
      height: 7,
      borderRadius: RADIUS.pill,
      background: props.color,
      flex: 'none',
      boxShadow: `0 0 0 2px ${TOKENS.bgLayer1}`,
    },
  });
}

export function Badge(props: {
  readonly count: number;
  readonly kind: 'approval' | 'question';
  readonly label: string;
  readonly onClick?: () => void;
  readonly testId?: string;
}): React.ReactElement | null {
  if (props.count <= 0) return null;
  return h(
    'button',
    {
      type: 'button',
      'data-testid': props.testId,
      className: 'db-badge',
      onClick: (event: unknown) => {
        // A badge sits inside the clickable card; without this the card would also select.
        const mouse = event as { stopPropagation?: () => void } | undefined;
        mouse?.stopPropagation?.();
        props.onClick?.();
      },
      style: {
        font: 'inherit',
        fontSize: FONT.small,
        lineHeight: 1.4,
        padding: `0 ${SPACE.sm}px`,
        borderRadius: RADIUS.pill,
        border: `1px solid ${props.kind === 'approval' ? TOKENS.warn : TOKENS.business}`,
        background: TOKENS.bgLayer3,
        color: props.kind === 'approval' ? TOKENS.warnLabel : TOKENS.business,
        cursor: props.onClick === undefined ? 'default' : 'pointer',
        whiteSpace: 'nowrap',
      },
    },
    props.label,
  );
}

/** A labelled section used by the inspector and the integration panel. */
export function Section(props: {
  readonly title: string;
  readonly children?: React.ReactNode;
  readonly testId?: string;
}): React.ReactElement {
  return h(
    'section',
    { 'data-testid': props.testId, style: { display: 'flex', flexDirection: 'column', gap: SPACE.sm } },
    h('h4', {
      style: {
        margin: 0,
        fontSize: FONT.small,
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: TOKENS.labelTertiary,
      },
    }, props.title),
    props.children,
  );
}

/** One key/value row; `value` may be a node. */
export function Field(props: { readonly label: string; readonly value?: React.ReactNode }): React.ReactElement {
  return h(
    'div',
    { style: { display: 'flex', gap: SPACE.md, alignItems: 'baseline', fontSize: FONT.body } },
    h('span', { style: { color: TOKENS.labelTertiary, minWidth: 84, flex: 'none' } }, props.label),
    h('span', { style: { color: TOKENS.labelPrimary, wordBreak: 'break-all' } }, props.value ?? '—'),
  );
}

/** A quiet inline notice (used for conflicts, degradation hints and results). */
export function Notice(props: {
  readonly tone: 'info' | 'warn' | 'error' | 'success';
  readonly children?: React.ReactNode;
  readonly testId?: string;
  readonly onAction?: { readonly label: string; readonly run: () => void } | null;
}): React.ReactElement {
  const color = props.tone === 'error'
    ? TOKENS.error
    : props.tone === 'warn'
      ? TOKENS.warnLabel
      : props.tone === 'success'
        ? TOKENS.success
        : TOKENS.business;
  const background = props.tone === 'error'
    ? TOKENS.error
    : props.tone === 'warn'
      ? TOKENS.warnTertiary
      : props.tone === 'success'
        ? TOKENS.successTertiary
        : TOKENS.bgLayer2;
  return h(
    'div',
    {
      'data-testid': props.testId,
      role: props.tone === 'error' ? 'alert' : 'status',
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: SPACE.md,
        flexWrap: 'wrap',
        fontSize: FONT.body,
        lineHeight: 1.5,
        padding: `${SPACE.sm}px ${SPACE.md}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${color}`,
        // Error uses the state colour as a wash; others use the soft tertiary layer.
        background: props.tone === 'error' ? TOKENS.bgLayer2 : background,
        color: props.tone === 'error' ? TOKENS.error : TOKENS.labelPrimary,
      },
    },
    h('span', { style: { flex: '1 1 auto', minWidth: 0 } }, props.children),
    props.onAction !== null && props.onAction !== undefined
      ? h(Button, { onClick: () => props.onAction?.run(), testId: props.testId === undefined ? undefined : `${props.testId}-action` }, props.onAction.label)
      : null,
  );
}

/** Scrollable panel shell shared by the inspector drawer and the integration panel. */
export function Panel(props: {
  readonly title?: string;
  readonly children?: React.ReactNode;
  readonly onClose?: () => void;
  readonly closeLabel?: string;
  readonly testId?: string;
  readonly width?: number | string;
}): React.ReactElement {
  return h(
    'aside',
    {
      'data-testid': props.testId,
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.md,
        width: props.width ?? '100%',
        minWidth: 0,
        height: '100%',
        overflowY: 'auto',
        padding: SPACE.md,
        background: TOKENS.bgLayer1,
        borderLeft: `1px solid ${TOKENS.borderL1}`,
        color: TOKENS.labelPrimary,
        boxSizing: 'border-box',
      },
    },
    props.title === undefined
      ? null
      : h(
          'header',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: SPACE.md } },
          h('h3', { style: { margin: 0, fontSize: FONT.heading, fontWeight: 600 } }, props.title),
          props.onClose === undefined
            ? null
            : h(Button, { onClick: () => props.onClose?.(), title: props.closeLabel, testId: 'panel-close' }, props.closeLabel ?? '×'),
        ),
    props.children,
  );
}

/** Inline `<code>` styling for ids (monospace via theme-agnostic stack, colour via token). */
export function Mono(props: { readonly children?: React.ReactNode }): React.ReactElement {
  return h(
    'code',
    {
      style: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: FONT.small,
        padding: `0 ${SPACE.xs + 1}px`,
        borderRadius: RADIUS.sm,
        background: TOKENS.markdownCodeBlock,
        color: TOKENS.labelSecondary,
        wordBreak: 'break-all',
      },
    },
    props.children,
  );
}
