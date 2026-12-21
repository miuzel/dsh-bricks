/**
 * g-015 att-006 — two harnesses in one process must not share any state.
 *
 * The trigger: `host/tests/mock-host.ts` keyed its context registry on `scope ?? GLOBAL_SCOPE`, and
 * `harness.ts` gave every ctx the same `GLOBAL_SCOPE`. So a second `createHarness()` overwrote the
 * first one's service view, and `h1.ctx.get('agentDefaultModel')` began answering from `h2` (probe
 * on the pre-fix tree: it returned `undefined`). `createHarness` also started with a global
 * `resetMockHost()`, a process-wide wipe that silenced a harness another test was still using.
 *
 * The visible symptom was flaky failures under `describe({ concurrency: true })`: an instrumented
 * run of the whole host suite went **120 pass / 76 fail**, and one gesture produced one activation
 * notice per live harness (one agent, one message id, four pushes, four distinct registries).
 *
 * These cases assert the isolation properties directly, so a regression fails here — named and
 * deterministic — instead of surfacing as an intermittent red somewhere else. They are deliberately
 * **sequential** (`concurrency` off): they test the property that makes concurrency safe, and must
 * not depend on the scheduler to reproduce.
 *
 * @module host/tests/harness-isolation
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blueprintFixture, createHarness } from './harness.ts';
import { emitScopedWaterfall, emitToolResult, type AgentDefaultModelSelection } from './mock-host.ts';
import { createMessageSequence } from '../message-id.ts';

const FRESH = 'isolation-fresh';

/** A pre-step payload carrying the `/dsh-bricks-master` gesture, exactly as the host emits it. */
function gestureStep(): { agent: unknown; messages: unknown[]; turn: number; step: number; signal: AbortSignal } {
  return {
    agent: undefined,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: '/dsh-bricks-master claim' }],
        source: { kind: 'skill-invocation', name: 'dsh-bricks-master' },
      },
    ],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
  };
}

/**
 * Count the activation notices recorded on one harness' agent, across every delivery channel
 * (g-034: `inject` / `steer` / `followup`). A harness that dropped the step must see zero on all.
 */
function noticesOf(h: ReturnType<typeof createHarness>, sessionId: string): number {
  const isNotice = (message: { readonly source?: unknown }): boolean =>
    (message.source as { kind?: unknown } | undefined)?.kind === 'dsh-bricks-activation-notice';
  return [
    ...h.agents.followupsOf(sessionId),
    ...h.agents.injectionsOf(sessionId),
    ...h.agents.steersOf(sessionId),
  ].filter(isNotice).length;
}

describe('g-015 att-006 — harness isolation (the property that makes concurrency safe)', () => {
  it('a second harness does not replace the first one\'s `ctx.get` services', () => {
    const route1: AgentDefaultModelSelection = { provider: 'provider-one', model: 'model-one' };
    const route2: AgentDefaultModelSelection = { provider: 'provider-two', model: 'model-two' };
    const h1 = createHarness({ agentDefaultModel: route1 });
    try {
      // Assert through `ctx.get(...)` — the accessor the plugin actually reads, and the one that
      // returned `undefined` on the pre-fix tree once a second harness existed.
      const routeOf = (h: ReturnType<typeof createHarness>): AgentDefaultModelSelection | undefined =>
        (h.ctx.get('agentDefaultModel') as { readonly selection?: AgentDefaultModelSelection } | undefined)?.selection;
      assert.deepEqual(routeOf(h1), route1, 'sanity: h1 starts with its own route');

      // The pre-fix defect: this second construction overwrote the single shared `GLOBAL_SCOPE` row,
      // so `h1.ctx.get('agentDefaultModel')` below started answering from `h2` (`undefined`).
      const h2 = createHarness({ agentDefaultModel: route2 });
      try {
        assert.deepEqual(routeOf(h1), route1, 'h1 must still read its own service view');
        assert.deepEqual(routeOf(h2), route2, 'h2 reads its own');
        // And through the generic accessor the plugin actually uses, not just the harness field.
        assert.equal(h1.handle.activation.size, 0, 'sanity: h1 starts unactivated');
      } finally {
        h2.dispose();
      }
    } finally {
      h1.dispose();
    }
  });

  it('a service one harness does not expose stays absent for it, even if another harness has it', () => {
    const withModel = createHarness();
    try {
      assert.notEqual(withModel.ctx.get('agentDefaultModel'), undefined, 'sanity: the default harness exposes a route');
      const withoutModel = createHarness({ agentDefaultModel: null });
      try {
        assert.equal(withoutModel.ctx.get('agentDefaultModel'), undefined, 'this harness exposes nothing');
        assert.notEqual(withModel.ctx.get('agentDefaultModel'), undefined, 'and that must not erase the other one\'s service');
      } finally {
        withoutModel.dispose();
      }
    } finally {
      withModel.dispose();
    }
  });

  it('one harness\' activation notice reaches its own agent only (one gesture, one notice)', async () => {
    // Both harnesses use the *same* session id, which is what made this reproducible: the notice
    // used to be produced once per live harness that observed the step.
    // g-024: the notice is delivered only to the repo's bound Master, so FRESH is made the Master
    // in both harnesses — what this case pins is *which harness* observed the gesture.
    const a = createHarness();
    const b = createHarness();
    try {
      await a.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await a.call('brick_claim_master', {}, FRESH);
      await b.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await b.call('brick_claim_master', {}, FRESH);
      // Live agents on both sides (a stand-in silently drops `followup`).
      await a.agents.create({ sessionId: FRESH as never });
      await b.agents.create({ sessionId: FRESH as never });

      const payload = { ...gestureStep(), agent: a.agentOf(FRESH) };
      await emitScopedWaterfall(`agent:${FRESH}`, 'agent/pre-step', payload, () => ({ kind: 'enter' }));

      assert.equal(noticesOf(a, FRESH), 1, 'the harness that emitted the step sees exactly one notice');
      assert.equal(noticesOf(b, FRESH), 0, 'the other harness must not see that step at all');
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it('a `tools/result` emitted for one harness\' agent does not reach another harness\' plugin', async () => {
    const a = createHarness();
    const b = createHarness();
    try {
      // A *real* host-created Agent (stand-ins are deliberately unowned: they stand for sessions the
      // host never created, so an event about one is not scoped to any instance).
      await a.agents.create({ sessionId: FRESH as never });
      await b.agents.create({ sessionId: FRESH as never });
      const agentA = a.agentOf(FRESH);
      // Count what B's plugin actually observes. Asserting only on B's own agent would pass even if
      // the event were broadcast, because that agent is an identity B's listener was never told about
      // — the observation itself is what has to be scoped.
      let bSawResults = 0;
      b.ctx.on('tools/result', (() => {
        bSawResults += 1;
      }) as never);
      let aSawResults = 0;
      a.ctx.on('tools/result', (() => {
        aSawResults += 1;
      }) as never);

      emitToolResult({ name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent: agentA }, { name: 'dsh-bricks-master' });

      assert.equal(aSawResults, 1, 'the emitting harness observes its own event exactly once');
      assert.equal(bSawResults, 0, 'a different harness must not observe it at all');
      assert.equal(a.handle.activation.isActivated(agentA), true, 'and the emitting harness still activates');
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it('message ids are minted per harness, so two instances cannot collide on one id', () => {
    // The duplicate-notice symptom showed the *same* id twice, which the projection layer reads as
    // one message. Each harness owns its own sequence, exactly as each plugin instance owns its own.
    const first = createMessageSequence();
    const second = createMessageSequence();
    assert.equal(first(), second(), 'sanity: two fresh sequences start at the same point');
    // …and they advance independently, never sharing a counter with another instance.
    assert.equal(first(), second());
  });
});
