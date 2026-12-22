/**
 * g-029 — supervisor report durability, consumption and the idle-Master wake-up scanner.
 *
 * Covers the owner's nine criteria:
 *   1. `brick_report_brick` appends exactly one `directive.reported` event (payload + self-check)
 *      and emits `report/received`.
 *   2. Unconsumed reports are machine-decidable from the durable log.
 *   3. The scanner runs on a 60 s timer and wakes the Master only while it is idle; a busy Master
 *      (turn running) is never interrupted.
 *   4. The same unconsumed batch is announced once; after the Master consumes it, no more notices.
 *   5. No unconsumed reports ⇒ zero notifications.
 *   6. `dispose()` stops the scanner: the timer is cleared and a late fire wakes nobody.
 *   7. The notice is its own kind: `makeMessageId('dsh-bricks-report-notice', …)` and
 *      `source.kind === 'dsh-bricks-report-notice'`.
 *   8. A legacy project (event log without `directive.reported`) scans without error or wake-up.
 *   9. The Master reads (and consumes) reports through `brick_inspect_brick`; consuming keeps the
 *      audit trail (a `directive.report_consumed` record next to the untouched `directive.reported`).
 *
 * All timers are injected (`dshBricksReportScan`); nothing here waits on real time.
 *
 * @module host/tests/report-scanner.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { emitAgentStatus, emitSessionEvent } from './mock-host.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';
import { REPORT_NOTICE_SOURCE_KIND } from '../report-scanner.ts';
import { parseMessageId } from '../message-id.ts';
import { API_PREFIX } from '../http.ts';
import type { UserMessage } from '../types.ts';

const MASTER = 'session-master';

/** A recorded-timer clock (same shape as the http registration suite's manual clock). */
function manualClock(): {
  readonly pending: { id: number; delay: number; run: () => void }[];
  readonly delays: number[];
  readonly armed: number;
  readonly cleared: number;
  tick(): void;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
} {
  const clock = {
    pending: [] as { id: number; delay: number; run: () => void }[],
    delays: [] as number[],
    armed: 0,
    cleared: 0,
    tick: () => {
      const next = clock.pending.shift();
      assert.ok(next !== undefined, 'expected an armed scanner timer');
      next.run();
    },
    setTimeout: (callback: () => void, ms: number) => {
      clock.armed += 1;
      clock.delays.push(ms);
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

interface ReportPayload {
  readonly seq: number;
  readonly type: string;
  readonly actor: { readonly kind: string; readonly session_id?: string };
  readonly payload: Record<string, unknown>;
}

/** Every event line currently in the repo's log (or [] when the file is absent). */
function logEvents(h: Harness): ReportPayload[] {
  const file = join(h.root, '.dsh-bricks', '.dsh-brick', 'events.jsonl');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ReportPayload);
}

function reportEvents(h: Harness): ReportPayload[] {
  return logEvents(h).filter((event) => event.type === 'directive.reported');
}

/** Messages of one source kind delivered to a live agent. */
function followupsOfKind(h: Harness, sessionId: string, kind: string): UserMessage[] {
  return h.agents.followupsOf(sessionId).filter((message) => (message.source as { kind?: unknown } | undefined)?.kind === kind);
}

function reportNoticesOf(h: Harness, sessionId: string): UserMessage[] {
  return followupsOfKind(h, sessionId, REPORT_NOTICE_SOURCE_KIND);
}

function messageText(message: UserMessage): string {
  return message.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
}

/**
 * Base fixture: initialized project, a **live** Master (so `notifyMaster` can deliver), a
 * provisioned + bound brick supervisor, and injected scanner timers.
 */
async function reportHarness(): Promise<{ h: Harness; clock: ReturnType<typeof manualClock>; supervisor: string }> {
  const clock = manualClock();
  const h = createHarness({
    reportScan: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, intervalMs: 60_000 },
  });
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  await h.agents.create({ sessionId: MASTER as never, meta: { cwd: h.root } });
  await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
  const blueprint = h.handle.service.readBlueprint();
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
    base_revision: blueprint.revision,
  }, MASTER);
  await h.call('brick_freeze_contract', {
    contract_id: 'foundation-api',
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
  return { h, clock, supervisor: bound.sessionId };
}

describe('g-029 — brick_report_brick persists the receipt (criterion 1)', () => {
  it('appends exactly one directive.reported event with payload + self_check and emits report/received', async () => {
    const { h, supervisor } = await reportHarness();
    try {
      const emitted: { type: string; brickId: string | null; payload: Readonly<Record<string, unknown>> }[] = [];
      h.handle.service.subscribe((event) => {
        if (event.type === 'report/received') emitted.push({ type: event.type, brickId: event.brickId, payload: event.payload });
      });
      const before = reportEvents(h).length;

      const result = (await h.callAs(supervisor, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'implemented and tested',
        commit: 'abc1234',
        self_check: 'npm test 42/42',
      })) as { ok: boolean; report_seq: number | null };

      assert.equal(result.ok, true);
      assert.equal(typeof result.report_seq, 'number', 'the receipt names the durable event seq');
      const after = reportEvents(h);
      assert.equal(after.length, before + 1, 'exactly one directive.reported event per call');
      const event = after[after.length - 1]!;
      assert.equal(event.seq, result.report_seq);
      assert.equal(event.actor.kind, 'supervisor');
      assert.equal(event.actor.session_id, supervisor);
      assert.equal(event.payload['brick_id'], 'foundation');
      assert.equal(event.payload['kind'], 'ready');
      assert.equal(event.payload['message'], 'implemented and tested');
      assert.equal(event.payload['commit'], 'abc1234');
      assert.equal(event.payload['session_id'], supervisor);
      assert.equal(event.payload['self_check'], 'npm test 42/42');

      assert.equal(emitted.length, 1, 'one report/received live event');
      assert.equal(emitted[0]!.brickId, 'foundation');
      assert.equal(emitted[0]!.payload['seq'], result.report_seq);

      // A second call is a second report (one event each), never a duplicate of the first.
      const second = (await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'half way' })) as {
        report_seq: number | null;
      };
      assert.equal(reportEvents(h).length, before + 2);
      assert.equal(second.report_seq, result.report_seq! + 1);
      const progress = reportEvents(h).at(-1)!;
      assert.equal(progress.payload['commit'], null, 'commit is nullable for a non-ready report');
      assert.equal(progress.payload['self_check'], null);
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — unconsumed reports are machine-decidable (criterion 2)', () => {
  it('a report is unconsumed until a report_consumed record names its seq', async () => {
    const { h, supervisor } = await reportHarness();
    try {
      const result = (await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'blocked', message: 'need contract x' })) as {
        report_seq: number;
      };
      const state = h.handle.service.readReports('foundation');
      assert.equal(state.reports.length, 1);
      assert.equal(state.reports[0]!.seq, result.report_seq);
      assert.equal(state.reports[0]!.consumed, false);
      assert.equal(state.reports[0]!.consumedBySeq, null);
      assert.deepEqual(
        state.unconsumed.map((report) => report.seq),
        [result.report_seq],
      );
      // Other bricks see nothing (reports are brick-scoped).
      assert.equal(h.handle.service.readReports('other').unconsumed.length, 0);

      const consumed = h.handle.service.consumeReports({
        brickId: 'foundation',
        consumedBy: MASTER,
        via: 'test',
        actor: { kind: 'master', session_id: MASTER },
      });
      assert.deepEqual(consumed.consumedSeqs, [result.report_seq]);
      assert.equal(typeof consumed.seq, 'number');
      const after = h.handle.service.readReports('foundation');
      assert.equal(after.unconsumed.length, 0);
      assert.equal(after.reports[0]!.consumed, true);
      assert.equal(after.reports[0]!.consumedBySeq, consumed.seq);

      // Consuming again is a no-op (no empty record).
      const again = h.handle.service.consumeReports({
        brickId: 'foundation',
        consumedBy: MASTER,
        via: 'test',
        actor: { kind: 'master', session_id: MASTER },
      });
      assert.deepEqual(again.consumedSeqs, []);
      assert.equal(again.seq, null);
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — the scanner runs on a 60 s timer and wakes only an idle Master (criterion 3)', () => {
  it('arms a 60 000 ms timer, notifies an idle Master with a dedicated notice', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      assert.deepEqual(clock.delays, [60_000], 'the scanner arms exactly the 60 s interval at apply()');
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'on it' });
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'no notice before the scan tick');

      clock.tick();
      const notices = reportNoticesOf(h, MASTER);
      assert.equal(notices.length, 1, 'the idle Master is woken once');
      const notice = notices[0]!;
      const text = messageText(notice);
      assert.match(text, /foundation/, 'the notice names the brick');
      assert.match(text, /on it/, 'the notice carries the message');
      assert.match(text, /brick_inspect_brick/, 'the notice says how to read/consume');
      assert.equal(notice.role, 'user');
      assert.deepEqual(clock.delays, [60_000, 60_000], 'the timer re-arms at the same 60 s cadence');
    } finally {
      h.dispose();
    }
  });

  it('never interrupts a busy Master (turn in progress); notifies on the next idle tick', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'ready', message: 'done', commit: 'abc1234' });
      // Master is mid-turn.
      emitSessionEvent({ id: MASTER }, { type: 'turn/start', data: {} });
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'busy Master: no notification, no interruption');

      // Even without session events, the live Agent status says running.
      emitSessionEvent({ id: MASTER }, { type: 'turn/end', data: {} });
      const masterAgent = h.agents.get(MASTER as never) as unknown as { statusValue: 'idle' | 'running' };
      masterAgent.statusValue = 'running';
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'agent.status=running is busy too');
      masterAgent.statusValue = 'idle';
      emitAgentStatus(masterAgent as never, 'idle');

      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 1, 'the next idle tick announces the batch');
    } finally {
      h.dispose();
    }
  });

  it('a busy scan does not burn the dedupe slot: the same batch still notifies once idle', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'contract-question', message: 'which endpoint?' });
      emitSessionEvent({ id: MASTER }, { type: 'turn/start', data: {} });
      clock.tick();
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 0);
      emitSessionEvent({ id: MASTER }, { type: 'turn/end', data: {} });
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 1);
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — one notice per batch until consumed (criterion 4)', () => {
  it('repeated idle scans do not re-notify; a new report notifies again; consumption silences the batch', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'first' });
      clock.tick();
      clock.tick();
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 1, 'same unconsumed batch is announced once');

      // A new report forms a new batch: one more notice, then quiet again.
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'blocked', message: 'second' });
      clock.tick();
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 2, 'a new report is announced once');

      // Master reads + consumes (default consuming inspect).
      const inspected = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        unconsumed_reports: unknown[];
        consumed_reports: number[];
      };
      assert.equal(inspected.unconsumed_reports.length, 2);
      assert.equal(inspected.consumed_reports.length, 2, 'the Master read marks the batch consumed');

      clock.tick();
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 2, 'consumed batch: no further notice');
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — no unconsumed reports, no wake-up (criterion 5)', () => {
  it('an idle scan with zero reports sends nothing', async () => {
    const { h, clock } = await reportHarness();
    try {
      const before = h.agents.followupsOf(MASTER).length;
      clock.tick();
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'no reports ⇒ 0 report notices');
      assert.equal(h.agents.followupsOf(MASTER).length, before, 'and no other follow-up either');
    } finally {
      h.dispose();
    }
  });

  it('no bound Master and a non-live Master are safe no-ops', async () => {
    const clock = manualClock();
    const h = createHarness({ reportScan: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout } });
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      // No master yet: the scan finds nothing to do and does not throw.
      assert.doesNotThrow(() => clock.tick());
      assert.equal(h.agents.followupsOf(MASTER).length, 0);

      // Master bound on disk but not live in the host: nothing is delivered, no error.
      await h.call('brick_claim_master', {}, MASTER);
      h.handle.service.writeBinding('foundation', { workspace_id: null, supervisor_session_id: null, write_guard_unlocked_until: null, write_guard_unlocked_by: null });
      h.handle.service.appendEvent(
        'directive.reported',
        { brick_id: 'foundation', kind: 'progress', message: 'hi', commit: null, self_check: null, session_id: 's' },
        { kind: 'supervisor' },
      );
      assert.doesNotThrow(() => clock.tick());
      const result = h.handle.reportScanner.scan();
      assert.ok(result.roots.some((root) => root.action === 'no-live-master'));
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — dispose stops the scanner (criterion 6)', () => {
  it('dispose clears the timer; a stale fire wakes nobody; scan() after stop is a no-op', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'pending' });
      assert.equal(clock.pending.length, 1, 'the scanner timer is armed');
      const handle = h.handle;
      h.dispose();
      assert.equal(clock.pending.length, 0, 'dispose clears the armed timer');
      assert.equal(handle.reportScanner.isStopped, true);
      // A callback that was already delivered by the host after dispose must not wake anyone.
      handle.reportScanner.scan();
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'a disposed plugin never wakes the Master');
    } finally {
      // already disposed (idempotent enough: dispose again is safe)
    }
  });

  it('a stale timer callback that fires after dispose re-schedules nothing', async () => {
    const clock = manualClock();
    // Capture the callback rather than removing it on clearTimeout: models a racing host callback.
    const captured: { run?: () => void; delay?: number } = {};
    const h = createHarness({
      reportScan: {
        setTimeout: (callback, ms) => {
          captured.run = callback;
          captured.delay = ms;
          return clock.setTimeout(callback, ms);
        },
        clearTimeout: () => {
          // deliberately does not drop the captured callback
        },
      },
    });
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      await h.call('brick_claim_master', {}, MASTER);
      await h.agents.create({ sessionId: MASTER as never, meta: { cwd: h.root } });
      h.handle.dispose();
      const armedBefore = clock.armed;
      assert.equal(typeof captured.run, 'function');
      captured.run!();
      assert.equal(clock.armed, armedBefore, 'a stale callback after dispose arms no new timer');
    } finally {
      // dispose already ran
    }
  });
});

describe('g-029 — the notice is its own kind (criterion 7)', () => {
  it('message id is a dsh-bricks-report-notice id and source.kind is dedicated', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'x' });
      clock.tick();
      const notice = reportNoticesOf(h, MASTER)[0]!;
      const parsed = parseMessageId(notice.id);
      assert.ok(parsed !== null, 'the notice id is one of ours (makeMessageId shape)');
      assert.equal(parsed!.producer, 'dsh-bricks-report-notice');
      assert.equal(parsed!.sessionId, MASTER, 'the id names the target Master session (g-015)');
      assert.equal((notice.source as { kind?: unknown }).kind, 'dsh-bricks-report-notice');
      // Distinct from the activation notice and the user-decision notice.
      assert.notEqual((notice.source as { kind?: unknown }).kind, 'dsh-bricks-activation-notice');
      assert.notEqual((notice.source as { kind?: unknown }).kind, 'dsh-bricks-user-decision');
      assert.equal(followupsOfKind(h, MASTER, 'dsh-bricks-report-notice').length, 1);
      assert.equal(followupsOfKind(h, MASTER, 'dsh-bricks-user-decision').length, 0);

      // Re-scanning the same batch would mint the very same id (stable, replayable).
      const firstId = notice.id;
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'y' });
      clock.tick();
      const second = reportNoticesOf(h, MASTER)[1]!;
      assert.notEqual(second.id, firstId, 'a new batch has a new id');
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — legacy logs scan cleanly (criterion 8)', () => {
  it('an events.jsonl without directive.reported never throws and never wakes the Master', async () => {
    const { h, clock } = await reportHarness();
    try {
      assert.equal(reportEvents(h).length, 0, 'precondition: no directive.reported in the log');
      assert.doesNotThrow(() => clock.tick());
      assert.doesNotThrow(() => h.handle.reportScanner.scan());
      assert.equal(reportNoticesOf(h, MASTER).length, 0);
    } finally {
      h.dispose();
    }
  });

  it('a project whose event log is absent or unreadable still scans without throwing', async () => {
    const clock = manualClock();
    const h = createHarness({ reportScan: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout } });
    try {
      const result = h.handle.reportScanner.scan();
      assert.equal(result.roots.length > 0, true);
      for (const root of result.roots) {
        assert.notEqual(root.action, 'notified', 'an unbound/uninitialized root never notifies');
      }
      assert.doesNotThrow(() => clock.tick());
      assert.equal(reportNoticesOf(h, MASTER).length, 0);
    } finally {
      h.dispose();
    }
  });
});

describe('g-029 — Master reads and consumes via brick_inspect_brick (criterion 9)', () => {
  it('inspect returns the unconsumed list; consuming keeps the audit trail', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      const reported = (await h.callAs(supervisor, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'all green',
        commit: 'deadbeef',
        self_check: 'controls 5/5',
      })) as { report_seq: number };
      const liveEventsAt = (type: string): string[] =>
        logEvents(h)
          .filter((event) => event.type === type)
          .map((event) => JSON.stringify(event.payload));

      // Read-only peek first: consume_reports:false returns the list without consuming.
      const peek = (await h.call('brick_inspect_brick', { brick_id: 'foundation', consume_reports: false }, MASTER)) as {
        reports: { seq: number; consumed: boolean; kind: string; message: string; commit: string | null; self_check: string | null }[];
        unconsumed_reports: { seq: number }[];
        consumed_reports: number[];
      };
      assert.equal(peek.unconsumed_reports.length, 1);
      assert.equal(peek.consumed_reports.length, 0);
      const seen = peek.reports.find((report) => report.seq === reported.report_seq)!;
      assert.equal(seen.kind, 'ready');
      assert.equal(seen.message, 'all green');
      assert.equal(seen.commit, 'deadbeef');
      assert.equal(seen.self_check, 'controls 5/5');
      assert.equal(seen.consumed, false);

      // Default Master inspect: returns the reports and marks them consumed.
      const inspected = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        reports: { seq: number; consumed: boolean; consumed_by_seq: number | null }[];
        unconsumed_reports: unknown[];
        consumed_reports: number[];
      };
      assert.deepEqual(inspected.consumed_reports, [reported.report_seq]);
      assert.equal(inspected.unconsumed_reports.length, 1, 'the list handed to the Master is what was unconsumed');
      const after = inspected.reports.find((report) => report.seq === reported.report_seq)!;
      assert.equal(after.consumed, true);
      assert.equal(typeof after.consumed_by_seq, 'number');

      // Audit trail: the original report line is untouched AND a consumption record exists.
      assert.equal(reportEvents(h).length, 1, 'the directive.reported event is not rewritten');
      assert.equal(reportEvents(h)[0]!.payload['message'], 'all green');
      const consumedEvents = logEvents(h).filter((event) => event.type === 'directive.report_consumed');
      assert.equal(consumedEvents.length, 1);
      assert.deepEqual(consumedEvents[0]!.payload['report_seqs'], [reported.report_seq]);
      assert.equal(consumedEvents[0]!.payload['brick_id'], 'foundation');
      assert.equal(consumedEvents[0]!.payload['consumed_by'], MASTER);
      assert.equal(consumedEvents[0]!.payload['via'], 'brick_inspect_brick');
      assert.deepEqual(liveEventsAt('directive.reported'), [JSON.stringify(reportEvents(h)[0]!.payload)]);

      // A second Master inspect finds nothing unconsumed and appends no second record.
      const second = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        unconsumed_reports: unknown[];
        consumed_reports: number[];
        reports: { seq: number; consumed: boolean }[];
      };
      assert.equal(second.unconsumed_reports.length, 0);
      assert.deepEqual(second.consumed_reports, []);
      assert.equal(second.reports.length, 1, 'consumed reports stay readable');
      assert.equal(second.reports[0]!.consumed, true);
      assert.equal(logEvents(h).filter((event) => event.type === 'directive.report_consumed').length, 1);

      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 0, 'a consumed report never wakes the Master');
    } finally {
      h.dispose();
    }
  });

  it('a supervisor inspect and the HTTP inspect never consume reports', async () => {
    const { h, clock, supervisor } = await reportHarness();
    try {
      await h.callAs(supervisor, REPORT_TOOL_NAME, { kind: 'progress', message: 'not for HTTP' });
      // Supervisor reads its own brick through the shared read-only tool.
      const supervisorView = (await h.callAs(supervisor, 'brick_inspect_brick', { brick_id: 'foundation' })) as {
        unconsumed_reports: unknown[];
        consumed_reports: number[];
      };
      assert.equal(supervisorView.unconsumed_reports.length, 1);
      assert.deepEqual(supervisorView.consumed_reports, []);
      // HTTP view (the UI) is read-only too.
      const response = await h.webServer.request('GET', `${API_PREFIX}/bricks/foundation/inspect`);
      assert.equal(response.statusCode, 200);
      const body = response.json<{ unconsumed_reports: unknown[] }>();
      assert.equal(body.unconsumed_reports.length, 1);
      assert.equal(logEvents(h).filter((event) => event.type === 'directive.report_consumed').length, 0);
      // Still unconsumed: the scan notifies the Master.
      clock.tick();
      assert.equal(reportNoticesOf(h, MASTER).length, 1);
    } finally {
      h.dispose();
    }
  });
});
