/**
 * `host/tests/http-registration.test.ts` — g-014: the HTTP surface must appear when `webServer`
 * becomes ACTIVE **after** `apply`, and must fail loudly when it never does.
 *
 * The real-host ordering (measured, see `docs/g-014-http-registration-evidence.md`): a row that
 * provides `webServer` through cordis' `Service` is invisible to `ctx.get()` until its fiber is
 * ACTIVE, so a plugin applied in the same tick sees `undefined`. This suite reproduces that order
 * mechanically — the context has no service, the plugin is applied, and only then is a route-table
 * `webServer` injected — and then asserts on behaviour, not on bookkeeping:
 *
 * ① late activation ⇒ registers (both witnesses: the service watch and the retry loop);
 * ② a second activation signal ⇒ still exactly one registration (idempotence);
 * ③ `stop()`/dispose ⇒ no timer, no watch, provider untouched afterwards;
 * ④ no surface ⇒ `brick_publish` refuses to name a route that would answer 404;
 * ⑤ in that same timing, `GET /state` and the SSE stream really work.
 *
 * @module host/tests/http-registration
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  API_PREFIX,
  DEFAULT_HTTP_RETRY_POLICY,
  registerHttp,
  type HttpDispatchDeps,
  type HttpRetryPolicy,
} from '../http.ts';
import { describePublishApproval } from '../tools.ts';
import { MockWebServer, makeContext, type ContextParts } from './mock-host.ts';
import { bootPublishable, createHarness } from './harness.ts';
import type { Context } from '../types.ts';

/** Minimal dispatch deps: `/state` proves a route ran, `tool-visibility` proves the diagnostics block. */
const dispatch = () => ({
  resolve: () => ({
    service: {
      initialized: true,
      rootDir: '/tmp/g014',
      getState: () => ({
        initialized: true,
        revision: 7,
        blueprint: { revision: 7, layers: [{ id: 'L0', level: 0 }], bricks: [{ id: 'foundation' }], edges: [] },
      }),
      readBlueprint: () => ({ revision: 7, layers: [{ id: 'L0', level: 0 }], bricks: [{ id: 'foundation' }], edges: [] }),
      subscribe: () => () => {},
    },
    orchestrator: {},
    notifyMaster: () => {},
  }),
  notifyMaster: () => {},
  toolVisibility: { toolVisibility: 'enforced', reason: null, source: 'test', modulePath: null, attempts: [] },
  httpStatus: () => 'registered' as const,
}) as unknown as HttpDispatchDeps;

/** A retry policy that always answers `ms` (one attempt during a test, no sleeping). */
const every = (ms: number | null): HttpRetryPolicy => ({ delay: () => ms });

/** A context whose parts can be swapped later — how cordis makes a service appear mid-run. */
function swappableContext(parts: ContextParts): { ctx: Context; set: (next: ContextParts) => void } {
  const holder = { parts };
  const read = () => holder.parts;
  const ctx = {
    get tools() {
      return read().tools;
    },
    get agents() {
      return read().agents;
    },
    get workspaceRegistry() {
      return read().workspaceRegistry;
    },
    get systemPrompt() {
      return read().systemPrompt;
    },
    get skills() {
      return read().skills as Context['skills'];
    },
    get baseUrl() {
      return read().baseUrl;
    },
    get(name: string) {
      if (name === 'webServer') return read().webServer;
      return read().services?.[name];
    },
    on: () => () => {},
  } as Context;
  return { ctx, set: (next) => (holder.parts = next) };
}

/** A `ctx.inject` stand-in that records its callback, so the test can fire an "activation". */
function recordingInject(): {
  readonly calls: number;
  invoke(): void;
  readonly disposals: number;
  inject: NonNullable<Context['inject']>;
} {
  const record = {
    calls: 0,
    disposals: 0,
    invoke: () => {},
    inject: ((deps: readonly string[], callback: () => void) => {
      record.calls += 1;
      assert.deepEqual([...deps], ['webServer'], 'the watch must ask for exactly the webServer service');
      record.invoke = () => callback();
      return { dispose: () => (record.disposals += 1) };
    }) as NonNullable<Context['inject']>,
  };
  return record;
}

/** A `setTimeout` stand-in: timers are recorded and fired by hand — no real sleeping anywhere. */
function manualClock(): {
  readonly pending: { id: number; delay: number; run: () => void }[];
  readonly armed: number;
  readonly cleared: number;
  tick(): void;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
} {
  const clock = {
    pending: [] as { id: number; delay: number; run: () => void }[],
    armed: 0,
    cleared: 0,
    tick: () => {
      const next = clock.pending.shift();
      assert.ok(next !== undefined, 'expected an armed retry timer');
      next.run();
    },
    setTimeout: (callback: () => void, ms: number) => {
      clock.armed += 1;
      const entry = { id: clock.armed, delay: ms, run: callback };
      clock.pending.push(entry);
      return entry.id;
    },
    clearTimeout: (handle: unknown) => {
      clock.cleared += 1;
      const index = clock.pending.findIndex((entry) => entry.id === handle);
      if (index >= 0) clock.pending.splice(index, 1);
    },
  };
  return clock;
}

describe('g-014 ①: webServer activates AFTER apply', () => {
  it('registers through the retry loop once the service appears (and says so)', async () => {
    const clock = manualClock();
    const { ctx, set } = swappableContext({});
    const logs: string[] = [];
    const http = registerHttp(ctx, dispatch(), {
      log: (m) => logs.push(m),
      retry: every(50),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    assert.equal(http.status(), 'pending', 'before the service exists the state is honestly pending');
    assert.equal(http.registrations(), 0);

    const server = new MockWebServer();
    set({ webServer: server });
    // The service exists but no witness ran yet: still pending — proving the loop, not a lucky read.
    assert.equal(http.status(), 'pending');
    clock.tick();

    assert.equal(http.status(), 'registered');
    assert.equal(http.registrations(), 1);
    assert.equal(http.via(), 'poll');
    assert.equal(server.routes.length, 1);
    assert.equal(server.routes[0]!.path, API_PREFIX);
    assert.ok(logs.some((m) => /PENDING/.test(m)), 'the pending window is logged');
    assert.ok(logs.some((m) => /registered .*retry #1/.test(m)), `handover logged: ${logs.join(' | ')}`);
    // Registered means settled: nothing keeps retrying.
    assert.equal(clock.pending.length, 0, 'the retry chain stops after success');
    http.stop();
  });

  it('registers through the cordis service watch (ctx.inject) when it fires first', async () => {
    const clock = manualClock();
    const { ctx, set } = swappableContext({});
    const record = recordingInject();
    const http = registerHttp(ctx, dispatch(), {
      retry: every(50),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    assert.equal(record.calls, 1, 'the watch is armed while pending');
    set({ webServer: new MockWebServer() });
    record.invoke();

    assert.equal(http.status(), 'registered');
    assert.equal(http.via(), 'service-watch');
    assert.equal(clock.pending.length, 0, 'a successful watch registration disarms the retry timer');
    assert.equal(record.disposals, 1, 'and releases the watch');
    http.stop();
  });

  it('default policy is a bounded, dense-then-sparse budget that ends (5 s), not an infinite loop', () => {
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      const delay = DEFAULT_HTTP_RETRY_POLICY.delay(attempt);
      if (delay === null) break;
      delays.push(delay);
    }
    assert.equal(delays.length, 30);
    assert.equal(delays[0], 100, 'first retry is fast: the web-app race is ~100 ms');
    assert.ok(delays.reduce((a, b) => a + b, 0) <= 5_000, 'whole budget fits in ~5 s');
  });

  it('gives up loudly (failed) when the budget runs out, so a broken profile is visible', () => {
    const clock = manualClock();
    const { ctx } = swappableContext({});
    const logs: string[] = [];
    const http = registerHttp(ctx, dispatch(), {
      log: (m) => logs.push(m),
      retry: { delay: (n) => (n <= 2 ? 10 : null) },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    clock.tick();
    clock.tick();
    assert.equal(http.status(), 'failed');
    assert.match(String(http.reason), /no webServer became available after 2 retries/);
    assert.ok(logs.some((m) => /ERROR HTTP surface .* never registered/.test(m)), 'failure is loud, not a whisper');
    assert.equal(clock.pending.length, 0);
    http.stop();
  });

  it('a register() that throws is `failed` immediately (retrying a broken server would hide it)', () => {
    const clock = manualClock();
    const { ctx } = swappableContext({
      webServer: {
        register: () => {
          throw new Error('boom');
        },
      } as never,
    });
    const logs: string[] = [];
    const http = registerHttp(ctx, dispatch(), { log: (m) => logs.push(m), setTimeout: clock.setTimeout });
    assert.equal(http.status(), 'failed');
    assert.match(String(http.reason), /registration failed: Error: boom/);
    assert.ok(logs.some((m) => /ERROR webServer registration FAILED/.test(m)));
    assert.equal(clock.pending.length, 0);
  });

  it('headless (`poll: false`) reports failed up front and arms nothing at all', () => {
    const clock = manualClock();
    const { ctx } = swappableContext({});
    const record = recordingInject();
    const http = registerHttp(ctx, dispatch(), {
      poll: false,
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    assert.equal(http.status(), 'failed');
    assert.match(String(http.reason), /no webServer in this profile \(headless\)/);
    assert.equal(clock.armed, 0, 'no retry timer');
    assert.equal(record.calls, 0, 'no watch either');
    assert.equal(http.polling(), false);
  });
});

describe('g-014 ②: registering is idempotent', () => {
  it('a second activation signal registers nothing extra', () => {
    const { ctx, set } = swappableContext({});
    const record = recordingInject();
    const clock = manualClock();
    const server = new MockWebServer();
    const http = registerHttp(ctx, dispatch(), {
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    set({ webServer: server });
    record.invoke();
    record.invoke(); // cordis re-runs the body on every dependency change
    record.invoke();
    assert.equal(http.registrations(), 1);
    assert.equal(server.routes.length, 1, 'exactly one prefix route, ever');
    http.stop();
  });

  it('the watch and the armed retry timer cannot both register (whichever lands second is a no-op)', () => {
    const { ctx, set } = swappableContext({});
    const record = recordingInject();
    const clock = manualClock();
    const server = new MockWebServer();
    const http = registerHttp(ctx, dispatch(), {
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    set({ webServer: server });
    // Order A in one test: the watch wins, then a timer that was already armed must register nothing.
    record.invoke();
    assert.equal(http.registrations(), 1);
    assert.equal(clock.pending.length, 0, 'success disarmed the timer, so it can never fire');
    http.stop();
    assert.equal(server.routes.length, 0, 'stop() unregisters (the host owns the lifetime)');
  });

  it('when the timer wins first, the later watch callback is a no-op too', () => {
    const { ctx, set } = swappableContext({});
    const record = recordingInject();
    const clock = manualClock();
    const server = new MockWebServer();
    const http = registerHttp(ctx, dispatch(), {
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    set({ webServer: server });
    clock.tick();
    assert.equal(http.via(), 'poll');
    record.invoke();
    assert.equal(http.registrations(), 1);
    assert.equal(server.routes.length, 1, 'exactly one prefix route, ever');
    http.stop();
  });
});

describe('g-014 ③: stop/dispose leaves nothing running', () => {
  it('stop() cancels the pending retry so no timer fires afterwards', () => {
    const clock = manualClock();
    const { ctx, set } = swappableContext({});
    const record = recordingInject();
    const http = registerHttp(ctx, dispatch(), {
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      inject: record.inject,
    });
    assert.equal(clock.pending.length, 1);
    http.stop();
    assert.equal(http.polling(), false);
    assert.equal(clock.pending.length, 0, 'the armed timer was cleared');
    assert.equal(record.disposals, 1, 'the service watch was disposed');
    // The service appears only now — a stopped registration must not resurrect itself.
    set({ webServer: new MockWebServer() });
    record.invoke();
    assert.equal(http.registrations(), 0);
    assert.equal(http.status(), 'pending');
  });

  it('stop() after success unregisters the prefix route', () => {
    const server = new MockWebServer();
    const { ctx } = swappableContext({ webServer: server });
    const http = registerHttp(ctx, dispatch(), {});
    assert.equal(http.status(), 'registered');
    assert.equal(server.routes.length, 1);
    http.stop();
    assert.equal(server.routes.length, 0, 'unregistered on stop');
  });
});

describe('g-014 ④: approval_route degrades honestly', () => {
  it('names the route only when it is registered, and refuses to invent one otherwise', () => {
    const registered = describePublishApproval('board', 'registered');
    assert.equal(registered.approval_route, `POST ${API_PREFIX}/bricks/board/publish/approve`);
    assert.equal(registered.http, 'registered');
    assert.match(registered.note, /human must approve/);

    for (const state of ['pending', 'failed', 'unknown'] as const) {
      const degraded = describePublishApproval('board', state);
      assert.equal(degraded.approval_route, null, `${state}: no URL that would answer 404`);
      assert.match(degraded.note, /APPROVAL ROUTE IS CURRENTLY UNAVAILABLE/);
      assert.equal(degraded.http, state);
      // The gate itself is untouched: the request is still only a request.
      assert.match(degraded.note, /No bytes reached the registry/);
    }
    assert.match(describePublishApproval('board', 'pending').note, /not registered yet/);
    assert.match(describePublishApproval('board', 'failed').note, /not registered in this profile/);
  });
});

describe('g-014 ⑤: the late-registered surface really serves', () => {
  it('GET /state and the SSE stream work in the same (late) timing', async () => {
    const clock = manualClock();
    const { ctx, set } = swappableContext({});
    const http = registerHttp(ctx, dispatch(), {
      retry: every(10),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });
    // Apply happened with no service; the web-app row arrives one tick later.
    const server = new MockWebServer();
    set({ webServer: server });
    clock.tick();

    const state = await server.request('GET', `${API_PREFIX}/state`);
    assert.equal(state.statusCode, 200);
    const body = state.json<{ initialized: boolean; blueprint: { revision: number; bricks: { id: string }[] } }>();
    assert.equal(body.initialized, true);
    assert.equal(body.blueprint.revision, 7);
    assert.deepEqual(body.blueprint.bricks.map((b) => b.id), ['foundation'], 'real blueprint data, not an empty shell');

    const diagnostics = await server.request('GET', `${API_PREFIX}/tool-visibility`);
    assert.equal(diagnostics.statusCode, 200);
    const diag = diagnostics.json<{ http: string; toolVisibility: string }>();
    assert.equal(diag.http, 'registered', 'observable state rides along with the visibility block');
    assert.equal(diag.toolVisibility, 'enforced');

    // SSE: the stream opens on the *late* registration and carries live domain events.
    const res = await server.request('GET', `${API_PREFIX}/events`);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.match(res.body, /event: hello/);
    http.stop();
  });
});

describe('g-014: the mock host context (same shape as the harness) sees the service', () => {
  it('registers immediately when makeContext already exposes a webServer, and reports the mechanism', () => {
    const server = new MockWebServer();
    const ctx = makeContext({ webServer: server });
    const http = registerHttp(ctx, dispatch(), {});
    assert.equal(http.status(), 'registered');
    assert.equal(http.via(), 'immediate', 'the common case must not silently look like a recovery');
    assert.equal(server.routes.length, 1);
    http.stop();
    assert.equal(server.routes.length, 0);
  });
});

/**
 * The full plugin (tools + User-Only routes + prompts) applied while `webServer` is still activating.
 *
 * The unit tests above prove the registration machinery; these prove the *plugin* — the surface a
 * user actually reaches — appears in the same timing, and that the User-Only Gate is unchanged by
 * the recovery (it is not "opened" to let the recovery through, it is simply reachable again).
 */
describe('g-014: the whole plugin survives the late-activation ordering', () => {
  it('registers through the service watch and serves /state, SSE and the diagnostics block', async () => {
    const h = createHarness({ deferWebServer: true });
    try {
      assert.equal(h.webServer.routes.length, 0, 'apply() ran before the web-app row');
      assert.equal(h.handle.http.status(), 'pending');
      assert.equal(h.handle.http.registered, false);

      h.deferred!.provide(); // the web-app row finishes activating

      assert.equal(h.handle.http.status(), 'registered');
      assert.equal(h.handle.http.via(), 'service-watch', 'the cordis activation callback did the work');
      assert.equal(h.handle.http.registrations(), 1);
      assert.equal(h.webServer.routes.length, 1);

      const res = await h.webServer.request('GET', `${API_PREFIX}/state`);
      assert.equal(res.statusCode, 200);
      assert.equal(res.json<{ initialized: boolean }>().initialized, false, 'real service, real (empty) repo');

      const diagnostics = await h.webServer.request('GET', `${API_PREFIX}/tool-visibility`);
      assert.equal(diagnostics.json<{ http: string }>().http, 'registered');

      const stream = await h.webServer.request('GET', `${API_PREFIX}/events`);
      assert.equal(stream.statusCode, 200);
      assert.match(stream.body, /event: hello/);
    } finally {
      h.dispose();
    }
  });

  it('falls back to the retry loop when the host provides no ctx.inject', async () => {
    const h = createHarness({ deferWebServer: true, injectImpl: null as never });
    try {
      assert.equal(h.handle.http.status(), 'pending');
      // The real loop is on a 100 ms timer here; wait for it the way a user's browser would.
      h.deferred!.provideServerOnly();
      await waitFor(() => h.handle.http.status() === 'registered', 3_000);
      assert.equal(h.handle.http.status(), 'registered');
      assert.equal(h.handle.http.via(), 'poll');
      assert.equal(h.handle.http.registrations(), 1);
      const res = await h.webServer.request('GET', `${API_PREFIX}/state`);
      assert.equal(res.statusCode, 200);
    } finally {
      h.dispose();
    }
  });

  it('dispose stops the retry loop (no timer is left running)', () => {
    const h = createHarness({ deferWebServer: true, injectImpl: null as never });
    assert.equal(h.handle.http.polling(), true, 'a retry timer is armed while pending');
    h.dispose();
    assert.equal(h.handle.http.polling(), false, 'dispose disarmed it');
  });

  it('brick_publish stops naming a route while the surface is pending (honest degradation)', async () => {
    const h = createHarness({ deferWebServer: true });
    try {
      // A publishable brick is a lot of setup for this assertion; the tool body only needs the
      // surface state, which is process-wide, so the pending state is asserted where it is decided.
      assert.equal(h.handle.http.status(), 'pending');
      const pending = describePublishApproval('board', h.handle.http.status());
      assert.equal(pending.approval_route, null);
      h.deferred!.provide();
      const registered = describePublishApproval('board', h.handle.http.status());
      assert.equal(registered.approval_route, `POST ${API_PREFIX}/bricks/board/publish/approve`);
    } finally {
      h.dispose();
    }
  });

  /**
   * The test above only asks the *pure function* what it would answer. That left the wiring —
   * `host/index.ts`'s `httpRoutes: () => http.status()` feeding `brick_publish`'s result — unpinned:
   * making that thunk always answer `'registered'` kept every suite green (found in review). This
   * case closes the gap by calling the **real tool** in both surface states.
   */
  it('the real brick_publish tool degrades honestly while pending and names the live route once registered', async () => {
    const { harness: h } = await bootPublishable({ deferWebServer: true });
    try {
      assert.equal(h.handle.http.status(), 'pending', 'apply ran before the web-app row');
      assert.equal(h.webServer.routes.length, 0);

      const pending = asRecord(await h.call('brick_publish', { brick_id: 'board' }));
      assert.equal(asRecord(pending['request'])['status'], 'pending', 'the request is recorded regardless');
      assert.equal(pending['approval_route'], null, 'no address may be offered while the surface 404s');
      assert.equal(pending['http'], 'pending');
      assert.match(String(pending['note']), /APPROVAL ROUTE IS CURRENTLY UNAVAILABLE/);

      h.deferred!.provide(); // the web-app row finishes activating
      assert.equal(h.handle.http.status(), 'registered');

      const registered = asRecord(await h.call('brick_publish', { brick_id: 'board' }));
      assert.equal(
        registered['approval_route'],
        `POST ${API_PREFIX}/bricks/board/publish/approve`,
        'the offered address is the one the surface really serves',
      );
      assert.equal(registered['http'], 'registered');
      // And that address is not a promise: the route table behind it exists now.
      assert.equal(h.webServer.routes.length, 1);
      assert.equal(h.webServer.routes[0]!.path, API_PREFIX);
    } finally {
      h.dispose();
    }
  });
});

/** Narrowing helper for tool results (a tool answers a plain object or `{ ok: false, code }`). */
function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(`expected an object, got ${String(value)}`);
  return value as Record<string, unknown>;
}

/** Poll a predicate on a real timer (bounded) — the only place this suite waits on real time. */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
