/**
 * `client/tests/view-states.test.ts` — the blueprint view never renders a silent blank (g-013).
 *
 * The reported defect: cobalt-next had a real `blueprint.yaml` (revision 10) but the view was an
 * empty panel. Two causes are asserted here, one test group each:
 *
 * 1. **Workspace resolution** — `workspaceOfSession()` returned `null` whenever the host offered no
 *    per-session lookup, so every request went out with **no `?workspace=`** and the host refused it
 *    (`HOST_WORKSPACE_UNRESOLVED`). {@link resolveSessionWorkspace} now falls back to the host session
 *    list (the session's own `cwd`) and reports *where* the answer came from.
 * 2. **Silent blanks** — `MasterGatedView` returned `null` in every non-success case. Each failure mode
 *    now has `data-state`, readable copy, and a retry button.
 *
 * Why this level: `renderToStaticMarkup` runs the **real** components, so what is asserted is the
 * markup a browser receives (`data-state`, text, `data-testid` seats) — the same contract the real
 * browser check in `docs/` relies on. Effects do not run under it, which is why the *binding* decision
 * is asserted at the API/client level (does the request carry `?workspace=`?) rather than through an
 * effect.
 *
 * @module client/tests/view-states
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { createMockClient, render, translations } from './harness.ts';
import { MasterGatedView, resolveSessionWorkspace } from '../index.ts';
import { zh, en } from '../i18n.ts';
import { BricksApi, type FetchLike } from '../api.ts';
import { BricksStore } from '../store.ts';

const MASTER_SESSION = 'session-master';
const OTHER_SESSION = 'session-other';
const PROJECT = '/home/miuzel/workspace/cobalt-next';

/** A `sessions` service double shaped like the host's (`list.getSnapshot().byId[id].cwd`). */
function sessionsWithList(rows: Readonly<Record<string, { readonly cwd?: string }>>): unknown {
  return {
    list: {
      getSnapshot: () => ({ ids: Object.keys(rows), byId: rows, phase: 'ready', projectionsBySession: {} }),
    },
  };
}

/** Render {@link MasterGatedView} with a store prepared by `prepare`. */
function renderView(options: {
  readonly store: BricksStore;
  readonly api: BricksApi;
  readonly sessionId?: string | null;
  readonly uiWorkspace?: unknown;
  readonly sessions?: unknown;
}): string {
  const element = React.createElement(MasterGatedView, {
    store: options.store,
    api: options.api,
    t: translations.zh,
    i18n: null,
    sessionId: options.sessionId === undefined ? MASTER_SESSION : options.sessionId,
    host: 'conversation',
    uiWorkspace: options.uiWorkspace ?? null,
    sessions: options.sessions,
  } as React.ComponentProps<typeof MasterGatedView>);
  const markup = render(element);
  return markup;
}

// ---------------------------------------------------------------------------
// 1. Workspace resolution
// ---------------------------------------------------------------------------

describe('resolveSessionWorkspace: reliable fallbacks, never a silent null', () => {
  it('prefers a direct per-session lookup when the host provides one', () => {
    const uiWorkspace = { bySession: (id: string) => (id === MASTER_SESSION ? '/direct/path' : undefined) };
    const sessions = sessionsWithList({ [MASTER_SESSION]: { cwd: '/from/list' } });
    assert.deepEqual(resolveSessionWorkspace(uiWorkspace, MASTER_SESSION, sessions), {
      path: '/direct/path',
      source: 'by-session',
    });
  });

  it('falls back to the session-list cwd — the shipped host has no per-session lookup', () => {
    // This is the observed cobalt-next shape: `UiWorkspace` has no `bySession` at all.
    const uiWorkspace = { openSession: () => {}, openWorkspace: () => Promise.resolve() };
    const sessions = sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } });
    assert.deepEqual(resolveSessionWorkspace(uiWorkspace, MASTER_SESSION, sessions), {
      path: PROJECT,
      source: 'session-list',
    });
  });

  it('reads a plain snapshot object too (test doubles need not expose getSnapshot)', () => {
    const sessions = { list: { byId: { [MASTER_SESSION]: { cwd: PROJECT } } } };
    assert.equal(resolveSessionWorkspace(null, MASTER_SESSION, sessions).path, PROJECT);
  });

  it('reports "none" (not a guess, not another project) when nothing can answer', () => {
    const uiWorkspace = { current: '/some/other/project' };
    assert.deepEqual(resolveSessionWorkspace(uiWorkspace, MASTER_SESSION, sessionsWithList({})), {
      path: null,
      source: 'none',
    });
  });

  it('a throwing or malformed sessions service degrades to "none" instead of escaping', () => {
    const boom = {
      list: {
        getSnapshot: () => {
          throw new Error('kaboom');
        },
      },
    };
    assert.equal(resolveSessionWorkspace(null, MASTER_SESSION, boom).path, null);
    assert.equal(resolveSessionWorkspace(null, MASTER_SESSION, { list: { byId: { [MASTER_SESSION]: {} } } }).path, null);
    assert.equal(resolveSessionWorkspace(null, MASTER_SESSION, { list: 42 }).path, null);
  });

  it('a null session id resolves to "none" without touching the services', () => {
    const sessions = sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } });
    assert.deepEqual(resolveSessionWorkspace(null, null, sessions), { path: null, source: 'none' });
  });
});

// ---------------------------------------------------------------------------
// 2. Explicit view states
// ---------------------------------------------------------------------------

describe('MasterGatedView: every non-success path is an explicit, retryable state', () => {
  it('renders no-workspace (with retry) instead of a blank panel', () => {
    const { api, store } = createMockClient();
    const markup = renderView({ store, api, sessions: sessionsWithList({}) });
    assert.match(markup, /data-state="no-workspace"/, 'must name the state');
    assert.match(markup, /data-testid="retry-no-workspace"/, 'must offer a retry entry');
    assert.match(markup, /无法确定此会话的工作区/, 'must carry readable copy (zh)');
    assert.doesNotMatch(markup, /data-state="loading"/);
  });

  it('renders loading on a fresh idle store', () => {
    const { api, store } = createMockClient();
    const markup = renderView({
      store,
      api,
      sessions: sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } }),
    });
    assert.match(markup, /data-state="loading"/);
    assert.match(markup, /data-testid="retry-loading"/);
    assert.match(markup, /正在加载蓝图/);
  });

  it('renders failed (with the store error text) when the request errored', async () => {
    // A workspace-less host refuses `/state` with this code; reproduce it as a *real* transport
    // failure rather than hand-writing store state, so the path under test is the store's own.
    const refusingFetch: FetchLike = async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({ ok: false, code: 'HOST_WORKSPACE_UNRESOLVED', message: 'no workspace', details: {} }),
      }) as unknown as Awaited<ReturnType<FetchLike>>;
    const api = new BricksApi({ workspace: PROJECT, fetchImpl: refusingFetch });
    const store = new BricksStore(api);
    api.bindWorkspace(PROJECT);
    await store.refresh();
    assert.equal(store.getState().data, null, 'precondition: no data');
    assert.notEqual(store.getState().error, null, 'precondition: an error was recorded');
    const markup = renderView({
      store,
      api,
      sessions: sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } }),
    });
    assert.match(markup, /data-state="failed"/);
    assert.match(markup, /data-testid="retry-failed"/);
    assert.doesNotMatch(markup, /data-state="loading"/, 'a failure must not masquerade as loading');
  });

  it('renders uninitialized when the workspace loads but has no blueprint', async () => {
    const { api, store, host } = createMockClient();
    // "State loaded, this project has no blueprint" — the mock host keeps a fixture blueprint, so
    // patch the authoritative state the way the host would after `brick_init` had never run.
    host.patchState({ initialized: false, blueprint: null });
    api.bindWorkspace(PROJECT);
    await store.refresh();
    assert.notEqual(store.getState().data, null, 'precondition: state loaded');
    assert.equal(store.getState().data?.blueprint, null, 'precondition: no blueprint');
    const markup = renderView({
      store,
      api,
      sessions: sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } }),
    });
    assert.match(markup, /data-state="uninitialized"/);
    assert.match(markup, /data-testid="retry-uninitialized"/);
    assert.match(markup, /此项目尚未初始化蓝图/);
  });

  it('renders not-master when bound data names a different Master session', async () => {
    const { api, store, host } = createMockClient();
    api.bindWorkspace(PROJECT);
    await store.refresh();
    const boundMaster = store.getState().data?.bindings?.master_session_id ?? null;
    assert.notEqual(boundMaster, null, 'precondition: the mock host binds a master');
    const markup = renderView({
      store,
      api,
      sessionId: `${boundMaster}-someone-else`,
      sessions: sessionsWithList({ [`${boundMaster}-someone-else`]: { cwd: PROJECT } }),
    });
    assert.match(markup, /data-state="not-master"/);
    assert.match(markup, /data-testid="retry-not-master"/);
    void host;
  });

  it('renders the real blueprint for the bound Master session (the success path is unchanged)', async () => {
    const { api, store } = createMockClient();
    api.bindWorkspace(PROJECT);
    await store.refresh();
    const boundMaster = store.getState().data?.bindings?.master_session_id;
    assert.equal(typeof boundMaster, 'string', 'precondition: a master is bound');
    const markup = renderView({
      store,
      api,
      sessionId: boundMaster as string,
      sessions: sessionsWithList({ [boundMaster as string]: { cwd: PROJECT } }),
    });
    assert.match(markup, /data-testid="blueprint-view"/, 'the real view, not a state panel');
    assert.doesNotMatch(markup, /data-state="(loading|no-workspace|failed|uninitialized|not-master)"/);
  });

  it('the four required states each have copy and a retry in both languages', () => {
    const required = [
      'view.state.loading',
      'view.state.noWorkspace',
      'view.state.uninitialized',
      'view.state.failed',
      'view.state.notMaster',
    ];
    for (const key of required) {
      assert.equal(typeof zh[key], 'string', `zh missing ${key}`);
      assert.equal(typeof en[key], 'string', `en missing ${key}`);
      assert.ok((zh[key] as string).length > 0 && (en[key] as string).length > 0, `${key} must not be empty`);
    }
    // Every state also explains itself.
    for (const key of required) {
      assert.equal(typeof zh[`${key}Detail`], 'string', `zh missing ${key}Detail`);
      assert.equal(typeof en[`${key}Detail`], 'string', `en missing ${key}Detail`);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. The request actually carries the workspace
// ---------------------------------------------------------------------------

describe('workspace binding: a resolved workspace reaches the wire', () => {
  it('sends ?workspace= once bound (the cobalt-next failure was a request with no parameter)', async () => {
    const { api, store, host } = createMockClient();
    const resolved = resolveSessionWorkspace(null, MASTER_SESSION, sessionsWithList({ [MASTER_SESSION]: { cwd: PROJECT } }));
    assert.equal(resolved.path, PROJECT);
    const changed = api.bindWorkspace(resolved.path);
    assert.equal(changed, true, 'binding a newly-resolved workspace reports a change (triggers a re-read)');
    await store.refresh();
    const stateRequests = host.requests.filter((entry) => entry.url.endsWith('/state') || entry.url.includes('/state?'));
    assert.ok(stateRequests.length > 0, 'a /state request was made');
    for (const request of stateRequests) {
      assert.ok(
        request.url.includes(`workspace=${encodeURIComponent(PROJECT)}`),
        `every /state request must carry ?workspace=…, got ${request.url}`,
      );
    }
    void OTHER_SESSION;
  });
});
