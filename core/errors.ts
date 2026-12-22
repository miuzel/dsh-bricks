/**
 * Structured error vocabulary for the dsh-bricks domain engine.
 *
 * Every rejection path in `machine` / `events` / `storage` / `sync` / `guard` throws a
 * {@link BricksError} carrying a *stable* machine-readable code plus a `details` bag, so that
 * the Host layer (Phase 2) can map failures onto HTTP statuses / tool error payloads without
 * string matching, and so tests can assert rejection identity precisely.
 *
 * Invariant: a thrown `BricksError` always means *zero side effects* — callers validate and
 * throw before any `writeFileSync` / `appendFileSync` / rename happens.
 */

export const BRICKS_ERROR_CODES = [
  'INVALID_TRANSITION',
  'REVISION_CONFLICT',
  'VALIDATION_FAILED',
  'INVALID_INPUT',
  'CONTRACT_NOT_FROZEN',
  'CONTRACT_HASH_MISMATCH',
  'PROPOSAL_REQUIRED',
  'PROPOSAL_NOT_FOUND',
  'PROPOSAL_NOT_PENDING',
  'PROPOSAL_CONFLICT',
  'UNAUTHORIZED_ACTOR',
  'WRITE_GUARD_DENIED',
  'EXTERNAL_SYNC_ERROR',
  'GIT_UNAVAILABLE',
  'EVENT_LOG_CORRUPT',
  'MOCK_NOT_FOUND',
  'LOCK_TIMEOUT',
  'LEGACY_LAYOUT',
] as const;

export type BricksErrorCode = (typeof BRICKS_ERROR_CODES)[number];

export type ErrorDetails = Readonly<Record<string, unknown>>;

export class BricksError extends Error {
  readonly code: BricksErrorCode;
  readonly details: ErrorDetails;

  constructor(code: BricksErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = 'BricksError';
    this.code = code;
    this.details = details;
  }

  /** Plain-JSON projection safe to hand to an HTTP/tool boundary. */
  toJSON(): { code: BricksErrorCode; message: string; details: ErrorDetails } {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isBricksError(value: unknown): value is BricksError {
  return value instanceof BricksError;
}

/** Build (but do not throw) a {@link BricksError}. Handy for tests and for `throw makeBricksError(...)`. */
export function makeBricksError(
  code: BricksErrorCode,
  message: string,
  details?: ErrorDetails,
): BricksError {
  return new BricksError(code, message, details ?? {});
}
