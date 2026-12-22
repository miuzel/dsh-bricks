/**
 * `host/activation.ts` — when does a session become a **bricks-master**?
 *
 * Target §A: a session that has *not* loaded the `dsh-bricks-master` skill must not see a single
 * `brick_*` tool. Activation is therefore a per-Agent fact, not a plugin-load fact.
 *
 * **Why a gate inside the tool body, on top of a per-Agent registry.** The host offers two
 * mechanisms, and they answer different halves of the same question:
 *
 * 1. `AgentToolRegistry.set(agent, names)` controls *visibility* — which tools appear in the
 *    prompt's tool catalogue. This is what the user experiences ("the tools are not there").
 * 2. A check inside `execute` controls *authority* — a tool call that comes from a session that is
 *    not activated is refused even if a stale catalogue or a hand-written request reaches it.
 *
 * Visibility alone would be a UI promise; authority alone would still advertise 22 tools to every
 * session (exactly the reported defect). Both are enforced here, from one predicate, so they cannot
 * drift apart.
 *
 * **Activation signals** (verified against the installed host, `0.2.x`):
 *
 * - `tools/result` with `exec.name === 'skill'` and a non-error result whose `name` argument is
 *   `dsh-bricks-master` — the model loaded the skill through the `skill` tool.
 * - `session/event` `user/message` whose `source.kind === 'skill-invocation'` and
 *   `source.name === 'dsh-bricks-master'` — the host itself injected the skill body because the user
 *   typed `/dsh-bricks-master`. (This is the durable path: `dsh-tool-document` uses the same two.)
 * - `agent/created` restoration — a *resumed* session re-derives activation from its recorded
 *   request tools, so reloading the page does not strip the tools from a live master.
 *
 * Note on `invokedSkillNames(messages)`: the host's own helper scans user messages for `/name`
 * gestures. It is not used here because it is private to `dsh-tool-skill` and it answers the *user
 * gesture* question, not the *skill was actually loaded* question. The two source-based signals above
 * are strictly stronger and are what actually matter for gating.
 *
 * @module host/activation
 */

import type { ActivationSignal, AgentLike, Context } from './types.ts';

/** The skill whose load makes a session a bricks-master. */
export const MASTER_SKILL_NAME = 'dsh-bricks-master';

/** Why a session counts as activated; useful in diagnostics and in test failures. */
export type ActivationReason = 'skill-tool' | 'skill-invocation' | 'restored';

/**
 * Per-Agent activation ledger.
 *
 * Keyed by the Agent object (not the session id) on purpose: an Agent identity is what the tool
 * registry gates on, and two live Agents must never share an activation just because a session id
 * was reused after a resume.
 *
 * Activation is a **transition**: a listener is told about `(agent, reason)` exactly once per Agent,
 * on the call where it first became activated (`isNew`). The store of "which Agents loaded the
 * skill" is not the same thing as "which Agents were granted a tool surface" (g-024): the grant
 * decision, the roster check and the notice live with the listener in `host/index.ts`, and a
 * re-trigger/reload tells an already-activated Agent nothing.
 */
export class ActivationRegistry {
  private readonly activated = new Map<AgentLike, ActivationReason>();
  private readonly listeners = new Set<
    (agent: AgentLike, reason: ActivationReason, info: ActivationSignal) => void
  >();

  /**
   * Record activation; returns whether this call was the transition (so callers publish once).
   *
   * Listeners hear **every** `activate` attempt, with `isNew` telling them whether it was the
   * transition. Re-triggers/reloads must not be conflated with a first activation.
   */
  activate(agent: AgentLike | undefined, reason: ActivationReason, signal: { readonly inStep?: boolean } = {}): boolean {
    if (agent === undefined || agent === null) return false;
    const isNew = !this.activated.has(agent);
    if (isNew) this.activated.set(agent, reason);
    for (const listener of [...this.listeners]) {
      try {
        // g-034: `inStep` tells the notice router whether this activation happened inside an
        // `agent/pre-step` waterfall (the running model may settle on a final answer in that same
        // step) or after the step's pre-step (a tool result / session observation: the model's next
        // action is a tool call, so next-step context is read).
        listener(agent, reason, { isNew, inStep: signal.inStep });
      } catch {
        // A listener failure must not un-activate the session it was told about.
      }
    }
    return isNew;
  }

  isActivated(agent: AgentLike | undefined): boolean {
    return agent !== undefined && agent !== null && this.activated.has(agent);
  }

  reasonOf(agent: AgentLike | undefined): ActivationReason | null {
    if (agent === undefined || agent === null) return null;
    return this.activated.get(agent) ?? null;
  }

  /** Drop an Agent's activation (called on `agent/disposed` so the map cannot grow unbounded). */
  forget(agent: AgentLike): void {
    this.activated.delete(agent);
  }

  /** Visit every activated Agent (used to keep the tool roster in step with the bindings). */
  forEach(listener: (agent: AgentLike, reason: ActivationReason) => void): void {
    for (const [agent, reason] of [...this.activated]) {
      try {
        listener(agent, reason);
      } catch {
        // One bad entry must not stop the rest of the roster from being maintained.
      }
    }
  }

  onActivate(
    listener: (agent: AgentLike, reason: ActivationReason, info: ActivationSignal) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get size(): number {
    return this.activated.size;
  }
}

/**
 * Read the tools a session's last request declared, as recorded in its header.
 *
 * This is the resume path: the request header is durable, so a reloaded master page can re-derive
 * "this session had brick tools" without trusting anything volatile. An absent header (a fresh
 * session) simply means "not restored", never "not allowed".
 */
export function declaredToolNames(agent: AgentLike | undefined): readonly string[] {
  if (agent === undefined || agent === null) return [];
  const session = agent.session as
    | { requestHeader?: () => unknown; header?: unknown }
    | undefined;
  if (session === undefined || session === null) return [];
  let header: unknown;
  try {
    header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
  } catch {
    return [];
  }
  const tools = (header as { readonly tools?: unknown } | null | undefined)?.tools;
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const entry of tools) {
    if (typeof entry === 'object' && entry !== null && typeof (entry as { name?: unknown }).name === 'string') {
      names.push((entry as { name: string }).name);
    }
  }
  return names;
}

/** The `skill` tool's result payload, narrowed without trusting the model's arguments. */
export function skillNameFromResult(args: unknown, result: unknown): string | null {
  const source = result as { readonly name?: unknown } | null | undefined;
  if (source !== null && source !== undefined && typeof source.name === 'string') return source.name;
  const input = args as { readonly name?: unknown } | null | undefined;
  if (input !== null && input !== undefined && typeof input.name === 'string') return input.name;
  return null;
}

/**
 * Wire the three activation signals onto the plugin context.
 *
 * Returns the disposers so plugin unload leaves no listener behind. Every listener is defensive:
 * activation is a convenience for the model, and a malformed event must never break a session.
 */
export function registerActivation(
  ctx: Context,
  registry: ActivationRegistry,
  log: (message: string) => void = () => {},
): () => void {
  const disposers: (() => void)[] = [];
  const keep = (off: unknown): void => {
    if (typeof off === 'function') disposers.push(off as () => void);
  };

  // 1. The `skill` tool loaded dsh-bricks-master.
  try {
    keep(
      ctx.on('tools/result', ((exec: { readonly name?: unknown; readonly agent?: AgentLike; readonly arguments?: unknown }, result: unknown) => {
        if (exec?.agent === undefined) return;
        if (exec.name !== 'skill') return;
        const isError = (result as { readonly isError?: unknown } | null | undefined)?.isError === true;
        if (isError) return;
        if (skillNameFromResult(exec.arguments, result) !== MASTER_SKILL_NAME) return;
        // A tool result settles *during* a running step, after its pre-step; the model continues
        // with another model call. Marked `inStep: false` (g-034) so the notice takes the
        // next-step-context path without forcing an extra step.
        registry.activate(exec.agent, 'skill-tool', { inStep: false });
      }) as never),
    );
  } catch (error) {
    log(`activation: tools/result unavailable (${String(error)})`);
  }

  // 2. The user's `/dsh-bricks-master` gesture made the host inject the skill body.
  try {
    keep(
      ctx.on('session/event', ((session: { id?: string }, event: { type: string; data?: Record<string, unknown> }) => {
        if (event?.type !== 'user/message') return;
        const sessionId = typeof session?.id === 'string' ? session.id : null;
        if (sessionId === null) return;
        const data = event.data ?? {};
        // The host delivers the message either bare or wrapped in `message`; both are checked.
        const source = (data['source'] ?? (data['message'] as { readonly source?: unknown } | undefined)?.source) as
          | { readonly kind?: unknown; readonly name?: unknown }
          | undefined;
        if (source === undefined || source === null) return;
        if (source.kind !== 'skill-invocation') return;
        if (source.name !== MASTER_SKILL_NAME) return;
        // Observed on the session log: the host already committed the `user/message` the gesture
        // produced, so this fires after the step's pre-step too (g-034).
        registry.activate(liveAgentOf(ctx, sessionId), 'skill-invocation', { inStep: false });
      }) as never),
    );
  } catch (error) {
    log(`activation: session/event unavailable (${String(error)})`);
  }

  // 3. `agent/pre-step` — activate *as early as the host lets a plugin act on a step* (g-013).
  //
  // This is the earliest hook available, but it is **not** early enough to change the step being
  // prepared: `dsh-agent-loop`'s `preStep()` captures `ToolStep.capture(...)` and calls
  // `systemPrompt.assemble({ ..., toolStep })` *before* it dispatches this waterfall (verified in
  // `scripts/probe-pre-step-order.mjs`, which reproduces the exact ordering against the installed
  // host and greps the shipped bundle for it). So a `set()` performed here lands in the **next** step.
  //
  // What it still buys: activation happens while the turn is being prepared rather than one tool
  // round-trip later, so the very next model step already declares the tools. The accompanying
  // model-visible notice (see `noteActivationTiming` in `host/index.ts`) tells the model not to
  // retry a `brick_*` call inside the step that carried the gesture.
  try {
    keep(
      ctx.on('agent/pre-step', (async (
        payload: { readonly agent?: AgentLike; readonly messages?: readonly UserMessageLike[] },
        next: () => Promise<unknown>,
      ): Promise<unknown> => {
        const agent = payload.agent;
        if (agent !== undefined && !registry.isActivated(agent)) {
          const source = gestureIn(payload.messages ?? []);
          // Inside the pre-step waterfall: the step's inbox batch is already claimed and its tool
          // catalogue frozen. The notice can only be read by the next step — and only if the model
          // continues; g-034 routes this case to `steer` (see `noteActivationTiming`).
          if (source !== null) registry.activate(agent, source, { inStep: true });
        }
        // Never swallow the step: this listener observes and records, it does not decide.
        return next();
      }) as never),
    );
  } catch (error) {
    log(`activation: agent/pre-step unavailable (${String(error)})`);
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // Disposal must never throw during plugin unload.
      }
    }
  };
}

/** The minimal message shape read from a `pre-step` payload. */
interface UserMessageLike {
  readonly role?: unknown;
  readonly content?: unknown;
  readonly source?: unknown;
}

/**
 * Recognize a master-skill gesture in one step's incoming messages.
 *
 * Two signals, both belonging to the *user message* that triggered this step:
 *
 * - `source.kind === 'skill-invocation'` with `source.name === MASTER_SKILL_NAME` — the host injected
 *   the skill body because the user typed `/dsh-bricks-master`;
 * - a text block that *is* the bare gesture `/dsh-bricks-master [args]` — the same input before the
 *   host has classified it, so activation does not depend on that classification landing first.
 *
 * Returns `null` for any other message; a malformed message is simply not a gesture.
 */
export function gestureIn(messages: readonly UserMessageLike[]): ActivationReason | null {
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    const source = message.source as { readonly kind?: unknown; readonly name?: unknown } | undefined;
    if (source !== undefined && source !== null) {
      if (source.kind === 'skill-invocation' && source.name === MASTER_SKILL_NAME) return 'skill-invocation';
    }
    const content = message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = (block as { readonly type?: unknown; readonly text?: unknown } | null | undefined);
      if (text === null || text === undefined || text.type !== 'text' || typeof text.text !== 'string') continue;
      // The gesture must be the *whole* input: `/dsh-bricks-master` optionally followed by arguments.
      if (/^\s*\/dsh-bricks-master(?:\s[\s\S]*)?$/.test(text.text)) return 'skill-invocation';
    }
  }
  return null;
}

/** `ctx.agents.get(id)` without throwing when the registry is absent. */
export function liveAgentOf(ctx: Context, sessionId: string): AgentLike | undefined {
  const agents = ctx.get('agents') as { get?(id: never): AgentLike | undefined } | undefined;
  if (agents === undefined || agents === null || typeof agents.get !== 'function') return undefined;
  try {
    return agents.get(sessionId as never);
  } catch {
    return undefined;
  }
}
