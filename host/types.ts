/**
 * DSH `0.2.3-alpha.2` Host API declarations consumed by the dsh-bricks host half (DESIGN.md §6).
 *
 * **Why hand-written declarations instead of `import type` from `@deepseek-ai/*`?** The core engine
 * is deliberately dependency-free (Phase 1), and Phase 2 must stay installable without the DSH
 * runtime packages on the resolution path. The shapes below are transcribed from the *verified*
 * declarations of the target host (`dsh-tools/contracts`, `dsh-workspace`, `dsh-agent`,
 * `dsh-host-webserver`, `dsh-system-prompt`, `dsh-skill`, `dsh-session`, `dsh-user-approval`), and
 * every field the host layer actually touches is present.
 *
 * Consequence, stated honestly: these are a *contract declaration*, not the host's own types. When
 * the real host drifts, `tsc` will **not** catch it — a shape mismatch surfaces at g-006 real-host
 * integration. Mock Host tests (test/mock-host.ts) implement these same interfaces, so the suite
 * proves the host layer is *self-consistent* and honours the documented semantics; it does not
 * prove DSH parity.
 *
 * Everything is structural and narrow on purpose: the host layer only calls what it declares here,
 * so swapping the declarations for real imports later is a mechanical change.
 *
 * @module host/types
 */

// ---------------------------------------------------------------------------
// Session / tool primitives
// ---------------------------------------------------------------------------

export type SessionId = string & { readonly __brand?: 'SessionId' };
export type WorkspaceId = string & { readonly __brand?: 'WorkspaceId' };

/** One durable session event as delivered to `session/event` listeners. */
export interface SessionEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: Readonly<Record<string, unknown>>;
}

/** A committed session; only the identity-relevant surface is declared. */
export interface Session {
  readonly id?: SessionId;
  readonly header?: { readonly cwd?: string; readonly agentPreset?: string };
}

/** Tool schema: exactly the fields the model-facing registry forwards. */
export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

/** Canonical output declaration required by `ctx.tools.register`. */
export interface ToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  render(args: unknown, value: unknown): readonly ContentBlock[];
}

export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'json'; readonly value: unknown };

/** Execution identity handed to a tool body (subset used by dsh-bricks). */
export interface ToolRunContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly agent?: AgentLike;
}

/** A registered tool definition (a tool *contributes* its own output contract). */
export interface ToolDefinition extends ToolSchema {
  readonly output: ToolOutputDefinition;
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>;
}

/** The argument an execution guard receives; `agent` identifies the calling session. */
export interface ToolExecution {
  readonly callId: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: AgentLike;
}

export type ToolGuardResult = string | { readonly reason: string } | undefined;

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

/** The agent handle surface used by the orchestrator (wake-up + identity). */
export interface AgentLike {
  readonly id?: SessionId;
  readonly session?: Session;
  followup(message: UserMessage): void;
}

/**
 * One user-role message handed to `agent.followup`, written verbatim into the session inbox.
 *
 * **`id` is required, and that is a correctness requirement, not a style choice (g-015).** The host
 * persists a follow-up as an `agent/inbox/spliced` event and re-validates it on every replay:
 * `dsh-session-format`'s `messageValue` demands exactly `{ id, role, content, source }`, and the
 * durable `MessageBase` carries a required `id` (`dsh-llm/src/message.ts`). A message without one is
 * written successfully and can never be read back — the session opens with
 * `failed to project session "…": [{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]`.
 *
 * Declaring it optional is what let that ship: `tsc` could not tell a valid follow-up from an
 * unreadable one, and three separate call sites (directive, master notification, activation notice)
 * all omitted it. Required here, the compiler names every construction site that forgets it.
 *
 * `id` must be **unique within one session**: `Inbox.locate`/`remove` address a message by it, so a
 * duplicate makes a later removal retire the wrong message. The host does not check global
 * uniqueness, so the namespace is the producer's job — use `<producer>:<sessionId>:<seq>`.
 */
export interface UserMessage {
  readonly role: 'user';
  /** Stable, session-unique identity (see the interface comment). */
  readonly id: string;
  readonly content: readonly ContentBlock[];
  readonly source?: unknown;
}

/** Setup callback invoked with the *scoped* agent context while the session is built. */
export type AgentSetup = (agentCtx: Context, agent: AgentLike) => void | Promise<void>;

/**
 * Route fallback and output controls for one Agent (`@deepseek-ai/dsh-agent` `AgentOptions`).
 *
 * **Why this is a first-class field and not a `meta` entry (g-015).** `agents.create` reads the model
 * from `options.agentOptions`, never from session `meta` — `meta` is *durable session data*
 * (`cwd`/`parentSession`/`isSeeded`/`origin`/`delegationDepth`/`agentPreset`) and carries no route.
 * The host's loop resolves the choice with `AgentModel.current()`, which falls back to these fields:
 * with no `agentOptions` and no recorded selection it returns `undefined` and `preStep` throws
 * `` agent "<id>" has no provider/model `` — turn 1 dies. That is exactly what happened to every
 * dispatched brick supervisor before this field existed in the declaration.
 *
 * Both `provider` and `model` may be **live accessors** (`get provider()`): the host captures their
 * value at step preparation, so an Agent created with accessors follows later default-model changes
 * until its Session records a selection (see `api-session-controller`'s `agentOptions()`).
 *
 * `provider`/`model` are declared `string | undefined` (not bare `string?`) on purpose: the host
 * spells them `provider?: string`, but with `exactOptionalPropertyTypes` a *live accessor* that may
 * legitimately read back `undefined` (the default row was cleared between steps) cannot be assigned
 * to `string?`. Widening to `| undefined` keeps the accessor shape honest and costs nothing at the
 * call site — the host's `AgentModel.current()` already treats `undefined` as "no route".
 */
export interface AgentOptions {
  /** Provider route (must have a registered adapter at call time). */
  readonly provider?: string | undefined;
  /** Model id interpreted by the selected provider adapter. */
  readonly model?: string | undefined;
  /** Adapter-owned reasoning effort; omission follows the provider default. */
  readonly reasoningEffort?: string | undefined;
  /** Maximum output tokens for each conversation-model request. */
  readonly maxTokens?: number;
}

export interface CreateAgentOptions {
  readonly sessionId: SessionId;
  readonly meta?: { readonly cwd?: string; readonly agentPreset?: string; readonly parentSession?: SessionId };
  /** Route fallback: without a resolved `provider`/`model` the first step throws (see {@link AgentOptions}). */
  readonly agentOptions?: AgentOptions;
  readonly setup?: AgentSetup;
}

export interface ResumeAgentOptions {
  readonly resumeSessionId: SessionId;
  /**
   * Route fallback for the resumed Agent. A resumed Session may already record a selection, but when
   * it does not, this is the only source the loop can read — the same throw applies as
   * {@link CreateAgentOptions.agentOptions}.
   *
   * Note: there is deliberately **no top-level `agentPreset`** here (an earlier revision of this
   * declaration invented one). The host's `ResumeAgentOptions` is
   * `{ resumeSessionId, agentOptions?, signal?, setup? }`; a preset is a *creation-time* composition
   * and is not accepted when resuming.
   */
  readonly agentOptions?: AgentOptions;
  readonly setup?: AgentSetup;
}

export interface AgentHandle {
  readonly agent: AgentLike;
  dispose(): Promise<void>;
}

/** `ctx.agents` subset. */
export interface AgentRegistry {
  create(options: CreateAgentOptions): Promise<AgentHandle>;
  resume(options: ResumeAgentOptions): Promise<AgentHandle>;
  get(id: SessionId): AgentLike | undefined;
  list?(): readonly AgentLike[];
}

// ---------------------------------------------------------------------------
// Default model (`@deepseek-ai/dsh-agent-default-model`)
// ---------------------------------------------------------------------------

/**
 * `ctx.agentDefaultModel` — the transport-independent default the host composes in `dsh-base`.
 *
 * Consumers read it **at creation time** and pass the result as `agentOptions`. An Agent created
 * without any route has no way to start a turn, so this service is the *only* legitimate source of
 * the model for a session dsh-bricks creates on the Master's behalf.
 *
 * `provider`/`model` are `Volatile` in the host (`string | undefined` at the type level until the
 * Config row is validated): read them defensively and fail loud rather than pass `undefined` on.
 */
export interface AgentDefaultModelSelection {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
}

export interface AgentDefaultModel {
  currentSelection(): AgentDefaultModelSelection;
  saveSelection?(selection: AgentDefaultModelSelection): Promise<void>;
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export interface Workspace {
  readonly id: WorkspaceId;
  attachSession(sessionId: SessionId): Promise<void>;
  detachSession?(sessionId: SessionId): Promise<void>;
}

/** `ctx.workspaceRegistry` subset. `create` is idempotent per canonical path. */
export interface WorkspaceRegistry {
  create(path: string, title?: string): Promise<Workspace>;
  get?(id: WorkspaceId): Workspace | undefined;
}

// ---------------------------------------------------------------------------
// Web server
// ---------------------------------------------------------------------------

export interface WebAuthRequest {
  readonly url?: string;
  readonly method?: string;
}

export type WebAdmission = { readonly kind: 'allow' } | { readonly kind: 'deny'; readonly status: 401 | 403 | 503 };

export type WebAuthenticationRule = (request: WebAuthRequest) => WebAdmission;

/** Minimal IncomingMessage/ServerResponse surface the router is allowed to touch. */
export interface HttpRequestLike {
  readonly method?: string;
  readonly url?: string;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  [key: string]: unknown;
}

export interface HttpResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(chunk?: unknown): unknown;
  write(chunk: unknown): unknown;
  flushHeaders?(): unknown;
  readonly writableEnded?: boolean;
  [key: string]: unknown;
}

export interface WebRoute {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
  handler(req: HttpRequestLike, res: HttpResponseLike): void | Promise<void>;
  readonly auth?: WebAuthenticationRule;
}

/** `ctx.webServer` subset. Optional/lazy: headless profiles never provide it (DESIGN.md §6.5). */
export interface WebServer {
  register(route: WebRoute): () => void;
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

export interface PromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: unknown) => string);
  /** Literal text: never interpolate `{{vars}}` (a brick id with braces must not break assembly). */
  readonly interpolate?: boolean;
}

export interface PromptContext {
  readonly name: string;
  readonly order: number;
  readonly text: string | ((context: unknown) => string);
  readonly interpolate?: boolean;
  readonly required?: boolean;
}

/** `ctx.systemPrompt` subset. */
export interface SystemPromptService {
  section(section: PromptSection): () => void;
  context(context: PromptContext): () => void;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export interface SkillRegistration {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly source?: string;
}

/** `ctx.skills` subset. */
export interface SkillsService {
  register(skill: SkillRegistration): () => void;
}

// ---------------------------------------------------------------------------
// Context (the cordis service bag the plugin receives in `apply`)
// ---------------------------------------------------------------------------

/**
 * The plugin context. Every entry is optional because availability differs per profile
 * (headless / cli / web) and because services may activate *after* `apply`:
 * `ctx.get(name)` is the lazy lookup, and `ctx.inject(deps, cb)` waits for activation.
 */
export interface Context {
  /**
   * Optional services declare `T | undefined` (not `T?`): in cordis a service that has not
   * activated **reads as undefined**, and callers feature-detect it on every use. Using `T?` would
   * force every consumer into awkward casts under `exactOptionalPropertyTypes`.
   */
  readonly tools?: ToolsService | undefined;
  readonly agents?: AgentRegistry | undefined;
  /** Default model selection; absent in a profile that composes no `dsh-agent-default-model`. */
  readonly agentDefaultModel?: AgentDefaultModel | undefined;
  readonly workspaceRegistry?: WorkspaceRegistry | undefined;
  readonly systemPrompt?: SystemPromptService | undefined;
  readonly skills?: SkillsService | undefined;
  /**
   * The Loader's include root — the URL of the profile `cordis.yml` this composition was loaded
   * from. Used as the *first* anchor when locating the host's own packages (g-012): it is the one
   * runtime fact that says "this plugin is installed into that profile". Absent in embeds that are
   * not loaded from a profile file, in which case resolution falls through to other anchors.
   */
  readonly baseUrl?: unknown;
  get(name: string): unknown;
  on(event: string, listener: (...args: never[]) => void): () => void;
  effect?(fn: () => void | (() => void)): unknown;
  inject?(deps: readonly string[], callback: (scope: Context) => void): unknown;
}

/** `ctx.tools` subset: registration plus the monotonic write guard. */
export interface ToolsService {
  register(tool: ToolDefinition): () => void;
  guard(guard: (execution: ToolExecution) => ToolGuardResult): () => void;
}

// ---------------------------------------------------------------------------
// Host capability probe
// ---------------------------------------------------------------------------

/** Narrow `ctx.get(...)` to a service interface without leaking `any`. */
export function getService<T>(ctx: Context, name: string): T | null {
  const value = ctx.get(name);
  return value === undefined || value === null ? null : (value as T);
}
