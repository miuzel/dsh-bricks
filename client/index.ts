/**
 * `client/index.ts` — the DSH client-side plugin entry (the "client half" of the dsh-bricks bundle).
 *
 * Mount surface (DESIGN §6.5, transcribed from the verified dsh-graph pattern):
 *
 * | slot | seat | purpose |
 * | --- | --- | --- |
 * | `conversation.view` | `dsh-bricks-blueprint` | the full blueprint view |
 * | `sidebar.right.pane.tab` (+ `.title`) | key `dsh-bricks` | the same view in the right pane, deferred |
 * | `conversation.session.header.actions` | `dsh-bricks-session-badge` | the light status chip |
 * | `sidebar.session.row.leading` / `.trailing` | — | the session-row role/approval marker |
 *
 * Three rules are load-bearing and each has a test:
 *
 * 1. **`slots` and `sessions` are the only hard injects.** `locale`, `uiWorkspace` and
 *    `sidebarRightTabs` are *optional capabilities* read through `ctx.get(...)` / `ctx.inject([...])`.
 *    Putting any of them in `inject` makes a lean profile block the entire apply (dsh-graph `g-425`).
 * 2. **The right sidebar is deferred.** With no `sidebarRightTabs` the callback never fires: nothing
 *    registers, nothing pends, nothing throws.
 * 3. **Labels are thunks.** The host re-evaluates `label()` / `title()` on a locale change, so the tab
 *    title re-translates without a remount.
 *
 * Rendering is native React (`createElement`, no iframe, no `import` of the host's private UI
 * packages) — that is the packing red-line asserted by `client/tests/packing-redline.test.ts`.
 *
 * @module client/index
 */

import * as React from 'react';
import { BricksApi } from './api.ts';
import { BricksStore, createStore } from './store.ts';
import {
  createI18nRuntime,
  I18N_NAMESPACE,
  type I18nRuntime,
  type LocaleServiceLike,
  type TranslateFn,
} from './i18n.ts';
import { BlueprintView } from './components/BlueprintView.tsx';
import { HeaderBadge, MasterBadge, SessionRowMarker, sessionIdFromProps } from './components/HeaderBadge.tsx';
import { probeUiWorkspace, useLocaleRevision, useStore, type LocaleSourceLike, type UiWorkspaceLike } from './hooks.ts';
import { badgeCounts } from './canvas-model.ts';

export const PLUGIN_NAME = 'dsh-bricks';
export const VIEW_SLOT_ID = 'dsh-bricks-blueprint';
export const HEADER_SLOT_ID = 'dsh-bricks-session-badge';
export const SIDEBAR_TAB_ID = 'dsh-bricks';
export const SIDEBAR_TAB_KIND = 'dsh-bricks';
export const SIDEBAR_GUIDE_ORDER = 21;
export const VIEW_ORDER = 82;

/** The subset of the cordis client context this plugin touches. */
export interface ClientContextLike {
  readonly slots: {
    register(seat: Readonly<Record<string, unknown>>, render: (props: Record<string, unknown>) => unknown): unknown;
    inject(name: string, setup: () => unknown): unknown;
  };
  get(name: string): unknown;
  inject?(deps: readonly string[], callback: (scope: ClientContextLike) => unknown): unknown;
  readonly sessions?: unknown;
  effect?(fn: () => unknown): unknown;
  on?(event: string, listener: () => void): unknown;
}

export interface ClientPluginOptions {
  /** Injected for tests; production resolves the real `fetch`/`EventSource` globals. */
  readonly apiFactory?: (workspace: string | null) => BricksApi;
  /** Workspace path for `?workspace=` (resolved by the host from the viewed session). */
  readonly resolveWorkspace?: () => string | null;
}

export interface ClientPlugin {
  readonly name: string;
  readonly inject: readonly string[];
  apply(ctx: ClientContextLike): void;
  /** Regression-test entry points; the host consumes none of these. */
  readonly __test?: Readonly<Record<string, unknown>>;
}

/** The DSH session-header `guide` icon for the right sidebar tab (theme-agnostic currentColor). */
export function BricksTabIcon(props: { readonly size?: number; readonly className?: string }): React.ReactElement {
  const size = props.size ?? 16;
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      className: props.className,
      'aria-hidden': 'true',
      xmlns: 'http://www.w3.org/2000/svg',
      style: { flex: 'none' },
    },
    // Three stacked "brick courses" — the bottom-up layered structure.
    React.createElement('rect', { x: 2, y: 11.2, width: 12, height: 2.8, rx: 0.8, fill: 'currentColor' }),
    React.createElement('rect', { x: 2, y: 6.6, width: 7.4, height: 2.8, rx: 0.8, fill: 'currentColor', opacity: 0.78 }),
    React.createElement('rect', { x: 10.6, y: 6.6, width: 3.4, height: 2.8, rx: 0.8, fill: 'currentColor', opacity: 0.5 }),
    React.createElement('rect', { x: 2, y: 2, width: 4.6, height: 2.8, rx: 0.8, fill: 'currentColor', opacity: 0.5 }),
  );
}

/**
 * Resolve the workspace the API should query.
 *
 * `?workspace=` is how the host routes a request to the *viewed* project rather than the server's own
 * cwd. When the client cannot determine it (no uiWorkspace), it returns `null` and the request omits
 * the parameter — the host then falls back to its own resolution instead of us guessing a path.
 */
export function resolveWorkspaceFrom(ctx: ClientContextLike, override?: () => string | null): string | null {
  if (override !== undefined) {
    try {
      return override();
    } catch {
      return null;
    }
  }
  const uiWorkspace = probeUiWorkspace(ctx) as (UiWorkspaceLike & { readonly current?: unknown }) | null;
  const current = uiWorkspace?.current;
  if (typeof current === 'string' && current !== '') return current;
  if (current !== null && current !== undefined && typeof current === 'object') {
    const path = (current as { readonly path?: unknown }).path;
    if (typeof path === 'string' && path !== '') return path;
  }
  return null;
}


export function createClientPlugin(options: ClientPluginOptions = {}): ClientPlugin {
  return {
    name: PLUGIN_NAME,
    // `slots` is required (no slots = no UI); `sessions` only feeds workspace resolution. Everything
    // else is optional and probed — see the module docstring.
    inject: ['slots', 'sessions'],
    apply(ctx: ClientContextLike): void {
      // -- i18n --------------------------------------------------------------
      const localeRef: { service: LocaleServiceLike | null } = { service: probeLocale(ctx) };
      const broadcast = (): void => {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          try {
            window.dispatchEvent(new CustomEvent('dsh-bricks:locale-changed'));
          } catch {
            // A host without CustomEvent simply does not repaint the already-mounted view.
          }
        }
      };
      const runtime: I18nRuntime = createI18nRuntime(() => localeRef.service, broadcast);
      // Every mounted surface receives `runtime`, not the bare `t`: the host re-evaluates slot *labels*
      // on a locale change but never re-renders an already-mounted component, so the component itself
      // subscribes `runtime.subscribe` (→ `locale.subscribe`) and re-reads `runtime.t` (review B2).
      ctx.inject?.(['locale'], (scope) => {
        const service = probeLocale(scope);
        if (service === null) return undefined;
        localeRef.service = service;
        runtime.refresh();
        // Subscribe only when the service exposes it; a duplicate subscription would double-broadcast.
        if (typeof service.subscribe === 'function') {
          try {
            const dispose = service.subscribe(() => runtime.refresh());
            return typeof dispose === 'function' ? (dispose as () => void) : undefined;
          } catch {
            return undefined;
          }
        }
        return undefined;
      });

      // -- store ---------------------------------------------------------------
      const workspace = resolveWorkspaceFrom(ctx, options.resolveWorkspace);
      const api = options.apiFactory === undefined ? new BricksApi({ workspace }) : options.apiFactory(workspace);
      const store: BricksStore = createStore(api);

      const t = (key: string, params?: Readonly<Record<string, string | number>>): string => runtime.t(key, params);

      // -- conversation.view (target §C: bricks-master sessions only) ------------
      // The gate lives in the *render callback*, not in a global flag: the slot is registered on
      // every session (the host offers no per-session visibility predicate), and the callback
      // returns `null` unless the session it is mounted in is the bound master. A non-master
      // session therefore shows no tab at all.
      ctx.slots.inject('conversation.view', () =>
        ctx.slots.register(
          {
            name: 'conversation.view',
            id: VIEW_SLOT_ID,
            order: VIEW_ORDER,
            // Thunk: re-evaluated by the host on a locale change.
            label: () => t('blueprint.title'),
            locale: I18N_NAMESPACE,
          },
          (props) =>
            React.createElement(MasterGatedView, {
              store,
              api,
              t,
              i18n: runtime,
              sessionId: sessionIdFromProps(props),
              host: typeof props['host'] === 'string' ? (props['host'] as string) : 'conversation',
              uiWorkspace: probeUiWorkspace(ctx),
            }),
        ),
      );

      // -- header actions -------------------------------------------------------
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          { name: 'conversation.session.header.actions', id: HEADER_SLOT_ID, order: -8, locale: I18N_NAMESPACE },
          (props) => React.createElement(HeaderBadgeConnector, { store, t, i18n: runtime, props }),
        ),
      );

      // -- session rows ---------------------------------------------------------
      for (const position of ['leading', 'trailing'] as const) {
        ctx.slots.inject(`sidebar.session.row.${position}`, () =>
          ctx.slots.register(
            { name: `sidebar.session.row.${position}`, id: `${PLUGIN_NAME}-row-${position}`, locale: I18N_NAMESPACE },
            (props) => React.createElement(SessionRowConnector, { store, t, position, props, i18n: runtime }),
          ),
        );
      }

      // -- right sidebar tab (deferred) ----------------------------------------
      // Never in `inject`: a profile without `sidebarRightTabs` must not fail the whole apply.
      try {
        ctx.inject?.(['sidebarRightTabs'], (scope) => {
          const disposers: (() => void)[] = [];
          const own = (result: unknown): void => {
            if (typeof result === 'function') disposers.push(result as () => void);
          };
          const disposeAll = (): void => {
            for (const dispose of disposers.splice(0)) {
              try {
                dispose();
              } catch {
                // A failed disposer has nothing left to release.
              }
            }
          };
          try {
            const tabs = (scope as ClientContextLike).get('sidebarRightTabs') as
              | { register?: (entry: Readonly<Record<string, unknown>>) => unknown }
              | undefined;
            const sidebarSlots = ((scope as ClientContextLike).slots ?? ctx.slots) as ClientContextLike['slots'];
            if (tabs === undefined || tabs === null || typeof tabs.register !== 'function') return undefined;
            if (typeof sidebarSlots?.register !== 'function') return undefined;
            own(tabs.register({
              id: SIDEBAR_TAB_ID,
              kind: SIDEBAR_TAB_KIND,
              title: () => t('sidebar.tab.title'),
              guide: [{
                id: SIDEBAR_TAB_ID,
                order: SIDEBAR_GUIDE_ORDER,
                title: () => t('sidebar.tab.title'),
                description: () => t('sidebar.guide.description'),
                icon: BricksTabIcon,
              }],
            }));
            own(sidebarSlots.inject('sidebar.right.pane.tab', () =>
              sidebarSlots.register(
                { name: 'sidebar.right.pane.tab', key: SIDEBAR_TAB_ID, locale: I18N_NAMESPACE },
                (props) =>
                  // §C: the right-hand tab is the same master-only view.
                  React.createElement(MasterGatedView, {
                    store,
                    api,
                    t,
                    i18n: runtime,
                    sessionId: sessionIdFromProps(props),
                    host: 'sidebar',
                    uiWorkspace: probeUiWorkspace(scope),
                  }),
              )));
            own(sidebarSlots.inject('sidebar.right.pane.tab.title', () =>
              sidebarSlots.register(
                { name: 'sidebar.right.pane.tab.title', key: SIDEBAR_TAB_ID },
                () => React.createElement(SidebarTabTitle, { t, i18n: runtime }),
              )));
          } catch {
            // id/kind collision or a registry explosion: the sidebar simply has no tab. Never fatal.
            disposeAll();
            return undefined;
          }
          return disposeAll;
        });
      } catch {
        // `ctx.inject` itself missing on an ancient host: the sidebar tab is simply absent.
      }

      // -- teardown -------------------------------------------------------------
      const dispose = (): void => store.dispose();
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(dispose);
        } catch {
          // Worst case the store lives until the page unloads.
        }
      }
    },
    __test: {
      BricksTabIcon,
      resolveWorkspaceFrom,
      probeUiWorkspace,
      VIEW_SLOT_ID,
      HEADER_SLOT_ID,
      SIDEBAR_TAB_ID,
      MasterGatedView,
      MasterBadge,
      sessionIdFromProps,
    },
  };
}

/**
 * The right-sidebar tab title.
 *
 * Its own component (rather than an inline `Fragment`) because a locale switch has to re-render it: the
 * host hands the title seat a render callback it does **not** call again, so the title owns a locale
 * subscription like every other mounted surface.
 */
function SidebarTabTitle(props: {
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
}): React.ReactElement {
  useLocaleRevision(props.i18n ?? null);
  const t = props.i18n?.t ?? props.t;
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(BricksTabIcon, { size: 16 }),
    React.createElement('span', {
      style: { paddingRight: 30, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
    }, t('sidebar.tab.title')),
  );
}

/** Header actions wired to the shared store (the view owns the stream; the badge only reads). */
function HeaderBadgeConnector(props: {
  readonly store: BricksStore;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
  readonly props?: Record<string, unknown>;
}): React.ReactElement | null {
  const state = useStore(props.store);
  const counts = badgeCounts({
    blueprint: state.data?.blueprint ?? null,
    proposals: state.data?.proposals ?? [],
    pendingApprovals: state.data?.pendingApprovals ?? [],
    pendingQuestions: state.data?.pendingQuestions ?? [],
  });
  const masterSessionId = state.data?.bindings?.master_session_id ?? null;
  const sessionId = sessionIdFromProps(props.props);
  // Two seats, one slot: the §B master badge (session-bound) and the existing attention chip
  // (counts, repo-wide). Either may render nothing.
  const badge = React.createElement(HeaderBadge, { counts, role: null, t: props.t, i18n: props.i18n ?? null });
  const master = React.createElement(MasterBadge, {
    visibleSessionId: sessionId,
    masterSessionId,
    t: props.t,
    i18n: props.i18n ?? null,
  });
  if (sessionId === null) return badge;
  return React.createElement(React.Fragment, null, master, badge);
}

/** The workspace a session belongs to, as the host's `uiWorkspace` service reports it. */
function workspaceOfSession(uiWorkspace: UiWorkspaceLike | null, sessionId: string | null): string | null {
  const bySession = (uiWorkspace as (UiWorkspaceLike & { readonly bySession?: unknown }) | null)?.bySession as
    | ((id: string) => unknown)
    | undefined;
  if (sessionId !== null && typeof bySession === 'function') {
    try {
      const value = bySession(sessionId);
      if (typeof value === 'string' && value !== '') return value;
    } catch {
      // An unavailable lookup simply means "no per-session workspace"; the shared binding applies.
    }
  }
  return null;
}

/**
 * The blueprint view, rendered only for the **bound bricks-master session** (target §C).
 *
 * The check is deliberately on `sessionId === bindings.master_session_id`, read from the store's
 * `GET /state` snapshot — the same authoritative source the rest of the UI uses. It is *not* "did
 * this session load the skill": a session can be a bricks-master without being this repo's Master
 * (several projects per machine), and the blueprint view belongs to whoever is bound here.
 *
 * Until the first state load lands, `data` is `null` and the view renders nothing: briefly showing
 * the view to everybody and then hiding it would be worse than showing it a moment late.
 */
export function MasterGatedView(props: {
  readonly store: BricksStore;
  readonly api: BricksApi;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
  readonly sessionId: string | null;
  readonly host: string;
  readonly uiWorkspace: UiWorkspaceLike | null;
}): React.ReactElement | null {
  const state = useStore(props.store);
  // Bind the shared client to *this* surface's workspace before reading (target §C/D): the store is
  // plugin-scoped and was built once, but each session lives in its own project.
  const workspacePath = workspaceOfSession(props.uiWorkspace, props.sessionId);
  React.useEffect(() => {
    if (props.api.bindWorkspace(workspacePath)) void props.store.refresh();
  }, [workspacePath, props.api, props.store]);
  if (props.sessionId === null) return null;
  const masterSessionId = state.data?.bindings?.master_session_id ?? null;
  if (masterSessionId === null || masterSessionId !== props.sessionId) return null;
  return React.createElement(BlueprintView, {
    store: props.store,
    api: props.api,
    t: props.t,
    i18n: props.i18n ?? null,
    host: props.host,
    uiWorkspace: props.uiWorkspace,
    sessionId: props.sessionId,
  });
}

/** Session-row marker wired to the shared store. */
function SessionRowConnector(props: {
  readonly store: BricksStore;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
  readonly position: 'leading' | 'trailing';
  readonly props: Record<string, unknown>;
}): React.ReactElement | null {
  const state = useStore(props.store);
  const sessionId = typeof props.props['sessionId'] === 'string' ? (props.props['sessionId'] as string) : null;
  if (sessionId === null) return null;
  // A session row is ours only when the bindings name it (master or a bound supervisor).
  const master = state.data?.bindings?.master_session_id ?? null;
  const bricks = state.data?.bindings?.bricks ?? {};
  const boundBrick = Object.entries(bricks).find(([, binding]) => binding.supervisor_session_id === sessionId);
  const role: 'master' | 'brick' | null = master === sessionId ? 'master' : boundBrick === undefined ? null : 'brick';
  const approvals = (state.data?.pendingApprovals ?? []).filter((item) => item.sessionId === sessionId).length;
  return React.createElement(SessionRowMarker, {
    position: props.position,
    role,
    approvals,
    t: props.t,
    i18n: props.i18n ?? null,
  });
}

/**
 * Read the optional `locale` service without throwing.
 *
 * Property access (`ctx.locale`) is forbidden here: cordis raises
 * `cannot get property "locale" without inject` when the service is not injected — the exact failure
 * dsh-graph hit in `g-425`, where it aborted the whole client apply. `ctx.get(name)` returns
 * `undefined` instead.
 */
function probeLocale(scope: unknown): LocaleServiceLike | null {
  const context = scope as { get?: (name: string) => unknown } | null | undefined;
  if (context === null || context === undefined || typeof context.get !== 'function') return null;
  try {
    const found = context.get('locale');
    if (found !== null && found !== undefined && typeof found === 'object') {
      return found as LocaleServiceLike;
    }
  } catch {
    return null;
  }
  return null;
}
