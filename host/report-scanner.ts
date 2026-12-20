/**
 * `host/report-scanner.ts` — the periodic **unconsumed supervisor report** scanner (g-029).
 *
 * ## Why this exists
 *
 * `brick_report_brick` writes a durable `directive.reported` event, but a Master that is asleep (no
 * turn running) never reads it on its own. The owner's requirement: *scan every minute; wake the
 * Master only when it is idle (its current turn has ended — or it is waiting, i.e. no turn is
 * running); the wake-up is `notifyMaster` (`agent.followup`).*
 *
 * ## What is scanned, and what "unconsumed" means
 *
 * The **event log is the only truth**. A report is a `directive.reported` event identified by its
 * `seq`; the Master consumes reports by calling `brick_inspect_brick` (the tool appends one
 * `directive.report_consumed` record naming the seqs it read). `readReports` folds the log into
 * "reported − consumed", so a scan is a pure read of `events.jsonl` — nothing here writes state.
 *
 * ## When the Master may be woken
 *
 * The scanner observes the Master's turn state passively (it never polls `agent/status`):
 *
 * - `session/event` of the Master session: `turn/start` ⇒ **busy**, `turn/end` ⇒ **idle**;
 * - `agent/status` (`{ agent, status }`): `running` ⇒ busy, `idle` ⇒ idle;
 * - plus a shape-read of the live Agent's `status` getter at scan time (`running` ⇒ busy) as the
 *   authoritative fallback for a session whose events were not observed (e.g. a freshly resumed
 *   Master).
 *
 * "Idle" is therefore: no turn is running right now — the previous turn has ended, or none has
 * started in this process. That is both "current turn ended and idle" and "waiting" (a Master
 * waiting for input has no running turn). A busy Master is **never** interrupted: the scan leaves
 * the reports unconsumed and tries again on the next tick.
 *
 * ## Dedupe
 *
 * The scanner remembers, per (root, Master session), the report seqs it has already announced.
 * It notifies only when the unconsumed set contains a seq that was never announced. The message id
 * is derived from the root and the batch (`makeMessageId('dsh-bricks-report-notice', master,
 * 'reports-<rootHash>-<batchHash>')`), so the same batch always yields the same id — replayable
 * and addressable (`Inbox.locate`). Once the Master consumes the reports the batch is empty and
 * the marker is dropped; a later report forms a new batch and may be announced again.
 *
 * ## Lifecycle
 *
 * The timer is a recursive `setTimeout` chain with `unref()` (a CLI profile must still exit), made
 * injectable for tests (`setTimeout`/`clearTimeout`); `stop()` clears it, and a stale callback that
 * fires after `stop()` is a no-op. Nothing is armed when the plugin is disposed.
 *
 * @module host/report-scanner
 */

import type { BricksService } from './service.ts';
import type { AgentLike } from './types.ts';
import { makeMessageId } from './message-id.ts';

/** Default scan cadence: one minute (owner requirement). */
export const REPORT_SCAN_INTERVAL_MS = 60_000;

/** `source.kind` of the Master wake-up about unconsumed reports (never the activation/decision kind). */
export const REPORT_NOTICE_SOURCE_KIND = 'dsh-bricks-report-notice';

/** Producer namespace for the wake-up message id (see `host/message-id.ts`). */
export const REPORT_NOTICE_PRODUCER = 'dsh-bricks-report-notice' as const;

/** What one scan decided about one root. */
export interface ReportScanRootResult {
  readonly rootDir: string;
  readonly masterSessionId: string | null;
  readonly unconsumed: number;
  /** `notified` — a follow-up was delivered; `busy` — Master is running a turn; `duplicate` — batch already announced; `no-master` / `no-live-master` / `no-reports` / `error` — nothing to do. */
  readonly action:
    | 'notified'
    | 'busy'
    | 'duplicate'
    | 'no-master'
    | 'no-live-master'
    | 'no-reports'
    | 'error';
  readonly messageId?: string;
  readonly error?: string;
}

export interface ReportScanResult {
  readonly at: string;
  readonly roots: readonly ReportScanRootResult[];
}

export interface ReportScannerDeps {
  /** All services that exist right now (plugin-scope + lazily created roots). */
  readonly listServices: () => readonly BricksService[];
  /** Resolve a live Agent by session id (the host's `agents.get`). */
  readonly liveAgentOf: (sessionId: string) => AgentLike | undefined;
  /**
   * Deliver one wake-up follow-up to a live Master. Returns `true` when delivered, `false` when the
   * Agent cannot be woken (no `followup`). Implemented in `host/index.ts` via `notifyMaster`.
   */
  readonly notify: (input: {
    readonly service: BricksService;
    readonly masterSessionId: string;
    readonly messageId: string;
    readonly text: string;
  }) => boolean;
  readonly intervalMs?: number | undefined;
  readonly setTimeout?: ((callback: () => void, ms: number) => unknown) | undefined;
  readonly clearTimeout?: ((handle: unknown) => void) | undefined;
  /** Clock for the scan summary timestamp (injectable for deterministic tests). */
  readonly now?: (() => Date) | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

/** FNV-1a 32-bit, hex — a short, deterministic, readable-enough hash for message ids. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Is the live Agent's `status` getter reporting a running turn? Shape-read: stand-ins carry none. */
function agentStatusOf(agent: AgentLike | undefined): 'running' | 'idle' | null {
  if (agent === undefined) return null;
  const value = (agent as { readonly status?: unknown }).status;
  if (value === 'running') return 'running';
  if (value === 'idle') return 'idle';
  return null;
}

/**
 * The scanner. One instance per plugin `apply()`; `start()` arms the periodic tick, `stop()` ends
 * it for good (a disposed plugin never wakes a Master).
 */
export class ReportScanner {
  private readonly deps: ReportScannerDeps;
  private readonly intervalMs: number;
  private readonly armTimer: (callback: () => void, ms: number) => unknown;
  private readonly disarmTimer: (handle: unknown) => void;
  private timer: unknown = null;
  private stopped = false;
  /** Master session id → turn state observed in this process. */
  private readonly turnState = new Map<string, 'busy' | 'idle'>();
  /** `<rootDir>\u0000<masterSessionId>` → report seqs already announced. */
  private readonly announced = new Map<string, Set<number>>();
  private ticks = 0;
  private scans = 0;

  constructor(deps: ReportScannerDeps) {
    this.deps = deps;
    this.intervalMs = deps.intervalMs ?? REPORT_SCAN_INTERVAL_MS;
    this.armTimer =
      deps.setTimeout ??
      ((callback: () => void, ms: number) => {
        const timer = setTimeout(callback, ms);
        // Never hold a CLI/headless process open for the scanner.
        (timer as { unref?: () => void }).unref?.();
        return timer;
      });
    this.disarmTimer = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Arm the periodic scan (idempotent). Does nothing after `stop()`. */
  start(): void {
    if (this.stopped || this.timer !== null) return;
    this.scheduleNext();
  }

  /** Stop the scanner for good: clears the timer and makes any late tick a no-op. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.disarmTimer(this.timer);
      this.timer = null;
    }
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Number of timer callbacks that actually ran (diagnostics / tests). */
  get tickCount(): number {
    return this.ticks;
  }

  get scanCount(): number {
    return this.scans;
  }

  private scheduleNext(): void {
    this.timer = this.armTimer(() => {
      this.timer = null;
      try {
        this.tick();
      } catch (error) {
        this.deps.log?.(`report scanner tick failed: ${String(error)}`);
      }
      if (!this.stopped) this.scheduleNext();
    }, this.intervalMs);
  }

  private tick(): void {
    this.ticks += 1;
    this.scan();
  }

  /** Test hook: pretend the Master session entered a turn state. */
  noteMasterTurn(sessionId: string, state: 'busy' | 'idle'): void {
    this.turnState.set(sessionId, state);
  }

  /**
   * Observe one committed `session/event` of a Master session (called from the plugin's single
   * `session/event` listener). Only `turn/start` / `turn/end` matter here.
   */
  observeSessionEvent(sessionId: string, event: { readonly type?: string }): void {
    if (event.type === 'turn/start') this.turnState.set(sessionId, 'busy');
    else if (event.type === 'turn/end') this.turnState.set(sessionId, 'idle');
  }

  /** Observe one `agent/status` transition (`{ agent, status }`) for the pending busy/idle decision. */
  observeAgentStatus(agent: AgentLike | undefined, status: unknown): void {
    const sessionId = agent?.session?.id ?? agent?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (status === 'running') this.turnState.set(sessionId, 'busy');
    else if (status === 'idle') this.turnState.set(sessionId, 'idle');
  }

  /** Drop the observed turn state of a disposed Agent session (memory hygiene). */
  forgetSession(sessionId: string): void {
    this.turnState.delete(sessionId);
  }

  /**
   * The Master's live "busy" verdict: the observed turn state OR the live Agent's own `status`
   * getter says `running`. A turn in progress is busy even when no event was observed.
   */
  isMasterBusy(masterSessionId: string, liveAgent: AgentLike | undefined): boolean {
    const live = agentStatusOf(liveAgent);
    if (live === 'running') return true;
    return this.turnState.get(masterSessionId) === 'busy';
  }

  /** Run one scan over every known root (read-only on disk; the only side effect is a follow-up). */
  scan(): ReportScanResult {
    this.scans += 1;
    const at = (this.deps.now?.() ?? new Date()).toISOString();
    const roots: ReportScanRootResult[] = [];
    if (this.stopped) return { at, roots };
    for (const service of this.deps.listServices()) {
      try {
        roots.push(this.scanRoot(service));
      } catch (error) {
        roots.push({
          rootDir: service.rootDir,
          masterSessionId: null,
          unconsumed: 0,
          action: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { at, roots };
  }

  private scanRoot(service: BricksService): ReportScanRootResult {
    const rootDir = service.rootDir;
    let masterSessionId: string | null = null;
    try {
      masterSessionId = service.readBindings().master_session_id;
    } catch (error) {
      // An unreadable bindings file is "no Master", not a crash of the whole scan.
      return { rootDir, masterSessionId: null, unconsumed: 0, action: 'error', error: String(error) };
    }
    if (masterSessionId === null) {
      return { rootDir, masterSessionId: null, unconsumed: 0, action: 'no-master' };
    }
    const state = service.readReports();
    const unconsumed = state.unconsumed;
    const batchKey = `${rootDir}\u0000${masterSessionId}`;
    if (unconsumed.length === 0) {
      this.announced.delete(batchKey);
      return { rootDir, masterSessionId, unconsumed: 0, action: 'no-reports' };
    }
    const already = this.announced.get(batchKey) ?? new Set<number>();
    const fresh = unconsumed.filter((report) => !already.has(report.seq));
    if (fresh.length === 0) {
      return { rootDir, masterSessionId, unconsumed: unconsumed.length, action: 'duplicate' };
    }
    const agent = this.deps.liveAgentOf(masterSessionId);
    if (agent === undefined) {
      // Nobody to wake: the reports stay durable and unconsumed; the next scan retries.
      return { rootDir, masterSessionId, unconsumed: unconsumed.length, action: 'no-live-master' };
    }
    if (this.isMasterBusy(masterSessionId, agent)) {
      // Never interrupt a running turn. Not marked announced: the next idle tick announces the batch.
      return { rootDir, masterSessionId, unconsumed: unconsumed.length, action: 'busy' };
    }
    const seqs = unconsumed.map((report) => report.seq).sort((a, b) => a - b);
    const messageId = makeMessageId(REPORT_NOTICE_PRODUCER, masterSessionId, `reports-${fnv1a(rootDir)}-${fnv1a(seqs.join(','))}`);
    const text = renderReportNotice(unconsumed);
    const delivered = this.deps.notify({ service, masterSessionId, messageId, text });
    if (!delivered) {
      return { rootDir, masterSessionId, unconsumed: unconsumed.length, action: 'no-live-master' };
    }
    const announced = this.announced.get(batchKey) ?? new Set<number>();
    for (const seq of seqs) announced.add(seq);
    this.announced.set(batchKey, announced);
    return { rootDir, masterSessionId, unconsumed: unconsumed.length, action: 'notified', messageId };
  }
}

/**
 * The wake-up text: exactly what is unconsumed, brick by brick, and the single tool call that reads
 * AND consumes them (appending the audit record). Kept factual — it is a follow-up the model acts on.
 */
export function renderReportNotice(reports: readonly { readonly brickId: string; readonly seq: number; readonly kind: string; readonly message: string; readonly commit: string | null; readonly selfCheck: string | null; readonly ts: string }[]): string {
  const byBrick = new Map<string, typeof reports[number][]>();
  for (const report of reports) {
    const list = byBrick.get(report.brickId) ?? [];
    list.push(report);
    byBrick.set(report.brickId, list);
  }
  const lines: string[] = [
    `[dsh-bricks] ${reports.length} unconsumed supervisor report${reports.length === 1 ? '' : 's'} await your attention.`,
    '',
  ];
  for (const [brickId, list] of byBrick) {
    lines.push(`brick \`${brickId}\` (${list.length}):`);
    for (const report of list) {
      const commit = report.commit !== null ? ` commit=${report.commit}` : '';
      const selfCheck = report.selfCheck !== null ? ` self_check=${JSON.stringify(report.selfCheck)}` : '';
      lines.push(`- #${report.seq} ${report.kind}${commit}${selfCheck} — ${report.message.replace(/\s+/g, ' ').slice(0, 240)}`);
    }
  }
  lines.push(
    '',
    'Call `brick_inspect_brick` with `brick_id` (and `consume_reports: false` to only read) — as the Master',
    'an inspection returns `unconsumed_reports` and marks them consumed with a `directive.report_consumed`',
    'audit record. Do not report back to the supervisor until you have read these.',
  );
  return lines.join('\n');
}

/** Build the scanner with the plugin's defaults (unused deps kept explicit for tests). */
export function createReportScanner(deps: ReportScannerDeps): ReportScanner {
  return new ReportScanner(deps);
}
