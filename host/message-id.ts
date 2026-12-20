/**
 * `host/message-id.ts` — the one place that mints `UserMessage` identities (g-015).
 *
 * **Why a module instead of an inline template at each call site.** A follow-up written into a
 * session's inbox is re-validated on every replay: `dsh-session-format`'s `messageValue` requires
 * exactly `{ id, role, content, source }` with a **non-empty `id`**, and a message missing one is
 * written successfully but can never be read back (`failed to project session … Invalid input`).
 * Three producer sites each forgot it once, because each one built its own literal. Making
 * `UserMessage.id` required catches a *new* producer at `tsc`; this module keeps the existing ones
 * honest about the second half of the contract:
 *
 * - **unique within a session** — `Inbox.locate`/`remove` address a message by `id`, so a duplicate
 *   makes a later removal retire the wrong message. The host does not enforce global uniqueness, so
 *   the namespace is the producer's job: `<producer>:<sessionId>:<discriminator>`.
 * - **deterministic** — a redelivery of the same event must produce the same id to be addressable.
 *
 * The `sessionId` segment is **encoded**, not embedded: a session id is host-supplied text (a brick
 * session is `brick-<uuid>`, but the harness and other hosts use arbitrary strings), and an id
 * containing `:` would make `parseMessageId` ambiguous — two sessions could then mint the same id.
 *
 * @module host/message-id
 */

/**
 * Namespace prefix per producer.
 *
 * Kept as a closed union so a producer cannot quietly invent a fourth spelling; the values match the
 * `source.kind` tags the UI groups messages by.
 */
export type MessageIdProducer =
  /** `brick_dispatch_directive` wake-up (the directive itself is the discriminator). */
  | 'dsh-bricks-directive'
  /** `notifyMaster` — user approvals/rejections on the HTTP surface. */
  | 'dsh-bricks-user-decision'
  /** The "your tools appear next step" notice after `dsh-bricks-master` activates. */
  | 'dsh-bricks-activation-notice'
  /** g-029: the idle-Master wake-up about unconsumed supervisor reports. */
  | 'dsh-bricks-report-notice';

/** Separator between the three segments. Never appears inside an encoded segment. */
const SEPARATOR = ':';

/**
 * Percent-escape everything outside an unambiguous slug: `encodeURIComponent` keeps `:`, `,`, `+`,
 * `*`, `!`, `'`, `(`, `)`, `~` and `-` as-is, but `:` is exactly the separator, so it is escaped
 * explicitly afterwards.
 */
function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/:/g, '%3A');
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // A malformed escape is not a parser error worth throwing over: the id is still unique text.
    return value;
  }
}

/**
 * Mint the id for one follow-up message: `<producer>:<sessionId>:<discriminator>`.
 *
 * `discriminator` must be stable for the message and unique within the session (a directive id, a
 * monotonically increasing notification sequence, ...). An empty discriminator is refused rather
 * than silently producing a degenerate `producer:session:` id that a second call could repeat.
 */
export function makeMessageId(producer: MessageIdProducer, sessionId: string, discriminator: string): string {
  if (sessionId.length === 0) throw new Error('makeMessageId: a session id is required for a session-unique message id');
  if (discriminator.length === 0) throw new Error('makeMessageId: a discriminator is required for a session-unique message id');
  return [producer, encodeSegment(sessionId), encodeSegment(discriminator)].join(SEPARATOR);
}

/** Split an id minted by {@link makeMessageId}; `null` when it is not one of ours. */
export function parseMessageId(
  id: string,
): { readonly producer: string; readonly sessionId: string; readonly discriminator: string } | null {
  const parts = id.split(SEPARATOR);
  if (parts.length !== 3) return null;
  const [producer, sessionId, discriminator] = parts as [string, string, string];
  if (producer.length === 0 || sessionId.length === 0 || discriminator.length === 0) return null;
  return { producer, sessionId: decodeSegment(sessionId), discriminator: decodeSegment(discriminator) };
}

/**
 * A per-process monotonic sequence, the discriminator for producers whose message has no natural
 * identity (a notification, a notice).
 *
 * Why a counter and not `randomUUID()`: the id must be **traceable**. `dsh-bricks-user-decision:…:17`
 * says "the 17th decision notice this process delivered to that session" and is reproducible in a
 * test; a UUID says nothing and cannot be asserted on. Uniqueness is per process, and ids only need
 * to be unique within one session's inbox, which a single process owns.
 */
export function createMessageSequence(): () => number {
  let next = 0;
  return () => {
    next += 1;
    return next;
  };
}
