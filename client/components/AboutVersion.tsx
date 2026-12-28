/**
 * `client/components/AboutVersion.tsx` — the header version trigger (g-038).
 *
 * Clicking the `vX.Y.Z` trigger opens an **About** popover (title, thanks, repository link,
 * ★ Star and open-issue links) instead of navigating away. The interaction and accessibility
 * contract mirrors dsh-graph's g-735 `about-version.js`, with one deliberate difference: the
 * popover lives inside the trigger's own root element (not portaled to `document.body`). The
 * blueprint view root already is the scroll boundary (`overflow: hidden` with the body as the
 * scroll pane — there is no clipping `overflow:auto` ancestor on the header), so the fixed
 * positioned `role="tooltip"` is not clipped by a scrolling container, while staying in the same
 * React tree keeps the outside-click predicate simple and reliable.
 *
 * Contract:
 * - `position: fixed`; the placement is computed from the trigger's rectangle with a viewport
 *   edge flip (above → below when the space above is too small) and horizontal clamping.
 * - `role="tooltip"`, a stable id, `aria-expanded` / `aria-controls` / `aria-label` on the button.
 * - Esc, outside click, and a second click on the trigger all close; at most one popover is open
 *   at a time (the view owns the single boolean).
 * - Never uses a native `title` attribute.
 * - All copy comes from `client/i18n.ts` (`about.*`, zh/en); the version only from
 *   {@link PLUGIN_VERSION}.
 *
 * @module components/AboutVersion
 */

import * as React from 'react';
import type { TranslateFn } from '../i18n.ts';
import { PLUGIN_VERSION } from '../constants.ts';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import { Button } from '../ui.tsx';

/** Stable ids shared by the trigger's `aria-controls` and the popover element. */
export const ABOUT_TRIGGER_ID = 'dsh-bricks-about-trigger';
export const ABOUT_POPOVER_ID = 'dsh-bricks-about-popover';

/** Popover geometry. Width is capped to the viewport with an edge margin on each side. */
export const ABOUT_POPOVER_WIDTH = 300;
export const ABOUT_POPOVER_EDGE = 8;
/** Minimum above/below space for the popover to fit its content. */
export const ABOUT_POPOVER_MIN_HEIGHT = 200;
/** Gap between the trigger and the popover. */
export const ABOUT_POPOVER_GAP = 6;

/** The public repository links shown in the popover (no GitHub API, no star count). */
export const ABOUT_REPO_URL = 'https://github.com/miuzel/dsh-bricks';
export const ABOUT_ISSUE_URL = 'https://github.com/miuzel/dsh-bricks/issues/new';

/** Trigger rectangle in viewport coordinates (`getBoundingClientRect()`). */
export interface AboutRect {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

/** Fixed-position placement of the popover relative to the trigger and the viewport. */
export interface AboutPlacement {
  readonly left: number;
  readonly width: number;
  /** Set when placed above the trigger. */
  readonly bottom?: number;
  /** Set when placed below the trigger. */
  readonly top?: number;
  readonly placement: 'above' | 'below';
}

/**
 * Pure placement (g-735 `aboutPopoverPlacement`): put the popover above the trigger when there is
 * at least {@link ABOUT_POPOVER_MIN_HEIGHT}px above it; otherwise flip below. Both sides clamp to
 * the viewport horizontally so the popover stays fully inside it.
 */
export function aboutPopoverPlacement(rect: AboutRect, viewportWidth: number, viewportHeight: number): AboutPlacement {
  const width = Math.min(ABOUT_POPOVER_WIDTH, Math.max(0, viewportWidth - ABOUT_POPOVER_EDGE * 2));
  const left = Math.max(ABOUT_POPOVER_EDGE, Math.min(rect.left, viewportWidth - ABOUT_POPOVER_EDGE - width));
  const above = rect.top - ABOUT_POPOVER_EDGE >= ABOUT_POPOVER_MIN_HEIGHT;
  if (above) {
    return {
      left,
      width,
      bottom: Math.max(0, viewportHeight - rect.top + ABOUT_POPOVER_GAP),
      placement: 'above',
    };
  }
  return {
    left,
    width,
    top: Math.max(0, rect.bottom + ABOUT_POPOVER_GAP),
    placement: 'below',
  };
}

export interface AboutVersionProps {
  readonly t: TranslateFn;
  /** Controlled open state from the view's single boolean (so at most one popover exists). */
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Internal: render the popover without the mount-time placement effect (static SSR / state tests). */
  readonly initialStatic?: boolean;
}

/**
 * Version trigger + About popover. Controlled by the view's single `open` boolean so only one
 * popover exists at a time. Renders the popover inline (no portal) inside its own root element.
 */
export function AboutVersion(props: AboutVersionProps): React.ReactElement {
  const { t, open, onOpenChange, initialStatic = false } = props;
  const rootRef = React.useRef<HTMLSpanElement>(null);
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const [placement, setPlacement] = React.useState<AboutPlacement | null>(null);

  // Refresh the fixed-position anchor and viewport metrics while the popover is open so edge
  // flips and resizes stay correct. No-op in SSR (effects do not run).
  React.useEffect(() => {
    if (!open || initialStatic) return undefined;
    const update = (): void => {
      const el = triggerRef.current;
      if (el === null || typeof el.getBoundingClientRect !== 'function') return;
      const next = el.getBoundingClientRect();
      setPlacement(
        aboutPopoverPlacement(
          { left: next.left, top: next.top, bottom: next.bottom },
          window.innerWidth,
          window.innerHeight,
        ),
      );
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, initialStatic]);

  // Closed ⇒ drop the last placement so reopening starts from a fresh measurement.
  React.useEffect(() => {
    if (!open) setPlacement(null);
  }, [open]);

  // Esc / outside click. The popover is inside the root, so a click on a link inside it is
  // "inside" and does NOT close; a click on the trigger itself is handled by the button's onClick
  // (a second click closes), and we ignore it here to avoid a toggle-plus-close double fire.
  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onOpenChange(false);
    };
    const onMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      const root = rootRef.current;
      if (root !== null && target !== null && root.contains(target)) return;
      onOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [open, onOpenChange]);

  const triggerLabel = t('about.triggerLabel', { version: PLUGIN_VERSION });
  const title = t('about.title', { version: PLUGIN_VERSION });

  return (
    <span ref={rootRef} data-testid="about-version">
      <Button
        testId="about-version-trigger"
        popover={{
          expanded: open,
          label: title,
          haspopup: 'dialog',
          controls: ABOUT_POPOVER_ID,
        }}
        active={open}
        onClick={() => onOpenChange(!open)}
      >
        {triggerLabel}
      </Button>
      {open ? (
        <div
          id={ABOUT_POPOVER_ID}
          role="tooltip"
          data-testid="about-popover"
          data-placement={placement?.placement ?? 'below'}
          style={{
            position: 'fixed',
            zIndex: 1000,
            top: placement?.top ?? 0,
            bottom: placement?.bottom,
            left: placement ? placement.left : ABOUT_POPOVER_EDGE,
            width: placement ? placement.width : ABOUT_POPOVER_WIDTH,
            maxWidth: `calc(100vw - ${ABOUT_POPOVER_EDGE * 2}px)`,
            boxSizing: 'border-box',
            padding: `${SPACE.lg}px`,
            background: TOKENS.bgLayer3,
            color: TOKENS.labelPrimary,
            border: `1px solid ${TOKENS.borderL2}`,
            borderRadius: RADIUS.md,
            boxShadow: `0 ${SPACE.sm}px ${SPACE.xl}px ${TOKENS.bgMask}`,
            fontSize: FONT.body,
            lineHeight: 1.6,
          }}
        >
          <div data-testid="about-title" style={{ fontWeight: 700, fontSize: FONT.title, marginBottom: SPACE.sm }}>
            {title}
          </div>
          <div data-testid="about-thanks" style={{ opacity: 0.92 }}>
            {t('about.thanks')}
          </div>
          <div style={{ marginTop: SPACE.md }}>
            <div style={{ color: TOKENS.labelSecondary }}>{t('about.repoLabel')}</div>
            <a
              href={ABOUT_REPO_URL}
              target="_blank"
              rel="noreferrer"
              data-testid="about-repo-link"
              style={{ color: TOKENS.link, wordBreak: 'break-all', textDecoration: 'underline' }}
            >
              {t('about.repoUrl')}
            </a>
          </div>
          <div style={{ display: 'flex', gap: SPACE.md, marginTop: SPACE.lg, flexWrap: 'wrap' }}>
            <a
              href={ABOUT_REPO_URL}
              target="_blank"
              rel="noreferrer"
              data-testid="about-star-link"
              style={{
                color: TOKENS.link,
                border: `1px solid ${TOKENS.borderL2}`,
                borderRadius: RADIUS.sm,
                padding: `${SPACE.xs}px ${SPACE.md}px`,
                textDecoration: 'none',
              }}
            >
              {t('about.star')}
            </a>
            <a
              href={ABOUT_ISSUE_URL}
              target="_blank"
              rel="noreferrer"
              data-testid="about-issue-link"
              style={{
                color: TOKENS.link,
                border: `1px solid ${TOKENS.borderL2}`,
                borderRadius: RADIUS.sm,
                padding: `${SPACE.xs}px ${SPACE.md}px`,
                textDecoration: 'none',
              }}
            >
              {t('about.issue')}
            </a>
          </div>
        </div>
      ) : null}
    </span>
  );
}
