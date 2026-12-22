/**
 * `host/http.ts` — the single-prefix REST + SSE surface (DESIGN.md §5.2).
 *
 * One `ctx.webServer.register({ kind: 'prefix', path: '/api/dsh-bricks', handler })` call; every
 * route is dispatched inside, so there is exactly one admission point and no chance of a business
 * route escaping the prefix.
 *
 * **User-Only Gate (hard constraint #6).** `POST .../proposals/:id/approve`, `.../reject`,
 * `.../bricks/:id/write-guard`, `.../bricks/:id/publish/approve`, `.../bricks/:id/publish/reject`
 * and `PUT /config` are the *only* way to perform those actions. They
 * take their actor from this HTTP boundary (a user actor) and the engine re-checks it
 * (`assertUserActor`). No agent tool exists for any of them — the gate is enforced by absence in
 * `host/tools.ts`, and this file is where the capability legitimately lives.
 *
 * **Honest limitation, deliberately not hidden:** these routes authenticate a *human actor*, not an
 * *authenticated user*. `webServer.register` runs behind DSH's own webserver admission; this module
 * does not implement a second login. A deployment that exposes the port to an untrusted network must
 * rely on the host's webserver auth policy — stated here so nobody mistakes route presence for
 * authorization. When `webServer` is absent (headless), nothing is registered and the plugin still
 * starts (hard constraint #6 / Design §6.5).
 *
 * @module host/http
 */

import { parseBrick, parseLayer } from './tools.ts';
import type { Actor } from '../core/events.ts';
import { HostError, httpStatusFor, toHostErrorBody } from './errors.ts';
import type { BricksService } from './service.ts';
import { USER_ACTOR } from './service.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { ToolVisibility } from './index.ts';
import type {
  Context,
  HttpRequestLike,
  HttpResponseLike,
  WebServer,
} from './types.ts';

/** The single prefix every route lives under. */
export const API_PREFIX = '/api/dsh-bricks';

/** One internal route: method + path pattern (segments may be `:param`) + handler. */
interface RouteDefinition {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly pattern: readonly string[];
  readonly handler: RouteHandler;
}

interface RouteRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly req: HttpRequestLike;
}

interface RouteContext {
  readonly service: BricksService;
  readonly orchestrator: Orchestrator;
  readonly notifyMaster: (text: string) => void;
}

/**
 * The plugin-wide dependencies a request is dispatched with, before a root is chosen.
 *
 * `resolve` turns one request into a {@link RouteContext}: it reads `?workspace=`, picks (or
 * creates) that workspace's service and orchestrator, and throws `HOST_WORKSPACE_UNRESOLVED` when
 * there is no workspace — never falling back to the server's own cwd (defect D).
 */
export interface HttpDispatchDeps {
  readonly resolve: (request: {
    readonly query: Readonly<Record<string, string>>;
    readonly headers: Readonly<Record<string, string | undefined>> | undefined;
    readonly operation: string;
  }) => RouteContext;
  readonly notifyMaster: (text: string) => void;
  /**
   * Tool-visibility status of this plugin instance (g-012).
   *
   * A **process-wide** diagnostic, deliberately separate from `GET /state`: `/state` is a *repo*
   * view (`service.getState()`, per workspace, and it throws `HOST_WORKSPACE_UNRESOLVED` when no
   * workspace resolves), while visibility is a fact about this process that must stay observable
   * exactly when something is wrong — including a profile with no workspace at all.
   */
  readonly toolVisibility?: ToolVisibility | undefined;
  /**
   * Live HTTP-surface state of this plugin instance (g-014).
   *
   * Only reachable once the surface *is* registered, which is exactly the point: on the same
   * response that proves the routes work, `http: 'registered'` proves this is the registration that
   * made them work. `pending` / `failed` are reported through the plugin handle and the log (a
   * surface that never registered cannot be asked anything over HTTP).
   */
  readonly httpStatus?: (() => HttpStatus) | undefined;
}

type RouteHandler = (request: RouteRequest, context: RouteContext) => unknown | Promise<unknown>;

/** Body parsing: a route with no body must not fail on `Content-Length: 0`. */
async function readJsonBody(req: HttpRequestLike): Promise<unknown> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onData = (chunk: unknown): void => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = (): void => {
      resolvePromise();
    };
    const onError = (error: unknown): void => {
      rejectPromise(error instanceof Error ? error : new Error(String(error)));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new HostError('BAD_JSON', `Malformed JSON body: ${error instanceof Error ? error.message : String(error)}`, {});
  }
}

function parseUrl(rawUrl: string | undefined): { path: string; query: Record<string, string> } {
  const url = rawUrl ?? '/';
  const [pathPart = '/', queryPart = ''] = url.split('?', 2) as [string, string?];
  const query: Record<string, string> = {};
  if (queryPart) {
    for (const [key, value] of new URLSearchParams(queryPart)) query[key] = value;
  }
  return { path: pathPart.replace(/\/+$/, '') || '/', query };
}

/** Split `path` after the prefix and match against a pattern; `:param` segments capture. */
function matchPattern(pattern: readonly string[], segments: readonly string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i]!;
    const actual = segments[i]!;
    if (expected.startsWith(':')) params[expected.slice(1)] = decodeURIComponent(actual);
    else if (expected !== actual) return null;
  }
  return params;
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

function routeTable(): readonly RouteDefinition[] {
  return [
    // -- reads --------------------------------------------------------------
    {
      method: 'GET',
      pattern: ['state'],
      handler: (_request, { service }) => service.getState(),
    },
    {
      method: 'GET',
      pattern: ['blueprint'],
      handler: (_request, { service }) => {
        service.assertInitialized();
        return { blueprint: service.readBlueprint(), config: service.readConfig() };
      },
    },
    {
      method: 'GET',
      pattern: ['proposals'],
      handler: (request, { service }) => {
        const all = service.listProposals();
        const status = request.query['status'];
        return { proposals: status ? all.filter((p) => p.status === status) : all };
      },
    },
    {
      method: 'GET',
      pattern: ['bricks', ':id', 'inspect'],
      handler: (request, { service }) => service.inspectBrick(request.params['id']!),
    },

    // -- shared blueprint edits (same service as the tools, so CAS is identical) --
    {
      method: 'POST',
      pattern: ['blueprint', 'bricks'],
      handler: (request, { service }) => {
        const { brick, base_revision } = requireFields(request.body, ['brick', 'base_revision']) as {
          brick: unknown;
          base_revision: number;
        };
        return service.upsertBrick(parseBrickFromBody(brick), { baseRevision: base_revision, actor: USER_ACTOR });
      },
    },
    {
      method: 'DELETE',
      pattern: ['blueprint', 'bricks', ':id'],
      handler: (request, { service }) => {
        const { base_revision } = requireFields(request.body, ['base_revision']) as { base_revision: number };
        return service.removeBrick(request.params['id']!, { baseRevision: base_revision, actor: USER_ACTOR });
      },
    },
    {
      method: 'PUT',
      pattern: ['blueprint', 'layers'],
      handler: (request, { service }) => {
        const { layers, base_revision } = requireFields(request.body, ['layers', 'base_revision']) as {
          layers: readonly unknown[];
          base_revision: number;
        };
        return service.setLayers(layers.map(parseLayerFromBody), { baseRevision: base_revision, actor: USER_ACTOR });
      },
    },

    // -- User-Only Gate -----------------------------------------------------
    {
      method: 'POST',
      pattern: ['proposals', ':id', 'approve'],
      handler: (request, { service, notifyMaster }) => {
        const body = (request.body ?? {}) as { note?: unknown; base_revision?: unknown };
        const result = service.approveProposal(request.params['id']!, USER_ACTOR, {
          ...(typeof body.note === 'string' ? { note: body.note } : {}),
          ...(typeof body.base_revision === 'number' ? { baseRevision: body.base_revision } : {}),
        });
        // The proposal may have been created several revisions ago; say so, or the Master keeps
        // reasoning about a base that is no longer on disk.
        const driftNote = result.drift.stale
          ? `该提案基于 revision ${result.drift.proposal_base_revision}，已在 revision ${result.drift.applied_on_revision} 之上落地（间隔 ${result.drift.drift_span} 个 revision，期间未发现冲突）。`
          : '';
        notifyMaster(
          `用户已批准提案 ${result.proposal.id}，当前蓝图 revision=${result.revision}。${driftNote}请 brick_get_blueprint 对齐后再继续。`,
        );
        return result;
      },
    },
    {
      method: 'POST',
      pattern: ['proposals', ':id', 'reject'],
      handler: (request, { service, notifyMaster }) => {
        const body = (request.body ?? {}) as { comment?: unknown };
        const proposal = service.rejectProposal(
          request.params['id']!,
          USER_ACTOR,
          typeof body.comment === 'string' ? body.comment : undefined,
        );
        notifyMaster(
          `用户驳回了提案 ${proposal.id}${typeof body.comment === 'string' ? `，评语：${body.comment}` : ''}。请据此调整方案，不要原样重提。`,
        );
        return { proposal };
      },
    },
    {
      method: 'POST',
      pattern: ['bricks', ':id', 'write-guard'],
      handler: (request, { service }) => {
        const body = (request.body ?? {}) as { unlocked?: unknown; minutes?: unknown };
        const unlocked = body.unlocked === true;
        return service.setWriteGuardUnlock(
          request.params['id']!,
          USER_ACTOR,
          unlocked,
          typeof body.minutes === 'number' && body.minutes > 0 ? body.minutes : 30,
        );
      },
    },
    {
      method: 'POST',
      pattern: ['bricks', ':id', 'publish', 'approve'],
      handler: (request, { service, notifyMaster }) => {
        const body = (request.body ?? {}) as { request_id?: unknown };
        // The route is addressed by brick id, the request by id: accept either, but never guess
        // *which* pending request when the brick has several.
        const requestId = typeof body.request_id === 'string' ? body.request_id : request.params['id']!;
        const result = service.approvePublishRequest(requestId, USER_ACTOR);
        notifyMaster(
          `用户已批准发布 ${result.ref} 到 ${result.registry}（integrity=${result.artifactSha256}），蓝图 revision=${result.revision}。不要重复发起发布请求。`,
        );
        return result;
      },
    },
    {
      method: 'POST',
      pattern: ['bricks', ':id', 'publish', 'reject'],
      handler: (request, { service, notifyMaster }) => {
        const body = (request.body ?? {}) as { request_id?: unknown; comment?: unknown };
        const requestId = typeof body.request_id === 'string' ? body.request_id : request.params['id']!;
        const rejected = service.rejectPublishRequest(
          requestId,
          USER_ACTOR,
          typeof body.comment === 'string' ? body.comment : undefined,
        );
        notifyMaster(`用户驳回了发布请求 ${rejected.id}（${rejected.brick_id}@${rejected.version}），未推送任何字节。`);
        return { request: rejected };
      },
    },
    {
      method: 'GET',
      pattern: ['publish', 'requests'],
      handler: (_request, { service }) => ({ requests: service.listPublishRequests() }),
    },
    {
      method: 'GET',
      pattern: ['registry'],
      handler: (_request, { service }) => service.listRegistry(),
    },
    {
      method: 'PUT',
      pattern: ['config'],
      handler: (request, { service }) => {
        const patch = requireFields(request.body, []) as Record<string, unknown>;
        return { config: service.updateConfig(USER_ACTOR, patch as never) };
      },
    },

    // -- provision / supervisor --------------------------------------------
    {
      method: 'POST',
      pattern: ['bricks', ':id', 'provision'],
      handler: (request, { orchestrator }) => orchestrator.provision(request.params['id']!, USER_ACTOR),
    },
    {
      method: 'POST',
      pattern: ['bricks', ':id', 'supervisor'],
      handler: (request, { orchestrator }) => orchestrator.bindSupervisor(request.params['id']!, USER_ACTOR),
    },

    // -- verification / integration ----------------------------------------
    {
      method: 'POST',
      pattern: ['verify'],
      handler: async (request, { service }) => {
        const body = (request.body ?? {}) as { mode?: unknown; contract_ids?: unknown };
        const mode = body.mode === 'live' ? 'live' : 'mock';
        const ids = Array.isArray(body.contract_ids) ? body.contract_ids.filter((v): v is string => typeof v === 'string') : undefined;
        return service.verify(mode, ids, true);
      },
    },
    {
      method: 'POST',
      pattern: ['integrate'],
      handler: async (request, { service }) => {
        const body = (request.body ?? {}) as { sibling_mode?: unknown; release?: unknown };
        return service.integrate({
          siblingMode: body.sibling_mode === 'live' ? 'live' : 'mock',
          release: body.release === true,
        });
      },
    },
  ];
}

function requireFields(body: unknown, fields: readonly string[]): Record<string, unknown> {
  if (typeof body !== 'object' || body === null) {
    throw new HostError('BAD_JSON', 'A JSON object body is required.', {});
  }
  const record = body as Record<string, unknown>;
  for (const field of fields) {
    if (record[field] === undefined || record[field] === null) {
      throw new HostError('BAD_JSON', `Missing required body field "${field}".`, { field });
    }
  }
  return record;
}

/**
 * Body parsers are the **same functions** the agent tools use.
 *
 * Duplicating them would let the UI and the agent disagree about a shape (e.g. which fields are
 * defaulted), which is exactly the kind of drift "one operation, two callers" exists to prevent.
 * Parse failures surface as `INVALID_INPUT`, which this layer maps to HTTP 400.
 */
const parseBrickFromBody = parseBrick;
const parseLayerFromBody = parseLayer;

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function writeJson(res: HttpResponseLike, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

/**
 * The single request handler behind the prefix.
 *
 * Order matters: SSE first (it owns the response lifecycle), then route matching, then the 404/405
 * distinction. Every thrown value goes through `toHostErrorBody` + `httpStatusFor`, so the UI sees
 * the same `REVISION_CONFLICT` identity the agent sees rather than a generic 500.
 */
export async function handleRequest(
  req: HttpRequestLike,
  res: HttpResponseLike,
  deps: HttpDispatchDeps,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const { path, query } = parseUrl(typeof req.url === 'string' ? req.url : undefined);

  if (!path.startsWith(API_PREFIX)) {
    writeJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', message: `Unknown route "${path}".`, details: {} });
    return;
  }
  const rest = path.slice(API_PREFIX.length).replace(/^\/+/, '');
  const segments = rest.length === 0 ? [] : rest.split('/');

  const headers = (req as { headers?: Record<string, string | undefined> }).headers;

  // -- SSE: owns the response; never returns until the client disconnects -------------
  if (method === 'GET' && segments.length === 1 && segments[0] === 'events') {
    let streamContext: RouteContext;
    try {
      streamContext = deps.resolve({ query, headers, operation: 'GET /events' });
    } catch (error) {
      writeJson(res, httpStatusFor(error), toHostErrorBody(error));
      return;
    }
    streamEvents(res, streamContext.service, query);
    return;
  }

  // -- process-wide diagnostics (never resolves a workspace; readable when nothing else is) ----
  if (method === 'GET' && segments.length === 1 && segments[0] === 'tool-visibility') {
    const visibility = deps.toolVisibility ?? { toolVisibility: 'degraded', reason: 'plugin did not report visibility' };
    // One read-only process-wide record for every "is this plugin actually wired up?" question:
    // tool visibility (g-012) and the HTTP surface state (g-014) — an observer gets both from one
    // call, and the HTTP state can never be silently missing from it.
    writeJson(res, 200, { ...visibility, http: deps.httpStatus?.() ?? 'unknown' });
    return;
  }

  const table = routeTable();
  const pathMatches = table.filter((route) => matchPattern(route.pattern, segments) !== null);
  if (pathMatches.length === 0) {
    writeJson(res, 404, { ok: false, code: 'ROUTE_NOT_FOUND', message: `Unknown route "${path}".`, details: {} });
    return;
  }
  const route = pathMatches.find((candidate) => candidate.method === method);
  if (route === undefined) {
    writeJson(res, 405, {
      ok: false,
      code: 'METHOD_NOT_ALLOWED',
      message: `Method ${method} not allowed on "${path}"; allowed: ${pathMatches.map((r) => r.method).join(', ')}.`,
      details: {},
    });
    return;
  }

  try {
    const params = matchPattern(route.pattern, segments) ?? {};
    const body = method === 'GET' || method === 'DELETE' ? await safeBody(req) : await readJsonBody(req);
    // The root is a property of the *request*, not of the plugin instance (defect D).
    const context = deps.resolve({ query, headers, operation: `${method} ${path}` });
    const result = await route.handler({ params, query, body, req }, context);
    writeJson(res, 200, result === undefined ? { ok: true } : result);
  } catch (error) {
    writeJson(res, httpStatusFor(error), toHostErrorBody(error));
  }
}

/** `DELETE` with no body is legitimate; only parse when a body was actually sent. */
async function safeBody(req: HttpRequestLike): Promise<unknown> {
  const length = (req as { headers?: Record<string, string | undefined> }).headers?.['content-length'];
  if (length === undefined || length === '0') return {};
  try {
    return await readJsonBody(req);
  } catch {
    return {};
  }
}

/**
 * Open an SSE stream and push domain events until the client goes away.
 *
 * `retry` plus a `hello` frame give the UI a deterministic starting point; every subsequent frame
 * is one `BricksServiceEvent`. The listener is removed on close, so a disconnected UI cannot leak
 * subscriptions into the service.
 */
export function streamEvents(
  res: HttpResponseLike,
  service: BricksService,
  query: Readonly<Record<string, string>> = {},
): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // Proxies (and the browser) buffer without this; SSE then arrives in bursts.
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const send = (event: string, data: unknown): void => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // A write after disconnect is not an error worth propagating.
    }
  };

  send('retry', { ms: 2000 });
  send('hello', { revision: safeRevision(service), brickId: query['brick_id'] ?? null });

  const unsubscribe = service.subscribe((event) => {
    if (query['brick_id'] !== undefined && event.brickId !== null && event.brickId !== query['brick_id']) return;
    send(event.type, event);
  });

  const cleanup = (): void => {
    unsubscribe();
  };
  // Node emits `close` on abort and `finish` on a completed write; subscribe to both defensively
  // (a non-Node `res` shape simply has no `on`, and unsubscribing twice is harmless).
  const emitter = res as { on?: (event: string, listener: () => void) => unknown };
  if (typeof emitter.on === 'function') {
    for (const event of ['close', 'finish']) {
      try {
        emitter.on(event, cleanup);
      } catch {
        // Worst case the subscription lives until the plugin is disposed.
      }
    }
  }
}

function safeRevision(service: BricksService): number {
  try {
    return service.initialized ? service.readBlueprint().revision : 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Observable state of the HTTP surface (g-014).
 *
 * `pending` is the *honest* state of a web profile in the window between `apply` and the moment the
 * web-app row provides `webServer`: the route plan exists but is **not reachable**, so anything that
 * points a human at it (an `approval_route`, a UI link) must say so instead of handing out a URL
 * that answers 404.
 */
export type HttpStatus = 'registered' | 'pending' | 'failed';

export interface HttpRegistration {
  /** Live: `status() === 'registered'`. */
  readonly registered: boolean;
  readonly prefix: string;
  /**
   * Live explanation of the current state (null once registered).
   *
   * While `pending` it says so — a headless profile and a web profile that has not reached the
   * web-app row yet share the *state* but not the *story*, and the message follows the state.
   */
  readonly reason: string | null;
  /** The reason as last decided (raw record, kept for logs and diagnostics). */
  readonly lastReason: string | null;
  /** Live state; changes over time, so callers call it rather than snapshotting it. */
  readonly status: () => HttpStatus;
  /** How many registrations actually happened (idempotence is observable, not assumed). */
  readonly registrations: () => number;
  /** `true` while a retry timer is armed (diagnostics for the timing tests). */
  readonly polling: () => boolean;
  /**
   * How the registration/watch was satisfied: `'immediate'` (webServer was ACTIVE at `apply`),
   * `'service-watch'` (the cordis activation callback fired after `apply`) or `'poll'` (a retry tick
   * found it). Reported so the mechanism that actually ran is visible, not inferred.
   */
  readonly via: () => 'immediate' | 'service-watch' | 'poll' | null;
  /** Stop watching, disarm any timer and unregister (called from the plugin's dispose). */
  readonly stop: () => void;
}

/** Retry cadence: dense first (the web-app race is ~100 ms), then sparse, then give up loudly. */
export interface HttpRetryPolicy {
  /** Delay before retry number `n` (1-based). Returning `null` stops retrying. */
  readonly delay: (attempt: number) => number | null;
}

/** Default policy: 10 x 100 ms, then 20 x 200 ms ⇒ 5 s budget, then `failed`. */
export const DEFAULT_HTTP_RETRY_POLICY: HttpRetryPolicy = {
  delay: (attempt: number) => {
    if (attempt > 30) return null;
    return attempt <= 10 ? 100 : 200;
  },
};

/** Injectable timers so a test never sleeps for real. */
export interface HttpRegistrationOptions {
  readonly log?: (message: string) => void;
  readonly retry?: HttpRetryPolicy;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  /**
   * `false` = this profile can never have a `webServer`: report `failed` immediately and arm
   * nothing (no timer, no watch).
   */
  readonly poll?: boolean;
  /**
   * cordis' `ctx.inject(['webServer'], cb)`; injected for tests. `null` disables the branch, as in a
   * host (or a mock) whose context has no `inject`.
   */
  readonly inject?: Context['inject'] | null | undefined;
}

/**
 * Register the single prefix route, now or as soon as `webServer` is ACTIVE (g-014).
 *
 * **Mechanism (measured, not assumed — see `docs/g-014-http-registration-evidence.md`).**
 * A bare `ctx.get('webServer')` at `apply` is not enough: on the real host the web-app row provides
 * `WebServer` through `Service`'s `ctx.reflect.provide`, and a provider is only published to
 * `ctx.get()` once its fiber is ACTIVE (`reflect._getImpl(name, strict)` skips `state !== 2`). When
 * both rows are applied in the same tick the service is therefore still `undefined` from inside
 * `apply` and becomes visible a macrotask later — which is exactly why the whole surface used to be
 * missing and every route answered 404.
 *
 * Two witnesses are used together:
 * 1. **`ctx.inject(['webServer'], cb)`** — cordis' own activation callback. Probed on the real
 *    cordis + real `WebServer`: the callback fires ~5 ms after the service becomes ACTIVE, one tick
 *    *before* a `setTimeout(0)` poll would see it (`inject-callback → poll-tick-0ms`). Its documented
 *    contract is "notified whenever a dependency changes", which is why registration is idempotent.
 * 2. **A bounded retry loop** (`DEFAULT_HTTP_RETRY_POLICY`, ~100 ms first, `unref()`ed so a CLI
 *    profile can still exit — measured: an `unref()`ed chain does not hold the event loop, a
 *    referenced one does). It exists because the inject branch is *invisible when it never fires*:
 *    the same silent suspension is what a headless profile looks like, so without the loop the
 *    `failed` state (and the log line behind it) could never be reached — the failure this goal is
 *    about. Probed: an `inject` fibre with no provider stays suspended forever, silently.
 *
 * Every path is **fail-loud**: `registered` logs the handover, `pending` says retries are running,
 * and `failed` names the consequence (approval routes unavailable) at error volume.
 *
 * The headless contract is unchanged: nothing registered, nothing thrown, nothing pointed at
 * `process.cwd()`, and — with `poll: false` — no timer armed at all.
 */
export function registerHttp(
  ctx: Context,
  dispatch: HttpDispatchDeps,
  options: HttpRegistrationOptions | ((message: string) => void) = {},
): HttpRegistration {
  // Backwards compatibility: the third argument used to be a bare logger.
  const opts: HttpRegistrationOptions = typeof options === 'function' ? { log: options } : options;
  const log = opts.log ?? (() => {});
  const policy = opts.retry ?? DEFAULT_HTTP_RETRY_POLICY;
  const armTimer =
    opts.setTimeout ??
    ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms);
      // Never hold the process open for a retry loop (a CLI/headless exit must stay prompt).
      (timer as { unref?: () => void }).unref?.();
      return timer;
    });
  const disarmTimer = opts.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let status: HttpStatus = 'pending';
  let reason: string | null = null;
  let via: 'immediate' | 'service-watch' | 'poll' | null = null;
  let registrations = 0;
  let attempt = 0;
  let timer: unknown = null;
  let stopped = false;
  let unregister: (() => void) | null = null;
  let watch: (() => void) | null = null;

  const finish = (next: HttpStatus, why: string | null): void => {
    status = next;
    reason = why;
  };

  /** Release the watch (if any) and the timer; used by `stop()` and after a successful registry. */
  const releaseWatch = (): void => {
    const detach = watch;
    watch = null;
    if (detach === null) return;
    try {
      detach();
    } catch {
      // A host whose watch disposer throws must not break disposal.
    }
  };
  const disarm = (): void => {
    if (timer === null) return;
    disarmTimer(timer);
    timer = null;
  };

  /**
   * One attempt. Returns `true` once `status` is settled (`registered`) or `failed` — the caller
   * must stop trying; `false` means "not yet, keep watching".
   */
  const tryRegister = (source: 'immediate' | 'service-watch' | 'poll'): boolean => {
    if (stopped || status === 'registered') return true;
    if (status === 'failed') return true;
    const webServer = (ctx.get('webServer') as WebServer | undefined) ?? null;
    if (webServer === null || typeof webServer.register !== 'function') return false;
    try {
      const disposer = webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: (req, res) => handleRequest(req, res, dispatch),
      });
      unregister = typeof disposer === 'function' ? disposer : null;
      registrations += 1;
      via = source;
      finish('registered', null);
      // Registration succeeded: nothing left to wait for, so neither witness may keep running.
      disarm();
      releaseWatch();
      const how =
        source === 'immediate'
          ? 'webServer was already active'
          : source === 'service-watch'
            ? 'webServer activated after apply (service watch)'
            : `webServer appeared on retry #${attempt}`;
      log(`dsh-bricks: registered ${API_PREFIX} (REST + SSE); ${how}; User-Only approval routes are live`);
      return true;
    } catch (error) {
      // A throwing register is a real failure: retrying a broken server forever would hide it.
      finish('failed', `registration failed: ${String(error)}`);
      disarm();
      releaseWatch();
      log(
        `dsh-bricks: ERROR webServer registration FAILED for ${API_PREFIX}: ${String(error)}; ` +
          'HTTP surface (blueprint view, SSE, User-Only approval routes) is UNAVAILABLE',
      );
      return true;
    }
  };

  const giveUp = (why: string): void => {
    if (status !== 'pending') return;
    finish('failed', why);
    log(
      `dsh-bricks: ERROR HTTP surface ${API_PREFIX} was never registered (${why}); ` +
        'blueprint view, SSE and every User-Only approval route are UNAVAILABLE — ' +
        'check that this profile runs the web-app row (state is exposed as http.status="failed")',
    );
  };

  const schedule = (): void => {
    if (stopped || status !== 'pending') return;
    const delay = policy.delay(attempt + 1);
    if (delay === null) {
      disarm();
      giveUp(`no webServer became available after ${attempt} retries`);
      return;
    }
    timer = armTimer(() => {
      timer = null;
      attempt += 1;
      if (tryRegister('poll')) return;
      schedule();
    }, delay);
  };

  const startWatching = (): void => {
    const inject = opts.poll === false ? null : (opts.inject !== undefined ? opts.inject : ctx.inject);
    if (typeof inject !== 'function') return;
    try {
      // cordis re-runs this body on every dependency change; `tryRegister` is idempotent, so a
      // second activation can never create a second route (asserted by the g-014 suite).
      const fiber = inject.call(ctx, ['webServer'] as never, (() => {
        tryRegister('service-watch');
      }) as never) as { dispose?: () => void; then?: unknown } | undefined;
      if (fiber !== undefined && fiber !== null) {
        watch = () => {
          const dispose = fiber.dispose;
          if (typeof dispose === 'function') dispose.call(fiber);
        };
        if (typeof fiber.then === 'function') (fiber as PromiseLike<unknown>).then?.(undefined, () => {});
      }
    } catch {
      // A context without a working `inject` simply falls back to the retry loop below.
    }
  };

  // 1. Immediate: the service is already there (web profile loaded after the web-app row).
  if (tryRegister('immediate')) return view();

  // 2. This profile can never have one (CLI/headless): say so now, arm nothing.
  if (opts.poll === false) {
    finish('failed', 'no webServer in this profile (headless)');
    log(`dsh-bricks: HTTP surface disabled: no webServer in this profile (headless); tools and prompts are unaffected`);
    return view();
  }

  // 3. The real race: watch the service activation and, until one of the two witnesses lands,
  //    retry. Log the pending state loudly — this is the window in which approval routes 404.
  log(
    `dsh-bricks: HTTP surface PENDING — no active webServer at apply; watching for its activation ` +
      `(approval routes are UNAVAILABLE until it registers)`,
  );
  startWatching();
  schedule();
  return view();

  function view(): HttpRegistration {
    return {
      get registered() {
        return status === 'registered';
      },
      prefix: API_PREFIX,
      get lastReason() {
        return reason;
      },
      get reason() {
        if (status === 'registered') return null;
        return reason ?? (status === 'pending' ? 'waiting for the webServer service to activate' : 'not registered');
      },
      status: () => status,
      registrations: () => registrations,
      polling: () => timer !== null || watch !== null,
      via: () => via,
      stop: () => {
        stopped = true;
        disarm();
        releaseWatch();
        const disposer = unregister;
        unregister = null;
        if (disposer !== null && status === 'registered') {
          try {
            disposer();
          } catch {
            // Unregistering during unload must not throw.
          }
        }
      },
    };
  }
}

/** Exported for the route-inventory test: every (method, path) pair this module serves. */
export function describeRoutes(): readonly { readonly method: string; readonly path: string }[] {
  return [
    ...routeTable().map((route) => ({
      method: route.method,
      path: `${API_PREFIX}/${route.pattern.join('/')}`,
    })),
    { method: 'GET', path: `${API_PREFIX}/events` },
    { method: 'GET', path: `${API_PREFIX}/tool-visibility` },
  ];
}

/** The User-Only routes, as data, so a test can assert they are exactly these and no others. */
export const USER_ONLY_ROUTES: readonly { readonly method: string; readonly path: string }[] = [
  { method: 'POST', path: `${API_PREFIX}/proposals/:id/approve` },
  { method: 'POST', path: `${API_PREFIX}/proposals/:id/reject` },
  { method: 'POST', path: `${API_PREFIX}/bricks/:id/write-guard` },
  { method: 'POST', path: `${API_PREFIX}/bricks/:id/publish/approve` },
  { method: 'POST', path: `${API_PREFIX}/bricks/:id/publish/reject` },
  { method: 'PUT', path: `${API_PREFIX}/config` },
];

export type { Actor };
