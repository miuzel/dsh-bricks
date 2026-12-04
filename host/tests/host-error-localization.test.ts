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
    assert.ok(translated.message.includes(NO_ROUTE), 'the upstream text is still quoted (diagnosability)');
    assert.match(translated.hint, /agentOptions/);
    assert.match(translated.hint, /agentDefaultModel/);
  });

  it('④ maps a projection failure and tells the operator how to recover', () => {
    const translated = translateHostError(new Error(PROJECTION));
    assert.ok(translated);
    assert.equal(translated.kind, 'session-corrupt');
    assert.match(translated.message, /cannot be replayed/);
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
    assert.match(body.message, /failed to project session/);

    // An unknown error keeps its original message verbatim and grows no invented details.
    const unknown = toHostErrorBody(new Error('boom'));
    assert.equal(unknown.message, 'boom');
    assert.deepEqual(unknown.details, {});

    // Domain/host errors are untouched by the translation pass.
    const host = new HostError('MODEL_SELECTION_UNAVAILABLE', 'no route', { hint: 'set a model' });
    assert.deepEqual(toHostErrorBody(host), { ok: false, code: 'MODEL_SELECTION_UNAVAILABLE', message: 'no route', details: { hint: 'set a model' } });
    assert.equal(httpStatusFor(host), 409);
  });
});
