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
  UNAUTHORIZED_ACTOR: 403,
  WRITE_GUARD_DENIED: 403,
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
  | 'TOOL_NOT_ACTIVATED'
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
  // A tool nobody was granted is a refusal of authority, not a missing server capability.
  TOOL_NOT_ACTIVATED: 403,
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
