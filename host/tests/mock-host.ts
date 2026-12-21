/**
 * Mock Host — an in-memory implementation of the DSH host services the plugin consumes.
 *
 * **What this proves, and what it does not.** These stubs implement the same interfaces declared in
 * `host/types.ts` (transcribed from the verified host packages), so the suite proves that the host
 * layer is *self-consistent*, honours the documented semantics (guard monotonicity, `session/event`
 * delivery, `followup` wake-up, agent-scoped registration) and enforces its own gates. It does **not**
 * prove parity with a real DSH 0.2.3-alpha.2 process — that is g-006 integration work. Any claim to
 * the contrary would be dishonest, so the limitation is stated here rather than buried.
 *
 * The stubs are deliberately strict in the places where laziness would hide bugs:
 *
 * - `tools.register` records definitions per *scope* and rejects duplicate names within a scope, so
 *   "the report tool exists only on the bound supervisor session" is observable rather than assumed.
 * - `tools.guard` mirrors the real *monotonic* contract: a denial cannot be undone by a later guard.
 * - `webServer.register` records routes and provides a real request dispatcher against fake
 *   Incoming/Outgoing message objects, so the HTTP layer is exercised end to end (including SSE).
 * - `agents.followup` records the message, so "dispatch wakes the supervisor exactly once" is a
 *   countable assertion.
 *
 * @module host/tests/mock-host
 */

import { EventEmitter } from 'node:events';
import type {
  AgentHandle,
  AgentLike,
  AgentDefaultModel,
  AgentDefaultModelSelection,
  AgentPresetResolution,
  AgentPresets,
  AgentOptions,
  AgentRegistry,
  AgentSetup,
  ContentBlock,
  Context,
  CreateAgentOptions,
  HttpRequestLike,
  HttpResponseLike,
  PromptContext,
  PromptSection,
  ResumeAgentOptions,
  Session,
  SessionId,
  SessionTitleService,
  SessionTitleSnapshot,
  SkillRegistration,
  SystemPromptService,
  ToolDefinition,
  ToolExecution,
  ToolsService,
  UserMessage,
  WebRoute,
  WebServer,
  Workspace,
  WorkspaceId,
  WorkspaceRegistry,
} from '../types.ts';

// ---------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------

export interface RecordedCall {
  readonly scope: string;
  readonly tool: ToolDefinition;
}

/** Collects a scoped tool registry: scope label -> definitions in registration order. */
export class MockTools implements ToolsService {
  readonly calls: RecordedCall[] = [];
  readonly guards: ((execution: ToolExecution) => string | { reason: string } | undefined)[] = [];
  private readonly byScope = new Map<string, Map<string, ToolDefinition>>();
  /**
   * Included registries, exactly as `ctx.tools.include(registry)` works on the real host: their
   * entries reach every scope, and a registry that gates per Agent decides which of its own names an
   * Agent resolves.
   */
  private readonly includes: {
    getAll(agent?: AgentLike): readonly ToolDefinition[];
    get(name: string, agent?: AgentLike): ToolDefinition | undefined;
  }[] = [];

  /**
   * Scope label -> Agent object, so an `agent:<id>` scope can be resolved to the identity the
   * per-Agent registry keys its grants on (the real host does this with cordis scope keys).
   */
  readonly agentsByScope = new Map<string, AgentLike>();

  /**
   * Tool names registered **directly on a scope** (excluding included registries).
   *
   * This is the surface a global registration would create, and it is the one the target §A defect
   * actually produced: `apply()` calling `ctx.tools.register()` for all 23 tools. Included per-Agent
   * registries are deliberately excluded here — their entries are granted, not registered on the
   * plugin layer.
   */
  ownNamesIn(scope = GLOBAL_SCOPE): readonly string[] {
    return [...(this.byScope.get(scope)?.keys() ?? [])];
  }

  /** Every scope label that holds a direct registration. */
  scopesWithRegistrations(): readonly string[] {
    return [...this.byScope.entries()].filter(([, bucket]) => bucket.size > 0).map(([scope]) => scope);
  }

  /** Register the Agent behind one scope label (called when an agent-scoped context is built). */
  bindScope(scope: string, agent: AgentLike): void {
    this.agentsByScope.set(scope, agent);
  }

  /** The Agent a scope label stands for, when known. */
  agentInScope(scope: string): AgentLike | undefined {
    return this.agentsByScope.get(scope);
  }

  include(source: unknown): () => void {
    const registry = source as {
      getAll?: (agent?: AgentLike) => readonly ToolDefinition[];
      get?: (name: string, agent?: AgentLike) => ToolDefinition | undefined;
    };
    if (registry === null || registry === undefined) throw new Error('tools.include(undefined)');
    const entry = {
      getAll: (agent?: AgentLike) => (typeof registry.getAll === 'function' ? registry.getAll(agent) : []),
      get: (name: string, agent?: AgentLike) =>
        typeof registry.get === 'function' ? registry.get(name, agent) : undefined,
    };
    this.includes.push(entry);
    return () => {
      const index = this.includes.indexOf(entry);
      if (index >= 0) this.includes.splice(index, 1);
    };
  }

  register(tool: ToolDefinition): () => void {
    const scope = currentScope();
    let bucket = this.byScope.get(scope);
    if (bucket === undefined) {
      bucket = new Map();
      this.byScope.set(scope, bucket);
    }
    if (bucket.has(tool.name)) {
      throw new Error(`duplicate tool "${tool.name}" in scope "${scope}"`);
    }
    bucket.set(tool.name, tool);
    this.calls.push({ scope, tool });
    return () => {
      bucket?.delete(tool.name);
    };
  }

  guard(guard: (execution: ToolExecution) => string | { reason: string } | undefined): () => void {
    this.guards.push(guard);
    return () => {
      const index = this.guards.indexOf(guard);
      if (index >= 0) this.guards.splice(index, 1);
    };
  }

  /**
   * Drop every registration made in one agent scope — the mock's version of a cordis scope teardown.
   *
   * The real host gives each Agent its own child context and **rolls that fiber back on dispose**, so
   * everything registered through it (`brick_report_brick`, prompt contexts, listeners) disappears
   * with the Agent. Without this, a *resume* of the same session id would hit
   * `duplicate tool "brick_report_brick"` here while the real host succeeds — the mock would be
   * stricter than reality, and a genuine resume path (g-015) could not be tested at all.
   */
  disposeScope(scope: string): void {
    this.byScope.delete(scope);
    this.agentsByScope.delete(scope);
    for (let i = this.calls.length - 1; i >= 0; i -= 1) {
      if (this.calls[i]!.scope === scope) this.calls.splice(i, 1);
    }
  }

  /**
   * Is any brick tool visible to a session that has not activated?
   *
   * The real host's *unscoped* view lists every registered tool (so catalogues and restrictions can
   * name them before an Agent sees one) — that is a host bookkeeping surface, not a session's tool
   * list. What a session actually resolves is the `agent:<id>` scope, and that is what target §A
   * constrains, so the negative assertion reads through {@link namesIn} with an agent scope.
   */
  namesIn(scope = GLOBAL_SCOPE): readonly string[] {
    const own = [...(this.byScope.get(scope)?.keys() ?? [])];
    // Included registries are asked with the *agent* scope; a per-Agent gate filters here, which is
    // what makes "a session that never loaded the skill sees nothing" observable.
    // An included per-Agent registry contributes only to the Agent it granted. A scope label with
    // no bound identity resolves nothing — that is exactly a session that never activated.
    const agent = this.agentInScope(scope);
    if (agent !== undefined) {
      for (const include of this.includes) {
        for (const definition of include.getAll(agent)) {
          if (!own.includes(definition.name)) own.push(definition.name);
        }
      }
    }
    return own;
  }

  /** Look one tool up in a scope; `undefined` when the scope cannot see it. */
  get(scope: string, name: string): ToolDefinition | undefined {
    const own = this.byScope.get(scope)?.get(name);
    if (own !== undefined) return own;
    const agent = this.agentInScope(scope);
    if (agent === undefined) return undefined;
    for (const include of this.includes) {
      const found = include.get(name, agent);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Run every registered guard in registration order and return the first denial.
   *
   * Mirrors the real service: guards are **monotonic** — there is no "allow" result, so nothing can
   * undo an earlier denial.
   */
  evaluate(execution: ToolExecution): string | undefined {
    for (const guard of this.guards) {
      const result = guard(execution);
      if (result === undefined) continue;
      return typeof result === 'string' ? result : result.reason;
    }
    return undefined;
  }

  async execute(scope: string, name: string, args: unknown, execution?: Partial<ToolExecution>): Promise<unknown> {
    const tool = this.get(scope, name);
    if (tool === undefined) throw new Error(`tool "${name}" is not visible in scope "${scope}"`);
    const denial = this.evaluate({
      callId: execution?.callId ?? 'call-test',
      name,
      arguments: args,
      ...(execution?.agent !== undefined ? { agent: execution.agent } : {}),
    });
    if (denial !== undefined) {
      // The real host renders the denial as the failed call's content; we surface it as a value so
      // tests assert on the same text the model would see.
      return { guardDenied: denial };
    }
    return tool.execute(args, { callId: 'call-test', signal: new AbortController().signal, ...(execution?.agent !== undefined ? { agent: execution.agent } : {}) });
  }
}

export const GLOBAL_SCOPE = '<plugin>';

/**
 * The scope a `tools.register()` lands in.
 *
 * This is the mock's model of "which cordis context is calling". It is deliberately process-wide
 * rather than per-instance: **synchronously**, between `apply(ctx)` and its return, there is
 * genuinely only one context executing, so no two harnesses can disagree about it. It is only
 * unsound across an `await`, which is why {@link inScope} — whose body suspends — is paired with
 * {@link restoreScope}, so the instance that suspended re-asserts the stack it entered with.
 */
let scopeStack: string[] = [GLOBAL_SCOPE];

function currentScope(): string {
  return scopeStack[scopeStack.length - 1] ?? GLOBAL_SCOPE;
}

/** Run `fn` as if it were executing on an agent-scoped context. */
export async function inScope<T>(scope: string, fn: () => T | Promise<T>): Promise<T> {
  scopeStack = [...scopeStack, scope];
  try {
    return await fn();
  } finally {
    scopeStack = scopeStack.slice(0, -1);
  }
}

/**
 * Restore the scope stack to a value captured before an `await`.
 *
 * `inScope` pushes onto a *process-wide* stack and pops after its body resolves. When another
 * harness's body runs in between (concurrent tests in one process), that pop removes the other
 * harness's scope, not this one's — and this harness's next `tools.register()` then lands in the
 * wrong bucket. Re-asserting the captured stack after the suspension is what makes the mock correct
 * under interleaving, and it is scoped to the only place that actually suspends.
 */
export function restoreScope(stack: readonly string[]): void {
  scopeStack = [...stack];
}

/** The live scope stack, captured by the instance that suspends so it can restore it afterwards. */
export function currentScopeStack(): readonly string[] {
  return scopeStack;
}

// ---------------------------------------------------------------------------
// Workspace registry
// ---------------------------------------------------------------------------

export class MockWorkspaceRegistry implements WorkspaceRegistry {
  readonly created: { path: string; title?: string }[] = [];
  private readonly byPath = new Map<string, MockWorkspace>();
  private nextId = 1;

  async create(path: string, title?: string): Promise<Workspace> {
    const existing = this.byPath.get(path);
    if (existing !== undefined) return existing;
    const workspace = new MockWorkspace(`ws-${this.nextId++}` as WorkspaceId);
    this.byPath.set(path, workspace);
    this.created.push({ path, ...(title !== undefined ? { title } : {}) });
    return workspace;
  }

  get(id: WorkspaceId): Workspace | undefined {
    for (const workspace of this.byPath.values()) if (workspace.id === id) return workspace;
    return undefined;
  }
}

export class MockWorkspace implements Workspace {
  readonly id: WorkspaceId;
  readonly attached: string[] = [];

  constructor(id: WorkspaceId) {
    this.id = id;
  }

  async attachSession(sessionId: SessionId): Promise<void> {
    this.attached.push(String(sessionId));
  }
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/** Re-exported so harness options can name the selection shape without importing `../types.ts`. */
export type { AgentDefaultModelSelection };

export interface MockAgentRecord {
  readonly sessionId: string;
  readonly meta: { readonly cwd?: string; readonly agentPreset?: string };
  readonly followups: UserMessage[];
  readonly scope: string;
  /**
   * The route the host used for the **first step after creation**, or `null` when none resolved.
   *
   * Deliberately a snapshot: it records what `agents.create` was given, which is what a test wants
   * to assert about the call itself. The *live* route of the next step is
   * {@link MockAgent.modelSelection} — that one re-reads the accessors at every turn, exactly as the
   * host's `AgentModel.current()` does at `preStep`.
   */
  readonly model: MockModelSelection | null;
}

/** A resolved provider/model pair, or `null` when no source names both. */
export type MockModelSelection = { readonly provider: string; readonly model: string };

export class MockAgents implements AgentRegistry {
  /** One record per `agents.create` call — a *new* session. */
  readonly created: MockAgentRecord[] = [];
  readonly resumed: { sessionId: string; preset?: string }[] = [];
  /**
   * One record per `agents.resume` call, in the same shape as {@link created}.
   *
   * Kept apart from `created` on purpose (g-015 att-005): the bind-resume path must be provable as
   * "resumed, not re-created", and a shared array cannot express that difference.
   */
  readonly resumedRecords: MockAgentRecord[] = [];
  readonly lives = new Map<string, MockAgent>();
  /** Durable session metadata per id: a resumed Agent loads its header as the host does. */
  private readonly sessionMeta = new Map<string, { cwd?: string; agentPreset?: string }>();
  /**
   * Test switch: materialize an Agent without announcing `agent/created` (g-023).
   *
   * Models an Agent that became live while the plugin's listener was not yet in place (plugin hot
   * load / an Agent materialized before the plugin applied). Such an Agent lacks the plugin's
   * session-scoped setup until an explicit bind repair — the path `bindSupervisor`'s existing-live
   * branch must cover.
   */
  suppressCreatedEvents = false;

  /**
   * The instance this registry belongs to (set by `createHarness`).
   *
   * Agents it creates are tagged with it so their events reach only this instance's listeners.
   * `undefined` means "no owner": such events go to every listener, as before the isolation fix.
   */
  namespace: ContextNamespace | undefined = undefined;

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.sessionId);
    return this.materialize(sessionId, options.meta ?? {}, options.agentOptions, options.setup);
  }

  async resume(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.resumeSessionId);
    this.resumed.push({ sessionId });
    // Recorded separately: `created` answers "was a *new* session minted", and a resume that landed in
    // the same array made that question unanswerable — a test asserting "no second create" on the
    // re-bind path could not tell a correct resume from a session-duplicating create.
    return this.materialize(sessionId, {}, options.agentOptions, options.setup, 'resume');
  }

  private async materialize(
    sessionId: string,
    meta: { readonly cwd?: string; readonly agentPreset?: string },
    agentOptions: AgentOptions | undefined,
    setup: AgentSetup | undefined,
    via: 'create' | 'resume' = 'create',
  ): Promise<AgentHandle> {
    const effectiveMeta =
      via === 'resume'
        ? { ...this.sessionMeta.get(sessionId), ...meta }
        : { ...meta };
    this.sessionMeta.set(sessionId, effectiveMeta);
    const agent = new MockAgent(sessionId, effectiveMeta, agentOptions);
    // Events for this agent are delivered to its own instance only (see `bucketsForEvent`).
    if (this.namespace !== undefined) {
      bindOwner(agent, this.namespace);
      // `emitSessionEvent` is given only an id; this is how it learns which instance owns it.
      // A session id may exist in more than one instance (two tests reusing `fresh-session`), so the
      // event goes to every instance that actually holds it — and to no other.
      let owners = ownerBySessionId.get(sessionId);
      if (owners === undefined) {
        owners = new Set();
        ownerBySessionId.set(sessionId, owners);
      }
      owners.add(this.namespace.scope);
    }
    const scope = `agent:${sessionId}`;
    this.lives.set(sessionId, agent);
    // The agent-scoped tool view must be able to resolve this identity (grants are per Agent).
    (this.toolsFor(scope) as { bindScope?: (scope: string, agent: AgentLike) => void } | undefined)?.bindScope?.(scope, agent);
    // g-023: the real Agent carries its own scoped context (`agent.ctx`), and the host restores an
    // Agent through its own setup while still emitting `agent/created`. Model both: the context is
    // built for every materialized Agent, not only when the plugin supplies a setup.
    const shared = this.sharedFor(scope);
    const agentCtx = makeContext(
      { tools: this.toolsFor(scope), scope, ...shared },
      this.namespace === undefined ? {} : { namespace: this.namespace },
    );
    (agent as { ctx?: Context }).ctx = agentCtx;
    (via === 'create' ? this.created : this.resumedRecords).push({
      sessionId,
      meta: effectiveMeta,
      followups: agent.followups,
      scope,
      model: resolveMockModel(agentOptions),
    });
    if (setup !== undefined) {
      // Registration happens on the agent-scoped context: that is the whole point of the assertion
      // "unrelated sessions cannot see brick_report_brick".
      // `setup` is async and therefore suspends; another harness may run its own `inScope` body in
      // the gap and pop *its* scope instead of ours. Re-asserting the stack after the suspension
      // keeps a concurrent `tools.register()` from landing in the wrong bucket (g-015 att-006).
      const stackBefore = currentScopeStack();
      await inScope(scope, () => setup(agentCtx, agent));
      restoreScope(stackBefore);
    }
    // The host announces the Agent only after setup completes (`dsh-agent-loop` initializeAgent);
    // listeners see `agent/created` with the live Agent and its scoped context.
    if (!this.suppressCreatedEvents) emitAgentCreated(agent, via === 'resume' ? 'resume' : 'startup');
    return {
      agent,
      dispose: async () => {
        this.kill(sessionId);
      },
    };
  }

  /**
   * Drop one live Agent the way an Agent disposal does (g-023): its identity leaves the registry
   * and every Agent-scoped registration unwinds (tools, prompt contexts, scoped listeners).
   *
   * Tests use this to model a DSH restart / tab close without inventing a second create: the durable
   * session binding stays on disk, only the live Agent and its scope disappear.
   */
  kill(sessionId: string): void {
    this.lives.delete(sessionId);
    const scope = `agent:${sessionId}`;
    (this.toolsFor(scope) as { disposeScope?: (scope: string) => void } | undefined)?.disposeScope?.(scope);
    const shared = this.sharedFor(scope);
    (shared.systemPrompt as { disposeScope?: (scope: string) => void } | undefined)?.disposeScope?.(scope);
    disposeScopeListeners(this.namespace, scope);
  }

  /**
   * Drop the recorded `agentPreset` header for one session (g-023).
   *
   * Models a session persisted before g-018 recorded a preset: the host still resolves its default
   * preset on resume, but there is no header field to read.
   */
  forgetAgentPreset(sessionId: string): void {
    const meta = this.sessionMeta.get(sessionId);
    if (meta === undefined) return;
    const { agentPreset: _dropped, ...rest } = meta;
    this.sessionMeta.set(sessionId, rest);
  }

  /** Seed the durable header a fresh process would load on resume (g-023 restart fixtures). */
  rememberSessionMeta(sessionId: string, meta: { cwd?: string; agentPreset?: string }): void {
    this.sessionMeta.set(sessionId, { ...meta });
  }

  /**
   * Inherited services for an agent scope. In cordis an agent ctx is a *child* of the plugin ctx, so
   * it sees the same `systemPrompt` / `skills` / `workspaceRegistry` instances. The harness supplies
   * them here; a missing service simply means that capability is absent (as in a headless profile).
   */
  sharedFor: (scope: string) => Partial<ContextParts> = () => ({});

  /** Bound by the fixture below (the agent ctx must share the harness' tools/prompt services). */
  toolsFor: (scope: string) => ToolsService = () => {
    throw new Error('MockAgents.toolsFor not wired');
  };

  get(id: SessionId): AgentLike | undefined {
    return this.lives.get(String(id));
  }

  /**
   * Every `followup` message delivered to a live Agent, in order.
   *
   * A stand-in identity created by the harness (`agentOf`) is not a `MockAgent`, so it records nothing
   * — which is itself assertable: a stand-in cannot be woken, so no notice was expected for it.
   */
  followupsOf(id: string): readonly UserMessage[] {
    const live = this.lives.get(id);
    return live instanceof MockAgent ? live.followups : [];
  }

  /**
   * g-034: every `inject` message queued as next-step context to a live Agent, in order.
   *
   * `inject` is `send(message, 'next-step', false)`: it queues context, it does not wake the driver,
   * and it does not produce a turn. `followups` therefore stays unchanged for an injected notice.
   */
  injectionsOf(id: string): readonly UserMessage[] {
    const live = this.lives.get(id);
    return live instanceof MockAgent ? live.injections : [];
  }

  /** g-034: every `steer` message (next-step steering, wakes the driver) for a live Agent. */
  steersOf(id: string): readonly UserMessage[] {
    const live = this.lives.get(id);
    return live instanceof MockAgent ? live.steers : [];
  }
}

export class MockAgent implements AgentLike {
  readonly id: SessionId;
  readonly session: { id: SessionId; header: { cwd?: string } };
  /** Agent-scoped context assigned when the Agent is materialized (g-023). */
  ctx?: Context | undefined;
  readonly followups: UserMessage[] = [];
  /** g-034: `inject` = next-step context (no wake-up, no turn). */
  readonly injections: UserMessage[] = [];
  /** g-034: `steer` = next-step steering (wakes the driver). */
  readonly steers: UserMessage[] = [];
  /**
   * g-034: old-host capability switches. Set to `false` to make `inject` / `steer` *absent* on this
   * Agent instance (the method stays on the prototype unless shadowed), so a test can exercise the
   * degradation path (`steer` → `followup`, or `followup` alone) against the same Agent shape.
   * Assign an own `undefined` property for `false`; deleting the shadow restores the method.
   */
  setInjectAvailable(available: boolean): void {
    if (available) delete (this as { inject?: unknown }).inject;
    else (this as { inject?: unknown }).inject = undefined;
  }
  setSteerAvailable(available: boolean): void {
    if (available) delete (this as { steer?: unknown }).steer;
    else (this as { steer?: unknown }).steer = undefined;
  }
  /** The `agentOptions` the Agent was created/resumed with (kept, never flattened). */
  private readonly options: AgentOptions | undefined;
  /**
   * g-029: models the real `Agent.status` getter (`idle` | `running`). `running` means a turn (or
   * driver) is in progress; the report scanner reads it as the busy signal at scan time.
   */
  statusValue: 'idle' | 'running' = 'idle';
  /** Turns that actually started. A followup only becomes a turn when the host can resolve a model. */
  turns = 0;
  /** The error the real host would have written into `turn/end`, when the route was missing. */
  lastTurnError: string | null = null;

  constructor(sessionId: string, meta: { readonly cwd?: string }, options: AgentOptions | undefined = undefined) {
    this.id = sessionId as SessionId;
    this.session = {
      id: this.id,
      header: { ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}) },
    };
    this.options = options;
  }

  /**
   * The route the **next step** would use — `null` when the host would refuse to start one.
   *
   * Read live through the accessors on every access, which is the host's own contract:
   * `AgentModel.current()` runs at `preStep` and reads `options.provider`/`options.model` then
   * (`dsh-agent/src/model-selection.ts`). An earlier revision of this mock resolved the route once in
   * the constructor and stored it, which made a *snapshot* pass every assertion a live accessor
   * would — the exact "green while broken" shape the g-015 review caught (M6).
   */
  get modelSelection(): MockModelSelection | null {
    return resolveMockModel(this.options);
  }

  get status(): 'idle' | 'running' {
    return this.statusValue;
  }

  followup(message: UserMessage): void {
    this.followups.push(message);
    // Reproduce `@deepseek-ai/dsh-agent-loop`'s `preStep` (g-015), which is what made every
    // dispatched supervisor die on turn 1 while still looking bound:
    //
    //   const selection = this.model.current()      // reads the accessors *now*
    //   if (selection === undefined) throw new Error(`agent "${this.id}" has no provider/model: ...`)
    //
    // The real loop contains that throw inside the driver, so `followup` itself does not throw — the
    // turn ends with an error and the session goes idle. Mimicking *that* (not a throw here) is what
    // lets a unit test observe the defect instead of a real deployment.
    const selection = this.modelSelection;
    if (selection === null) {
      this.lastTurnError = mockNoProviderModelError(String(this.id));
      return;
    }
    this.turns += 1;
    this.lastTurnError = null;
  }

  /**
   * g-034: `inject(message)` = `send(message, 'next-step', false)`. Queues model-facing context for
   * the next pre-step without waking the driver and without producing a turn: recorded for
   * assertions, `turns`/`followups` unchanged.
   */
  inject(message: UserMessage): void {
    this.injections.push(message);
  }

  /**
   * g-034: `steer(message)` = `send(message, 'next-step', true)`. Steering for the nearest step:
   * recorded, and counted as a step of the current turn (not a new turn), so `turns` still does not
   * grow but the delivery is distinguishable from `inject`.
   */
  steer(message: UserMessage): void {
    this.steers.push(message);
    this.steeredSteps += 1;
  }
  /** Number of steps forced by steering (g-034 instrumentation). */
  steeredSteps = 0;
}

/** The host's exact `preStep` refusal text, so tests can match the real string. */
export function mockNoProviderModelError(sessionId: string): string {
  return `agent "${sessionId}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`;
}

/**
 * `ctx.agentDefaultModel` stand-in (`@deepseek-ai/dsh-agent-default-model`).
 *
 * `selection` is mutable so a test can prove the orchestrator reads it through **live accessors**
 * rather than snapshotting at bind time: changing the default after a session exists must change
 * what the next step would use, exactly as the host's `AgentOptions` getters promise.
 */
export class MockAgentDefaultModel implements AgentDefaultModel {
  selection: AgentDefaultModelSelection;
  /** How many times the selection was read (proves accessors are not snapshotted once). */
  reads = 0;

  constructor(selection: AgentDefaultModelSelection = { provider: 'deepseek-official', model: 'deepseek-flash' }) {
    this.selection = selection;
  }

  currentSelection(): AgentDefaultModelSelection {
    this.reads += 1;
    return { ...this.selection };
  }
}

/**
 * `ctx.agentPresets` stand-in (`@deepseek-ai/dsh-agent-preset-registry`, g-018).
 *
 * Fidelity that matters here is the *refusal* behaviour, because the defect this mock exists to catch
 * was "a preset-less supervisor looked fine":
 *
 * - `resolve(id)` mirrors `requested()`: `undefined` means the default, a missing default throws
 *   `agent-preset/no-default`, an unknown id throws `agent-preset/not-found`, and a row marked
 *   `broken` **resolves with that diagnostic** instead of throwing (both exactly as the registry does).
 * - `mount(ctx, id)` rejects `agent-preset/invalid` for a broken row.
 * - Every `mount` is recorded **per scope**, so "the supervisor session composed its preset in its own
 *   setup" is an assertion rather than a hope — and a setup that forgot to mount is visible as an
 *   empty list, not as a passing test.
 */
export class MockAgentPresets implements AgentPresets {
  /** Preset id -> activation diagnostic (`undefined` = usable). */
  readonly presets: Map<string, string | undefined>;
  /** The default a session with no explicit choice gets (`requested(undefined)`). */
  defaultId: string | undefined;
  /** `mount` calls in order: which scope (agent scope label) composed which preset. */
  readonly mounts: { scope: string; id: string }[] = [];
  /** `resolve` arguments in order, so "the plugin asked the registry, it did not guess" is provable. */
  readonly resolved: (string | undefined)[] = [];
  /** Throw this from the *next* `mount` (and only the next): the "mount failed" negative case. */
  failNextMount: Error | null = null;

  /**
   * `defaultId` is `'standard'` unless passed.
   *
   * Passing `undefined` **explicitly** means "this profile configures no default" — a default
   * parameter cannot express that (it would silently substitute `'standard'`), so the argument is
   * tested for *presence*, not truthiness. That distinction is the `agent-preset/no-default` case.
   */
  constructor(
    presets: Iterable<string> = ['standard'],
    ...defaultIdGiven: [] | [string | undefined]
  ) {
    this.presets = new Map([...presets].map((id) => [id, undefined]));
    this.defaultId = defaultIdGiven.length === 0 ? 'standard' : defaultIdGiven[0];
  }

  markBroken(id: string, diagnostic: string): void {
    this.presets.set(id, diagnostic);
  }

  async resolve(id?: string): Promise<AgentPresetResolution> {
    this.resolved.push(id);
    // Mirrors `requested()`: a *synchronous* throw for configuration mistakes, before the promise.
    const wanted = id ?? this.defaultId;
    if (wanted === undefined) {
      throw Object.assign(new Error('No default agent preset is configured. Specify a preset or configure `default`.'), {
        code: 'agent-preset/no-default',
      });
    }
    if (!this.presets.has(wanted)) {
      throw Object.assign(new Error(`Unknown agent preset: ${wanted}`), { code: 'agent-preset/not-found' });
    }
    const broken = this.presets.get(wanted);
    return { id: wanted, ...(broken !== undefined ? { broken } : {}) };
  }

  async mount(_agentCtx: Context, id: string): Promise<{ readonly id: string }> {
    const failure = this.failNextMount;
    this.failNextMount = null;
    if (failure !== null) throw failure;
    const broken = this.presets.get(id);
    if (!this.presets.has(id)) {
      throw Object.assign(new Error(`Unknown agent preset: ${id}`), { code: 'agent-preset/not-found' });
    }
    if (broken !== undefined) {
      throw Object.assign(new Error(broken), { code: 'agent-preset/invalid' });
    }
    this.mounts.push({ scope: currentScope(), id });
    return { id };
  }

  /** The presets composed into one agent scope, in order. */
  mountsIn(scope: string): readonly string[] {
    return this.mounts.filter((entry) => entry.scope === scope).map((entry) => entry.id);
  }
}

/**
 * Resolve a route exactly like the host's `AgentModel.current()` does.
 *
 * The host reads `options.provider`/`options.model` — possibly through live accessors — so this calls
 * the getters rather than reading them once at construction, and it requires **both** halves and
 * non-blank text. Anything less is "no route", never a partial one.
 */
export function resolveMockModel(options: AgentOptions | undefined): MockModelSelection | null {
  if (options === undefined) return null;
  const provider = options.provider;
  const model = options.model;
  if (typeof provider !== 'string' || provider.trim() === '') return null;
  if (typeof model !== 'string' || model.trim() === '') return null;
  return { provider, model };
}

// ---------------------------------------------------------------------------
// System prompt / skills
// ---------------------------------------------------------------------------

export class MockSystemPrompt implements SystemPromptService {
  readonly sections: PromptSection[] = [];
  readonly contexts: PromptContext[] = [];
  /** Registration scope per entry, so `contextsIn()` can prove scope isolation. */
  readonly sectionsScope: string[] = [];
  readonly contextsScope: string[] = [];

  section(section: PromptSection): () => void {
    this.sections.push(section);
    this.sectionsScope.push(currentScope());
    return () => {
      const index = this.sections.indexOf(section);
      if (index >= 0) {
        this.sections.splice(index, 1);
        this.sectionsScope.splice(index, 1);
      }
    };
  }

  context(context: PromptContext): () => void {
    this.contexts.push(context);
    this.contextsScope.push(currentScope());
    return () => {
      const index = this.contexts.indexOf(context);
      if (index >= 0) {
        this.contexts.splice(index, 1);
        this.contextsScope.splice(index, 1);
      }
    };
  }

  /** Contexts registered in one scope (default: the plugin/global scope). */
  contextsIn(scope: string = GLOBAL_SCOPE): readonly PromptContext[] {
    return this.contexts.filter((_, index) => this.contextsScope[index] === scope);
  }

  /** Sections registered in one scope (default: the plugin/global scope). */
  sectionsIn(scope: string = GLOBAL_SCOPE): readonly PromptSection[] {
    return this.sections.filter((_, index) => this.sectionsScope[index] === scope);
  }

  /**
   * Drop every registration made in one scope — the mock's version of the scope teardown the real
   * host performs when an Agent is disposed (g-023). Without it, a resumed Agent with the same
   * session id would still see the old scope's prompt context.
   */
  disposeScope(scope: string): void {
    for (let index = this.contexts.length - 1; index >= 0; index -= 1) {
      if (this.contextsScope[index] === scope) {
        this.contexts.splice(index, 1);
        this.contextsScope.splice(index, 1);
      }
    }
    for (let index = this.sections.length - 1; index >= 0; index -= 1) {
      if (this.sectionsScope[index] === scope) {
        this.sections.splice(index, 1);
        this.sectionsScope.splice(index, 1);
      }
    }
  }

  /**
   * Render every section + context for one assembly, exactly as the host does.
   *
   * `context` is the host's `AssembleContext` (`{session, scope}`): text providers are **called
   * with it** (`dsh-system-prompt` `resolveContext`), and a contribution that renders to the empty
   * string contributes nothing (`renderContextSections` filters `text.length === 0`). Both details
   * matter, or this stub cannot tell one session's prompt from another's — which is how g-020
   * shipped: the old `render()` passed `{}` and joined every contribution unconditionally.
   *
   * With no `context` this reproduces a **registry-only** assembly (the host's `{}`), which is the
   * shape a provider must still tolerate.
   */
  render(context: unknown = {}): string {
    const parts: string[] = [];
    for (const entry of [...this.sections, ...this.contexts]) {
      const text = typeof entry.text === 'function' ? entry.text(context as never) : entry.text;
      if (text.length > 0) parts.push(text);
    }
    return parts.join('\n\n');
  }

  /** Render only the situational context for one session, or `''` when it does not contribute. */
  renderContext(name: string, context: unknown = {}): string {
    const parts: string[] = [];
    for (const entry of this.contexts) {
      if (entry.name !== name) continue;
      const text = typeof entry.text === 'function' ? entry.text(context as never) : entry.text;
      if (text.length > 0) parts.push(text);
    }
    return parts.join('\n\n');
  }
}

export class MockSkills {
  readonly registered: SkillRegistration[] = [];

  register(skill: SkillRegistration): () => void {
    this.registered.push(skill);
    return () => {
      const index = this.registered.indexOf(skill);
      if (index >= 0) this.registered.splice(index, 1);
    };
  }
}

// ---------------------------------------------------------------------------
// Session titles (`@deepseek-ai/dsh-session-title`)
// ---------------------------------------------------------------------------

/**
 * In-memory `ctx.sessionTitle` stand-in (g-033).
 *
 * Mirrors the parts of the real service the plugin depends on:
 * - `get(session)` returns the latest folded snapshot, or `undefined` before any title;
 * - `rename(session, title)` appends a `session/title` event with the `user` source (which pins the
 *   title and suppresses automatic generation), normalizes the title (trim + collapse whitespace),
 *   and throws for an empty title or a session that is not live (the real service's
 *   `SessionTitleInvalidError` / "not live" rejection).
 *
 * A `setHumanTitle(sessionId, title)` helper models a human rename through the host UI so a test
 * can assert the plugin's next bind/resume keeps it. `liveSessions` is optional: when absent any
 * Session object passed to rename is treated as live (the harness usually has no Session registry).
 */
export class MockSessionTitle implements SessionTitleService {
  /** session id -> latest accepted title snapshot. */
  readonly titles = new Map<string, SessionTitleSnapshot>();
  /** Every accepted rename, in order — so a test can count them. */
  readonly renames: { sessionId: string; title: string }[] = [];
  /** Live session ids; `null` means "any Session object counts as live". */
  liveSessionIds: Set<string> | null = null;
  /** Throw on the next rename (negative control: the bind must still succeed). */
  failNextRename: Error | null = null;

  private keyOf(session: Session): string {
    return String(session.id ?? '');
  }

  get(session: Session): SessionTitleSnapshot | undefined {
    return this.titles.get(this.keyOf(session));
  }

  rename(session: Session, title: string): SessionTitleSnapshot {
    const failure = this.failNextRename;
    this.failNextRename = null;
    if (failure !== null) throw failure;
    const id = this.keyOf(session);
    if (this.liveSessionIds !== null && !this.liveSessionIds.has(id)) {
      throw new Error(`session "${id}" is not live`);
    }
    const normalized = title.replace(/\s+/g, ' ').trim();
    if (normalized.length === 0) {
      throw Object.assign(new Error('Session title must not be empty'), { code: 'session-title/invalid' });
    }
    const snapshot: SessionTitleSnapshot = {
      title: normalized,
      messageSeqs: [],
      source: { kind: 'user' },
      eventSeq: (this.titles.get(id)?.eventSeq ?? 0) + 1,
      updatedAt: Date.now(),
    };
    this.titles.set(id, snapshot);
    this.renames.push({ sessionId: id, title: normalized });
    return snapshot;
  }

  /** Model a human rename made in the host UI (pins the title with the `user` source). */
  renameHuman(session: Session, title: string): SessionTitleSnapshot {
    return this.rename(session, title);
  }

  /** Model a provider-generated automatic title (source `provider`, not pinned). */
  setProviderTitle(sessionId: string, title: string): void {
    this.titles.set(sessionId, {
      title,
      messageSeqs: [],
      source: { kind: 'provider' },
      eventSeq: (this.titles.get(sessionId)?.eventSeq ?? 0) + 1,
      updatedAt: Date.now(),
    });
  }
}

// ---------------------------------------------------------------------------
// Web server (real request dispatch against fake messages)
// ---------------------------------------------------------------------------

export class MockWebServer implements WebServer {
  readonly routes: WebRoute[] = [];

  register(route: WebRoute): () => void {
    this.routes.push(route);
    return () => {
      const index = this.routes.indexOf(route);
      if (index >= 0) this.routes.splice(index, 1);
    };
  }

  /** Dispatch one request through the prefix route, returning the captured response. */
  async request(method: string, url: string, body?: unknown): Promise<MockResponse> {
    const route = this.routes.find((candidate) => url === candidate.path || url.startsWith(`${candidate.path}/`));
    if (route === undefined) throw new Error(`no route matches ${method} ${url}`);
    const req = new MockRequest(method, url, body);
    const res = new MockResponse();
    await route.handler(req, res);
    // SSE holds the response open; the caller inspects frames instead of awaiting `end`.
    return res;
  }
}

export class MockRequest extends EventEmitter implements HttpRequestLike {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  [key: string]: unknown;

  constructor(method: string, url: string, body?: unknown) {
    super();
    this.method = method;
    this.url = url;
    const text = body === undefined ? '' : JSON.stringify(body);
    this.headers = { 'content-length': String(Buffer.byteLength(text)) };
    // Deliver the body asynchronously, like a real socket.
    queueMicrotask(() => {
      if (text.length > 0) this.emit('data', Buffer.from(text));
      this.emit('end');
    });
  }
}

export class MockResponse extends EventEmitter implements HttpResponseLike {
  statusCode = 200;
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];
  writableEnded = false;
  [key: string]: unknown;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  write(chunk: unknown): void {
    this.chunks.push(String(chunk));
  }

  end(chunk?: unknown): void {
    if (chunk !== undefined) this.chunks.push(String(chunk));
    this.writableEnded = true;
  }

  flushHeaders(): void {
    // no-op
  }

  get body(): string {
    return this.chunks.join('');
  }

  json<T = unknown>(): T {
    return JSON.parse(this.body) as T;
  }
}

// ---------------------------------------------------------------------------
// Context assembly
// ---------------------------------------------------------------------------

export interface ContextParts {
  readonly tools?: ToolsService;
  readonly agents?: AgentRegistry;
  readonly agentDefaultModel?: AgentDefaultModel;
  /** `ctx.agentPresets`; omit to model a profile with no preset registry (g-018). */
  readonly agentPresets?: AgentPresets;
  readonly workspaceRegistry?: WorkspaceRegistry;
  readonly systemPrompt?: SystemPromptService;
  readonly skills?: MockSkills;
  readonly webServer?: WebServer;
  readonly services?: Record<string, unknown>;
  readonly scope?: string;
  /** cordis' loader include root (the profile `cordis.yml` URL); read by the g-012 resolver. */
  readonly baseUrl?: unknown;
  /** `ctx.sessionTitle` stand-in; omitted to model a profile with no session-title service (g-033). */
  readonly sessionTitle?: SessionTitleService;
}

/**
 * Plugin-level listeners, **per instance**: namespace -> event -> listeners.
 *
 * A context carries its namespace, so two harnesses never see each other's plugin-level events (see
 * the note in `ctx.on`). Listeners registered on a context with no namespace live under a shared key
 * and behave process-wide, which is what the older raw-`makeContext` call sites expect.
 */
const listenersByNamespace = new Map<string, Map<string, Set<(...args: never[]) => void>>>();

/** The bucket a namespace-less listener registers in (kept apart from every harness). */
const SHARED_LISTENER_NAMESPACE = '<shared>';

function pluginListenerBucket(namespace: ContextNamespace | undefined, event: string): Set<(...args: never[]) => void> {
  const key = namespace?.scope ?? SHARED_LISTENER_NAMESPACE;
  let events = listenersByNamespace.get(key);
  if (events === undefined) {
    events = new Map();
    listenersByNamespace.set(key, events);
  }
  let bucket = events.get(event);
  if (bucket === undefined) {
    bucket = new Set();
    events.set(event, bucket);
  }
  return bucket;
}

/** Every plugin-level bucket registered for one event, across all live instances. */
function allPluginListenerBuckets(event: string): Set<(...args: never[]) => void>[] {
  const out: Set<(...args: never[]) => void>[] = [];
  for (const events of listenersByNamespace.values()) {
    const bucket = events.get(event);
    if (bucket !== undefined) out.push(bucket);
  }
  return out;
}
const contextRegistry = new Map<string, ContextParts>();
/**
 * Per-scope waterfall listeners (e.g. `agent/pre-step`), keyed by `namespace::scope::event`.
 *
 * The namespace is part of the key because `agent:<id>` is only unique **within** one harness: two
 * tests that reuse the session id `fresh-session` would otherwise share one `agent:...::agent/pre-step`
 * bucket, and each harness's pre-step hook would run on the other's step.
 */
const scopeListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

/** Whether an agent `<scope>::<event>` listener key belongs to one harness' namespace. */
function scopeListenerKey(namespace: ContextNamespace | undefined, scope: string, event: string): string {
  return `${namespace?.scope ?? SHARED_LISTENER_NAMESPACE}::${scope}::${event}`;
}

/**
 * Registry key for one context.
 *
 * An **agent** scope keeps its bare label: `agent:<id>` is unique per session, and `MockAgents`
 * re-registers the same key when it builds an agent context for a session. A **plugin** scope must
 * not: every harness in the process would share the one `GLOBAL_SCOPE` row, so the second
 * `createHarness()` silently overwrote the first one's service view and `h1.ctx.get('x')` began
 * answering from `h2` (probe: `h1.agentDefaultModel` became `undefined` once `h2` existed).
 *
 * The registry exists so repeated `makeContext` calls for one scope read the *latest* parts, which
 * models a service activating later in the same context chain. That chain is per-instance, so the
 * key is too: each `makeContext` call with no explicit `scope` gets a fresh, caller-owned label.
 * Reading `ctx.get()` therefore only ever sees this harness's own services.
 */
let anonymousScopeSeq = 0;

/** Mint a scope label no other context (and no other harness) shares. */
export function freshScopeLabel(prefix = 'plugin'): string {
  anonymousScopeSeq += 1;
  return `${prefix}#${anonymousScopeSeq}`;
}

/**
 * The identity under which every context built **by one harness** registers.
 *
 * A plugin-level context (`parts.scope` unset) registers under {@link ContextNamespace.scope}; an
 * agent context keeps its own `agent:<id>` label. Two harnesses never share the first one.
 */
export interface ContextNamespace {
  /** Label used when the caller passes no explicit `scope` (a plugin-level context). */
  readonly scope: string;
}

function registryKey(parts: ContextParts, namespace: ContextNamespace | undefined): string {
  return parts.scope ?? namespace?.scope ?? freshScopeLabel();
}

/** Mint a namespace no other harness can share. The caller owns it and releases it on dispose. */
export function newContextNamespace(): ContextNamespace {
  return { scope: freshScopeLabel() };
}

/** Release a namespace an instance owns (called from its `dispose`). */
export function releaseContextNamespace(namespace: ContextNamespace): void {
  contextRegistry.delete(namespace.scope);
  listenersByNamespace.delete(namespace.scope);
}

/** Run a synchronous service call with `scope` as the registering scope. */
function withScopeSync<T>(scope: string, fn: () => T): T {
  scopeStack = [...scopeStack, scope];
  try {
    return fn();
  } finally {
    scopeStack = scopeStack.slice(0, -1);
  }
}

/**
 * Bind a shared service to one Agent scope (g-023).
 *
 * In cordis, `agent.ctx.get('tools')` / `systemPrompt` are views that register into the Agent's own
 * scope — the caller does not need to be inside a setup callback. The mock's services read the
 * process-wide `scopeStack` instead, so an Agent context hands out a facade that pushes its own
 * scope for each call. That is what lets the `agent/created` recovery listener register the report
 * tool / contract context from outside any setup, exactly as the real host allows.
 */
function scopeBoundService<T extends object>(service: T, scope: string): T {
  return new Proxy(service, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        withScopeSync(scope, () => (value as (...callArgs: unknown[]) => unknown).apply(target, args));
    },
  });
}

/**
 * Build a context. Repeated calls for the same scope return a context that reads the **latest**
 * registered parts, which is how `ctx.get(name)` behaves in cordis when a service activates later.
 */
export function makeContext(
  parts: ContextParts,
  options: { readonly inject?: Context['inject']; readonly namespace?: ContextNamespace } = {},
): Context {
  const key = registryKey(parts, options.namespace);
  contextRegistry.set(key, parts);
  const read = (): ContextParts => contextRegistry.get(key) ?? parts;
  const scoped = <T extends object>(service: T | undefined): T | undefined => {
    if (service === undefined || service === null) return service;
    const scope = read().scope;
    return scope === undefined ? service : scopeBoundService(service, scope);
  };
  /**
   * The declared services may be absent (a headless profile has no `webServer`, a minimal profile no
   * `skills`). `Context` models them as optional properties; the getters below return `undefined` for
   * a missing service, which is exactly cordis' behaviour and what every caller feature-detects on.
   */
  const ctx: Context = {
    // A service that is absent must read as `undefined`, not as an own property holding undefined:
    // `exactOptionalPropertyTypes` models "capability missing" as an absent property.
    get tools() {
      return scoped(read().tools);
    },
    get agents() {
      return read().agents;
    },
    get agentDefaultModel() {
      return read().agentDefaultModel;
    },
    get agentPresets() {
      return read().agentPresets;
    },
    get workspaceRegistry() {
      return read().workspaceRegistry;
    },
    get systemPrompt() {
      return scoped(read().systemPrompt);
    },
    get skills() {
      return read().skills as Context['skills'];
    },
    get sessionTitle() {
      return read().sessionTitle;
    },
    get baseUrl() {
      return read().baseUrl;
    },
    get(name: string) {
      const current = read();
      switch (name) {
        case 'tools':
          return scoped(current.tools);
        case 'agents':
          return current.agents;
        case 'agentDefaultModel':
          return current.agentDefaultModel;
        case 'agentPresets':
          return current.agentPresets;
        case 'workspaceRegistry':
          return current.workspaceRegistry;
        case 'systemPrompt':
          return scoped(current.systemPrompt);
        case 'skills':
          return current.skills;
        case 'sessionTitle':
          return current.sessionTitle;
        case 'webServer':
          return current.webServer;
        default:
          return current.services?.[name];
      }
    },
    // cordis' `ctx.inject(deps, cb)` (g-014): "run this body once these services are available and
    // again whenever they change". A test supplies the implementation so it can decide *when* the
    // service is considered available; without one the property is absent, exactly like a host that
    // does not expose it.
    ...(options.inject !== undefined ? { inject: options.inject } : {}),
    on(event: string, listener: (...args: never[]) => void) {
      // An agent context listens on its own scope key; a plugin-level one on its instance's bucket.
      //
      // In a real host every plugin is a fiber on one loader tree, so a plugin-level listener
      // observes the whole tree. Two *instances* in one process are not one tree, though: they are
      // two independent worlds that happen to share a module. Delivering one instance's event to
      // another instance's listener made a concurrent test see a `tools/result` from a test that
      // reused the same session id (`pre-step-activation` double-notice, `prompt` sub-supervisor
      // approvals). Bucketing per instance is what keeps the two worlds apart.
      const scope = read().scope;
      if (scope !== undefined) {
        const key = scopeListenerKey(options.namespace, scope, event);
        let bucket = scopeListeners.get(key);
        if (bucket === undefined) {
          bucket = new Set();
          scopeListeners.set(key, bucket);
        }
        bucket.add(listener as unknown as (...args: unknown[]) => unknown);
        return () => {
          bucket?.delete(listener as unknown as (...args: unknown[]) => unknown);
        };
      }
      const bucket = pluginListenerBucket(options.namespace, event);
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
      };
    },
  };
  if (options.namespace !== undefined) bindOwner(ctx, options.namespace);
  return ctx;
}

/**
 * Which instance owns each `AgentLike` / `Context` mock, so an emit reaches only that world.
 *
 * The host has one loader tree, so `emitSessionEvent` there reaches every plugin. Two harnesses in
 * one process are two trees that merely share a module: a listener must not observe an event from an
 * agent it does not own. Keyed by object identity, so a stand-in with the same session id in another
 * harness is correctly a *different* owner.
 */
const ownerByObject = new WeakMap<object, string>();

/** Record which instance owns an agent (called when a context or agent is built). */
export function bindOwner(target: object, namespace: ContextNamespace): void {
  ownerByObject.set(target, namespace.scope);
}

/**
 * Buckets one emit should reach: the emitting object's owner, or every bucket when the emitter has
 * no recorded owner (a raw context or hand-built agent: it belongs to no harness, so it is treated
 * as process-wide exactly as before this fix).
 */
function isSet<T>(value: T | undefined): value is NonNullable<T> {
  return value !== undefined;
}

function bucketsForEvent(event: string, emitter: object | undefined): Set<(...args: never[]) => void>[] {
  const owner = emitter === undefined ? undefined : ownerByObject.get(emitter);
  if (owner === undefined) return allPluginListenerBuckets(event);
  const bucket = listenersByNamespace.get(owner)?.get(event);
  return bucket === undefined ? [] : [bucket];
}

/**
 * Session id -> the instance whose `MockAgents` actually holds that session.
 *
 * `emitSessionEvent` is called with a plain `{ id }`, which names no owner. The right owner is
 * unambiguous in a real host (one process, one session table) but not here, where two harnesses may
 * both know a `fresh-session`. Resolving through the registry that holds the session is what keeps
 * `session/event` from activating another instance's agent.
 */
const ownerBySessionId = new Map<string, Set<string>>();

/** Deliver one `session/event` to the listeners belonging to the session's instance. */
export function emitSessionEvent(session: { id: string }, event: { type: string; data?: Record<string, unknown> }): void {
  const id = typeof session?.id === 'string' ? session.id : undefined;
  const owners = id === undefined ? undefined : ownerBySessionId.get(id);
  const buckets =
    owners === undefined
      ? allPluginListenerBuckets('session/event')
      : [...owners].map((name) => listenersByNamespace.get(name)?.get('session/event')).filter(isSet);
  for (const bucket of buckets) {
    for (const listener of [...bucket]) (listener as unknown as (s: unknown, e: unknown) => void)(session, event);
  }
}

/**
 * Deliver one `tools/result` to every registered listener.
 *
 * This is the host's own notification after a tool call settles, and it is how a session becomes a
 * bricks-master in practice (`skill` → `dsh-bricks-master`). Without it the activation tests would be
 * asserting against a signal the harness never emits.
 */
export function emitToolResult(
  exec: { readonly callId?: string; readonly name: string; readonly arguments?: unknown; readonly agent?: AgentLike },
  result: unknown,
): void {
  const execution = {
    callId: exec.callId ?? 'call-test',
    name: exec.name,
    arguments: exec.arguments ?? {},
    ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
  };
  for (const bucket of bucketsForEvent('tools/result', exec.agent)) {
    for (const listener of [...bucket]) (listener as unknown as (e: unknown, r: unknown) => void)(execution, result);
  }
}

/** Deliver one `agent/created` to the listeners belonging to the agent's instance. */
export function emitAgentCreated(agent: AgentLike, source: 'startup' | 'resume' | 'clear' | 'compact' = 'startup'): void {
  for (const bucket of bucketsForEvent('agent/created', agent)) {
    for (const listener of [...bucket]) (listener as unknown as (payload: unknown) => void)({ agent, source });
  }
}

/** g-029: deliver one `agent/status` (`{ agent, status }`) to the listeners of the agent's instance. */
export function emitAgentStatus(agent: AgentLike, status: 'idle' | 'running'): void {
  for (const bucket of bucketsForEvent('agent/status', agent)) {
    for (const listener of [...bucket]) (listener as unknown as (payload: unknown) => void)({ agent, status });
  }
}

/** Drop every scoped listener registered for one Agent scope in one namespace (Agent disposal). */
export function disposeScopeListeners(namespace: ContextNamespace | undefined, scope: string): void {
  const suffix = `::${scope}::`;
  const namespaceKey = namespace?.scope ?? SHARED_LISTENER_NAMESPACE;
  for (const key of [...scopeListeners.keys()]) {
    if (key.startsWith(`${namespaceKey}::`) && key.includes(suffix)) scopeListeners.delete(key);
  }
}

/** Deliver one `agent/disposed` to the listeners belonging to the agent's instance. */
export function emitAgentDisposed(agent: AgentLike): void {
  for (const bucket of bucketsForEvent('agent/disposed', agent)) {
    for (const listener of [...bucket]) (listener as unknown as (payload: unknown) => void)({ agent });
  }
}

/**
 * Reset all module-level mock state.
 *
 * Kept for suites that own the process and deliberately want a clean world (raw mock state is what
 * they assert against). It is **not** how harnesses isolate themselves: clearing other instances'
 * registrations mid-flight is precisely the cross-contamination this module now avoids by giving
 * every instance its own {@link ContextNamespace}.
 */
export function resetMockHost(): void {
  // Only the namespace-less buckets. Instances own theirs (and release them on dispose), so a reset
  // here cannot silence a live harness that is simply running concurrently — that wipe was itself
  // a source of cross-test failures once two fixtures were legitimately alive at the same time.
  listenersByNamespace.delete(SHARED_LISTENER_NAMESPACE);
  for (const [key, parts] of contextRegistry) {
    if (parts.scope === undefined) contextRegistry.delete(key);
  }
  for (const key of [...scopeListeners.keys()]) {
    if (key.startsWith(`${SHARED_LISTENER_NAMESPACE}::`)) scopeListeners.delete(key);
  }
  scopeStack = [GLOBAL_SCOPE];
}

/**
 * Dispatch a waterfall event to one agent scope, exactly as cordis does: listeners are called in
 * registration order with `(request, next)`, and `next()` continues the chain (the deepest `next`
 * resolves to the service's own default).
 *
 * **Global listeners participate in scoped dispatch.** cordis' `EventsService._resolve` keeps a
 * listener unless the dispatch receiver's scope filter rejects it, and an untagged (plugin-level)
 * listener passes every filter (`dsh-scope`'s `scopeTarget`: `tag === undefined → true`). A plugin
 * therefore reacts to per-Agent events through a plain `ctx.on(...)`, and the mock models that.
 */
export async function emitScopedWaterfall(
  scope: string,
  event: string,
  request: unknown,
  fallback: () => unknown = () => undefined,
): Promise<unknown> {
  // Resolve the emitting instance from the agent the request carries, so a harness' scoped listener
  // only runs for its own agents. `undefined` (an unowned request) keeps the old process-wide reach.
  const emitter =
    typeof request === 'object' && request !== null ? (request as { readonly agent?: object }).agent : undefined;
  const owner = emitter === undefined ? undefined : ownerByObject.get(emitter);
  const scopedBuckets: Set<(...args: unknown[]) => unknown>[] = [];
  for (const [key, bucket] of scopeListeners) {
    // Key shape: `<namespace>::<scope>::<event>`. Split from the right so a scope containing `::`
    // cannot confuse the match.
    const suffix = `::${scope}::${event}`;
    if (!key.endsWith(suffix)) continue;
    const keyNamespace = key.slice(0, key.length - suffix.length);
    // An owned request only sees its own harness' buckets; an unowned one keeps the old reach.
    if (owner !== undefined && keyNamespace !== owner) continue;
    scopedBuckets.push(bucket);
  }
  const chain = [
    // Only the emitting instance's plugin-level listeners. The previous `allPluginListenerBuckets`
    // here was the last cross-instance leak: one harness' `agent/pre-step` reached every harness'
    // activation listener, so a single gesture produced one notice per live harness (observed: one
    // agent, one message id, four pushes, four distinct registries). An unowned request keeps the
    // process-wide reach.
    ...(owner === undefined ? allPluginListenerBuckets(event) : [listenersByNamespace.get(owner)?.get(event)].filter(isSet))
      .flatMap((bucket) => [...bucket]),
    ...scopedBuckets.flatMap((bucket) => [...bucket]),
  ] as ((request: unknown, next: () => Promise<unknown>) => unknown)[];
  let index = 0;
  const next = async (): Promise<unknown> => {
    const listener = chain[index++];
    if (listener === undefined) return fallback();
    return listener(request, next);
  };
  return next();
}

export type { ContentBlock };
