/**
 * `client/theme.ts` — **every** colour/space/border value used by the UI, as `--dsw-alias-*` tokens.
 *
 * The packing red-line is "全部路径使用 `--dsw-alias-*` 主题 token". Centralising them here is what
 * makes that line *checkable*: the red-line test reads this file plus every component and asserts
 * that no literal colour (`#rgb`, `rgb(`, `hsl(`, named CSS colours) appears anywhere in `client/`.
 *
 * Token names are not invented — each one below is used by DSH's own client packages (verified by
 * scanning `@deepseek-ai/dsh-client-ui-*` stylesheets), so a theme change in the host restyles this
 * view automatically instead of leaving it stranded on a hard-coded palette.
 *
 * @module client/theme
 */

/** Status colour band per brick status (state business/success/warn/error + neutral labels). */
export const STATUS_BAND: Readonly<Record<string, string>> = {
  proposed: 'var(--dsw-alias-state-business-primary)',
  scaffolded: 'var(--dsw-alias-state-business-primary)',
  active: 'var(--dsw-alias-state-business-primary)',
  verifying: 'var(--dsw-alias-state-warn-primary)',
  ready: 'var(--dsw-alias-state-success-primary)',
  integrated: 'var(--dsw-alias-state-success-primary)',
  published: 'var(--dsw-alias-state-success-primary)',
  drifted: 'var(--dsw-alias-state-warn-primary)',
  blocked: 'var(--dsw-alias-state-error-primary)',
};

/** Mock health light colours. `none` is intentionally *neutral* grey, not red (see canvas-model). */
export const MOCK_LIGHT: Readonly<Record<string, string>> = {
  ready: 'var(--dsw-alias-state-success-primary)',
  drifted: 'var(--dsw-alias-state-warn-primary)',
  failed: 'var(--dsw-alias-state-error-primary)',
  none: 'var(--dsw-alias-label-tertiary)',
};

/** Runtime light colours. */
export const RUNTIME_LIGHT: Readonly<Record<string, string>> = {
  running: 'var(--dsw-alias-state-success-primary)',
  idle: 'var(--dsw-alias-state-idle-primary)',
  offline: 'var(--dsw-alias-label-tertiary)',
};

export const TOKENS = {
  // -- surfaces ---------------------------------------------------------------
  bgBase: 'var(--dsw-alias-bg-base)',
  bgLayer1: 'var(--dsw-alias-bg-layer-1)',
  bgLayer2: 'var(--dsw-alias-bg-layer-2)',
  bgLayer3: 'var(--dsw-alias-bg-layer-3)',
  bgMask: 'var(--dsw-alias-bg-mask-1)',
  // -- text -------------------------------------------------------------------
  labelPrimary: 'var(--dsw-alias-label-primary)',
  labelSecondary: 'var(--dsw-alias-label-secondary)',
  labelTertiary: 'var(--dsw-alias-label-tertiary)',
  labelCaption: 'var(--dsw-alias-label-caption)',
  labelPrimaryForeground: 'var(--dsw-alias-label-primary-foreground)',
  link: 'var(--dsw-alias-link)',
  // -- borders ----------------------------------------------------------------
  borderL1: 'var(--dsw-alias-border-l1)',
  borderL2: 'var(--dsw-alias-border-l2)',
  borderL3: 'var(--dsw-alias-border-l3)',
  borderL4: 'var(--dsw-alias-border-l4)',
  // -- interaction ------------------------------------------------------------
  hover: 'var(--dsw-alias-interactive-bg-hover)',
  hoverSolid: 'var(--dsw-alias-interactive-bg-hover-solid)',
  hoverDanger: 'var(--dsw-alias-interactive-bg-hover-danger)',
  active: 'var(--dsw-alias-interactive-bg-active)',
  buttonPrimaryFill: 'var(--dsw-alias-button-primary-fill)',
  // -- states -----------------------------------------------------------------
  success: 'var(--dsw-alias-state-success-primary)',
  successTertiary: 'var(--dsw-alias-state-success-tertiary)',
  warn: 'var(--dsw-alias-state-warn-primary)',
  warnTertiary: 'var(--dsw-alias-state-warn-tertiary)',
  warnLabel: 'var(--dsw-alias-state-warn-label)',
  error: 'var(--dsw-alias-state-error-primary)',
  business: 'var(--dsw-alias-state-business-primary)',
  idle: 'var(--dsw-alias-state-idle-primary)',
  markdownCodeBlock: 'var(--dsw-alias-markdown-code-block)',
  tooltipBg: 'var(--dsw-alias-tooltip-bg)',
  tooltipLabel: 'var(--dsw-alias-tooltip-label)',
} as const;

/** Typography/spacing scales (unitless numbers; no colour leaves the token set). */
export const SPACE = { xs: 2, sm: 4, md: 8, lg: 12, xl: 16 } as const;
export const RADIUS = { sm: '4px', md: '6px', lg: '10px', pill: '999px' } as const;
export const FONT = { small: 11, body: 12, title: 13, heading: 14 } as const;

/** Dash pattern for the cross-boundary (sibling) edge — orthogonal to internal solid edges. */
export const EXTERNAL_EDGE_DASH = '5 4';
/** Border style marker for the "building boundary" divider. */
export const BOUNDARY_WIDTH = 1;
