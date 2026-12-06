/**
 * `client/store.ts` — the single state container every surface reads from.
 *
 * The blueprint view is mounted twice (conversation view + right sidebar tab) and several other slots
 * render badges from the same data. Without one store those mounts would each hold their own copy and
 * drift; with one, an approval made in the sidebar is visible in the header badge immediately.
 *
 * Responsibilities kept here (and nowhere else):
 *
 * 1. **Fetch + subscribe** — `GET /state` is the authoritative read; the SSE stream tells us *when*
 *    to re-read (`eventRequiresRefetch`) and carries enough for badge-only updates.
 * 2. **Conflict handling** — a `REVISION_CONFLICT` is surfaced as {@link StoreState.conflict} with a
 *    refresh action; the store never retries silently.
 * 3. **Honest degradation** — no backend, no EventSource, or a transport error all produce a state
 *    the UI can render truthfully ("offline / reconnecting"), not an exception.
 *
 * It is framework-agnostic (no React import) so tests can drive it directly, and {@link useStore} in
 * `hooks.ts` adapts it to React with `useSyncExternalStore`.
 *
 * @module client/store
 */

import { BricksApi, BricksApiError, errorMessage, errorTextKey, eventRequiresRefetch, REVISION_CONFLICT } from './api.ts';
import type { BricksEvent, BricksState, VerifyReport } from './types.ts';
import type { ErrorTextKey } from './api.ts';

export type ConnectionStatus = 'idle' | 'loading' | 'live' | 'reconnecting' | 'offline';

/** A surfaced failure: which text key to show, plus the raw details for the inspector. */
export interface StoreConflict {
  readonly code: string;
  readonly message: string;
  readonly textKey: ErrorTextKey;
}

export interface StoreState {
  readonly status: ConnectionStatus;
  readonly data: BricksState | null;
  readonly error: StoreConflict | null;
  /** A CAS/stale-proposal conflict that blocks the *last user action* (needs a refresh). */
  readonly conflict: StoreConflict | null;
  readonly lastEvent: BricksEvent | null;
  /** Last verification report, kept so the canvas can colour contract/mock lights. */
  readonly lastVerify: VerifyReport | null;
  /** Non-fatal feedback for the current action (e.g. "approved at revision 7"). */
  readonly notice: { readonly tone: 'info' | 'success' | 'warn' | 'error'; readonly textKey: string; readonly params?: Readonly<Record<string, string | number>> } | null;
}

const INITIAL: StoreState = {
  status: 'idle',
  data: null,
  error: null,
  conflict: null,
  lastEvent: null,
  lastVerify: null,
  notice: null,
};

type Listener = () => void;

export class BricksStore {
  private readonly api: BricksApi;
  private state: StoreState = INITIAL;
  private readonly listeners = new Set<Listener>();
  private disposers: (() => void)[] = [];
  private inFlight: Promise<void> | null = null;
  private disposedFlag = false;

  constructor(api: BricksApi) {
    this.api = api;
  }

  getState(): StoreState {
    return this.state;
  }

  /**
   * Has this store been disposed?
   *
   * A disposed store refuses every write (`set()` no-ops), so a surface holding one can never show
   * data again. The client plugin registers on more than one host service epoch (see
   * `client/index.ts`), and this flag is what tells the surviving instance from the retired ones.
   */
  get disposed(): boolean {
    return this.disposedFlag;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Apply a state patch and notify.
   *
   * **Disposed is not dead (g-014).** The store's lifetime is the plugin's, not the view's, and a
   * `GET /state` can land while no view is subscribed — or while the host has already disposed the
   * plugin fibre that produced the mount callback. Dropping such a result left the store at
   * `data === null` with `status: 'idle'`, so the view rendered "loading" forever even though the
   * request had succeeded (observed in a real browser; the Node mount path never hit the gap). The
   * answer is retained instead: the next subscriber reads it, and a disposed store simply has no
   * listeners to notify.
   */
  private set(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  /** Clear transient feedback (called when the user dismisses a notice). */
  clearNotice(): void {
    this.set({ notice: null });
  }

  /** Dismiss a conflict banner *without* claiming the underlying data changed. */
  clearConflict(): void {
    this.set({ conflict: null });
  }

  /**
   * Load (or re-load) the authoritative state.
   *
   * Concurrent callers share one in-flight request: SSE storms during an integration would otherwise
   * fire a dozen `GET /state`s, and the last one to land would win arbitrarily.
   */
  refresh(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    const run = (async () => {
      if (this.state.data === null) this.set({ status: 'loading' });
      try {
        const data = await this.api.getState();
        this.set({ status: 'live', data, error: null });
      } catch (error) {
        // A failed *read* is not a CAS conflict: never put it in `conflict`, which gates retry UI.
        const textKey = errorTextKey(error);
        this.set({
          status: this.state.data === null ? 'offline' : 'reconnecting',
          error: { code: error instanceof BricksApiError ? error.code : 'TRANSPORT_ERROR', message: errorMessage(error), textKey },
        });
      } finally {
        this.inFlight = null;
      }
    })();
    this.inFlight = run;
    return run;
  }

  /** Start the SSE stream; safe to call repeatedly (previous stream is closed first). */
  startEvents(): void {
    this.stopEvents();
    const dispose = this.api.openEvents(
      (event) => this.handleEvent(event),
      () => {
        // SSE drop: keep the last good data on screen, but say the stream is down.
        this.set({ status: 'reconnecting' });
      },
    );
    this.disposers.push(dispose);
  }

  stopEvents(): void {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // A disposer that throws has already closed what it needed to.
      }
    }
  }

  dispose(): void {
    this.stopEvents();
    this.disposedFlag = true;
    this.listeners.clear();
  }

  /**
   * Apply one SSE frame.
   *
   * Badge-only frames (`acceptance/asked`, `question/cleared`, …) are applied locally so the corner
   * badge appears *without* a round trip — that immediacy is the whole point of the stream. Every
   * mutation frame triggers a refetch because the payload carries identifiers, not state.
   */
  handleEvent(event: BricksEvent): void {
    this.set({ lastEvent: event, status: 'live' });
    if (event.type === 'acceptance/asked' || event.type === 'acceptance/decided') {
      this.applyApprovalEvent(event);
      return;
    }
    if (event.type === 'question/asked' || event.type === 'question/cleared') {
      this.applyQuestionEvent(event);
      return;
    }
    if (eventRequiresRefetch(event)) void this.refresh();
  }

  private applyApprovalEvent(event: BricksEvent): void {
    const data = this.state.data;
    if (data === null) {
      void this.refresh();
      return;
    }
    const payload = event.payload ?? {};
    const id = typeof payload['id'] === 'string' ? payload['id'] : null;
    const brickId = event.brickId ?? (typeof payload['brickId'] === 'string' ? payload['brickId'] : null);
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
    if (id === null || brickId === null) {
      // The frame is not specific enough to patch locally; the authoritative read settles it.
      void this.refresh();
      return;
    }
    if (event.type === 'acceptance/asked') {
      const next = [...data.pendingApprovals.filter((item) => item.id !== id), {
        id,
        brickId,
        sessionId,
        toolName: typeof payload['toolName'] === 'string' ? payload['toolName'] : null,
        callId: typeof payload['callId'] === 'string' ? payload['callId'] : null,
        reason: typeof payload['reason'] === 'string' ? payload['reason'] : null,
        askedAt: event.at ?? new Date().toISOString(),
      }];
      this.set({ data: { ...data, pendingApprovals: next } });
      return;
    }
    this.set({
      data: { ...data, pendingApprovals: data.pendingApprovals.filter((item) => item.id !== id) },
    });
  }

  private applyQuestionEvent(event: BricksEvent): void {
    const data = this.state.data;
    if (data === null) {
      void this.refresh();
      return;
    }
    const payload = event.payload ?? {};
    const id = typeof payload['id'] === 'string' ? payload['id'] : null;
    const brickId = event.brickId ?? (typeof payload['brickId'] === 'string' ? payload['brickId'] : null);
    if (id === null || brickId === null) {
      void this.refresh();
      return;
    }
    if (event.type === 'question/asked') {
      const next = [...data.pendingQuestions.filter((item) => item.id !== id), {
        id,
        brickId,
        sessionId: typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '',
        askedAt: event.at ?? new Date().toISOString(),
      }];
      this.set({ data: { ...data, pendingQuestions: next } });
      return;
    }
    this.set({
      data: { ...data, pendingQuestions: data.pendingQuestions.filter((item) => item.id !== id) },
    });
  }

  /**
   * Run a mutating action with uniform conflict handling.
   *
   * Every user-facing button funnels through here so `REVISION_CONFLICT` is treated identically no
   * matter which route produced it — and so no caller can accidentally swallow it.
   *
   * @returns the action's value, or `null` when it failed (the failure is in `state.conflict`).
   */
  async action<T>(
    run: (api: BricksApi, state: BricksState | null) => Promise<T>,
    options: { readonly successKey?: string; readonly successParams?: (value: T) => Readonly<Record<string, string | number>> } = {},
  ): Promise<T | null> {
    try {
      const value = await run(this.api, this.state.data);
      this.set({
        conflict: null,
        notice: options.successKey === undefined
          ? null
          : {
              tone: 'success',
              textKey: options.successKey,
              ...(options.successParams === undefined ? {} : { params: options.successParams(value) }),
            },
      });
      // Mutations change the blueprint; the optimistic local copy is not trusted.
      void this.refresh();
      return value;
    } catch (error) {
      const code = error instanceof BricksApiError ? error.code : 'TRANSPORT_ERROR';
      const conflict: StoreConflict = { code, message: errorMessage(error), textKey: errorTextKey(error) };
      if (code === REVISION_CONFLICT || (error instanceof BricksApiError && error.isConflict)) {
        // A conflict is *sticky*: it stays on screen until the user refreshes or acts again.
        this.set({ conflict });
      } else {
        this.set({ notice: { tone: 'error', textKey: errorTextKey(error), params: { message: errorMessage(error) } } });
      }
      return null;
    }
  }
}

/** Create a store bound to an API (one per plugin instance per workspace). */
export function createStore(api: BricksApi): BricksStore {
  return new BricksStore(api);
}
