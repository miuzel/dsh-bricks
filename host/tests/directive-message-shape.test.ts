/**
 * g-015 — the directive wake-up message must be **replayable**, not merely writable.
 *
 * Two independent defects produced one confusing symptom ("历史加载失败") plus one silently useless
 * session:
 *
 * 1. the session had no model route, so turn 1 died (`has no provider/model`);
 * 2. the inbox message that carried the directive had **no `id`**, and `dsh-session-format`'s
 *    `messageValue` requires `{ id, role, content, source }` exactly. The record was written fine and
 *    could never be read back: `failed to project session "…": [{"code":"custom","path":["next-turn",0],
 *    "message":"Invalid input"}]`.
 *
 * This suite pins defect 2. The validation below is transcribed from
 * `@deepseek-ai/dsh-session-format-v0-to-v1`'s `messageValue` (required keys + source-kind rule), so the
 * assertion tracks the host's real acceptance rule rather than an invented one.
 *
 * @module host/tests/directive-message-shape.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import type { UserMessage } from '../types.ts';
import { makeMessageId, parseMessageId } from '../message-id.ts';

const MASTER = 'session-master';

/** Frozen contract + provisioned + bound brick, ready to receive a directive. */
async function boundHarness(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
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
  await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
  return h;
}

/**
 * The host's acceptance rule for one inbox message (`messageValue` in
 * `@deepseek-ai/dsh-session-format-v0-to-v1/src/payload-validation.ts`).
 *
 * `exactRecord(value, label, ['id','role','content','source'])` means a message whose keys are not
 * **exactly** those four — one missing `id`, or one extra member — throws `SessionFormatError`, which
 * `dsh-session-query` reports as `failed to project session`. Source kind is free-form but must be a
 * non-empty string.
 *
 * This is the *readable* statement of the rule for someone reading the suite; it is deliberately not
 * the only check — `followup-replayability.test.ts` runs the host's own validator, because a
 * transcription can only be as right as the person who wrote it (an earlier revision of this function
 * accepted a fifth member, which the host rejects).
 */
function assertReplayableMessage(message: unknown, label: string): void {
  assert.equal(typeof message, 'object', `${label} must be an object`);
  const record = message as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  assert.deepEqual(
    keys,
    ['content', 'id', 'role', 'source'],
    `${label} must carry exactly id/role/content/source (host: exactRecord); got ${keys.join(', ')}`,
  );
  assert.equal(typeof record['id'], 'string', `${label} id must be a string`);
  assert.ok((record['id'] as string).length > 0, `${label} id must be non-empty`);
  assert.equal(record['role'], 'user', `${label} role must be "user" for an inbox message`);
  assert.ok(Array.isArray(record['content']) && (record['content'] as unknown[]).length > 0, `${label} content must be non-empty`);
  const source = record['source'] as Record<string, unknown> | undefined;
  assert.ok(source !== undefined && typeof source === 'object', `${label} source must be an object`);
  assert.equal(typeof source['kind'], 'string', `${label} source.kind must be a string`);
  assert.ok((source['kind'] as string).length > 0, `${label} source.kind must be a non-empty string`);
}

describe('g-015 — directive wake-up message shape', () => {
  it('the message handed to the supervisor is replayable (carries id/role/content/source)', async () => {
    const h = await boundHarness();
    try {
      await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Implement the API',
        instructions: 'Write the handler.',
      }, MASTER);
      const messages = [...h.agents.lives.values()].flatMap((agent) => agent.followups as readonly UserMessage[]);
      assert.equal(messages.length, 1, 'exactly one wake-up was expected');
      assertReplayableMessage(messages[0], 'directive followup');

      // The directive artifact is still named in the message (no regression in payload).
      assert.match(JSON.stringify(messages[0]), /dir-\d{4}\.md/);
      assert.match(JSON.stringify(messages[0]), /dsh-bricks-directive/, 'source stays tagged for the UI');
    } finally {
      h.dispose();
    }
  });

  it('message ids are unique per directive and namespaced by session', async () => {
    const h = await boundHarness();
    try {
      for (const title of ['First', 'Second']) {
        await h.call('brick_dispatch_directive', { brick_id: 'foundation', title, instructions: 'Go.' }, MASTER);
      }
      const ids: string[] = [];
      for (const [sessionId, agent] of h.agents.lives.entries()) {
        for (const message of agent.followups as readonly UserMessage[]) {
          assertReplayableMessage(message, 'followup');
          ids.push(String(message.id));
          // The **session** is the namespace `Inbox.locate`/`remove` addresses messages in: two
          // bricks both writing `dir-0001` are distinct only because the session segment differs.
          const parsed = parseMessageId(String(message.id));
          assert.ok(parsed, `id ${String(message.id)} must parse as <producer>:<session>:<discriminator>`);
          assert.equal(parsed.sessionId, sessionId, 'the id must name the session it is delivered to');
          assert.equal(parsed.producer, 'dsh-bricks-directive');
          assert.match(parsed.discriminator, /^dir-\d{4}$/, 'the directive id is the discriminator');
        }
      }
      assert.equal(ids.length, 2, 'one wake-up per directive');
      assert.equal(new Set(ids).size, 2, `message ids must be distinct, got ${ids.join(', ')}`);
      for (const id of ids) assert.match(id, /^dsh-bricks-directive:brick-[0-9a-f-]+:dir-\d{4}$/);
    } finally {
      h.dispose();
    }
  });

  it('a session id containing the separator cannot alias another session\'s id', () => {
    // Session ids are host-supplied text. If the encoder embedded them verbatim, "a:b" + "c" and
    // "a" + "b:c" would mint the same id and a removal could retire the wrong session's message.
    const one = makeMessageId('dsh-bricks-user-decision', 'a:b', 'c');
    const two = makeMessageId('dsh-bricks-user-decision', 'a', 'b:c');
    assert.notEqual(one, two);
    assert.deepEqual(parseMessageId(one), { producer: 'dsh-bricks-user-decision', sessionId: 'a:b', discriminator: 'c' });
    assert.deepEqual(parseMessageId(two), { producer: 'dsh-bricks-user-decision', sessionId: 'a', discriminator: 'b:c' });
  });

  it('a message with no id is rejected by the same rule — the guard is not vacuous', () => {
    // Negative control: the exact shape the old code produced must FAIL this assertion, otherwise the
    // test above would pass for any object at all.
    const legacy = { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'dsh-bricks-directive' } };
    assert.throws(() => assertReplayableMessage(legacy, 'legacy'), /must carry exactly id\/role\/content\/source/);
    // And a fifth member is refused as well — the rule has no optional keys, so a helpful extra
    // field would break replay just as a missing id does.
    const extra = { id: 'x:1', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'k' }, note: 'x' };
    assert.throws(() => assertReplayableMessage(extra, 'extra'), /must carry exactly id\/role\/content\/source/);
  });
});
