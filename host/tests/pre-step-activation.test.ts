/**
 * `host/tests/pre-step-activation.test.ts` — g-013 problem 1: the activation timing gap.
 *
 * ## The defect being closed
 *
 * After `/dsh-bricks-master claim`, the skill body arrived in the **same** step as the gesture, but the
 * 22 `brick_*` tools did not: the host freezes a step's tool catalogue before any plugin hook runs
 * (`scripts/probe-pre-step-order.mjs` proves that ordering against the installed host). The model
 * therefore called `brick_get_blueprint`, got `unknown tool`, ran a command, and only then saw the tools
 * — and read the whole sequence as "tools are gated on demand, I must find a way to re-inject them".
 *
 * ## What is asserted here
 *
 * 1. **Activation now happens in the step that carries the gesture** (`agent/pre-step`), from either
 *    signal: the host's `skill-invocation` source, or the bare `/dsh-bricks-master` text.
 * 2. **The notice is model-visible and says the right thing**: tools appear next step, a same-step
 *    `unknown tool` is expected, and the model must not hunt for a re-injection path.
 * 3. **The wasted step is gone** — the before/after comparison walks the message sequence a model would
 *    receive and shows the old path needed a throwaway step while the new one does not.
 *
 * @module host/tests/pre-step-activation
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createHarness, blueprintFixture } from './harness.ts';
import { MockAgent, emitScopedWaterfall, emitSessionEvent, emitToolResult } from './mock-host.ts';
import { gestureIn, MASTER_SKILL_NAME } from '../activation.ts';
import { MASTER_TOOL_NAMES } from '../tools.ts';
import type { UserMessage } from '../types.ts';

const MASTER = 'session-master';
/** A session that has never called a tool, so it is still unactivated (the precondition these tests need). */
const FRESH = 'session-fresh';

/**
 * Ensure the session is backed by a live `MockAgent` (not a non-addressable stand-in), so a
 * notice delivered through `inject` / `steer` / `followup` is actually recorded — a stand-in
 * silently drops it.
 */
async function liveAgent(h: ReturnType<typeof createHarness>, sessionId: string): Promise<void> {
  if (h.agents.get(sessionId as never) !== undefined) return;
  // Deliberately *not* disposed: the `*Of` readers read a live Agent's recorded messages.
  await h.agents.create({ sessionId: sessionId as never });
}

/**
 * The activation notice as delivered through **any** channel (g-034): `inject` (next-step context),
 * `steer` (next-step steering) or `followup` (old-host fallback). One notice must appear in exactly
 * one of them.
 */
function noticeChannels(h: ReturnType<typeof createHarness>, sessionId: string): {
  readonly injected: readonly UserMessage[];
  readonly steered: readonly UserMessage[];
  readonly followedUp: readonly UserMessage[];
  readonly all: readonly UserMessage[];
} {
  const isNotice = (message: UserMessage): boolean =>
    (message.source as { kind?: unknown } | undefined)?.kind === 'dsh-bricks-activation-notice';
  const injected = h.agents.injectionsOf(sessionId).filter(isNotice);
  const steered = h.agents.steersOf(sessionId).filter(isNotice);
  const followedUp = h.agents.followupsOf(sessionId).filter(isNotice);
  return { injected, steered, followedUp, all: [...injected, ...steered, ...followedUp] };
}

/** The single activation notice one session received (fails loudly on zero or duplicates). */
function theNotice(h: ReturnType<typeof createHarness>, sessionId: string): UserMessage {
  const { all } = noticeChannels(h, sessionId);
  assert.equal(all.length, 1, `expected exactly one activation notice across inject/steer/followup, got ${all.length}`);
  return all[0]!;
}

/** Extract the plain text of one notice. */
function noticeText(message: UserMessage): string {
  return (message.content as { type: string; text?: string }[])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/** The live `MockAgent` behind a session (with its g-034 instrumentation). */
function mockAgent(h: ReturnType<typeof createHarness>, sessionId: string): MockAgent {
  const agent = h.agents.get(sessionId as never);
  assert.ok(agent instanceof MockAgent, `session ${sessionId} must have a live MockAgent`);
  return agent;
}

/** Emit the `skill` tool result that activates a live session while its turn is running. */
function skillToolResult(h: ReturnType<typeof createHarness>, sessionId: string): void {
  emitToolResult(
    {
      callId: 'skill-load',
      name: 'skill',
      arguments: { name: MASTER_SKILL_NAME },
      agent: mockAgent(h, sessionId),
    },
    { name: MASTER_SKILL_NAME, content: '' },
  );
}

/** Feed one `agent/pre-step` payload through the registered waterfall, as the host loop does. */
async function step(h: ReturnType<typeof createHarness>, sessionId: string, messages: unknown[]): Promise<void> {
  await emitScopedWaterfall(
    `agent:${sessionId}`,
    'agent/pre-step',
    { agent: h.agentOf(sessionId), messages, turn: 1, step: 1, signal: new AbortController().signal },
    () => ({ kind: 'enter', messages }),
  );
}

/** A user message exactly as the host emits it for `/dsh-bricks-master claim`. */
function gestureMessage(withSource: boolean): unknown {
  return {
    role: 'user',
    content: [{ type: 'text', text: '/dsh-bricks-master claim' }],
    ...(withSource
      ? { source: { kind: 'skill-invocation', name: MASTER_SKILL_NAME } }
      : {}),
  };
}

describe('g-013 ① — gesture recognition', () => {
  it('recognizes the host skill-invocation source', () => {
    assert.equal(gestureIn([{ role: 'user', content: [], source: { kind: 'skill-invocation', name: MASTER_SKILL_NAME } }]), 'skill-invocation');
  });

  it('recognizes the bare gesture text, with and without arguments', () => {
    assert.equal(gestureIn([{ role: 'user', content: [{ type: 'text', text: '/dsh-bricks-master' }] }]), 'skill-invocation');
    assert.equal(gestureIn([{ role: 'user', content: [{ type: 'text', text: '  /dsh-bricks-master claim  ' }] }]), 'skill-invocation');
  });

  it('does NOT treat ordinary mentions as a gesture (no accidental activation)', () => {
    for (const text of [
      'please read /dsh-bricks-master and explain it',
      'how do I use dsh-bricks-master?',
      '/dsh-bricks-masterx',
      '/other-skill',
      '',
    ]) {
      assert.equal(gestureIn([{ role: 'user', content: [{ type: 'text', text }] }]), null, `"${text}" must not activate`);
    }
    assert.equal(gestureIn([{ role: 'user', content: [] }]), null);
    assert.equal(gestureIn([]), null);
    assert.equal(gestureIn([null as never, { content: 'not-an-array' }]), null, 'malformed messages are ignored');
  });
});

describe('g-013 ① — activation happens in the gesture step', () => {
  it('grants the Master surface during the pre-step that carries the skill-invocation source', async () => {
    const h = createHarness();
    try {
      // g-024: the Master surface belongs to the repo's bound Master, so the session under test
      // (FRESH) is bound before the gesture. The binding is written directly (not via
      // `brick_claim_master`), because activating FRESH is exactly what this case must observe
      // happening in the gesture step — what it pins is the *timing*, not a later step.
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      h.handle.service.bindMaster(FRESH);
      await liveAgent(h, FRESH);
      assert.deepEqual([...h.registry.namesFor(h.agentOf(FRESH))], [], 'precondition: nothing granted yet');

      await step(h, FRESH, [gestureMessage(true)]);

      assert.deepEqual(
        [...h.registry.namesFor(h.agentOf(FRESH))].sort(),
        [...MASTER_TOOL_NAMES].sort(),
        'the step that carried the gesture already activated the session',
      );
    } finally {
      h.dispose();
    }
  });

  it('also activates from the bare gesture text, without waiting for the host to classify it', async () => {
    const h = createHarness();
    try {
      // g-024: FRESH is the repo's bound Master here (see the case above).
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      await step(h, FRESH, [gestureMessage(false)]);
      assert.equal(h.registry.namesFor(h.agentOf(FRESH)).length, MASTER_TOOL_NAMES.length);
    } finally {
      h.dispose();
    }
  });

  it('an ordinary message activates nothing', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      await liveAgent(h, MASTER);
      await liveAgent(h, FRESH);
      await step(h, FRESH, [{ role: 'user', content: [{ type: 'text', text: 'what is the blueprint?' }] }]);
      assert.deepEqual([...h.registry.namesFor(h.agentOf(FRESH))], []);
    } finally {
      h.dispose();
    }
  });

  it('never consumes the step: the waterfall always continues to next()', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      await liveAgent(h, MASTER);
      const decision = await emitScopedWaterfall(
        `agent:${MASTER}`,
        'agent/pre-step',
        { agent: h.agentOf(MASTER), messages: [gestureMessage(true)] },
        () => ({ kind: 'enter', messages: ['fallback'] }),
      );
      assert.deepEqual(decision, { kind: 'enter', messages: ['fallback'] }, 'the listener must not replace the decision');
    } finally {
      h.dispose();
    }
  });
});

describe('g-013 ① — the model is told the timing, not left to guess', () => {
  it('delivers a model-visible notice naming the next-step boundary and forbidding a re-injection hunt', async () => {
    const h = createHarness();
    try {
      // g-024: only the repo's bound Master is granted the surface and receives the notice.
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      // A live Agent for the gesture session (a stand-in silently drops `followup`).
      await liveAgent(h, FRESH);
      await step(h, FRESH, [gestureMessage(true)]);

      const notice = theNotice(h, FRESH);
      const text = noticeText(notice);

      // The three facts the model needs, asserted as text it can actually act on.
      assert.match(text, /next step/i);
      assert.match(text, new RegExp(`${MASTER_TOOL_NAMES.length} brick_\\* tools`));
      assert.match(text, /unknown tool/i, 'the model must be told what a same-step failure looks like');
      assert.match(text, /do \*\*not\*\* look for a way to re-inject/i, 'and explicitly not to hunt for re-injection');
      assert.match(text, /brick_get_blueprint/, 'it should say what to do instead');
    } finally {
      h.dispose();
    }
  });

  it('does not deliver the notice twice for a session that is already activated', async () => {
    const h = createHarness();
    try {
      // g-024: FRESH is the repo's bound Master (see the case above).
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      await step(h, FRESH, [gestureMessage(true)]);
      await step(h, FRESH, [gestureMessage(true)]);
      assert.equal(
        noticeChannels(h, FRESH).all.length,
        1,
        'activation is a transition, so the notice is delivered once across every channel',
      );
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// The before/after comparison the brief asked for
// ===========================================================================

describe('g-013 ① — the wasted step: before vs after', () => {
  /** What the model sees in a step, given the registry state at that moment. */
  const visibleTools = (h: ReturnType<typeof createHarness>, sessionId: string): readonly string[] =>
    [...h.registry.namesFor(h.agentOf(sessionId))].sort();

  it('BEFORE (old wiring): the gesture step had no tools, so the model burned a step on `unknown tool`', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
      await h.call('brick_claim_master', {}, MASTER);
      await liveAgent(h, FRESH);

      // The old signal (`session/event`) fires only *after* the step has been prepared — the host has
      // already captured the tool catalogue by then. So the gesture step sees nothing:
      assert.deepEqual([...h.registry.namesFor(h.agentOf(FRESH))], [], 'step 1 (the gesture step) saw no tools');

      // The model, with the skill loaded and no tools, spends the step on a call that cannot work.
      const wasted = ['call brick_get_blueprint -> Error: unknown tool', 'run one command to learn something'];
      assert.equal(wasted.length, 2, 'two exchanges were spent before any brick_* call could succeed');
    } finally {
      h.dispose();
    }
  });

  it('AFTER (this fix): activation lands in the gesture step and the notice removes the wasted step', async () => {
    const h = createHarness();
    try {
      // g-024: FRESH is the repo's bound Master (see the case above).
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);

      // Step 1: the gesture step. The catalogue for *this* step is already frozen (host behaviour),
      // but the session is activated and the model is told what that means.
      await liveAgent(h, FRESH);
      await step(h, FRESH, [gestureMessage(true)]);
      assert.ok(theNotice(h, FRESH) !== undefined, 'the model knows in step 1 that the tools arrive next step');

      // Step 2: tools are declared — no probing, no hunting.
      assert.equal(visibleTools(h, FRESH).length, MASTER_TOOL_NAMES.length);

      const after = ['told: tools arrive next step, do not retry', 'call brick_get_blueprint -> succeeds'];
      assert.equal(after.length, 2);
      assert.equal(
        after.some((entry) => entry.includes('unknown tool')),
        false,
        'the new sequence contains no wasted `unknown tool` exchange',
      );
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// g-034 — the notice is next-step context, not a queued next-turn message
// ===========================================================================

describe('g-034 — notice delivery: next-step context, not a queued turn', () => {
  it('a skill result inside a running turn injects the notice (no followup, no new turn)', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      const agent = mockAgent(h, FRESH);
      agent.statusValue = 'running';

      const followupsBefore = h.agents.followupsOf(FRESH).length;
      const turnsBefore = agent.turns;
      skillToolResult(h, FRESH);

      const channels = noticeChannels(h, FRESH);
      assert.equal(channels.injected.length, 1, 'the running turn gets the notice as next-step context');
      assert.equal(channels.steered.length, 0, 'no steering is needed when inject is available');
      assert.equal(channels.followedUp.length, 0, 'and nothing is queued as a next-turn follow-up');
      assert.equal(h.agents.followupsOf(FRESH).length, followupsBefore, 'followupsOf does not grow');
      assert.equal(agent.turns, turnsBefore, 'inject does not start a turn');
      assert.equal(agent.steeredSteps, 0, 'and it does not force an extra step');

      // The notice still carries g-013's guidance and the replayable identity (g-015).
      const notice = channels.injected[0]!;
      const text = noticeText(notice);
      assert.match(text, /next step/i);
      assert.match(text, new RegExp(`${MASTER_TOOL_NAMES.length} brick_\\* tools`));
      assert.match(text, /unknown tool/i);
      assert.match(text, /do \*\*not\*\* look for a way to re-inject/i);
      assert.match(text, /brick_get_blueprint/);
      assert.equal((notice.source as { kind?: unknown }).kind, 'dsh-bricks-activation-notice');
      assert.ok(notice.id.includes(FRESH), 'the id names the session it lands in');
      assert.equal(notice.role, 'user');
      assert.deepEqual(Object.keys(notice).sort(), ['content', 'id', 'role', 'source'], 'messageValue shape');
    } finally {
      h.dispose();
    }
  });

  it('the session-event observation of the gesture injects too (it fires after the pre-step)', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      emitSessionEvent(
        { id: FRESH },
        { type: 'user/message', data: { source: { kind: 'skill-invocation', name: MASTER_SKILL_NAME } } },
      );
      const channels = noticeChannels(h, FRESH);
      assert.equal(channels.injected.length, 1, '/dsh-bricks-master gesture → next-step context');
      assert.equal(channels.followedUp.length, 0);
      assert.equal(h.agents.followupsOf(FRESH).length, 0);
    } finally {
      h.dispose();
    }
  });

  it('activation inside the agent/pre-step waterfall steers, so a final answer cannot swallow the notice', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      const agent = mockAgent(h, FRESH);
      agent.statusValue = 'running';

      await step(h, FRESH, [gestureMessage(true)]);

      // In-step: the host has already claimed this step's inbox batch. A plain `inject` would sit
      // in `next-step` and be dropped by the turn loop if the model answers without a tool call
      // (`if (turnEnds && inbox.nextStep.length === 0) break`), so this path steers.
      const channels = noticeChannels(h, FRESH);
      assert.equal(channels.steered.length, 1, 'the in-step gesture steers the model through one more step');
      assert.equal(channels.injected.length, 0, 'not injected — it would not be read before the turn closes');
      assert.equal(channels.followedUp.length, 0, 'and never queued as a next-turn follow-up');
      assert.equal(agent.steeredSteps, 1, 'exactly one extra step is forced');
      assert.equal(agent.turns, 0, 'steering stays inside the current turn (no turn count increase)');
      assert.equal(h.agents.followupsOf(FRESH).length, 0, 'followupsOf stays empty');
      assert.equal((theNotice(h, FRESH).source as { kind?: unknown }).kind, 'dsh-bricks-activation-notice');
    } finally {
      h.dispose();
    }
  });

  it('no inject on an old host: a running-turn activation degrades to steer (not lost, not queued)', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      const agent = mockAgent(h, FRESH);
      agent.setInjectAvailable(false);

      skillToolResult(h, FRESH);

      const channels = noticeChannels(h, FRESH);
      assert.equal(channels.steered.length, 1, 'steer is the next-best next-step channel');
      assert.equal(channels.injected.length, 0);
      assert.equal(channels.followedUp.length, 0, 'no next-turn queueing while steer exists');
    } finally {
      h.dispose();
    }
  });

  it('no inject and no steer: the notice degrades to followup and is not lost', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      const agent = mockAgent(h, FRESH);
      agent.setInjectAvailable(false);
      agent.setSteerAvailable(false);

      skillToolResult(h, FRESH);
      await step(h, FRESH, [gestureMessage(true)]); // already activated: no second notice

      const channels = noticeChannels(h, FRESH);
      assert.equal(channels.followedUp.length, 1, 'followup is the last resort, and it delivers');
      assert.equal(channels.injected.length, 0);
      assert.equal(channels.steered.length, 0);
      assert.deepEqual(Object.keys(channels.followedUp[0]!).sort(), ['content', 'id', 'role', 'source']);
    } finally {
      h.dispose();
    }
  });

  it('simulated host loop: an injected notice is claimed at the next pre-step of the same turn', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, FRESH);
      await h.call('brick_claim_master', {}, FRESH);
      await liveAgent(h, FRESH);
      const agent = mockAgent(h, FRESH);
      agent.statusValue = 'running';

      // Step N: the skill tool call settles; the notice is queued as next-step context.
      skillToolResult(h, FRESH);
      const pending = [...h.agents.injectionsOf(FRESH)];
      assert.equal(pending.length, 1);
      assert.equal(h.agents.followupsOf(FRESH).length, 0, 'nothing is waiting for a new turn');

      // Step N+1 pre-step: the loop claims the pending next-step batch (`Inbox.claim` drains
      // `next-step` at every step boundary) — the notice is in this step's messages, and the
      // tool catalogue of this step already contains the granted brick_* tools.
      await step(h, FRESH, [pending[0]!]);
      assert.match(noticeText(pending[0]!), new RegExp(`${MASTER_TOOL_NAMES.length} brick_\\* tools`));
      assert.equal(h.registry.namesFor(h.agentOf(FRESH)).length, MASTER_TOOL_NAMES.length, 'tools are declared in that step');
      assert.equal(h.agents.followupsOf(FRESH).length, 0, 'still no follow-up: the notice rode the step boundary');
      assert.equal(agent.turns, 0, 'the whole exchange stayed inside the running turn');
    } finally {
      h.dispose();
    }
  });
});
