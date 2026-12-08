/**
 * `client/api.ts` — the browser side of `/api/dsh-bricks` (REST + SSE).
 *
 * Three rules shape this module:
 *
 * 1. **One prefix, one request builder.** Every call goes through {@link BricksApi.request}, so the
 *    UI cannot invent a second URL shape (or skip `?workspace=`).
 * 2. **Errors keep their identity.** The host returns `{ ok: false, code, message, details }` with the
 *    engine's stable codes. We surface {@link BricksApiError.code} verbatim — in particular
 *    `REVISION_CONFLICT` — so the UI can offer "reload and retry" instead of a generic red toast.
 *    A CAS conflict is *never* retried silently: retrying would re-apply a decision to a blueprint
 *    the user never saw.
 * 3. **The transport is injectable.** `fetch`, `EventSource` and `location` can be passed in, which is
 *    what makes the API testable in Node without a DOM or a network.
 *
 * @module client/api
 */

import type {
  BricksErrorBody,
  BricksEvent,
  BricksState,
  IntegrateResult,
  LockComparisonRow,
  Proposal,
  ProposalDrift,
  VerifyReport,
  WriteGuardResult,
} from './types.ts';

/** The single route prefix; mirrors `host/http.ts`'s `API_PREFIX`. */
export const API_PREFIX = '/api/dsh-bricks';

/** The transport error a UI must be able to recognise by `code` alone. */
export const REVISION_CONFLICT = 'REVISION_CONFLICT';

/** Typed rejection carrying the engine's stable code. */
export class BricksApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, status = 0, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'BricksApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  /** True for any conflict the user must resolve by re-reading (CAS, stale proposal, guard). */
  get isConflict(): boolean {
    return this.status === 409 || this.code === REVISION_CONFLICT;
  }
}

/** Minimal `fetch` shape (avoids depending on lib.dom, which this tsconfig does not include). */
export type FetchLike = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: unknown;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  readonly body?: unknown;
}>;

/** Minimal `EventSource` shape (same reason as above). */
export interface EventSourceLike {
  onmessage: ((event: { data: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  addEventListener?: (type: string, listener: (event: { data: string }) => void) => void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export interface BricksApiOptions {
  /** Base URL of the DSH web server (defaults to same-origin). */
  readonly baseUrl?: string;
  /** Workspace path appended as `?workspace=`; the host resolves routes against it. */
  readonly workspace?: string | null;
  readonly fetchImpl?: FetchLike;
  readonly eventSourceFactory?: EventSourceFactory | null;
}

/**
 * Append `?workspace=` to a route.
 *
 * The host's routes are workspace-relative (DESIGN §5.2), so a UI that drops the parameter would
 * silently read the *session cwd's* project instead of the viewed one. Kept as a pure function so a
 * test can assert it without a network.
 */
export function buildUrl(prefix: string, route: string, workspace: string | null | undefined): string {
  const url = `${prefix}${route.startsWith('/') ? route : `/${route}`}`;
  if (typeof workspace !== 'string' || workspace === '') return url;
  const params = new URLSearchParams({ workspace });
  return `${url}?${params.toString()}`;
}

/** Zero-overhead no-op used when a view is rendered with no live backend (tests, degraded mount). */
export function createNoopEventSource(): EventSourceLike {
  return { onmessage: null, onerror: null, close() {} };
}

export class BricksApi {
  private readonly prefix: string;
  /**
   * The workspace every URL is resolved against.
   *
   * Mutable on purpose (target §C/D): the axios of one client is shared by every mounted surface, but
   * each surface belongs to *a* session, and each session has its own workspace. `bindWorkspace()`
   * lets a surface state which project it is showing instead of inheriting whatever the plugin
   * happened to resolve at load time (which was the client-side half of "bricks answered for the
   * wrong repo").
   */
  private workspace: string | null;
  private readonly fetchImpl: FetchLike | null;
  private readonly esFactory: EventSourceFactory | null;

  constructor(options: BricksApiOptions = {}) {
    this.prefix = options.baseUrl !== undefined && options.baseUrl !== ''
      ? `${options.baseUrl.replace(/\/+$/, '')}${API_PREFIX}`
      : API_PREFIX;
    this.workspace = options.workspace ?? null;
    this.fetchImpl = options.fetchImpl ?? resolveGlobalFetch();
    this.esFactory = options.eventSourceFactory === undefined ? resolveGlobalEventSource() : options.eventSourceFactory;
  }

  /** The workspace this client is bound to (URL queries need it). */
  get workspacePath(): string | null {
    return this.workspace;
  }

  /**
   * Re-point this client at another workspace.
   *
   * @returns `true` when the workspace actually changed (the caller should then refresh).
   */
  bindWorkspace(workspace: string | null): boolean {
    const next = workspace === undefined || workspace === '' ? null : workspace;
    if (next === this.workspace) return false;
    this.workspace = next;
    return true;
  }

  /**
   * Perform one request and unwrap the JSON body.
   *
   * A failed response is converted into a {@link BricksApiError} carrying `code`/`status`/`details`
   * from the host body; anything that is not a well-formed host error (proxy HTML, network loss)
   * becomes `TRANSPORT_ERROR`, which is *deliberately distinct* from an engine rejection so the UI
   * never claims "revision conflict" for a dead socket.
   */
  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    route: string,
    body?: unknown,
  ): Promise<T> {
    if (this.fetchImpl === null) {
      throw new BricksApiError('TRANSPORT_ERROR', 'No fetch available in this environment.', 0);
    }
    const url = buildUrl(this.prefix, route, this.workspace);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new BricksApiError('TRANSPORT_ERROR', error instanceof Error ? error.message : String(error), 0);
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const errorBody = parsed as Partial<BricksErrorBody> | null;
      // Only a *shape-checked* body is trusted as an engine code. A 502 from a proxy has no `code`,
      // so it stays TRANSPORT_ERROR instead of masquerading as a domain rejection.
      if (errorBody !== null && typeof errorBody === 'object' && errorBody.code === undefined) {
        throw new BricksApiError('TRANSPORT_ERROR', `HTTP ${response.status}`, response.status);
      }
      const code = typeof errorBody?.code === 'string' ? errorBody.code : 'TRANSPORT_ERROR';
      const message = typeof errorBody?.message === 'string' ? errorBody.message : `HTTP ${response.status}`;
      const details = errorBody?.details !== undefined && errorBody.details !== null ? errorBody.details : {};
      throw new BricksApiError(code, message, response.status, details);
    }
    return parsed as T;
  }

  // -- reads ---------------------------------------------------------------

  getState(): Promise<BricksState> {
    return this.request<BricksState>('GET', '/state');
  }

  listProposals(status?: 'pending' | 'approved' | 'rejected'): Promise<{ readonly proposals: readonly Proposal[] }> {
    const query = status === undefined ? '' : `?status=${encodeURIComponent(status)}`;
    return this.request<{ readonly proposals: readonly Proposal[] }>('GET', `/proposals${query}`);
  }

  inspectBrick(brickId: string): Promise<unknown> {
    return this.request<unknown>('GET', `/bricks/${encodeURIComponent(brickId)}/inspect`);
  }

  // -- CAS-guarded blueprint edits ------------------------------------------

  upsertBrick(brick: unknown, baseRevision: number): Promise<unknown> {
    return this.request<unknown>('POST', '/blueprint/bricks', { brick, base_revision: baseRevision });
  }

  removeBrick(brickId: string, baseRevision: number): Promise<unknown> {
    return this.request<unknown>('DELETE', `/blueprint/bricks/${encodeURIComponent(brickId)}`, {
      base_revision: baseRevision,
    });
  }

  setLayers(layers: readonly unknown[], baseRevision: number): Promise<unknown> {
    return this.request<unknown>('PUT', '/blueprint/layers', { layers, base_revision: baseRevision });
  }

  // -- User-Only Gate -------------------------------------------------------

  /** Approve a pending proposal. **User-Only**: only this HTTP route can do it (no agent tool). */
  approveProposal(
    proposalId: string,
    note?: string,
  ): Promise<{ readonly proposal: Proposal; readonly revision: number; readonly drift: ProposalDrift }> {
    return this.request('POST', `/proposals/${encodeURIComponent(proposalId)}/approve`, note === undefined ? {} : { note });
  }

  /** Reject a pending proposal with an optional comment that travels back to the Master. */
  rejectProposal(proposalId: string, comment?: string): Promise<{ readonly proposal: Proposal }> {
    return this.request('POST', `/proposals/${encodeURIComponent(proposalId)}/reject`, comment === undefined ? {} : { comment });
  }

  /** Temporarily unlock the Master write guard for one brick. **User-Only.** */
  setWriteGuard(brickId: string, unlocked: boolean, minutes = 30): Promise<WriteGuardResult> {
    return this.request<WriteGuardResult>('POST', `/bricks/${encodeURIComponent(brickId)}/write-guard`, {
      unlocked,
      minutes,
    });
  }

  /** Update plugin config (`edit_mode`, guard switches…). **User-Only.** */
  updateConfig(patch: Readonly<Record<string, unknown>>): Promise<{ readonly config: unknown }> {
    return this.request('PUT', '/config', patch);
  }

  // -- orchestration --------------------------------------------------------

  provision(brickId: string): Promise<unknown> {
    return this.request<unknown>('POST', `/bricks/${encodeURIComponent(brickId)}/provision`, {});
  }

  bindSupervisor(brickId: string): Promise<unknown> {
    return this.request<unknown>('POST', `/bricks/${encodeURIComponent(brickId)}/supervisor`, {});
  }

  // -- verification / integration -------------------------------------------

  verify(mode: 'mock' | 'live' = 'mock', contractIds?: readonly string[]): Promise<VerifyReport> {
    return this.request<VerifyReport>('POST', '/verify', {
      mode,
      ...(contractIds === undefined ? {} : { contract_ids: contractIds }),
    });
  }

  integrate(siblingMode: 'mock' | 'live' = 'mock', release = false): Promise<IntegrateResult> {
    return this.request<IntegrateResult>('POST', '/integrate', { sibling_mode: siblingMode, release });
  }

  // -- SSE -----------------------------------------------------------------

  /**
   * Open the live event stream.
   *
   * `onEvent` receives each parsed frame; `onError` is called on transport loss so the view can show
   * "reconnecting" — an SSE drop must be visible, not silently leave stale data on screen.
   *
   * @returns a disposer that closes the stream.
   */
  openEvents(
    onEvent: (event: BricksEvent) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    if (this.esFactory === null) return () => {};
    let source: EventSourceLike;
    try {
      source = this.esFactory(buildUrl(this.prefix, '/events', this.workspace));
    } catch (error) {
      onError?.(error);
      return () => {};
    }
    const handle = (raw: string): void => {
      const frame = parseSseFrame(raw);
      if (frame !== null) onEvent(frame);
    };
    // The host names every frame (`event: <type>`), so `onmessage` alone would never fire in a real
    // browser; we listen to the default channel *and* to each domain type the host can emit.
    source.onmessage = (event) => {
      handle(event.data);
    };
    if (typeof source.addEventListener === 'function') {
      for (const type of SSE_EVENT_TYPES) {
        source.addEventListener(type, (event) => {
          handleNamedFrame(type, event.data, onEvent);
        });
      }
    }
    source.onerror = (error) => {
      onError?.(error);
    };
    return () => {
      try {
        source.close();
      } catch {
        // A close after disconnect is not an error worth propagating.
      }
    };
  }
}

/**
 * Every `event:` name `host/http.ts` can push.
 *
 * Machine-checked against `BricksServiceEvent['type']` in `host/service.ts` by the "SSE_EVENT_TYPES in
 * sync" case in `packing-redline.test.ts` — that assertion, not this comment, is what keeps the two
 * halves honest. `hello` / `retry` are protocol frames the host sends by literal, not domain events.
 */
export const SSE_EVENT_TYPES = [
  'state/changed',
  'blueprint/changed',
  'proposal/changed',
  'acceptance/asked',
  'acceptance/decided',
  'question/asked',
  'question/cleared',
  'supervisor/activity',
  'workspace/provisioned',
  'supervisor/bound',
  'directive/dispatched',
  'report/received',
  'hello',
  'retry',
] as const;

/**
 * A **named** frame carries its type in `event:`, not in the payload. Re-attach it so consumers can
 * switch on `event.type` regardless of which channel delivered the frame.
 *
 * `hello` / `retry` are protocol frames rather than domain events; they are surfaced too (a view may
 * show "live" on `hello`), but nothing refetches on them because they carry no mutation.
 */
function handleNamedFrame(type: string, data: string, onEvent: (event: BricksEvent) => void): void {
  const parsed = parseRawPayload(data);
  if (parsed === null) return;
  const record = parsed as Record<string, unknown>;
  // The host sends a whole `BricksServiceEvent` (`{ type, at, revision, brickId, payload }`); the
  // *domain* payload is its `payload` field. Passing the outer frame as the payload would make every
  // consumer read `payload.id` as undefined and silently fall back to a full refetch.
  const domain = record['payload'];
  onEvent({
    type,
    ...(typeof record['at'] === 'string' ? { at: record['at'] } : {}),
    ...(typeof record['revision'] === 'number' ? { revision: record['revision'] } : {}),
    ...(record['brickId'] === null || typeof record['brickId'] === 'string'
      ? { brickId: record['brickId'] as string | null }
      : {}),
    payload: domain !== null && typeof domain === 'object' ? (domain as Readonly<Record<string, unknown>>) : {},
  });
}
function parseRawPayload(data: string): unknown {
  try {
    const payload: unknown = JSON.parse(data);
    return payload !== null && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

/**
 * Parse one SSE frame body (`data: {...}`) into a {@link BricksEvent}.
 *
 * Multi-line `data:` fields are joined per the SSE spec; a frame with no parseable JSON is dropped
 * (returning `null`) rather than crashing the caller's render loop.
 */
export function parseSseFrame(raw: string): BricksEvent | null {
  if (typeof raw !== 'string') return null;
  const dataLines = raw.split('\n').filter((line) => line.startsWith('data:'));
  const text = (dataLines.length > 0 ? dataLines : [raw]).map((line) => (line.startsWith('data:') ? line.slice(5).trim() : line.trim())).join('\n');
  if (text.length === 0) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  const type = typeof record['type'] === 'string' ? record['type'] : 'message';
  return {
    type,
    ...(typeof record['at'] === 'string' ? { at: record['at'] } : {}),
    ...(typeof record['revision'] === 'number' ? { revision: record['revision'] } : {}),
    ...(record['brickId'] === null || typeof record['brickId'] === 'string' ? { brickId: record['brickId'] as string | null } : {}),
    payload: record,
  };
}

/**
 * Does an SSE frame require a full state refetch (as opposed to a targeted badge update)?
 *
 * The SSE stream carries *identifiers*, not state; the authoritative read is always `GET /state`.
 * Refetching only on these types avoids a thundering herd while never leaving stale data after a
 * mutation.
 */
export function eventRequiresRefetch(event: BricksEvent): boolean {
  switch (event.type) {
    case 'state/changed':
    case 'blueprint/changed':
    case 'proposal/changed':
    case 'workspace/provisioned':
    case 'supervisor/bound':
      return true;
    case 'acceptance/asked':
    case 'acceptance/decided':
    case 'question/asked':
    case 'question/cleared':
    case 'supervisor/activity':
      // Badge-only events: the payload carries enough to add/remove a badge without a round trip,
      // but a *settled* approval can also mean the blueprint moved, so the caller may still refetch.
      return false;
    default:
      return false;
  }
}

/**
 * Compare the last `bricks.lock.json` snapshot against the live blueprint.
 *
 * Honest scope: this is a *client-side* comparison of locked version vs declared version. It cannot
 * see git HEAD/cleanliness of each brick (that needs the host's `inspect` route per brick), so it
 * reports only what it can actually observe — `version-drift` / `stale` / `unlocked` — and the
 * Inspector shows git facts separately from `inspectBrick`.
 */
export function computeLockComparison(
  lock: { readonly bricks: Readonly<Record<string, { readonly version: string }>> } | null,
  bricks: readonly { readonly id: string; readonly title: string; readonly version: string }[],
): readonly LockComparisonRow[] {
  return bricks.map((brick) => {
    const locked = lock?.bricks[brick.id] ?? null;
    if (locked === null) {
      return { id: brick.id, title: brick.title, version: brick.version, lockedVersion: null, status: 'unlocked' as const };
    }
    if (locked.version === brick.version) {
      return {
        id: brick.id,
        title: brick.title,
        version: brick.version,
        lockedVersion: locked.version,
        status: 'in-sync' as const,
      };
    }
    // A lock entry for an older version means the brick has moved on since the last integration.
    return {
      id: brick.id,
      title: brick.title,
      version: brick.version,
      lockedVersion: locked.version,
      status: 'version-drift' as const,
    };
  });
}

/**
 * Human-facing text for an API rejection.
 *
 * Kept out of the components so every surface (banner, drawer, panel) words the same failure the
 * same way. The `REVISION_CONFLICT` case is the important one: it must tell the user *why* their
 * action did not apply and that a refresh is required.
 */
export type ErrorTextKey =
  | 'error.revisionConflict'
  | 'error.staleProposal'
  | 'error.proposalConflict'
  | 'error.userOnly'
  | 'error.notFound'
  | 'error.transport'
  | 'error.generic';

export function errorTextKey(error: unknown): ErrorTextKey {
  const code = error instanceof BricksApiError ? error.code : null;
  switch (code) {
    case REVISION_CONFLICT:
      return 'error.revisionConflict';
    case 'PROPOSAL_NOT_PENDING':
      return 'error.staleProposal';
    // A proposal that would overwrite newer work: actionable by rejecting and resubmitting, not by
    // refreshing — the message names the conflicting item so the user knows what to tell the agents.
    case 'PROPOSAL_CONFLICT':
      return 'error.proposalConflict';
    case 'UNAUTHORIZED_ACTOR':
      return 'error.userOnly';
    case 'PROPOSAL_NOT_FOUND':
    case 'NOT_FOUND':
      return 'error.notFound';
    case 'TRANSPORT_ERROR':
      return 'error.transport';
    default:
      return 'error.generic';
  }
}

/** Extract a user-readable message from any thrown value (never `[object Object]`). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function resolveGlobalFetch(): FetchLike | null {
  const candidate = (globalThis as { fetch?: (input: string, init?: unknown) => unknown }).fetch;
  if (typeof candidate !== 'function') return null;
  // g-014: call it through the object it was found on. The browser's `fetch` is an *IDL operation*
  // on `Window`/`WorkerGlobalScope`, so calling it as a detached function throws `Illegal invocation`
  // — which turned every blueprint-view request into a `TRANSPORT_ERROR` in a real browser. The Node
  // suites never saw it because Node's `fetch` is a plain global function that does not brand-check.
  return (input, init) => candidate.call(globalThis, input, init) as ReturnType<FetchLike>;
}

function resolveGlobalEventSource(): EventSourceFactory | null {
  const Candidate = (globalThis as { EventSource?: new (url: string) => EventSourceLike }).EventSource;
  if (typeof Candidate !== 'function') return null;
  return (url: string) => new Candidate(url);
}
