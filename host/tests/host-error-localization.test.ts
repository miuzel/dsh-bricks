/**
 * g-015 — upstream host errors are translated for humans.
 *
 * The trigger: the UI showed
 * `failed to project session "brick-…": [{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]`
 * and the Master had no idea what to do with it. A raw upstream sentence (or worse, a serialized
 * gateway payload) is not an actionable message: {@link translateHostError} names what happened and
 * what to change, while keeping the upstream text so the failure stays diagnosable.
 *
 * @module host/tests/host-error-localization.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { toHostErrorBody, translateHostError, httpStatusFor, HostError } from '../errors.ts';

/** The exact sentence `@deepseek-ai/dsh-agent-loop` throws from `preStep`. */
const NO_ROUTE =
  'agent "brick-16fe3fde-f2f8-436e-94ba-f9765c13534a" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection';

/** The gateway/wrapper form a user actually saw (projection failure with a serialized cause). */
const PROJECTION =
  'failed to project session "brick-16fe3fde-f2f8-436e-94ba-f9765c13534a": [{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]';

describe('g-015 — host error localization', () => {
  it('④ maps the no-provider/model throw to a readable message with an actionable hint', () => {
    const translated = translateHostError(new Error(NO_ROUTE));
    assert.ok(translated);
    assert.equal(translated.kind, 'model-selection');
    assert.match(translated.message, /without a model route/, 'the message must say what happened');
    // g-015 att-006 review: the raw upstream text must NOT be in the human message — it lives in
    // `upstream` (exposed as `details.upstream`), so nothing is lost for diagnosis.
    assert.equal(translated.message.includes(NO_ROUTE), false, 'the message is human-only');
    assert.equal(translated.upstream, NO_ROUTE, 'the upstream text is preserved verbatim for diagnosis');
    assert.match(translated.hint, /agentOptions/);
    assert.match(translated.hint, /agentDefaultModel/);
  });

  it('④ maps a projection failure and tells the operator how to recover', () => {
    const translated = translateHostError(new Error(PROJECTION));
    assert.ok(translated);
    assert.equal(translated.kind, 'session-corrupt');
    assert.match(translated.message, /cannot be replayed/);
    assert.equal(translated.message.includes('[{"code":'), false, 'the gateway structure must not reach the message');
    assert.equal(translated.upstream, PROJECTION, 'the raw projection failure is preserved for diagnosis');
    assert.match(translated.hint, /delete its folder under ~\/\.dsh\/sessions/);
    // The bare gateway array alone is recognisable too (no "failed to project" prefix).
    assert.equal(translateHostError('[{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]')?.kind, 'session-corrupt');
  });

  it('④ leaves unknown errors alone (no force-fitting into a known category)', () => {
    assert.equal(translateHostError(new Error('ENOENT: no such file')), null);
    assert.equal(translateHostError(undefined), null);
    assert.equal(translateHostError({ code: 'EPERM' }), null);
  });

  it('④ toHostErrorBody carries the translation through, without losing the code contract', () => {
    const body = toHostErrorBody(new Error(PROJECTION));
    assert.equal(body.ok, false);
    // Still an unexpected upstream failure (not a domain rejection), so the code stays INTERNAL_ERROR.
    assert.equal(body.code, 'INTERNAL_ERROR');
    assert.equal(body.details['kind'], 'session-corrupt');
    assert.match(String(body.details['hint']), /re-run brick_bind_supervisor/);
    // criterion ④ (supervisor ruling): `message` is human-only, the raw upstream JSON is in details.
    assert.equal(body.message.includes('[{"code":'), false, 'the message must not carry the gateway structure');
    assert.equal(body.message.includes('failed to project session'), false, 'nor the raw upstream sentence');
    assert.equal(body.details['upstream'], PROJECTION, 'details.upstream keeps the original text verbatim');

    // An unknown error keeps its original message verbatim and grows no invented details.
    const unknown = toHostErrorBody(new Error('boom'));
    assert.equal(unknown.message, 'boom');
    assert.deepEqual(unknown.details, {});

    // Domain/host errors are untouched by the translation pass.
    const host = new HostError('MODEL_SELECTION_UNAVAILABLE', 'no route', { hint: 'set a model' });
    assert.deepEqual(toHostErrorBody(host), { ok: false, code: 'MODEL_SELECTION_UNAVAILABLE', message: 'no route', details: { hint: 'set a model' } });
    assert.equal(httpStatusFor(host), 409);
  });

  // ---------------------------------------------------------------------------------------------
  // criterion ④, as the supervisor ruled it (g-015 att-006): "the user no longer sees the gateway's
  // internal structure". The earlier revision prefixed the human sentence to the raw text and kept
  // the raw text **inside `message`**, so the criterion was not met as written.
  // ---------------------------------------------------------------------------------------------

  it('④ the serialized gateway structure never appears in `message` (it lives in `details.upstream`)', () => {
    const body = toHostErrorBody(new Error(PROJECTION));
    // The exact shape the UI showed the user.
    assert.equal(body.message.includes('[{"code":'), false);
    assert.equal(body.message.includes('"path":["next-turn",0]'), false);
    assert.equal(body.message.includes('Invalid input'), false);
    // …yet the diagnostic is not lost: byte-for-byte equality, not a substring.
    assert.equal(body.details['upstream'], PROJECTION);
  });

  it('④ both known classes are covered, so neither can leak the gateway payload through `message`', () => {
    for (const upstream of [NO_ROUTE, PROJECTION, '[{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]']) {
      const body = toHostErrorBody(new Error(upstream));
      assert.equal(body.code, 'INTERNAL_ERROR', `expected a translated upstream failure for: ${upstream}`);
      assert.equal(body.message.includes('[{"code":'), false, `message leaked the gateway structure for: ${upstream}`);
      assert.equal(body.message.includes('has no provider/model'), false, `message leaked the upstream sentence for: ${upstream}`);
      assert.equal(body.details['upstream'], upstream, 'and the upstream text is still available verbatim');
    }
  });

  it('④ negative control — the assertion really fires when the raw text is put back into `message`', () => {
    // This mirrors the pre-fix shape ("human sentence (raw upstream)") and asserts that the exact
    // predicate used above rejects it. If someone re-inlines the raw text, these checks go red.
    const reintroduced = {
      ok: false as const,
      code: 'INTERNAL_ERROR',
      message: `This session's stored history cannot be replayed (${PROJECTION}).`,
      details: { kind: 'session-corrupt', hint: 'h', upstream: PROJECTION },
    };
    assert.equal(
      reintroduced.message.includes('[{"code":'),
      true,
      'sanity: the pre-fix shape does contain the gateway structure, so the check below has teeth',
    );
    const healthy = toHostErrorBody(new Error(PROJECTION));
    assert.notEqual(healthy.message, reintroduced.message);
    assert.equal(healthy.message.includes('[{"code":'), false, 'the shipped message is clean');
  });
});
