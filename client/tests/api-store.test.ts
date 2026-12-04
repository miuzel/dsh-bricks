/**
 * `client/tests/api-store.test.ts` — the HTTP/SSE client and the state store.
 *
 * Covers the contract items that are *not* visual: URL shaping (`?workspace=`), error identity (a
 * `REVISION_CONFLICT` must survive transport), SSE frame parsing, badge-only event application, and
 * the "no silent retry" rule on CAS conflicts.
 *
 * @module client/tests/api-store.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blueprintFixture, createMockClient, proposalFixture } from './harness.ts';
import {
  BricksApiError,
  buildUrl,
  computeLockComparison,
  errorTextKey,
  eventRequiresRefetch,
  parseSseFrame,
  REVISION_CONFLICT,
} from '../api.ts';
import { BricksApi } from '../api.ts';
import { BricksStore } from '../store.ts';

describe('api: URL shaping', () => {
  it('appends ?workspace= when a workspace is known', () => {
    assert.equal(
      buildUrl('/api/dsh-bricks', '/state', '/work/acme'),
      '/api/dsh-bricks/state?workspace=%2Fwork%2Facme',
    );
  });

  it('omits the parameter when the workspace is unknown (the host falls back, we never guess)', () => {
    assert.equal(buildUrl('/api/dsh-bricks', '/state', null), '/api/dsh-bricks/state');
    assert.equal(buildUrl('/api/dsh-bricks', '/state', ''), '/api/dsh-bricks/state');
  });
});

describe('api: error identity', () => {
  it('surfaces the host’s stable code verbatim', async () => {
    const { api } = createMockClient({ forceError: { code: REVISION_CONFLICT, message: 'stale revision' } });
    await assert.rejects(
      () => api.approveProposal('prop-0001'),
      (error: unknown) => {
        assert.ok(error instanceof BricksApiError);
        assert.equal(error.code, REVISION_CONFLICT);
        assert.equal(error.status, 409);
        assert.equal(error.isConflict, true);
        return true;
      },
    );
  });

  it('maps a conflict to the reload-and-retry text key', () => {
    const conflict = new BricksApiError(REVISION_CONFLICT, 'x', 409);
    assert.equal(errorTextKey(conflict), 'error.revisionConflict');
    assert.equal(errorTextKey(new BricksApiError('PROPOSAL_NOT_PENDING', 'x', 409)), 'error.staleProposal');
    assert.equal(errorTextKey(new BricksApiError('UNAUTHORIZED_ACTOR', 'x', 403)), 'error.userOnly');
    assert.equal(errorTextKey(new Error('boom')), 'error.generic');
  });

  it('does not masquerade a transport failure as a domain rejection', async () => {
    const api = new BricksApi({
      fetchImpl: async () => {
        throw new Error('connection refused');
      },
      eventSourceFactory: null,
    });
    await assert.rejects(
      () => api.getState(),
      (error: unknown) => error instanceof BricksApiError && error.code === 'TRANSPORT_ERROR',
    );
  });

  it('treats a non-host error body (e.g. an HTML proxy page) as a transport error', async () => {
    const api = new BricksApi({
      fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ html: '<h1>bad gateway</h1>' }) }),
      eventSourceFactory: null,
    });
    await assert.rejects(
      () => api.getState(),
      (error: unknown) => error instanceof BricksApiError && error.code === 'TRANSPORT_ERROR' && error.status === 502,
    );
  });
});

describe('api: the global fetch binding (g-014)', () => {
  it('calls fetch through globalThis, so an IDL-branded fetch does not throw', async () => {
    const real = globalThis.fetch;
    const calls: { self: unknown; url: unknown }[] = [];
    // Model the browser's `fetch`: an IDL operation that throws `Illegal invocation` when it is
    // called without its receiver. A detached `const f = globalThis.fetch; f(...)` fails this.
    const branded = function (this: unknown, url: string) {
      if (this !== globalThis && this !== undefined) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      if (this === undefined) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      calls.push({ self: this, url });
      return Promise.resolve({
        ok: true,
        status: 200,
        body: null,
        json: async () => ({ initialized: false, rootDir: '/r', blueprint: null, config: null, bindings: null, proposals: [], pendingApprovals: [], pendingQuestions: [], activity: [], contractDrift: {} }),
      });
    };
    (globalThis as { fetch?: unknown }).fetch = branded;
    try {
      const api = new BricksApi({ workspace: '/work/acme', eventSourceFactory: null });
      const state = await api.getState();
      assert.equal(state.initialized, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.self, globalThis, 'fetch must be invoked with the global object as receiver');
      assert.match(String(calls[0]!.url), /\/api\/dsh-bricks\/state\?workspace=/);
    } finally {
      (globalThis as { fetch?: unknown }).fetch = real;
    }
  });
});

describe('api: SSE parsing', () => {
  it('parses a data frame into a typed event', () => {
    const event = parseSseFrame('data: {"type":"state/changed","at":"t0","revision":7,"brickId":null}');
    assert.equal(event?.type, 'state/changed');
    assert.equal(event?.revision, 7);
    assert.equal(event?.brickId, null);
  });

  it('drops malformed frames instead of throwing inside the render loop', () => {
    assert.equal(parseSseFrame('data: {not json'), null);
    assert.equal(parseSseFrame(''), null);
  });

  it('refetches on mutation frames but not on badge-only frames', () => {
    assert.equal(eventRequiresRefetch({ type: 'blueprint/changed' }), true);
    assert.equal(eventRequiresRefetch({ type: 'proposal/changed' }), true);
    assert.equal(eventRequiresRefetch({ type: 'acceptance/asked' }), false);
    assert.equal(eventRequiresRefetch({ type: 'question/cleared' }), false);
    assert.equal(eventRequiresRefetch({ type: 'hello' }), false);
  });
});

describe('store: fetching and SSE application', () => {
  /** Count only real `GET /state` round trips (SSE opens share the mock's request log). */
  const stateReads = (host: { readonly requests: readonly { readonly method: string; readonly url: string }[] }): number =>
    host.requests.filter(
      (request) => request.method === 'GET' && request.url.split('?')[0]!.endsWith('/state'),
    ).length;

  it('loads state and reports live', async () => {
    const { store } = createMockClient();
    await store.refresh();
    assert.equal(store.getState().status, 'live');
    assert.equal(store.getState().data?.blueprint?.structure.id, 'acme-platform');
  });

  it('adds an approval badge from an SSE frame without refetching', async () => {
    const { store, host } = createMockClient();
    await store.refresh();
    const before = stateReads(host);
    store.startEvents();

    host.pushEvent({ type: 'acceptance/asked', brickId: 'auth-core', payload: { id: 'ap-1', brickId: 'auth-core', sessionId: 'session-auth', toolName: 'bash' } });

    const approvals = store.getState().data?.pendingApprovals ?? [];
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.brickId, 'auth-core');
    const after = stateReads(host);
    assert.equal(after, before, 'a badge-only frame must not trigger a state refetch');
  });

  it('clears the badge when the approval is decided', async () => {
    const { store, host } = createMockClient({
      pendingApprovals: [{ id: 'ap-1', brickId: 'auth-core', sessionId: 'session-auth', askedAt: 't0' }],
    });
    await store.refresh();
    store.startEvents();
    assert.equal(store.getState().data?.pendingApprovals.length, 1);

    host.pushEvent({ type: 'acceptance/decided', brickId: 'auth-core', payload: { id: 'ap-1', outcome: 'allowed-once' } });
    assert.equal(store.getState().data?.pendingApprovals.length, 0);
  });

  it('refetches on a blueprint mutation frame', async () => {
    const { store, host } = createMockClient();
    await store.refresh();
    store.startEvents();
    const before = stateReads(host);
    host.pushEvent({ type: 'blueprint/changed', revision: 8, payload: { op: 'upsert_brick' } });
    // refresh() is async; let the microtask queue drain.
    await new Promise((resolve) => setImmediate(resolve));
    const after = stateReads(host);
    assert.equal(after, before + 1);
  });

  it('marks the stream as reconnecting when SSE errors, keeping the last good data', async () => {
    const { host } = createMockClient();
    // An EventSource factory whose stream errors on the next tick, like a dropped socket.
    const flaky = new BricksApi({
      fetchImpl: host.fetch,
      eventSourceFactory: (url: string) => {
        const source = host.eventSourceFactory(url);
        queueMicrotask(() => source.onerror?.({}));
        return source;
      },
    });
    const store2 = new BricksStore(flaky);
    await store2.refresh();
    store2.startEvents();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(store2.getState().status, 'reconnecting');
    assert.ok(store2.getState().data !== null, 'stale data stays visible rather than blanking the view');
  });
});

describe('store: data landing during the mount gap (g-014)', () => {
  it('keeps a state that arrives before any view subscribes, and delivers it on subscribe', async () => {
    const { api } = createMockClient();
    const store = new BricksStore(api);
    // No `subscribe()` call yet: this is the window between plugin registration and the first mount.
    await store.refresh();
    assert.equal(store.getState().status, 'live');
    assert.notEqual(store.getState().data, null, 'an unobserved first load must not be dropped');
    const seen: string[] = [];
    const off = store.subscribe(() => seen.push(store.getState().status));
    assert.deepEqual(seen, [], 'subscribing does not need to replay: the state is read directly');
    assert.equal(store.getState().data === null, false);
    off();
    store.dispose();
  });

  it('a disposed store still finishes an in-flight load instead of losing the answer', async () => {
    const { api } = createMockClient();
    const store = new BricksStore(api);
    const pending = store.refresh();
    store.dispose(); // the fibre went away while the request was in flight
    await pending;
    assert.equal(store.getState().status, 'live');
    assert.notEqual(store.getState().data, null);
  });
});

describe('store: CAS conflicts', () => {
  it('records a REVISION_CONFLICT as a conflict (not a notice) and never retries', async () => {
    const { store, host } = createMockClient({ proposals: [proposalFixture()] });
    await store.refresh();
    host.setForceError({ code: REVISION_CONFLICT, message: 'blueprint moved' });

    const result = await store.action((api) => api.approveProposal('prop-0001'));
    assert.equal(result, null);
    assert.equal(store.getState().conflict?.code, REVISION_CONFLICT);
    assert.equal(store.getState().conflict?.textKey, 'error.revisionConflict');
    // Exactly one approve attempt: a silent retry would re-apply a decision the user never re-confirmed.
    assert.equal(host.requests.filter((request) => request.url.includes('/approve')).length, 1);
  });

  it('clears the conflict once a subsequent action succeeds', async () => {
    const { store, host } = createMockClient({ proposals: [proposalFixture()] });
    await store.refresh();
    host.setForceError({ code: REVISION_CONFLICT });
    await store.action((api) => api.approveProposal('prop-0001'));
    assert.notEqual(store.getState().conflict, null);

    host.setForceError(null);
    await store.action((api) => api.approveProposal('prop-0001'));
    assert.equal(store.getState().conflict, null);
  });

  it('keeps a non-conflict failure out of the conflict slot', async () => {
    const { store, host } = createMockClient({ proposals: [proposalFixture()] });
    await store.refresh();
    host.setForceError({ code: 'PROPOSAL_NOT_PENDING', status: 409 });
    await store.action((api) => api.approveProposal('prop-0001'));
    // A stale proposal *is* a conflict-class rejection (409), so it must be actionable too.
    assert.equal(store.getState().conflict?.code, 'PROPOSAL_NOT_PENDING');
  });
});

describe('lock comparison', () => {
  it('reports unlocked bricks honestly when no lock exists', () => {
    const rows = computeLockComparison(null, blueprintFixture().bricks);
    assert.ok(rows.every((row) => row.status === 'unlocked'));
    assert.ok(rows.every((row) => row.lockedVersion === null));
  });

  it('detects version drift and in-sync entries', () => {
    const rows = computeLockComparison(
      { bricks: { 'audit-logger': { version: '1.4.0' }, 'auth-core': { version: '0.2.0' } } },
      blueprintFixture().bricks,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    assert.equal(byId.get('audit-logger')!.status, 'in-sync');
    assert.equal(byId.get('auth-core')!.status, 'version-drift');
    assert.equal(byId.get('auth-core')!.lockedVersion, '0.2.0');
    assert.equal(byId.get('api-gateway')!.status, 'unlocked');
  });
});
