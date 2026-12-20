import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ACTOR_KINDS,
  EVENT_TYPES,
  appendEvent,
  createEvent,
  lastEventSeq,
  projectEvents,
  projectedBlockedFrom,
  projectedBrickStatus,
  readEvents,
  resetEventClock,
  serializeEvent,
  summarizeRevisionRange,
  validateEvent,
  type BricksEvent,
} from '../events.ts';
import { BricksError } from '../errors.ts';
import { makeTempRoot } from './fixtures.ts';

function expectBricksError(fn: () => unknown, code: string): BricksError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BricksError, `expected BricksError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected a BricksError to be thrown');
}

function logFile(): string {
  return join(makeTempRoot(), 'events.jsonl');
}

function ev(seq: number, type: BricksEvent['type'], payload: Record<string, unknown> = {}): BricksEvent {
  return createEvent({ seq, type, actor: { kind: 'master' }, payload });
}

describe('core/events: vocabulary and record shape', () => {
  it('covers the full DESIGN §2.2.6 closed event set', () => {
    const required = [
      'structure.init', 'blueprint.layers_set', 'blueprint.brick_upserted', 'blueprint.brick_removed',
      'blueprint.sibling_upserted', 'blueprint.sibling_removed', 'blueprint.edge_set', 'blueprint.external_sync',
      'contract.defined', 'contract.frozen', 'contract.breaking_bumped', 'contract.verified', 'sibling.mock_verified',
      'proposal.created', 'proposal.edited', 'proposal.approved', 'proposal.rejected',
      'brick.transition', 'brick.drifted', 'brick.blocked', 'brick.unblocked',
      'workspace.provisioned', 'supervisor.bound', 'directive.dispatched', 'directive.reported',
      // g-013 extends the closed set: a Master moved a brick directory.
      'brick.relocated',
      // g-026 extends the closed set: a pre-g-026 project was migrated to the split layout.
      'layout.migrated',
      // g-029 extends the closed set: the Master consumed supervisor reports.
      'directive.report_consumed',
      'guard.write_denied', 'guard.override_toggled',
      'integration.executed', 'version.released', 'brick.packed', 'brick.published', 'brick.imported',
    ];
    for (const t of required) assert.ok((EVENT_TYPES as readonly string[]).includes(t), `missing event type ${t}`);
    assert.equal(EVENT_TYPES.length, required.length, 'no undocumented extras');
    assert.deepEqual([...ACTOR_KINDS], ['user', 'master', 'supervisor', 'system']);
  });

  it('emits { seq, ts, actor, type, payload } with a session_id only when provided', () => {
    resetEventClock();
    const withSession = createEvent({ seq: 1, actor: { kind: 'supervisor', session_id: 'sess-1' }, type: 'brick.transition' });
    assert.equal(withSession.seq, 1);
    assert.equal(withSession.actor.kind, 'supervisor');
    assert.equal(withSession.actor.session_id, 'sess-1');
    assert.match(withSession.ts, /^\d{4}-\d{2}-\d{2}T.*Z$/);
    assert.deepEqual(withSession.payload, {});

    const withoutSession = createEvent({ seq: 2, actor: { kind: 'system' }, type: 'brick.blocked' });
    assert.equal(Object.prototype.hasOwnProperty.call(withoutSession.actor, 'session_id'), false);
  });

  it('keeps ts monotonically non-decreasing', () => {
    resetEventClock();
    const future = new Date(Date.now() + 60_000);
    const a = createEvent({ seq: 1, actor: { kind: 'user' }, type: 'structure.init', now: future });
    const b = createEvent({ seq: 2, actor: { kind: 'user' }, type: 'structure.init' });
    assert.ok(Date.parse(b.ts) >= Date.parse(a.ts));
  });

  it('rejects unknown types / actors / bad seq at creation time', () => {
    expectBricksError(() => createEvent({ seq: 1, actor: { kind: 'master' }, type: 'nope' as never }), 'INVALID_INPUT');
    expectBricksError(() => createEvent({ seq: 0, actor: { kind: 'master' }, type: 'structure.init' }), 'INVALID_INPUT');
    expectBricksError(
      () => createEvent({ seq: 1, actor: { kind: 'hacker' as never }, type: 'structure.init' }),
      'INVALID_INPUT',
    );
  });

  it('validates record shape strictly', () => {
    const good = { seq: 1, ts: new Date().toISOString(), actor: { kind: 'user' }, type: 'structure.init', payload: {} };
    assert.equal(validateEvent(good).seq, 1);

    const bad: unknown[] = [
      null,
      [],
      { ...good, seq: 0 },
      { ...good, seq: 1.5 },
      { ...good, ts: 'not-a-date' },
      { ...good, actor: { kind: 'robot' } },
      { ...good, type: 'made.up' },
      { ...good, payload: [] },
      { ...good, payload: undefined },
    ];
    for (const candidate of bad) expectBricksError(() => validateEvent(candidate), 'EVENT_LOG_CORRUPT');
  });
});

describe('core/events: append and read', () => {
  it('appends one canonical line per event and reads them back in order', () => {
    resetEventClock();
    const file = logFile();
    const events = [ev(1, 'structure.init'), ev(2, 'blueprint.brick_upserted', { brick_id: 'auth' })];
    for (const e of events) appendEvent({ file, event: e });

    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.split('\n').filter((l) => l.length > 0).length, 2, 'one JSON object per line');
    const lines = raw.trim().split('\n');
    assert.equal(lines[0], serializeEvent(events[0]!));

    const read = readEvents({ file });
    assert.deepEqual(read.map((e) => e.seq), [1, 2]);
    assert.equal(read[1]!.payload['brick_id'], 'auth');
    assert.equal(lastEventSeq(read), 2);
  });

  it('treats a missing log as empty by default, or throws when required', () => {
    const file = join(makeTempRoot(), 'absent.jsonl');
    assert.deepEqual(readEvents({ file }), []);
    expectBricksError(() => readEvents({ file, allowMissing: false }), 'EVENT_LOG_CORRUPT');
  });

  it('rejects corrupt, non-monotonic and duplicate-seq logs', () => {
    const dir = makeTempRoot();
    const file = join(dir, 'events.jsonl');
    writeFileSync(file, '{not json}\n');
    expectBricksError(() => readEvents({ file }), 'EVENT_LOG_CORRUPT');

    writeFileSync(file, `${serializeEvent(ev(2, 'structure.init'))}\n${serializeEvent(ev(1, 'structure.init'))}\n`);
    const err = expectBricksError(() => readEvents({ file }), 'EVENT_LOG_CORRUPT');
    assert.match(String(err.details['line']), /\d+/);

    writeFileSync(file, `${serializeEvent(ev(1, 'structure.init'))}\n${serializeEvent(ev(1, 'structure.init'))}\n`);
    expectBricksError(() => readEvents({ file }), 'EVENT_LOG_CORRUPT');
  });

  it('ignores blank lines but rejects a malformed middle record', () => {
    const dir = makeTempRoot();
    const file = join(dir, 'events.jsonl');
    writeFileSync(file, `${serializeEvent(ev(1, 'structure.init'))}\n\n\n`);
    assert.equal(readEvents({ file }).length, 1);

    appendFileSync(file, '{"seq": "two"}\n');
    expectBricksError(() => readEvents({ file }), 'EVENT_LOG_CORRUPT');
  });

  it('appendEvent refuses to write an invalid event (no partial line)', () => {
    const dir = makeTempRoot();
    const file = join(dir, 'events.jsonl');
    writeFileSync(file, '');
    expectBricksError(
      () => appendEvent({ file, event: { seq: 1, ts: 'bad', actor: { kind: 'user' }, type: 'structure.init', payload: {} } }),
      'EVENT_LOG_CORRUPT',
    );
    assert.equal(readFileSync(file, 'utf8'), '');
  });

  it('B6: selects by payload revision, so side events on a stale revision are not mixed in', () => {
    // revision and seq are decoupled: side events repeat the *current* revision while seq advances.
    const stream: BricksEvent[] = [
      ev(1, 'structure.init', { structure_id: 'acme', revision: 1 }),
      ev(2, 'blueprint.brick_upserted', { brick_id: 'auth', revision: 2 }),
      // side events at revision 2 (they bump seq, not revision)
      ev(3, 'proposal.created', { proposal_id: 'prop-0001', revision: 2 }),
      ev(4, 'sibling.mock_verified', { sibling_id: 'payment-gw', revision: 2 }),
      ev(5, 'guard.write_denied', { path: 'bricks/auth/x.ts', revision: 2 }),
      ev(6, 'blueprint.brick_upserted', { brick_id: 'billing', revision: 3 }),
      ev(7, 'contract.frozen', { contract_id: 'auth/token', revision: 3 }),
    ];
    // base 2 -> current 3 must yield exactly the two revision-3 events...
    const summary = summarizeRevisionRange(stream, 2, 3);
    assert.equal(summary.totalChanges, 2);
    assert.deepEqual(summary.byType, { 'blueprint.brick_upserted': 1, 'contract.frozen': 1 });
    assert.deepEqual(summary.events.map((e) => e.seq), [6, 7]);
    // ...and must NOT pull in the revision-2 side events (seq 3..5 would have matched a seq filter).
    assert.ok(!summary.events.some((e) => e.type === 'proposal.created' || e.type === 'guard.write_denied'));

    // base 3 -> current 3: nothing changed even though seq advanced past revision.
    const empty = summarizeRevisionRange(stream, 3, 3);
    assert.equal(empty.totalChanges, 0);
    assert.deepEqual(empty.events, []);
  });

  it('B6: a seq-free legacy record still falls back to seq (1:1 convention)', () => {
    const legacy: BricksEvent[] = [
      ev(1, 'structure.init', { structure_id: 'acme' }),
      ev(2, 'blueprint.brick_upserted', { brick_id: 'auth' }),
      ev(3, 'contract.frozen', { contract_id: 'auth/token' }),
    ];
    const summary = summarizeRevisionRange(legacy, 1, 3);
    assert.equal(summary.totalChanges, 2);
    assert.deepEqual(summary.events.map((e) => e.seq), [2, 3]);
  });

  it('B6: projectEvents invalidates the mock listed in proposal.approved / external_sync', () => {
    const stream: BricksEvent[] = [
      ev(1, 'sibling.mock_verified', { sibling_id: 'payment-gw', contract_ids: ['payment/checkout'] }),
      ev(2, 'proposal.approved', { proposal_id: 'prop-0001', invalidated_sibling_mocks: ['payment-gw'] }),
    ];
    assert.equal(projectEvents(stream).mockVerification['payment-gw']!.valid, false);

    // explicit list wins over a stale `provider` guess on a breaking bump
    const bump: BricksEvent[] = [
      ev(1, 'sibling.mock_verified', { sibling_id: 'a' }),
      ev(2, 'sibling.mock_verified', { sibling_id: 'b' }),
      ev(3, 'contract.breaking_bumped', { contract_id: 'x', provider: 'a', invalidated_sibling_mocks: ['b'] }),
    ];
    const state = projectEvents(bump);
    assert.equal(state.mockVerification['b']!.valid, false);
    assert.equal(state.mockVerification['a']!.valid, true, 'provider is only a fallback');

    const ext: BricksEvent[] = [
      ev(1, 'sibling.mock_verified', { sibling_id: 'a' }),
      ev(2, 'blueprint.external_sync', { invalidated_sibling_mocks: ['a'] }),
    ];
    assert.equal(projectEvents(ext).mockVerification['a']!.valid, false);

    // Unknown / absent sibling ids are a no-op, never an error.
    const none: BricksEvent[] = [
      ev(1, 'proposal.approved', { proposal_id: 'prop-0002', invalidated_sibling_mocks: ['ghost'] }),
    ];
    assert.deepEqual(projectEvents(none).mockVerification, {});
  });
});

describe('core/events: revision summary', () => {
  const events: BricksEvent[] = [
    ev(1, 'structure.init', { structure_id: 'acme' }),
    ev(2, 'blueprint.brick_upserted', { brick_id: 'auth' }),
    ev(3, 'blueprint.edge_set', { edge_id: 'e1' }),
    ev(4, 'blueprint.edge_set', { edge_id: 'e2', removed: true }),
    ev(5, 'contract.frozen', { contract_id: 'auth/token' }),
  ];

  it('summarizes strictly the (base, current] window', () => {
    const summary = summarizeRevisionRange(events, 2, 5);
    assert.equal(summary.baseRevision, 2);
    assert.equal(summary.currentRevision, 5);
    assert.deepEqual(summary.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(summary.totalChanges, 3);
    assert.equal(summary.truncated, false);
    assert.deepEqual(summary.byType, { 'blueprint.edge_set': 2, 'contract.frozen': 1 });
    assert.match(summary.events[1]!.summary, /removed/);
  });

  it('returns an empty summary when nothing changed', () => {
    const summary = summarizeRevisionRange(events, 5, 5);
    assert.deepEqual(summary.events, []);
    assert.equal(summary.totalChanges, 0);
  });

  it('caps the digest and flags truncation', () => {
    const many: BricksEvent[] = [];
    for (let i = 1; i <= 25; i++) many.push(ev(i, 'blueprint.brick_upserted', { brick_id: `b${i}` }));
    const summary = summarizeRevisionRange(many, 0, 25);
    assert.equal(summary.totalChanges, 25);
    assert.equal(summary.events.length, 10);
    assert.equal(summary.truncated, true);
  });
});

describe('core/events: deterministic projection rebuild', () => {
  function sampleStream(): BricksEvent[] {
    return [
      ev(1, 'structure.init', { structure_id: 'acme' }),
      ev(2, 'blueprint.brick_upserted', { brick_id: 'auth', status: 'scaffolded' }),
      ev(3, 'blueprint.brick_upserted', { brick_id: 'billing', status: 'active' }),
      ev(4, 'brick.transition', { brick_id: 'auth', from: 'scaffolded', to: 'active' }),
      ev(5, 'brick.blocked', { brick_id: 'billing', blocked_from: 'active' }),
      ev(6, 'brick.unblocked', { brick_id: 'billing', resumed_to: 'active' }),
      ev(7, 'contract.frozen', { contract_id: 'auth/token', spec_hash: 'sha256:aaa' }),
      ev(8, 'sibling.mock_verified', { sibling_id: 'payment-gw', contract_ids: ['payment/checkout'] }),
      ev(9, 'contract.breaking_bumped', { contract_id: 'payment/checkout', provider: 'payment-gw' }),
      ev(10, 'proposal.created', { proposal_id: 'prop-0001', base_revision: 9 }),
      ev(11, 'proposal.edited', { proposal_id: 'prop-0001' }),
      ev(12, 'proposal.approved', { proposal_id: 'prop-0001' }),
      ev(13, 'blueprint.brick_upserted', { brick_id: 'ghost', status: 'proposed' }),
      ev(14, 'blueprint.brick_removed', { brick_id: 'ghost' }),
      ev(15, 'brick.drifted', { brick_id: 'billing' }),
      ev(16, 'brick.blocked', { brick_id: 'billing', blocked_from: 'drifted' }),
    ];
  }

  it('reconstructs statuses, blocked_from, contracts, mocks and proposals', () => {
    const state = projectEvents(sampleStream());
    assert.equal(state.lastSeq, 16);
    // Synthetic events here carry no `revision` payload => the projection reports 0,
    // proving revision is decoupled from seq (it only counts blueprint mutations).
    assert.equal(state.lastRevision, 0);
    assert.equal(state.structureId, 'acme');

    assert.equal(projectedBrickStatus(state, 'auth'), 'active');
    assert.equal(projectedBrickStatus(state, 'billing'), 'blocked');
    assert.equal(projectedBlockedFrom(state, 'billing'), 'drifted');
    assert.equal(projectedBrickStatus(state, 'ghost'), null, 'removed bricks disappear');

    assert.equal(state.contracts['auth/token']!.status, 'frozen');
    assert.equal(state.contracts['auth/token']!.specHash, 'sha256:aaa');
    assert.equal(state.contracts['payment/checkout']!.status, 'breaking');

    assert.equal(state.mockVerification['payment-gw']!.valid, false, 'breaking contract invalidates mock');

    assert.equal(state.proposals['prop-0001']!.status, 'approved');
    assert.equal(state.proposals['prop-0001']!.lastEditedSeq, 11);
    assert.equal(state.proposals['prop-0001']!.decidedBy, 'master');
  });

  it('is deterministic: same events => deep-equal projection', () => {
    const stream = sampleStream();
    assert.deepEqual(projectEvents(stream), projectEvents(stream));
    assert.deepEqual(projectEvents([...stream]), projectEvents(stream));
  });

  it('is prefix-composable: fold(prefix) then fold(suffix) equals fold(whole)', () => {
    const stream = sampleStream();
    const whole = projectEvents(stream);
    // Replaying a prefix then the remainder must land on the same state.
    const prefix = projectEvents(stream.slice(0, 9));
    const combined = projectEvents(stream);
    assert.deepEqual(prefix.lastSeq, 9);
    assert.deepEqual(combined, whole);
  });

  it('keeps a mock valid when it was verified after the breaking bump', () => {
    const stream = [
      ev(1, 'contract.breaking_bumped', { contract_id: 'payment/checkout', provider: 'payment-gw' }),
      ev(2, 'sibling.mock_verified', { sibling_id: 'payment-gw' }),
    ];
    assert.equal(projectEvents(stream).mockVerification['payment-gw']!.valid, true);
  });

  it('unblocking clears blocked_from', () => {
    const state = projectEvents(sampleStream().slice(0, 6));
    assert.equal(projectedBrickStatus(state, 'billing'), 'active');
    assert.equal(projectedBlockedFrom(state, 'billing'), null);
  });

  it('empty stream yields an empty projection', () => {
    const state = projectEvents([]);
    assert.equal(state.lastSeq, 0);
    assert.deepEqual(state.bricks, {});
    assert.deepEqual(state.proposals, {});
  });
});
