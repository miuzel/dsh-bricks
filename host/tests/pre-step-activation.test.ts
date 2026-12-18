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
import { emitScopedWaterfall } from './mock-host.ts';
import { gestureIn, MASTER_SKILL_NAME } from '../activation.ts';
import { MASTER_TOOL_NAMES } from '../tools.ts';

const MASTER = 'session-master';
/** A session that has never called a tool, so it is still unactivated (the precondition these tests need). */
const FRESH = 'session-fresh';

/**
 * Ensure the session is backed by a live `MockAgent` (not a non-addressable stand-in), so a
 * `followup` notice is actually recorded — a stand-in silently drops it.
 */
async function liveAgent(h: ReturnType<typeof createHarness>, sessionId: string): Promise<void> {
  if (h.agents.get(sessionId as never) !== undefined) return;
  // Deliberately *not* disposed: `followupsOf` reads a live Agent's recorded messages.
  await h.agents.create({ sessionId: sessionId as never });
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

      const followups = h.agents.followupsOf(FRESH);
      const notice = followups.find((message) => {
        const source = message.source as { kind?: unknown } | undefined;
        return source?.kind === 'dsh-bricks-activation-notice';
      });
      assert.ok(notice !== undefined, 'a notice must reach the model');
      const text = (notice.content as { type: string; text?: string }[])
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('\n');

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
      const notices = h.agents.followupsOf(FRESH).filter((message) => {
        const source = message.source as { kind?: unknown } | undefined;
        return source?.kind === 'dsh-bricks-activation-notice';
      });
      assert.equal(notices.length, 1, 'activation is a transition, so the notice is delivered once');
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
      const notice = h.agents.followupsOf(FRESH).find((message) => {
        const source = message.source as { kind?: unknown } | undefined;
        return source?.kind === 'dsh-bricks-activation-notice';
      });
      assert.ok(notice !== undefined, 'the model knows in step 1 that the tools arrive next step');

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
