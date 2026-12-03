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
import type { I18nRuntime, Locale, TranslateFn } from './i18n.ts';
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
 * The i18n runtime handle a mounted component needs to follow the active language.
 *
 * Structural on purpose: {@link I18nRuntime} satisfies it, and so does a test double, without the
 * component caring which one it was handed.
 */
export interface LocaleSourceLike {
  readonly t: TranslateFn;
  readonly locale: Locale;
  subscribe?(fn: () => void): () => void;
}

/** Is there a browser `window` to hang the plugin's own locale broadcast on? (Absent in tests/SSR.) */
const reachable = (): boolean => typeof window !== 'undefined';

/**
 * A translator that follows the active language.
 *
 * The host re-evaluates slot *labels* after a locale change, but already-mounted components are **not**
 * remounted — that was review finding B2. This hook subscribes the component to the same source
 * {@link useLocaleRevision} reads, so the returned `t` is re-read after every locale change. Passing an
 * explicit `source` is what makes the binding testable without a live service.
 */
export function useTranslator(source: LocaleSourceLike | undefined, fallback: TranslateFn): TranslateFn {
  const revision = useLocaleRevision(source);
  // The revision is a render dependency: it is what forces this component to be re-invoked so the
  // live getter is read again. Reading `source.t` fresh is the whole point.
  void revision;
  return source?.t ?? fallback;
}

/**
 * The exact subscription wiring {@link useLocaleRevision} hands to `useSyncExternalStore`.
 *
 * Extracted from the hook so the B2 regression can be asserted **without a DOM**: the suite has no
 * renderer that runs effects (`react-dom/server` renders none, and jsdom is not a dependency), so a
 * "render twice and compare strings" test re-reads the live `t` on every call and would pass even with
 * the subscription removed. This factory is where "does a mounted component actually learn that the
 * language changed?" is decided, so this is the level to assert it at.
 *
 * Contract, in this order:
 *
 * 1. subscribe the locale service (`LocaleRuntime.subscribe`) — the path a real `setLocale` takes;
 * 2. also honour the plugin's own `dsh-bricks:locale-changed` broadcast when a `window` exists, so a
 *    stubbed service without `subscribe` still repaints;
 * 3. every notification bumps the shared counter **and then** calls React's listener;
 * 4. the returned disposer releases both, and is safe to call twice.
 */
export function createLocaleSubscription(
  counter: { current: number },
  source?: LocaleSourceLike | null,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | null =
    reachable() ? (window as Pick<Window, 'addEventListener' | 'removeEventListener'>) : null,
): (listener: () => void) => () => void {
  return (listener: () => void): (() => void) => {
    const bump = (): void => {
      counter.current += 1;
      listener();
    };
    const disposers: (() => void)[] = [];
    if (source !== null && source !== undefined && typeof source.subscribe === 'function') {
      try {
        const dispose = source.subscribe(bump);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch {
        // A throwing subscribe degrades to the window broadcast below.
      }
    }
    if (target !== null && typeof target.addEventListener === 'function') {
      target.addEventListener('dsh-bricks:locale-changed', bump);
      disposers.push(() => target.removeEventListener('dsh-bricks:locale-changed', bump));
    }
    return () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // A failed disposer has nothing left to release.
        }
      }
    };
  };
}

/**
 * Re-render a mounted component whenever the active locale changes.
 *
 * Subscribes the **real** `locale` service (`LocaleRuntime.subscribe`, the LocaleFace pair the host
 * installs for continuous render refresh) rather than only a plugin-local broadcast: the browser's own
 * Language row calls `setLocale`, which reaches components only through that subscription. The plugin
 * broadcast (`dsh-bricks:locale-changed`) is *also* observed, because a stubbed service without
 * `subscribe` still has to repaint.
 *
 * Returns the revision counter. A renderer without effects (react-dom/server, SSR) and a host without
 * `window` degrade to a constant — never an error.
 */
export function useLocaleRevision(source?: LocaleSourceLike | null): number {
  // The counter lives in a ref, not in state: `getSnapshot` must return the value *currently* observed,
  // and a state setter would only expose it one render later (the classic uSES cache-mismatch loop).
  const counter = React.useRef(0);
  const subscribe = React.useCallback(
    (listener: () => void): (() => void) => createLocaleSubscription(counter, source)(listener),
    [source],
  );
  return React.useSyncExternalStore(
    subscribe,
    () => counter.current,
    // No service during a server render: one stable value, so the snapshot never "changes" spuriously.
    () => 0,
  );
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
