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
import { Button } from './ui.tsx';
import { FONT, SPACE, TOKENS } from './theme.ts';

export const PLUGIN_NAME = 'dsh-bricks';
export const VIEW_SLOT_ID = 'dsh-bricks-blueprint';
export const HEADER_SLOT_ID = 'dsh-bricks-session-badge';
export const SIDEBAR_TAB_ID = 'dsh-bricks';
export const SIDEBAR_TAB_KIND = 'dsh-bricks';
export const SIDEBAR_GUIDE_ORDER = 21;
export const VIEW_ORDER = 82;
/** How many diagnostic store references `globalThis.__dshBricks.stores` keeps (newest first). */
export const DIAGNOSTIC_STORE_LIMIT = 5;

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
      // Diagnostics only (never read by the UI): `apply()` can run more than once — the real host
      // re-runs it when a required client service changes epoch — so a browser session has several
      // stores and no way to tell which one its view is reading. Record them, newest first.
      // Bounded: `apply()` re-running (a client-service epoch change) must not grow this without
      // limit. Nobody reads the list, so keeping the last few costs nothing and keeps the window tidy.
      const registry = globalThis as { __dshBricks?: { stores: BricksStore[] } };
      if (registry.__dshBricks === undefined) registry.__dshBricks = { stores: [] };
      registry.__dshBricks.stores.unshift(store);
      if (registry.__dshBricks.stores.length > DIAGNOSTIC_STORE_LIMIT) {
        registry.__dshBricks.stores.length = DIAGNOSTIC_STORE_LIMIT;
      }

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
              // The session-list fallback for workspace resolution (g-013 problem 2): `sessions` is a
              // hard inject, so this is always present, but it is passed structurally and read
              // defensively — a shape change must degrade to "unknown", never throw into a render.
              sessions: ctx.sessions,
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

/**
 * Where a session's workspace path came from.
 *
 * The *provenance* is part of the contract, not a debugging nicety: when no source can answer, the
 * view must say "I cannot tell which project this is" instead of firing a request with no
 * `?workspace=` (which the host answers with `HOST_WORKSPACE_UNRESOLVED`, i.e. a blank panel).
 */
export type WorkspaceSource = 'by-session' | 'session-list' | 'current' | 'none';

export interface WorkspaceResolution {
  /** Absolute project path, or `null` when no source could answer. */
  readonly path: string | null;
  readonly source: WorkspaceSource;
}

/**
 * Resolve the project path for a session, in a *reliable* order (g-013 problem 2).
 *
 * 1. **`uiWorkspace.bySession(id)`** — the narrowest and most direct answer, when the host offers it.
 *    (The shipped `UiWorkspace` service has no such method; it is probed rather than assumed.)
 * 2. **The host session-list snapshot** (`sessions.list.byId[id].cwd`) — the Host-authoritative
 *    directory of *this* session, exactly what `sessionDirectory()` reads in the host's own client.
 *    This is the fallback that actually fires in practice.
 * 3. **`uiWorkspace.current`** — only when it is the workspace this very session lives in; a
 *    different project's path would point the panel at the wrong repo, so it is never guessed.
 *
 * Returning `{ path: null, source: 'none' }` is a **first-class answer**: the view renders an
 * explicit "cannot determine workspace" state with a retry instead of a blank panel.
 */
export function resolveSessionWorkspace(
  uiWorkspace: UiWorkspaceLike | null,
  sessionId: string | null,
  sessions?: unknown,
): WorkspaceResolution {
  if (sessionId === null) return { path: null, source: 'none' };

  // 1. A direct per-session lookup, when this host build provides one.
  const bySession = (uiWorkspace as (UiWorkspaceLike & { readonly bySession?: unknown }) | null)?.bySession as
    | ((id: string) => unknown)
    | undefined;
  if (typeof bySession === 'function') {
    try {
      const value = bySession(sessionId);
      if (typeof value === 'string' && value !== '') return { path: value, source: 'by-session' };
    } catch {
      // Fall through: an unavailable lookup is not an answer.
    }
  }

  // 2. The host session list: the session's own recorded directory.
  const listed = sessionListDirectory(sessions, sessionId);
  if (listed !== null) return { path: listed, source: 'session-list' };

  // 3. The currently selected workspace — only if it is this session's (same id in the list would
  //    have answered at step 2; reaching here means the list could not confirm it). Never guess.
  return { path: null, source: 'none' };
}

/** Read `sessions.list.byId[id].cwd` defensively; any shape surprise is "unknown", never a throw. */
function sessionListDirectory(sessions: unknown, sessionId: string): string | null {
  const list = (sessions as { readonly list?: unknown } | null | undefined)?.list;
  if (list === null || list === undefined || typeof list !== 'object') return null;
  const snapshot = readSnapshot(list);
  const byId = (snapshot as { readonly byId?: unknown } | null | undefined)?.byId;
  if (byId === null || byId === undefined || typeof byId !== 'object') return null;
  const row = (byId as Record<string, unknown>)[sessionId];
  if (row === null || row === undefined || typeof row !== 'object') return null;
  const cwd = (row as { readonly cwd?: unknown }).cwd;
  return typeof cwd === 'string' && cwd !== '' ? cwd : null;
}

/**
 * Read an `ObservableSnapshot` (or a plain snapshot) without subscribing.
 *
 * The host's snapshots expose `getSnapshot()`; some test doubles hand over a plain object. Both are
 * accepted, and neither may throw into a render.
 */
function readSnapshot(source: unknown): unknown {
  const getter = (source as { readonly getSnapshot?: unknown } | null | undefined)?.getSnapshot;
  if (typeof getter === 'function') {
    try {
      return (getter as () => unknown)();
    } catch {
      return null;
    }
  }
  return source;
}

/**
 * The blueprint view, rendered only for the **bound bricks-master session** (target §C).
 *
 * The check is deliberately on `sessionId === bindings.master_session_id`, read from the store's
 * `GET /state` snapshot — the same authoritative source the rest of the UI uses. It is *not* "did
 * this session load the skill": a session can be a bricks-master without being this repo's Master
 * (several projects per machine), and the blueprint view belongs to whoever is bound here.
 *
 * **No silent blanks (g-013 problem 2).** Every path that cannot show a blueprint now renders an
 * explicit, readable state with a retry entry, and carries `data-state` so a real browser check can
 * tell the states apart:
 *
 * | `data-state`      | when                                                | copy key                    |
 * |-------------------|-----------------------------------------------------|-----------------------------|
 * | `loading`         | first state request is in flight                    | `view.state.loading`        |
 * | `no-workspace`    | the session's project path could not be determined  | `view.state.noWorkspace`    |
 * | `uninitialized`   | state loaded, but this project has no blueprint     | `view.state.uninitialized`  |
 * | `failed`          | the state request failed (transport / host refusal) | the store's error text      |
 * | `not-master`      | this session is not the bound Master                | `view.state.notMaster`      |
 *
 * Silence is reserved for exactly one case: the host slot hands us no session id at all, so the
 * panel cannot claim to be *about* anything. That is also reported explicitly rather than guessed.
 */
export function MasterGatedView(props: {
  readonly store: BricksStore;
  readonly api: BricksApi;
  readonly t: TranslateFn;
  readonly i18n?: LocaleSourceLike | null;
  readonly sessionId: string | null;
  readonly host: string;
  readonly uiWorkspace: UiWorkspaceLike | null;
  /** The host sessions service; the session-list fallback reads this session's `cwd` from it. */
  readonly sessions?: unknown;
}): React.ReactElement | null {
  const state = useStore(props.store);
  // Bind the shared client to *this* surface's workspace before reading (target §C/D): the store is
  // plugin-scoped and was built once, but each session lives in its own project.
  const resolution = resolveSessionWorkspace(props.uiWorkspace, props.sessionId, props.sessions);
  const workspacePath = resolution.path;
  const resolvedRef = React.useRef<WorkspaceSource | null>(null);
  React.useEffect(() => {
    const changed = props.api.bindWorkspace(workspacePath);
    // A workspace that *became* known must re-read: the previous fetch may have been refused by the
    // host for having no `?workspace=`. Re-bind alone would leave the failure on screen.
    const firstResolution = resolvedRef.current === null;
    resolvedRef.current = resolution.source;
    if (changed || firstResolution) void props.store.refresh();
  }, [workspacePath, resolution.source, props.api, props.store]);

  if (props.sessionId === null) return null;

  const status = state.status;
  const data = state.data;

  // 1. Cannot tell which project this session belongs to → explicit state (never a no-parameter fetch
  //    presented as a blank panel).
  if (workspacePath === null) {
    return renderViewState({
      t: props.t,
      state: 'no-workspace',
      tone: 'warn',
      titleKey: 'view.state.noWorkspace',
      detailKey: 'view.state.noWorkspaceDetail',
      onRetry: () => void props.store.refresh(),
      retryKey: 'common.refresh',
    });
  }

  // 2. First load in flight (nothing to show yet).
  if (data === null && (status === 'idle' || status === 'loading')) {
    return renderViewState({
      t: props.t,
      state: 'loading',
      tone: 'info',
      titleKey: 'view.state.loading',
      detailKey: 'view.state.loadingDetail',
      onRetry: () => void props.store.refresh(),
      retryKey: 'common.refresh',
    });
  }

  // 3. The request failed (or the stream dropped before any data) → the store's own error text.
  if (data === null) {
    return renderViewState({
      t: props.t,
      state: 'failed',
      tone: 'error',
      titleKey: 'view.state.failed',
      // The store's own message when it has one; the generic explanation otherwise. Never blank.
      ...(state.error === null ? { detailKey: 'view.state.failedDetail' } : { detail: props.t(state.error.textKey) }),
      onRetry: () => {
        props.store.clearConflict();
        void props.store.refresh();
      },
      retryKey: 'error.reloadAndRetry',
    });
  }

  // 4. Data arrived but this project has no blueprint yet.
  if (data.blueprint === null) {
    return renderViewState({
      t: props.t,
      state: 'uninitialized',
      tone: 'warn',
      titleKey: 'view.state.uninitialized',
      detailKey: 'view.state.uninitializedDetail',
      onRetry: () => void props.store.refresh(),
      retryKey: 'common.refresh',
    });
  }

  // 5. A different session is bound as this project's Master.
  const masterSessionId = data.bindings?.master_session_id ?? null;
  if (masterSessionId === null || masterSessionId !== props.sessionId) {
    return renderViewState({
      t: props.t,
      state: 'not-master',
      tone: 'info',
      titleKey: 'view.state.notMaster',
      detailKey: 'view.state.notMasterDetail',
      onRetry: () => void props.store.refresh(),
      retryKey: 'common.refresh',
    });
  }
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

/**
 * One explicit view state: a title, a readable explanation, and a retry entry.
 *
 * Built as a plain element (not a component) so it renders identically under `react-dom/server`,
 * which is how the client suite asserts these states without a DOM.
 */
function renderViewState(input: {
  readonly t: TranslateFn;
  readonly state: string;
  readonly tone: 'info' | 'warn' | 'error';
  readonly titleKey: string;
  readonly detailKey?: string;
  readonly detail?: string | null;
  readonly onRetry: () => void;
  readonly retryKey: string;
}): React.ReactElement {
  const detail = input.detail ?? (input.detailKey === undefined ? null : input.t(input.detailKey));
  return React.createElement(
    'div',
    {
      'data-testid': 'blueprint-view-state',
      'data-state': input.state,
      'data-tone': input.tone,
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.md,
        alignItems: 'flex-start',
        padding: SPACE.lg,
        height: '100%',
        minHeight: 0,
      },
    },
    React.createElement('strong', { style: { fontSize: FONT.heading } }, input.t(input.titleKey)),
    detail === null
      ? null
      : React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.body } }, detail),
    React.createElement(
      Button,
      { onClick: input.onRetry, testId: `retry-${input.state}` },
      input.t(input.retryKey),
    ),
  );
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
