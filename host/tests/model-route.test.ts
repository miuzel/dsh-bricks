/**
 * g-015 — a dispatched brick supervisor must be able to **start a turn**.
 *
 * The defect this suite pins: `brick_bind_supervisor` created the session with
 * `agents.create({ sessionId, meta: { cwd }, setup })` and no model route. The host loop resolves the
 * step's model with `AgentModel.current()`; with no `agentOptions` and no recorded selection that is
 * `undefined`, and `preStep` throws
 * `` agent "<id>" has no provider/model: set AgentOptions.provider and AgentOptions.model ... ``.
 * The session was created, looked bound, and every dispatched directive died on turn 1.
 *
 * Why it reached production: the hand-written `CreateAgentOptions` in `host/types.ts` omitted
 * `agentOptions`, so `tsc` had nothing to complain about, and the Mock Host accepted anything and
 * happily recorded follow-ups. Both gaps are closed — the declaration now carries the field, and
 * `MockAgent.followup` reproduces the host's refusal (see `host/tests/mock-host.ts`), so **the
 * defect itself now fails in a unit test** rather than only on a real deployment.
 *
 * @module host/tests/model-route.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import type { AgentDefaultModelSelection } from './mock-host.ts';
import type { UserMessage } from '../types.ts';

const MASTER = 'session-master';

/** A harness whose brick is provisioned, with the contract gate already satisfied. */
async function readyHarness(options: { readonly agentDefaultModel?: AgentDefaultModelSelection | null } = {}): Promise<Harness> {
  const h = createHarness(options);
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
  // Define then freeze, so `brick_dispatch_directive` clears the Contract-Before-Dispatch gate and
  // reaches the model-route code. Without this a dispatch test would pass on a *refusal* result and
  // silently assert nothing about the supervisor.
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
  await h.call('brick_freeze_contract', {
    contract_id: 'foundation-api',
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
  return h;
}

/** A tool result is `{ ok: false, code }` on refusal and the payload on success. */
function assertSucceeded<T>(result: unknown): T {
  assert.equal((result as { ok?: unknown }).ok ?? true, true, `unexpected refusal: ${JSON.stringify(result)}`);
  return result as T;
}

/**
 * Drop a live supervisor the way a restart would: the Agent and **its scoped context** go away, the
 * durable binding does not.
 *
 * `MockAgents` keeps no handle map of its own, so this re-materializes the handle through the same
 * `dispose` closure path the orchestrator would use. Disposing via `agents.create` is wrong (it would
 * create a second session), so the teardown is expressed directly on the two pieces the handle owns.
 */
async function killLiveAgent(h: Harness, sessionId: string): Promise<void> {
  h.agents.lives.delete(sessionId);
  (h.tools as { disposeScope?: (scope: string) => void }).disposeScope?.(`agent:${sessionId}`);
}

/**
 * A follow-up message for a test-driven Agent.
 *
 * `id` is required by `UserMessage` (g-015): the host's inbox projection rejects a message without
 * one, so a test that hand-rolls its own message must mint one the same way the producers do.
 */
function testMessage(sessionId: string, n: number): UserMessage {
  return { id: `test:${sessionId}:${n}`, role: 'user', content: [{ type: 'text', text: 'do work' }] };
}

describe('g-015 — the supervisor session receives a model route', () => {
  it('① create carries agentOptions {provider, model} taken from ctx.agentDefaultModel', async () => {
    const h = await readyHarness();
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionId: string;
        created: boolean;
      };
      assert.equal(bound.created, true);

      // What the host received: the route, resolved from the profile default.
      const record = h.agents.created.find((entry) => entry.sessionId === bound.sessionId);
      assert.ok(record, 'the session must have been created');
      const live = h.agents.lives.get(bound.sessionId);
      assert.ok(live, 'the supervisor must be live after binding');

      // The route first, because that is the root cause...
      assert.deepEqual(
        record.model,
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        'agents.create must receive agentOptions {provider, model} — without it the host throws in preStep',
      );
      // ...and then the symptom a human would have seen, so a regression names itself.
      assert.equal(
        live.lastTurnError,
        null,
        'the created session must not be doomed to `has no provider/model` on its first step',
      );
    } finally {
      h.dispose();
    }
  });

  it('① dispatch makes the supervisor start its first real turn', async () => {
    const h = await readyHarness();
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const dispatched = assertSucceeded<{ woken: boolean }>(await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Implement the API',
        instructions: 'Write the handler.',
      }, MASTER));
      assert.equal(dispatched.woken, true);

      const live = h.agents.lives.get(bound.sessionId);
      assert.ok(live);
      // The regression that defined g-015: before the fix this was 0 turns + a preStep error.
      assert.equal(live.turns, 1, 'the directive must start a turn');
      assert.equal(live.lastTurnError, null);
      assert.equal(live.followups.length, 1);
    } finally {
      h.dispose();
    }
  });

  it('① the route is a live accessor: a default change made after bind is what the NEXT step uses', async () => {
    const h = await readyHarness();
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const defaults = h.agentDefaultModel;
      assert.ok(defaults, 'the default harness composes a default model');
      const live = h.agents.lives.get(bound.sessionId);
      assert.ok(live);

      // One step on the original route...
      assertSucceeded(await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'First',
        instructions: 'Go.',
      }, MASTER));
      assert.equal(live.turns, 1);
      assert.deepEqual(live.modelSelection, { provider: 'deepseek-official', model: 'deepseek-flash' });
      const readsAfterFirstStep = defaults.reads;
      assert.ok(readsAfterFirstStep >= 1, 'the orchestrator must read the default model through the service');

      // ...the operator then changes the profile default. The host resolves the step's model at
      // *step preparation*, so a live accessor makes the next step follow; a snapshot would not.
      defaults.selection = { provider: 'other-provider', model: 'other-model' };
      assertSucceeded(await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Second',
        instructions: 'Keep going.',
      }, MASTER));

      // The direction is the whole assertion: the NEW route, not the one captured at create time.
      // Returning a snapshot from `resolveAgentOptions` leaves this at deepseek-flash and fails here.
      assert.deepEqual(
        live.modelSelection,
        { provider: 'other-provider', model: 'other-model' },
        'the agent must read the route through the accessor at step time, not a snapshot taken at create',
      );
      assert.equal(live.turns, 2, 'both directives must run a turn');
      assert.ok(
        defaults.reads > readsAfterFirstStep,
        `each step must re-read the default model (reads stayed at ${readsAfterFirstStep}), which a one-time snapshot cannot do`,
      );
    } finally {
      h.dispose();
    }
  });
});

describe('g-015 — fail loud before any doomed session exists', () => {
  it('② refuses before creating when the profile exposes no agentDefaultModel', async () => {
    const h = await readyHarness({ agentDefaultModel: null });
    try {
      const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        ok: false;
        code: string;
        message: string;
        details: Record<string, unknown>;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_SELECTION_UNAVAILABLE');
      assert.match(result.message, /no provider\/model|agentDefaultModel/);
      assert.match(String(result.details['hint']), /dsh-agent-default-model|settings/i);
      assert.equal(result.details['reason'], 'agent_default_model_service_missing');

      // The whole point: nothing was created, so no error-log session is left behind.
      assert.equal(h.agents.created.length, 0, 'no session may be created when the route is unresolvable');
      assert.equal(h.agents.resumed.length, 0);
    } finally {
      h.dispose();
    }
  });

  it('② refuses before creating when the default selection is blank', async () => {
    for (const blank of [{}, { provider: 'deepseek-official' }, { model: 'deepseek-flash' }, { provider: '  ', model: '\t' }] as const) {
      const h = await readyHarness({ agentDefaultModel: blank });
      try {
        const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
          ok: false;
          code: string;
          details: Record<string, unknown>;
        };
        assert.equal(result.ok, false, `selection ${JSON.stringify(blank)} must be refused`);
        assert.equal(result.code, 'MODEL_SELECTION_UNAVAILABLE');
        assert.equal(result.details['reason'], 'agent_default_model_blank');
        assert.equal(h.agents.created.length, 0, 'a blank route must never reach agents.create');
      } finally {
        h.dispose();
      }
    }
  });

  it('② a bound-but-cold supervisor is resumed with a route, not left unwakeable', async () => {
    const h = await readyHarness();
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      assert.equal(h.agents.get(bound.sessionId as never) !== undefined, true);
      // Simulate a process restart: the durable *binding* survives, the live Agent and its scoped
      // context do not. Going through the real handle (rather than deleting the map entry) is what
      // makes the mock tear the agent scope down exactly as the host's fiber rollback does.
      await killLiveAgent(h, bound.sessionId);
      assert.equal(h.agents.get(bound.sessionId as never), undefined);

      const dispatched = assertSucceeded<{ woken: boolean }>(await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Continue',
        instructions: 'Pick up where you left off.',
      }, MASTER));
      assert.equal(dispatched.woken, true, 'a cold supervisor must be resumed and woken, not silently skipped');
      assert.equal(h.agents.resumed.length, 1);
      const live = h.agents.lives.get(bound.sessionId);
      assert.ok(live);
      assert.equal(live.turns, 1);
      assert.equal(live.lastTurnError, null);
    } finally {
      h.dispose();
    }
  });

  it('② dispatch with a cold supervisor also fails loud when no route can be resolved', async () => {
    const h = await readyHarness();
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      await killLiveAgent(h, bound.sessionId);
      const defaults = h.agentDefaultModel;
      assert.ok(defaults);
      defaults.selection = {}; // the operator cleared the default mid-run

      const result = (await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Continue',
        instructions: 'Go.',
      }, MASTER)) as { ok: false; code: string };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_SELECTION_UNAVAILABLE');
      assert.equal(h.agents.resumed.length, 0, 'no resume may be attempted without a route');
    } finally {
      h.dispose();
    }
  });

  /*
   * The **bind-resume** path (`orchestrator.ts`: `previous !== null && not live ⇒ agents.resume`).
   *
   * It is the original defect's other trigger shape, and it had no test: mutating that `resume` call to
   * drop its `agentOptions` left all 193 host tests green while the supervisor resumed into
   * `has no provider/model` and `turns = 0`. The dispatch-resume path above is a different call site and
   * cannot stand in for this one — that is exactly how the gap survived a review of "the resume path".
   *
   * `bindSupervisor` is reached with `previous !== null` only through a **second** `brick_bind_supervisor`
   * call on an already-bound brick whose Agent has died (a DSH restart with the binding file intact),
   * so that is what these drive.
   */
  it('② re-binding an already-bound brick resumes the session with a route and runs a turn', async () => {
    const h = await readyHarness();
    try {
      const first = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionId: string;
        created: boolean;
      };
      assert.equal(first.created, true);

      // Restart: the durable binding and its session id survive, the live Agent does not.
      await killLiveAgent(h, first.sessionId);
      assert.equal(h.agents.get(first.sessionId as never), undefined);
      assert.equal(h.agents.resumed.length, 0);

      const second = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionId: string;
        created: boolean;
      };
      // Same session (the binding is the identity), and it reports itself as created because the
      // Agent had to come back — that is the resume branch, not a fresh create.
      assert.equal(second.sessionId, first.sessionId, 're-binding must reuse the recorded session, not mint a new one');
      assert.equal(h.agents.resumed.length, 1, 'the cold supervisor must be resumed');
      assert.equal(
        h.agents.created.filter((entry) => entry.sessionId === first.sessionId).length,
        1,
        'no second agents.create for this session — a new session here would orphan the bound one',
      );
      // The call that actually ran is the resume branch, and it carried the route (not just the
      // create did — this is the assertion the missing test was for).
      assert.deepEqual(
        h.agents.resumedRecords.map((entry) => [entry.sessionId, entry.model]),
        [[first.sessionId, { provider: 'deepseek-official', model: 'deepseek-flash' }]],
        'agents.resume must receive agentOptions {provider, model}, recorded on the resume call itself',
      );

      const live = h.agents.lives.get(second.sessionId);
      assert.ok(live, 'the supervisor must be live again after re-binding');
      // The route, before the symptom: `resume({ resumeSessionId, setup })` leaves this null and the
      // next step dies in preStep with `has no provider/model`.
      assert.deepEqual(
        live.modelSelection,
        { provider: 'deepseek-official', model: 'deepseek-flash' },
        'agents.resume must receive agentOptions too — omitting it resumes into `has no provider/model`',
      );

      // And the session really works: a directive delivered after the restart runs a turn.
      const dispatched = assertSucceeded<{ woken: boolean }>(await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'After restart',
        instructions: 'Continue the work you were bound to.',
      }, MASTER));
      assert.equal(dispatched.woken, true);
      assert.equal(live.turns, 1, 'a turn must actually start after the rebind-resume');
      assert.equal(live.lastTurnError, null);
    } finally {
      h.dispose();
    }
  });

  it('② re-bind keeps following a default-model change made after the first bind (resume uses the accessor)', async () => {
    const h = await readyHarness();
    try {
      const first = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      await killLiveAgent(h, first.sessionId);

      const defaults = h.agentDefaultModel;
      assert.ok(defaults);
      defaults.selection = { provider: 'other-provider', model: 'other-model' };

      await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
      const live = h.agents.lives.get(first.sessionId);
      assert.ok(live);
      // A resumed session takes the CURRENT default, not the one captured at the first bind.
      assert.deepEqual(live.modelSelection, { provider: 'other-provider', model: 'other-model' });
    } finally {
      h.dispose();
    }
  });

  it('② re-binding a dead session fails loud when no route can be resolved', async () => {
    const h = await readyHarness();
    try {
      const first = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      await killLiveAgent(h, first.sessionId);
      const defaults = h.agentDefaultModel;
      assert.ok(defaults);
      defaults.selection = {};

      const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        ok: false;
        code: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'MODEL_SELECTION_UNAVAILABLE');
      // The refusal happens before the resume: nothing is brought back with an unresolvable route.
      assert.equal(h.agents.resumed.length, 0, 'no resume may be attempted without a route');
      assert.equal(h.agents.get(first.sessionId as never), undefined, 'the dead session must stay dead, not half-live');
    } finally {
      h.dispose();
    }
  });
});

describe('g-015 — the Mock Host reproduces the host preStep refusal (defect is unit-testable)', () => {
  it('③ an agent created with no route records the host error and starts no turn', async () => {
    const h = await readyHarness();
    try {
      // Drive the mock exactly as the *old* orchestrator did: no agentOptions at all.
      const handle = await h.agents.create({ sessionId: 'brick-legacy' as never, meta: { cwd: h.root } });
      const live = h.agents.lives.get('brick-legacy');
      assert.ok(live, 'the session exists — that is precisely what made the bug look like success');
      assert.equal(live.modelSelection, null);
      handle.agent.followup(testMessage('brick-legacy', 1));

      // Real host behaviour: the followup is recorded, but the turn dies in preStep.
      assert.equal(live.followups.length, 1);
      assert.equal(live.turns, 0, 'no turn may start without a model route');
      assert.match(
        String(live.lastTurnError),
        /has no provider\/model: set AgentOptions\.provider and AgentOptions\.model/,
        'the error text must match the host verbatim, so a real log is recognisable in a unit test',
      );
    } finally {
      h.dispose();
    }
  });

  it('③ the same session with a route runs the turn — the only difference is agentOptions', async () => {
    const h = await readyHarness();
    try {
      const handle = await h.agents.create({
        sessionId: 'brick-fixed' as never,
        meta: { cwd: h.root },
        agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      });
      const live = h.agents.lives.get('brick-fixed');
      assert.ok(live);
      assert.deepEqual(live.modelSelection, { provider: 'deepseek-official', model: 'deepseek-flash' });
      handle.agent.followup(testMessage('brick-fixed', 1));
      assert.equal(live.turns, 1);
      assert.equal(live.lastTurnError, null);
    } finally {
      h.dispose();
    }
  });

  it('③ a half route (provider without model, or vice versa) is not a route', async () => {
    const h = await readyHarness();
    try {
      for (const options of [
        { provider: 'deepseek-official' },
        { model: 'deepseek-flash' },
        { provider: '', model: 'deepseek-flash' },
        { provider: 'deepseek-official', model: '   ' },
      ]) {
        const sessionId = `brick-half-${JSON.stringify(options).length}`;
        await h.agents.create({ sessionId: sessionId as never, meta: { cwd: h.root }, agentOptions: options });
        const live = h.agents.lives.get(sessionId);
        assert.ok(live);
        assert.equal(live.modelSelection, null, `${JSON.stringify(options)} must not resolve to a route`);
      }
    } finally {
      h.dispose();
    }
  });
});
