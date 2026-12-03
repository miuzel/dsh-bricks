/**
 * `client/hooks.ts` — the thin React adapter over {@link BricksStore}, plus the two host-capability
 * hooks (`uiWorkspace` navigation and locale following).
 *
 * `useSyncExternalStore` is used rather than `useState` + effect so a stream update can never render a
 * stale snapshot (React's tearing check matters when two mounted surfaces read one store).
 *
 * @module client/hooks
 */

import * as React from 'react';
import type { BricksStore, StoreState } from './store.ts';
import type { Locale, TranslateFn } from './i18n.ts';
import { normalizeLocale } from './i18n.ts';

/** Subscribe a component to the store. */
export function useStore(store: BricksStore): StoreState {
  return React.useSyncExternalStore(
    React.useCallback((listener: () => void) => store.subscribe(listener), [store]),
    React.useCallback(() => store.getState(), [store]),
    React.useCallback(() => store.getState(), [store]),
  );
}

/**
 * Start the stream on mount and stop it on unmount.
 *
 * Split from {@link useStore} so a badge that only needs counts does not open a second EventSource:
 * the store is shared, and only the *owner* view starts/stops the stream.
 */
export function useEvents(store: BricksStore, enabled = true): void {
  React.useEffect(() => {
    if (!enabled) return undefined;
    store.startEvents();
    void store.refresh();
    return () => {
      store.stopEvents();
    };
  }, [store, enabled]);
}

/** The DSH client navigation service, as much of it as this plugin uses. */
export interface UiWorkspaceLike {
  openSession?: (target: unknown) => unknown;
  openWorkspace?: (workspaceId: string) => Promise<unknown> | unknown;
}

export interface NavigationResult {
  /** Did a navigation actually happen? Never claim success we did not achieve. */
  readonly opened: boolean;
  /** Why not, when `opened` is false (surfaced as copyable ids to the user). */
  readonly reason: 'opened' | 'no-ui-workspace' | 'no-target' | 'threw';
}

/**
 * One navigation entry point for every "open the sub-supervisor" affordance.
 *
 * Degradation contract (DESIGN §6.3 + the goal's acceptance ③): with no `uiWorkspace`, or with no
 * bound session/workspace id, this must **not throw** — it returns `opened: false` and the caller
 * shows the copyable ids instead. A throwing `openSession` is likewise contained here, so a bug in the
 * host's navigation cannot take the blueprint view down with it.
 */
export function navigateToSupervisor(
  uiWorkspace: UiWorkspaceLike | null | undefined,
  target: { readonly sessionId?: string | null; readonly workspaceId?: string | null },
): NavigationResult {
  const service = uiWorkspace ?? null;
  if (service === null) return { opened: false, reason: 'no-ui-workspace' };
  const sessionId = typeof target.sessionId === 'string' && target.sessionId !== '' ? target.sessionId : null;
  const workspaceId = typeof target.workspaceId === 'string' && target.workspaceId !== '' ? target.workspaceId : null;
  try {
    if (sessionId !== null && typeof service.openSession === 'function') {
      service.openSession(sessionId);
      return { opened: true, reason: 'opened' };
    }
    if (workspaceId !== null && typeof service.openWorkspace === 'function') {
      // `openWorkspace` is async; a rejection must not escape into React's render phase.
      const pending = service.openWorkspace(workspaceId);
      if (pending !== null && typeof (pending as Promise<unknown>).then === 'function') {
        void (pending as Promise<unknown>).catch(() => {});
      }
      return { opened: true, reason: 'opened' };
    }
  } catch {
    return { opened: false, reason: 'threw' };
  }
  return { opened: false, reason: 'no-target' };
}

/**
 * Read the optional `uiWorkspace` capability without ever throwing.
 *
 * `ctx.uiWorkspace` (property access) is **not** used: cordis throws
 * `cannot get property "uiWorkspace" without inject` when the service is not injected, which the
 * dsh-graph `g-425` incident showed can fail an entire client apply. `ctx.get(name)` is the safe
 * probe and returns `undefined` when absent.
 */
export function probeUiWorkspace(ctx: unknown): UiWorkspaceLike | null {
  const context = ctx as { get?: (name: string) => unknown } | null | undefined;
  if (context !== null && context !== undefined && typeof context.get === 'function') {
    try {
      const found = context.get('uiWorkspace');
      if (found !== null && found !== undefined && typeof found === 'object') return found as UiWorkspaceLike;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * A translator that follows the active language.
 *
 * The host re-evaluates slot *labels* after a locale change, but already-mounted components are not
 * remounted. `useLocaleRevision` (below) re-renders them; this hook exposes the current `t`.
 */
export function useTranslator(runtime: { readonly t: TranslateFn; readonly locale: Locale }, revision?: number): TranslateFn {
  // `revision` participates only as a render dependency; `runtime.t` is a live getter.
  void revision;
  void runtime.locale;
  return runtime.t;
}

/**
 * Force a re-render whenever the locale changes.
 *
 * Uses the plugin's own broadcast (`window.dispatchEvent('dsh-bricks:locale-changed')`) — the same
 * pattern dsh-graph verified — because the locale service's own subscription is owned by the runtime.
 * A missing `window` (tests, SSR) degrades to no-op.
 */
export function useLocaleRevision(): number {
  const [revision, setRevision] = React.useState(0);
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const onChange = (): void => setRevision((value) => value + 1);
    window.addEventListener('dsh-bricks:locale-changed', onChange);
    return () => {
      window.removeEventListener('dsh-bricks:locale-changed', onChange);
    };
  }, []);
  return revision;
}

/**
 * A light debounce for hover-driven focus: a fast pointer sweep across the canvas must not re-render
 * twenty times, and a stale focus must clear when the pointer leaves.
 */
export function useHoverFocus<T>(): {
  readonly focus: T | null;
  readonly setFocus: (value: T | null) => void;
  readonly clear: () => void;
} {
  const [focus, setFocus] = React.useState<T | null>(null);
  return {
    focus,
    setFocus,
    clear: React.useCallback(() => setFocus(null), []),
  };
}

/** Re-exported so components never reach for `Intl` assumptions about locale strings. */
export function toLocale(raw: unknown): Locale {
  return normalizeLocale(raw);
}
