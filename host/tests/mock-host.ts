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

  /** Tool names visible in one scope (default: the plugin/global scope). */
  namesIn(scope = GLOBAL_SCOPE): readonly string[] {
    return [...(this.byScope.get(scope)?.keys() ?? [])];
  }

  /** Look one tool up in a scope; `undefined` when the scope cannot see it. */
  get(scope: string, name: string): ToolDefinition | undefined {
    return this.byScope.get(scope)?.get(name);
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

export interface MockAgentRecord {
  readonly sessionId: string;
  readonly meta: { readonly cwd?: string; readonly agentPreset?: string };
  readonly followups: UserMessage[];
  readonly scope: string;
}

export class MockAgents implements AgentRegistry {
  readonly created: MockAgentRecord[] = [];
  readonly resumed: { sessionId: string; preset?: string }[] = [];
  readonly lives = new Map<string, MockAgent>();

  async create(options: CreateAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.sessionId);
    return this.materialize(sessionId, options.meta ?? {}, options.setup);
  }

  async resume(options: ResumeAgentOptions): Promise<AgentHandle> {
    const sessionId = String(options.resumeSessionId);
    this.resumed.push({ sessionId, ...(options.agentPreset !== undefined ? { preset: options.agentPreset } : {}) });
    return this.materialize(sessionId, {}, options.setup);
  }

  private async materialize(
    sessionId: string,
    meta: { readonly cwd?: string; readonly agentPreset?: string },
    setup: AgentSetup | undefined,
  ): Promise<AgentHandle> {
    const agent = new MockAgent(sessionId, meta);
    const scope = `agent:${sessionId}`;
    this.lives.set(sessionId, agent);
    this.created.push({
      sessionId,
      meta,
      followups: agent.followups,
      scope,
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
}

export class MockAgent implements AgentLike {
  readonly id: SessionId;
  readonly session: { id: SessionId; header: { cwd?: string } };
  readonly followups: UserMessage[] = [];

  constructor(sessionId: string, meta: { readonly cwd?: string }) {
    this.id = sessionId as SessionId;
    this.session = {
      id: this.id,
      header: { ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}) },
    };
  }

  followup(message: UserMessage): void {
    this.followups.push(message);
  }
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
  readonly workspaceRegistry?: WorkspaceRegistry;
  readonly systemPrompt?: SystemPromptService;
  readonly skills?: MockSkills;
  readonly webServer?: WebServer;
  readonly services?: Record<string, unknown>;
  readonly scope?: string;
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
    get workspaceRegistry() {
      return read().workspaceRegistry;
    },
    get systemPrompt() {
      return read().systemPrompt;
    },
    get skills() {
      return read().skills as Context['skills'];
    },
    get(name: string) {
      const current = read();
      switch (name) {
        case 'tools':
          return current.tools;
        case 'agents':
          return current.agents;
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
  return ctx;
}

/** Deliver one `session/event` to every registered listener (the host's own notification path). */
export function emitSessionEvent(session: { id: string }, event: { type: string; data?: Record<string, unknown> }): void {
  const bucket = listeners.get('session/event');
  if (bucket === undefined) return;
  for (const listener of [...bucket]) (listener as unknown as (s: unknown, e: unknown) => void)(session, event);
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
 */
export async function emitScopedWaterfall(
  scope: string,
  event: string,
  request: unknown,
  fallback: () => unknown = () => undefined,
): Promise<unknown> {
  const chain = [...(scopeListeners.get(`${scope}::${event}`) ?? [])];
  let index = 0;
  const next = async (): Promise<unknown> => {
    const listener = chain[index++];
    if (listener === undefined) return fallback();
    return listener(request, next);
  };
  return next();
}

export type { ContentBlock };
