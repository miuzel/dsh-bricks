/**
 * Error translation between the domain engine's stable error vocabulary and the two host surfaces
 * (Agent tools and HTTP routes).
 *
 * The core guarantees (DESIGN.md §4.1): every rejection is a {@link BricksError} with a stable
 * `code` and a `details` bag, thrown **before** any side effect. The host must therefore never
 * string-match messages — it switches on `code`. This module is that single switch, so the tool
 * layer and the HTTP layer can never disagree about what a rejection means.
 *
 * @module host/errors
 */

import { BricksError, isBricksError, type BricksErrorCode } from '../core/errors.ts';

/** JSON body returned by every failed route / tool call. */
export interface HostErrorBody {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

/**
 * Core code -> HTTP status.
 *
 * The mapping follows the *rejection semantics* rather than the entity: CAS and lifecycle conflicts
 * are `409` (client must re-read before retrying), unauthenticated user-only gates are `403`,
 * missing entities `404`, malformed input `400`, and a violated gate that is merely a precondition
 * (`CONTRACT_NOT_FROZEN`, `PROPOSAL_REQUIRED`) is `409` too — the request was understood and is
 * refused until the caller changes the project state, not the request.
 */
export const HTTP_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  INVALID_INPUT: 400,
  VALIDATION_FAILED: 400,
  INVALID_TRANSITION: 409,
  REVISION_CONFLICT: 409,
  CONTRACT_NOT_FROZEN: 409,
  CONTRACT_HASH_MISMATCH: 409,
  PROPOSAL_REQUIRED: 409,
  LOCK_TIMEOUT: 503,
  EVENT_LOG_CORRUPT: 500,
  EXTERNAL_SYNC_ERROR: 502,
  GIT_UNAVAILABLE: 503,
  MOCK_NOT_FOUND: 404,
  PROPOSAL_NOT_FOUND: 404,
  PROPOSAL_NOT_PENDING: 409,
  // A real content conflict (the proposal would overwrite newer work on the entities it changes):
  // understood and refused until the user rejects + resubmits, exactly like a CAS conflict.
  PROPOSAL_CONFLICT: 409,
  UNAUTHORIZED_ACTOR: 403,
  WRITE_GUARD_DENIED: 403,
  // g-026: the project is still on the pre-g-026 layout (`.dsh-brick-project/`); migrate first.
  LEGACY_LAYOUT: 409,
};

/** Errors the host itself raises (not produced by the engine). */
export type HostErrorCode =
  | 'NOT_APPROVED_BY_USER'
  | 'NOT_INITIALIZED'
  | 'ROUTE_NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'WEB_SERVER_UNAVAILABLE'
  | 'HOST_CAPABILITY_MISSING'
  | 'HOST_WORKSPACE_UNRESOLVED'
  | 'MODEL_SELECTION_UNAVAILABLE'
  | 'AGENT_PRESET_UNAVAILABLE'
  | 'TOOL_NOT_ACTIVATED'
  | 'MASTER_ALREADY_CLAIMED'
  | 'BAD_JSON';

const HOST_STATUS_BY_CODE: Readonly<Record<HostErrorCode, number>> = {
  NOT_APPROVED_BY_USER: 403,
  NOT_INITIALIZED: 409,
  ROUTE_NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  WEB_SERVER_UNAVAILABLE: 503,
  HOST_CAPABILITY_MISSING: 501,
  // No workspace context means the request is refused, not that the server is broken.
  HOST_WORKSPACE_UNRESOLVED: 409,
  // The profile cannot name a model: a state the operator must fix, discovered before any session
  // is created. 409 (project/deploy state), not 400 (the request was well-formed).
  MODEL_SELECTION_UNAVAILABLE: 409,
  // Same shape as the model route (g-018): a deployment fact discovered *before* a session exists,
  // not a malformed request. 409 keeps it out of the 400 "your input was wrong" bucket.
  AGENT_PRESET_UNAVAILABLE: 409,
  // A tool nobody was granted is a refusal of authority, not a missing server capability.
  TOOL_NOT_ACTIVATED: 403,
  // g-024: another session already holds the exclusive Master binding; the caller cannot take it
  // over by claiming. A project-state conflict (409), not malformed input.
  MASTER_ALREADY_CLAIMED: 409,
  BAD_JSON: 400,
};

/** A host-raised rejection; mirrors `BricksError`'s shape so callers handle one type. */
export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: HostErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'HostError';
    this.code = code;
    this.details = details;
  }
}

export function isHostError(value: unknown): value is HostError {
  return value instanceof HostError;
}

// ---------------------------------------------------------------------------
// Host (English, upstream) error -> readable, actionable message
// ---------------------------------------------------------------------------

/**
 * One known upstream failure: what it means, why it is fatal, and what the operator can do.
 *
 * `message` is **human-only**: it says what happened and what to do, and never carries the upstream
 * text. The upstream text is still preserved — in {@link HostErrorTranslation.upstream}, which the
 * error body exposes as `details.upstream` — so nothing is lost for diagnosis, but a Master reading
 * `message` never meets `` agent "..." has no provider/model `` or a gateway
 * `[{"code":"custom","path":["next-turn",0]}]`, neither of which tells them what to change.
 */
export interface HostErrorTranslation {
  /** Stable, human-facing category (not passed to the model as a `code`). */
  readonly kind: 'model-selection' | 'session-corrupt';
  /** Readable sentence for the user; contains no upstream/gateway text. */
  readonly message: string;
  /** Concrete next step for the operator / Master. */
  readonly hint: string;
  /** The original upstream text, byte for byte. Exposed as `details.upstream`. */
  readonly upstream: string;
}

/** `` agent "<id>" has no provider/model: ... `` — the loop's `preStep` refusal. */
const NO_PROVIDER_MODEL = /has no provider\/model/i;
/**
 * A stored session that fails projection/restore (`dsh-session-query`).
 *
 * Two shapes reach us: the plain `failed to project session "<id>": ...` and the gateway's
 * wrap-around-`Invalid input` variety, where a JSON array such as
 * `[{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]` is the *cause*. The second
 * shape is what the UI shows verbatim today, so it is matched on its own too.
 */
const SESSION_CORRUPT = /failed to project session|is corrupt|"path":\s*\["next-turn"/i;

/**
 * Translate a known upstream host failure into readable text.
 *
 * Returns `null` for everything else: unknown errors keep their original message (see
 * {@link toHostErrorBody}) rather than being force-fitted into this table.
 */
export function translateHostError(error: unknown): HostErrorTranslation | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  if (message === null) return null;

  if (NO_PROVIDER_MODEL.test(message)) {
    return {
      kind: 'model-selection',
      message:
        'The supervisor session was created without a model route, so its first turn could not start.',
      hint:
        'dsh-bricks must pass agentOptions {provider, model} to ctx.agents.create/resume, read from ctx.agentDefaultModel. ' +
        'Check that the profile composes @deepseek-ai/dsh-agent-default-model with a valid provider/model, then re-bind.',
      upstream: message,
    };
  }

  if (SESSION_CORRUPT.test(message)) {
    return {
      kind: 'session-corrupt',
      message:
        "This session's stored history cannot be replayed. " +
        'The event log is intact on disk; the projection step rejected one recorded entry.',
      hint:
        'A session written before the model-route fix has a first-turn error and no usable projection. ' +
        'Clear that session (delete its folder under ~/.dsh/sessions/<project>/<sessionId>/) and re-run ' +
        'brick_bind_supervisor + brick_dispatch_directive to start a clean one.',
      upstream: message,
    };
  }

  return null;
}

/**
 * Recognise a domain rejection structurally rather than only by `instanceof`.
 *
 * `isBricksError` is an identity check, which is right for a single module graph but silently
 * false for a `BricksError` produced by a second copy of the engine (bundled + source, or two
 * plugin instances). Without the structural fallback such an error would be misreported as
 * `INTERNAL_ERROR` with status 500, hiding a legitimate `REVISION_CONFLICT`/`CONTRACT_NOT_FROZEN`
 * from both the agent and the UI. The discriminant is the `name` tag the engine sets.
 */
export function asBricksError(error: unknown): BricksError | null {
  if (isBricksError(error)) return error;
  if (
    error instanceof Error &&
    error.name === 'BricksError' &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    return error as BricksError;
  }
  return null;
}

/**
 * Convert any thrown value into the error body both surfaces return.
 *
 * Unknown exceptions are deliberately reported as `INTERNAL_ERROR` with the original message: the
 * agent/human still needs the diagnostic, but the host must not pretend a bug is a domain rejection.
 *
 * Known upstream host failures get one extra pass through {@link translateHostError} first (g-015):
 * `message` becomes a human sentence, an actionable `hint` is added, and the original upstream text
 * moves to `details.upstream`. Otherwise a Master would read
 * `[{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]` in the message field and
 * have no idea what to do (g-015 att-006 review: criterion ④ was unmet while the raw text stayed in
 * `message`). Nothing is discarded: `details.upstream` carries the original verbatim.
 */
export function toHostErrorBody(error: unknown): HostErrorBody {
  const bricks = asBricksError(error);
  if (bricks !== null) {
    return {
      ok: false,
      code: bricks.code,
      message: bricks.message,
      details: bricks.details ?? {},
    };
  }
  if (isHostError(error)) {
    return { ok: false, code: error.code, message: error.message, details: error.details };
  }
  const translated = translateHostError(error);
  if (translated !== null) {
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: translated.message,
      details: { kind: translated.kind, hint: translated.hint, upstream: translated.upstream },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, code: 'INTERNAL_ERROR', message, details: {} };
}

export function httpStatusFor(error: unknown): number {
  const bricks = asBricksError(error);
  if (bricks !== null) return HTTP_STATUS_BY_CODE[bricks.code] ?? 500;
  if (isHostError(error)) return HOST_STATUS_BY_CODE[error.code] ?? 500;
  return 500;
}

/**
 * Narrow a thrown value to a `BricksError` carrying exactly `code`; used by tests and by callers
 * that branch on a specific gate (e.g. `REVISION_CONFLICT` gets a tailored hint).
 */
export function isCode(error: unknown, code: BricksErrorCode): error is BricksError {
  return asBricksError(error)?.code === code;
}
