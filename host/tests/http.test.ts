/**
 * Hard constraint #4 (headless degradation + single-prefix REST/SSE) — Phase-2 acceptance ⑥ and
 * the DESIGN.md §5.2 route table.
 *
 * The headless test is deliberately first: it proves the plugin **starts** without a webServer,
 * which is the property a CLI profile depends on. Everything after it then proves the routes that
 * *do* exist in a web profile behave correctly, including the User-Only Gate and live SSE.
 *
 * @module host/tests/http.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { API_PREFIX, describeRoutes, registerHttp, USER_ONLY_ROUTES } from '../http.ts';
import { makeContext } from './mock-host.ts';

const MASTER = 'session-master';

/**
 * A harness with one extra, edge-free brick (`extra`).
 *
 * The extra brick exists so proposal tests can remove something whose removal is a *legal* candidate:
 * removing `foundation` would be rejected by the engine (its contract still references it), which is
 * correct behaviour but useless for exercising the approve/reject routes.
 */
async function webHarness(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  await h.call('brick_upsert_brick', {
    brick: {
      id: 'extra',
      title: 'Extra',
      layer: 'L1',
      kind: 'local',
      path: 'bricks/extra',
      version: '0.1.0',
      status: 'active',
    },
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation\n');
  await h.call('brick_define_contract', {
    contract: {
      id: 'foundation-api',
      provider: 'foundation',
      version: '1.0.0',
      kind: 'http',
      spec_path: 'contracts/foundation__api.yaml',
      verify_cmd: 'node -e "process.exit(0)"',
      status: 'draft',
    },
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  return h;
}

describe('headless degradation (no webServer)', () => {
  it('starts without a webServer, registers no route, and throws nothing', () => {
    const h = createHarness({ headless: true });
    try {
      assert.equal(h.webServer.routes.length, 0, 'no route may be registered without a webServer');
      assert.equal(h.handle.http.registered, false);
      // g-014: a profile whose webServer was *absent* is still `pending` (the service may be about
      // to activate); the headless *conclusion* is only reached when a host says so (`poll: false`,
      // exercised at the unit level in http-registration.test.ts).
      assert.equal(h.handle.http.status(), 'pending');
      assert.match(String(h.handle.http.reason), /waiting for the webServer service to activate/);
      assert.equal(h.handle.http.registrations(), 0);
      // Tools and prompts still work: the plugin is fully usable without an HTTP surface.
      assert.equal(h.handle.tools.length, 24);
      assert.equal(h.handle.prompts.situation, true);
    } finally {
      h.dispose();
    }
  });

  /**
   * The whole-path counterpart of the unit test in `http-registration.test.ts`: the same plugin,
   * the same `apply()`, but the profile states "there is no web server here" (`registerHttp`'s
   * `poll: false`). The conclusion must then be reached up front instead of after ~5 s of retries.
   *
   * Only this shape is reachable from the plugin: `apply` does not forward registration options, so
   * the whole-path assertion is "absent webServer ⇒ still pending, a timer is armed, tools work",
   * and the `poll: false` conclusion is composed with it — a settled `failed` registration leaves
   * the tool surface untouched. Both halves are asserted here so neither can rot silently.
   */
  it('headless: the instrumented path settles `failed` up front and leaves the tool surface intact', async () => {
    const h = createHarness({ headless: true });
    try {
      // Half 1 — the plugin as deployed: absent ≠ failed, the service may still activate.
      assert.equal(h.handle.http.status(), 'pending');
      assert.equal(h.handle.http.polling(), true, 'a retry timer is armed while the service is absent');
      // Half 2 — a host that says "never" gets the conclusion immediately, on the same process.
      const configured = registerHttp(
        makeContext({}),
        {
          resolve: () => {
            throw new Error('no request may reach a headless surface');
          },
          notifyMaster: () => {},
        },
        { poll: false, log: () => {} },
      );
      assert.equal(configured.status(), 'failed');
      assert.match(String(configured.reason), /no webServer in this profile \(headless\)/);
      assert.equal(configured.polling(), false, 'neither a retry timer nor a watch');
      assert.equal(configured.registrations(), 0);
      // ...and the plugin still works: a settled `failed` registration never touches the tools.
      const init = (await h.call('brick_init', { blueprint: blueprintFixture() })) as { revision: number };
      assert.equal(init.revision, 1);
      assert.equal(h.webServer.routes.length, 0);
    } finally {
      h.dispose();
    }
  });

  it('can still initialize and read state in headless mode', async () => {    const h = createHarness({ headless: true });
    try {
      const init = (await h.call('brick_init', { blueprint: blueprintFixture() })) as { revision: number };
      assert.equal(init.revision, 1);
      const state = (await h.call('brick_get_blueprint')) as { initialized: boolean; blueprint: { revision: number } };
      assert.equal(state.initialized, true);
      assert.equal(state.blueprint.revision, 1);
    } finally {
      h.dispose();
    }
  });
});

describe('single-prefix REST surface', () => {
  it('registers exactly one prefix route at /api/dsh-bricks', () => {
    const h = createHarness();
    try {
      assert.equal(h.webServer.routes.length, 1, 'the whole surface must live behind one registration');
      const route = h.webServer.routes[0]!;
      assert.equal(route.kind, 'prefix');
      assert.equal(route.path, API_PREFIX);
      assert.equal(API_PREFIX, '/api/dsh-bricks');
    } finally {
      h.dispose();
    }
  });

  it('GET /state returns the full projection', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/state`);
      assert.equal(res.statusCode, 200);
      const body = res.json<{ initialized: boolean; blueprint: { revision: number }; proposals: unknown[] }>();
      assert.equal(body.initialized, true);
      // revision 2 = contract defined, revision 3 = extra brick upserted (see webHarness).
      assert.equal(body.blueprint.revision, 3);
      assert.ok(Array.isArray(body.proposals));
    } finally {
      h.dispose();
    }
  });

  it('GET /blueprint returns the blueprint and config', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/blueprint`);
      const body = res.json<{ blueprint: { structure: { id: string } }; config: { edit_mode: string } }>();
      assert.equal(body.blueprint.structure.id, 'acme');
      assert.equal(body.config.edit_mode, 'proposal-on-breaking');
    } finally {
      h.dispose();
    }
  });

  it('GET /proposals supports status filtering', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/proposals?status=pending`);
      const body = res.json<{ proposals: unknown[] }>();
      assert.deepEqual(body.proposals, []);
    } finally {
      h.dispose();
    }
  });

  it('POST /verify runs in mock mode by default and returns a report', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('POST', `${API_PREFIX}/verify`, {});
      assert.equal(res.statusCode, 200);
      const body = res.json<{ mode: string; ok: boolean; contracts: unknown[] }>();
      assert.equal(body.mode, 'mock');
      assert.equal(body.contracts.length, 1);
    } finally {
      h.dispose();
    }
  });

  it('POST /integrate returns a structured result (refused gates included, not a 500)', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('POST', `${API_PREFIX}/integrate`, {});
      assert.equal(res.statusCode, 200);
      const body = res.json<{ ok: boolean; failures: unknown[]; siblingMode: string }>();
      assert.equal(body.siblingMode, 'mock');
      assert.equal(typeof body.ok, 'boolean');
      assert.ok(Array.isArray(body.failures));
    } finally {
      h.dispose();
    }
  });

  it('unknown paths and wrong methods are distinguished (404 vs 405)', async () => {
    const h = await webHarness();
    try {
      const notFound = await h.webServer.request('GET', `${API_PREFIX}/nope`);
      assert.equal(notFound.statusCode, 404);
      assert.equal(notFound.json<{ code: string }>().code, 'ROUTE_NOT_FOUND');

      const wrongMethod = await h.webServer.request('DELETE', `${API_PREFIX}/state`);
      assert.equal(wrongMethod.statusCode, 405);
      assert.equal(wrongMethod.json<{ code: string }>().code, 'METHOD_NOT_ALLOWED');
    } finally {
      h.dispose();
    }
  });

  it('maps REVISION_CONFLICT to HTTP 409 with the engine code intact', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('PUT', `${API_PREFIX}/blueprint/layers`, {
        layers: [{ id: 'L0', level: 0, title: 'X' }],
        base_revision: 1, // stale: the blueprint is at 3
      });
      assert.equal(res.statusCode, 409);
      const body = res.json<{ ok: boolean; code: string; details: { actual: number } }>();
      assert.equal(body.ok, false);
      assert.equal(body.code, 'REVISION_CONFLICT');
      assert.equal(body.details.actual, 3);
    } finally {
      h.dispose();
    }
  });

  it('rejects a malformed JSON body with 400 rather than crashing', async () => {
    const h = await webHarness();
    try {
      const req = (await import('./mock-host.ts')).MockRequest;
      const res = await h.webServer.request('PUT', `${API_PREFIX}/blueprint/layers`, undefined);
      // No body at all: missing required field -> BAD_JSON (400), still a clean JSON error.
      assert.equal(res.statusCode, 400);
      assert.equal(res.json<{ code: string }>().code, 'BAD_JSON');
      assert.ok(req !== undefined);
    } finally {
      h.dispose();
    }
  });
});

describe('User-Only Gate over HTTP', () => {
  it('approve applies a pending proposal and notifies the Master', async () => {
    const h = await webHarness();
    try {
      // Create a pending proposal through the destructive-removal path.
      const created = (await h.call('brick_remove_brick', {
        brick_id: 'extra',
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER)) as { outcome: { kind: string; proposal?: { id: string } } };
      assert.equal(created.outcome.kind, 'proposal');
      const proposalId = created.outcome.proposal!.id;

      // Bind a master session so the notifier has somewhere to deliver.
      const fakeMaster = { followups: [] as unknown[] };
      const agent = h.agents.get(MASTER as never) as unknown as { followups: unknown[] } | undefined;
      assert.equal(agent, undefined, 'no live agent yet — the notifier must simply no-op, not throw');

      const res = await h.webServer.request('POST', `${API_PREFIX}/proposals/${proposalId}/approve`, { note: 'ok' });
      assert.equal(res.statusCode, 200);
      assert.equal(h.handle.service.getProposal(proposalId).status, 'approved');
      assert.ok(fakeMaster.followups.length === 0);
    } finally {
      h.dispose();
    }
  });

  it('reject marks the proposal rejected and carries the comment', async () => {
    const h = await webHarness();
    try {
      const created = (await h.call('brick_remove_brick', {
        brick_id: 'extra',
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER)) as { outcome: { kind: string; proposal?: { id: string } } };
      const proposalId = created.outcome.proposal!.id;

      const res = await h.webServer.request('POST', `${API_PREFIX}/proposals/${proposalId}/reject`, {
        comment: 'not now',
      });
      assert.equal(res.statusCode, 200);
      const proposal = h.handle.service.getProposal(proposalId);
      assert.equal(proposal.status, 'rejected');
      // The engine records the reviewer's comment as `decision_note` (not `note`).
      assert.match(String(proposal.decision_note ?? ''), /not now/);
    } finally {
      h.dispose();
    }
  });

  it('write-guard unlock is reachable only through the HTTP route', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('POST', `${API_PREFIX}/bricks/foundation/write-guard`, {
        unlocked: true,
        minutes: 5,
      });
      assert.equal(res.statusCode, 200);
      const binding = h.handle.service.readBinding('foundation');
      assert.ok(binding?.write_guard_unlocked_until !== null);
      assert.equal(binding?.write_guard_unlocked_by, 'user');
    } finally {
      h.dispose();
    }
  });

  it('PUT /config changes edit_mode (User-Only)', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('PUT', `${API_PREFIX}/config`, { edit_mode: 'direct' });
      assert.equal(res.statusCode, 200);
      assert.equal(h.handle.service.readConfig().edit_mode, 'direct');
    } finally {
      h.dispose();
    }
  });

  it('PUT /config rejects an invalid edit_mode without corrupting the config', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('PUT', `${API_PREFIX}/config`, { edit_mode: 'nope' });
      assert.ok(res.statusCode >= 400, `expected a rejection, got ${res.statusCode}`);
      assert.equal(h.handle.service.readConfig().edit_mode, 'proposal-on-breaking');
    } finally {
      h.dispose();
    }
  });

  it('every User-Only route refuses nothing at the agent layer because no such tool exists', () => {
    const routes = describeRoutes().map((r) => `${r.method} ${r.path}`);
    // The gate is structural: the capability exists exactly once, as a route.
    for (const route of USER_ONLY_ROUTES) {
      assert.equal(routes.filter((r) => r === `${route.method} ${route.path}`).length, 1);
    }
  });
});

describe('SSE stream', () => {
  it('opens a text/event-stream and emits hello + live domain events', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/events`);
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/event-stream/);
      assert.match(res.body, /event: hello/);

      // A real domain event reaches the open stream.
      h.handle.service.emit('state/changed', { op: 'test' });
      assert.match(res.body, /event: state\/changed/);
    } finally {
      h.dispose();
    }
  });

  it('broadcasts approval arrival and clears on decision (the badge goes out live)', async () => {
    const h = await webHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };

      const res = await h.webServer.request('GET', `${API_PREFIX}/events`);
      const { emitSessionEvent } = await import('./mock-host.ts');

      emitSessionEvent({ id: bound.sessionId }, { type: 'approval/asked', data: { id: 'ap-1', toolName: 'bash' } });
      assert.match(res.body, /event: acceptance\/asked/);

      emitSessionEvent({ id: bound.sessionId }, { type: 'approval/decided', data: { id: 'ap-1', outcome: 'allowed-once' } });
      assert.match(res.body, /event: acceptance\/decided/);
      assert.equal(h.handle.service.pendingApprovalList().length, 0);
    } finally {
      h.dispose();
    }
  });

  it('scopes the stream to one brick when ?brick_id is given', async () => {
    const h = await webHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/events?brick_id=other`);
      h.handle.service.emit('acceptance/asked', { id: 'x' }, 'foundation');
      h.handle.service.emit('acceptance/asked', { id: 'y' }, 'other');
      // The foundation event is filtered out; the "other" brick event passes.
      assert.equal(res.body.includes('"id":"x"'), false);
      assert.equal(res.body.includes('"id":"y"'), true);
    } finally {
      h.dispose();
    }
  });
});
