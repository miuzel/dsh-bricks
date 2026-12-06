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
  SessionId,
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
  readonly created: MockAgentRecord[] = [];
  readonly resumed: { sessionId: string; preset?: string }[] = [];
  readonly lives = new Map<string, MockAgent>();

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.sessionId);
    return this.materialize(sessionId, options.meta ?? {}, options.agentOptions, options.setup);
  }

  async resume(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.resumeSessionId);
    this.resumed.push({ sessionId });
    return this.materialize(sessionId, {}, options.agentOptions, options.setup);
  }

  private async materialize(
    sessionId: string,
    meta: { readonly cwd?: string; readonly agentPreset?: string },
    agentOptions: AgentOptions | undefined,
    setup: AgentSetup | undefined,
  ): Promise<AgentHandle> {
    const agent = new MockAgent(sessionId, meta, agentOptions);
    const scope = `agent:${sessionId}`;
    this.lives.set(sessionId, agent);
    // The agent-scoped tool view must be able to resolve this identity (grants are per Agent).
    (this.toolsFor(scope) as { bindScope?: (scope: string, agent: AgentLike) => void } | undefined)?.bindScope?.(scope, agent);
    this.created.push({
      sessionId,
      meta,
      followups: agent.followups,
      scope,
      model: resolveMockModel(agentOptions),
    });
    if (setup !== undefined) {
      // Registration happens on the agent-scoped context: that is the whole point of the assertion
      // "unrelated sessions cannot see brick_report_brick".
      const shared = this.sharedFor(scope);
      const agentCtx = makeContext({ tools: this.toolsFor(scope), scope, ...shared });
      await inScope(scope, () => setup(agentCtx, agent));
    }
    return {
      agent,
      dispose: async () => {
        this.lives.delete(sessionId);
        // The real host tears the Agent's child context down with it; mirror that so a later
        // `resume` of the same session id starts from a clean scope (see MockTools.disposeScope).
        (this.toolsFor(scope) as { disposeScope?: (scope: string) => void } | undefined)?.disposeScope?.(scope);
      },
    };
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
}

export class MockAgent implements AgentLike {
  readonly id: SessionId;
  readonly session: { id: SessionId; header: { cwd?: string } };
  readonly followups: UserMessage[] = [];
  /** The `agentOptions` the Agent was created/resumed with (kept, never flattened). */
  private readonly options: AgentOptions | undefined;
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

  /** Render every section + context, exactly as assembly would (text providers invoked). */
  render(): string {
    const parts: string[] = [];
    for (const entry of [...this.sections, ...this.contexts]) {
      parts.push(typeof entry.text === 'function' ? entry.text({}) : entry.text);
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
  readonly workspaceRegistry?: WorkspaceRegistry;
  readonly systemPrompt?: SystemPromptService;
  readonly skills?: MockSkills;
  readonly webServer?: WebServer;
  readonly services?: Record<string, unknown>;
  readonly scope?: string;
  /** cordis' loader include root (the profile `cordis.yml` URL); read by the g-012 resolver. */
  readonly baseUrl?: unknown;
  /**
   * Make this context answer `ctx.inject(deps, cb)` the way cordis does (g-015).
   *
   * When present, `inject` is offered on the context and the callback fires **later**, only once
   * every requested name reads non-undefined from the *latest* parts for this scope — which is what
   * lets a test reproduce "the webserver activates after `apply`" (the real ordering in a web
   * profile) instead of asserting against a context that was conveniently complete from the start.
   */
  readonly inject?: boolean;
}

const listeners = new Map<string, Set<(...args: never[]) => void>>();
const contextRegistry = new Map<string, ContextParts>();
/** Per-scope waterfall listeners (e.g. `user-questions/request`), keyed by `scope::event`. */
const scopeListeners = new Map<string, Set<(...args: unknown[]) => unknown>>();

function registryKey(parts: ContextParts): string {
  return parts.scope ?? GLOBAL_SCOPE;
}

/**
 * Build a context. Repeated calls for the same scope return a context that reads the **latest**
 * registered parts, which is how `ctx.get(name)` behaves in cordis when a service activates later.
 */
export function makeContext(parts: ContextParts): Context {
  const key = registryKey(parts);
  contextRegistry.set(key, parts);
  const read = (): ContextParts => contextRegistry.get(key) ?? parts;
  /**
   * The declared services may be absent (a headless profile has no `webServer`, a minimal profile no
   * `skills`). `Context` models them as optional properties; the getters below return `undefined` for
   * a missing service, which is exactly cordis' behaviour and what every caller feature-detects on.
   */
  const ctx: Context = {
    // A service that is absent must read as `undefined`, not as an own property holding undefined:
    // `exactOptionalPropertyTypes` models "capability missing" as an absent property.
    get tools() {
      return read().tools;
    },
    get agents() {
      return read().agents;
    },
    get agentDefaultModel() {
      return read().agentDefaultModel;
    },
    get workspaceRegistry() {
      return read().workspaceRegistry;
    },
    get systemPrompt() {
      return read().systemPrompt;
    },
    get skills() {
      return read().skills as Context['skills'];
    },
    get baseUrl() {
      return read().baseUrl;
    },
    get(name: string) {
      const current = read();
      switch (name) {
        case 'tools':
          return current.tools;
        case 'agents':
          return current.agents;
        case 'agentDefaultModel':
          return current.agentDefaultModel;
        case 'workspaceRegistry':
          return current.workspaceRegistry;
        case 'systemPrompt':
          return current.systemPrompt;
        case 'skills':
          return current.skills;
        case 'webServer':
          return current.webServer;
        default:
          return current.services?.[name];
      }
    },
    on(event: string, listener: (...args: never[]) => void) {
      const scope = read().scope ?? GLOBAL_SCOPE;
      if (scope !== GLOBAL_SCOPE) {
        const key = `${scope}::${event}`;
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
      let bucket = listeners.get(event);
      if (bucket === undefined) {
        bucket = new Set();
        listeners.set(event, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket?.delete(listener);
      };
    },
  };
  if (parts.inject === true) {
    // A waiting `inject` callback is retried whenever the parts for this scope change, mirroring
    // cordis' "start once the dependencies are available" semantics.
    const waiting: { readonly deps: readonly string[]; readonly callback: (scope: Context) => void }[] = [];
    const flush = (): void => {
      for (let i = waiting.length - 1; i >= 0; i -= 1) {
        const entry = waiting[i]!;
        const current = read() as ContextParts;
        const ready = entry.deps.every((dep) => {
          const value =
            dep === 'webServer'
              ? current.webServer
              : dep === 'tools'
                ? current.tools
                : dep === 'agents'
                  ? current.agents
                  : dep === 'systemPrompt'
                    ? current.systemPrompt
                    : dep === 'skills'
                      ? current.skills
                      : current.services?.[dep];
          return value !== undefined && value !== null;
        });
        if (ready) {
          waiting.splice(i, 1);
          entry.callback(ctx);
        }
      }
    };
    injectPending.set(key, { waiting, flush });
    Object.assign(ctx, {
      inject(deps: readonly string[], callback: (scope: Context) => void) {
        waiting.push({ deps, callback });
        // Defer to a microtask, never run synchronously: the whole point is the ordering case.
        queueMicrotask(flush);
        return undefined;
      },
    });
  }
  return ctx;
}

/**
 * Pending `ctx.inject` callbacks per scope, so a test can deliver services **after** `apply`.
 *
 * `activateServices(scope, parts)` merges new parts into the scope and re-runs any callback whose
 * dependencies are now satisfied.
 */
export const injectPending = new Map<
  string,
  { readonly waiting: { readonly deps: readonly string[]; readonly callback: (scope: Context) => void }[]; readonly flush: () => void }
>();

/** Merge `added` into the parts for `scope`, then satisfy any waiting `inject` callbacks. */
export function activateServices(scope: string | undefined, added: Partial<ContextParts>): void {
  const key = scope ?? GLOBAL_SCOPE;
  const latest = contextRegistry.get(key);
  if (latest === undefined) return;
  contextRegistry.set(key, { ...latest, ...added });
  injectPending.get(key)?.flush();
}

/** Deliver one `session/event` to every registered listener (the host's own notification path). */
export function emitSessionEvent(session: { id: string }, event: { type: string; data?: Record<string, unknown> }): void {
  const bucket = listeners.get('session/event');
  if (bucket === undefined) return;
  for (const listener of [...bucket]) (listener as unknown as (s: unknown, e: unknown) => void)(session, event);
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
  const bucket = listeners.get('tools/result');
  if (bucket === undefined) return;
  const execution = {
    callId: exec.callId ?? 'call-test',
    name: exec.name,
    arguments: exec.arguments ?? {},
    ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
  };
  for (const listener of [...bucket]) (listener as unknown as (e: unknown, r: unknown) => void)(execution, result);
}

/** Deliver one `agent/created` to every registered listener (resume/restore path). */
export function emitAgentCreated(agent: AgentLike): void {
  const bucket = listeners.get('agent/created');
  if (bucket === undefined) return;
  for (const listener of [...bucket]) (listener as unknown as (payload: unknown) => void)({ agent, source: 'startup' });
}

/** Deliver one `agent/disposed` to every registered listener. */
export function emitAgentDisposed(agent: AgentLike): void {
  const bucket = listeners.get('agent/disposed');
  if (bucket === undefined) return;
  for (const listener of [...bucket]) (listener as unknown as (payload: unknown) => void)({ agent });
}

/** Reset all module-level mock state (tests run in one process). */
export function resetMockHost(): void {
  listeners.clear();
  contextRegistry.clear();
  scopeListeners.clear();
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
  const chain = [
    ...(listeners.get(event) ?? []),
    ...(scopeListeners.get(`${scope}::${event}`) ?? []),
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
