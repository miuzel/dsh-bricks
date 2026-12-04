/**
 * `host/index.ts` — the dsh-bricks plugin entry (DESIGN.md §9.1, Phase 2).
 *
 * Cordis plugin contract, as verified on the target host: **named** exports `name` / `inject` /
 * `apply` (no `export default`), and every runtime dependency optional so a headless or CLI profile
 * still loads the plugin.
 *
 * Composition order is the interesting part:
 *
 * 1. `RootResolver` + `ServiceRegistry` — a brick root is resolved **per operation** from that
 *    operation's workspace (session cwd for tools, `?workspace=` for HTTP), never once at load time
 *    and never from `process.cwd()` (defect D). Constructing a service writes nothing.
 * 2. `ActivationRegistry` — a session becomes a bricks-master only when it loads the
 *    `dsh-bricks-master` skill (target §A).
 * 3. Tool registry — the 22 `brick_*` tools live in a private registry that is `include`d into
 *    `ctx.tools`; each Agent joins it only when it activates, with either the Master surface or the
 *    smaller supervisor surface. `brick_report_brick` stays agent-scoped and supervisor-exclusive.
 * 4. `tools.guard()` — the write guard, registered on the plugin context so it sees every session
 *    and decides membership itself (only a bound Master is constrained; see `host/guard.ts`).
 * 5. Prompt contributions — situational context, guide hint, master skill.
 * 6. `session/event` listener — passive approval/activity observation.
 * 7. HTTP — only if `webServer` exists; absence is reported, never thrown.
 *
 * @module host
 */

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { Actor } from '../core/events.ts';
import { BricksService, MASTER_ACTOR } from './service.ts';
import { Orchestrator } from './orchestrator.ts';
import { createMasterWriteGuard } from './guard.ts';
import { loadPromptAssets, registerPrompts } from './prompt.ts';
import {
  MASTER_TOOL_SURFACE,
  SUPERVISOR_TOOL_SURFACE,
  createToolRegistry,
  makeReportTool,
  ToolSurface,
  type ToolContextDeps,
} from './tools.ts';
import {
  ActivationRegistry,
  declaredToolNames,
  liveAgentOf,
  registerActivation,
  type ActivationReason,
} from './activation.ts';
import {
  RootResolver,
  ServiceRegistry,
  canonicalize,
  rootUnderWorkspace,
  unresolvedWorkspaceError,
  type ResolvedRoot,
} from './workspaces.ts';
import { API_PREFIX, registerHttp } from './http.ts';
import type { AgentLike, Context, ToolDefinition, ToolsService } from './types.ts';

/** Plugin id (matches the `insert` entry in `cordis.patch.yml`). */
export const name = 'dsh-bricks-host';

/**
 * Declared, **required** services: `tools` (no tools, no guard) and `systemPrompt` (the prompt layer
 * registers a guide-hint section and a situational-context provider on load).
 *
 * cordis is strict here: reading `ctx.<service>` for a service the plugin has not declared in
 * `inject` throws `cannot get property "<service>" without inject`, even when the access is guarded by
 * `??`. Declaring these two is what makes the prompt contributions unconditional, which is intended.
 * `workspaceRegistry` / `agents` / `webServer` stay undeclared and are read through `ctx.get(...)` so a
 * headless or CLI profile loads the same code path.
 */
export const inject = ['tools', 'systemPrompt'];

/** Plugin configuration (from the `insert.config` block). */
export interface BricksPluginConfig {
  /**
   * Brick master repo root. Absolute paths are used verbatim; a relative path is resolved against
   * the operation's workspace (session cwd / request workspace), then the deployment workspace root.
   * Default `.dsh-brick-project` — an explicit subdirectory, never the workspace itself, so enabling
   * the plugin in an arbitrary project cannot scatter `blueprint.yaml` into it.
   */
  readonly root?: string | undefined;
  /** Agent preset for spawned supervisors; `undefined` uses the host default. */
  readonly supervisorPreset?: string | undefined;
}

/** Handle returned by {@link apply} (also stored on the context for tests/diagnostics). */
export interface BricksPluginHandle {
  /**
   * The **plugin-scope** service: the repo this plugin instance is bound to.
   *
   * It exists whenever a root is resolvable at load time (an absolute `config.root`, or a
   * `sandboxPolicy.workspaceRoot`) *or* as soon as any operation has resolved a workspace — in which
   * case it is the first such instance. It is **never** derived from `process.cwd()` (defect D).
   *
   * `false` in {@link pluginRootResolved} is the honest lazy state: a profile activated with no
   * workspace at all. The plugin still loads, still registers the skill and the HTTP surface, and
   * resolves a root per operation from the calling session's own workspace.
   */
  readonly service: BricksService;
  /** `true` when a root was resolvable at load time (no per-operation fallback was needed). */
  readonly pluginRootResolved: boolean;
  /** The repo root {@link service} currently points at, or `null` while nothing has resolved. */
  readonly pluginRootDir: () => string | null;
  readonly services: ServiceRegistry;
  readonly roots: RootResolver;
  readonly activation: ActivationRegistry;
  /** The in-plugin record of which Agent may see which tools (visibility half of target §A). */
  readonly surface: ToolSurface;
  /** The tool names known to the registry (the full 22), regardless of who may see them. */
  readonly tools: readonly string[];
  readonly http: { readonly registered: boolean; readonly prefix: string; readonly reason: string | null };
  readonly prompts: { readonly guideHint: boolean; readonly situation: boolean; readonly skill: boolean };
  /** Resolve the root an operation in `workspace` would use (diagnostics; throws when unresolvable). */
  readonly resolveRootFor: (workspace: string | undefined | null) => ResolvedRoot;
  readonly dispose: () => void;
}

/**
 * Resolve the brick master repo root for an explicit workspace.
 *
 * Precedence: an absolute `config.root` wins; otherwise the configured (or default) directory name is
 * joined onto `operationWorkspace`, then the deployment-wide `sandboxPolicy.workspaceRoot`.
 * `process.cwd()` is **never** a fallback — the DSH server process cwd is not the user's project, and
 * silently treating it as a brick root wrote `.dsh-brick-project/` into the home directory (defect D).
 * When nothing resolves, this returns `null` and callers raise `HOST_WORKSPACE_UNRESOLVED`.
 */
export function resolveRoot(
  ctx: Context,
  config: BricksPluginConfig | undefined,
  operationWorkspace?: string | undefined,
): string | null {
  const workspace =
    operationWorkspace !== undefined && operationWorkspace.length > 0
      ? operationWorkspace
      : (ctx.get('sandboxPolicy') as { readonly workspaceRoot?: unknown } | undefined)?.workspaceRoot;
  if (typeof workspace !== 'string' || workspace.length === 0) return null;
  // Delegated to the shared resolver so tool calls and routes canonicalize identically.
  return rootUnderWorkspace(workspace, config, 'session-cwd')?.rootDir ?? null;
}

/**
 * Cordis entry point.
 *
 * Every registration happens synchronously on the plugin context; asynchronous wake-ups (approvals,
 * followups) are driven by host events, never by our own polling loop.
 */
export function apply(ctx: Context, config?: BricksPluginConfig): BricksPluginHandle {
  const log = (message: string): void => {
    process.stderr.write(`[dsh-bricks] ${message}\n`);
  };

  const roots = new RootResolver(config ?? {});
  const services = new ServiceRegistry((rootDir) => new BricksService({ rootDir }));

  /**
   * The plugin-scope service, if — and only if — the deployment itself has a resolvable root.
   *
   * This is used for the *passive* surfaces (prompt situation text, `notifyMaster`) that exist
   * outside any single operation. It is deliberately `null` when nothing resolves, instead of being
   * pointed at `process.cwd()`.
   */
  const pluginRoot = resolveRoot(ctx, config);
  const service: BricksService | null = pluginRoot === null ? null : services.get(pluginRoot);

  // The master's session is only known after `brick_claim_master` or a restart; the notifier is
  // therefore late-bound and silently no-ops when nobody is bound.
  const notifyMaster = (text: string): void => {
    if (service === null) return;
    const masterSession = service.readBindings().master_session_id;
    if (masterSession === null) return;
    const agent = liveAgentOf(ctx, masterSession);
    agent?.followup({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-bricks-user-decision' } });
  };

  /** One orchestrator per root: its service, its sessions, its event log. */
  const orchestrators = new Map<string, Orchestrator>();
  const orchestratorFor = (target: BricksService): Orchestrator => {
    const existing = orchestrators.get(target.rootDir);
    if (existing !== undefined) return existing;
    const created = new Orchestrator({
      ctx,
      service: target,
      makeReportTool: (brickId, sessionId) => makeReportTool(brickId, sessionId),
      newSessionId: () => `brick-${randomUUID()}` as never,
      ...(config?.supervisorPreset !== undefined ? { agentPreset: config.supervisorPreset } : {}),
      log,
    });
    orchestrators.set(target.rootDir, created);
    return created;
  };

  const activation = new ActivationRegistry();
  const surface = new ToolSurface();

  const deps: ToolContextDeps = {
    ctx,
    services,
    roots,
    orchestratorFor,
    activation,
    newSessionId: () => randomUUID(),
  };
  const definitions = createToolRegistry(deps);

  // -- tool registration (visibility half of §A) ---------------------------
  const toolsService = ctx.get('tools') as ToolsService | undefined;
  const hostRegistry = createAgentToolRegistry(ctx, definitions, log);

  const grant = (agent: AgentLike, names: readonly string[]): void => {
    surface.grant(agent, names);
    hostRegistry?.set(agent, names);
  };
  const revoke = (agent: AgentLike): void => {
    surface.revoke(agent);
    hostRegistry?.set(agent, []);
  };

  /**
   * Which surface an Agent gets once activated.
   *
   * A brick supervisor sees the read-only four plus its report channel; everybody else who loaded
   * the skill sees the full Master catalogue. The two are decided from the *repo bindings*, not from
   * who the user is, so a session cannot promote itself by claiming a role in text.
   */
  const surfaceFor = (agent: AgentLike): readonly string[] => {
    const sessionId = agent.session?.id ?? agent.id ?? null;
    if (sessionId !== null && isSupervisorSession(services, sessionId)) return SUPERVISOR_TOOL_SURFACE;
    return MASTER_TOOL_SURFACE;
  };

  activation.onActivate((agent, reason) => {
    const names = surfaceFor(agent);
    grant(agent, names);
    log(`activated session ${String(agent.session?.id ?? agent.id ?? '?')} via ${reason}: ${names.length} tools`);
  });

  // -- write guard (hard constraint #1) ------------------------------------
  const guard = createMasterWriteGuard({
    // "Which repo does this call belong to?" is answered per execution from the session's own
    // workspace; a session with no workspace has no repo to guard.
    service: (execution) => repoForExecution(services, roots, execution.agent),
    log,
  });
  toolsService?.guard((execution) => guard(execution));

  // -- prompt layer (§4.2) -------------------------------------------------
  const assets = loadPromptAssets();
  // The situation text is evaluated per assembly; it reports the plugin's own repo when it has one
  // and says "no workspace context yet" instead of inventing a path (defect D).
  const prompts = registerPrompts(ctx, () => service ?? firstLazyService(services), assets, log);

  // -- passive observation (§6.4) + activation -----------------------------
  const disposers: (() => void)[] = [];

  // Activation signals first, so a `skill` result already grants tools in the same step.
  disposers.push(registerActivation(ctx, activation, log));

  try {
    const off = ctx.on('session/event', ((session: { id?: string }, event: { type: string; data?: Record<string, unknown> }) => {
      const sessionId = typeof session?.id === 'string' ? session.id : null;
      if (sessionId === null) return;
      // Passive observation is per-root: use the session's own repo when it has one.
      const agent = liveAgentOf(ctx, sessionId);
      const resolved = tryResolve(roots, agent, 'session/event');
      if (resolved === null) return;
      orchestratorFor(services.get(resolved.rootDir)).handleSessionEvent(sessionId, event);
    }) as never);
    if (typeof off === 'function') disposers.push(off);
  } catch (error) {
    log(`session/event observation unavailable: ${String(error)}`);
  }

  // Resumed sessions re-derive activation from their recorded request tools.
  try {
    const off = ctx.on('agent/created', (({ agent }: { agent: AgentLike }) => {
      restoreActivation(agent, definitions, activation, grant, log);
    }) as never);
    if (typeof off === 'function') disposers.push(off);
  } catch (error) {
    log(`agent/created listener unavailable (no resumed-session restore): ${String(error)}`);
  }

  // Drop grants when an Agent goes away, so the maps cannot grow without bound.
  try {
    const off = ctx.on('agent/disposed', (({ agent }: { agent: AgentLike }) => {
      activation.forget(agent);
      revoke(agent);
    }) as never);
    if (typeof off === 'function') disposers.push(off);
  } catch {
    // Disposal bookkeeping is an optimisation, never a correctness requirement.
  }

  // -- HTTP (§5.2 / §6.5) --------------------------------------------------
  const http = registerHttp(
    ctx,
    {
      resolve: ({ query, headers, operation }) => {
        const resolved = roots.forRequest(ctx, query, headers, operation);
        return {
          service: services.get(resolved.rootDir),
          orchestrator: orchestratorFor(services.get(resolved.rootDir)),
          notifyMaster,
        };
      },
      notifyMaster,
    },
    log,
  );
  if (!http.registered) log(`HTTP surface disabled: ${http.reason ?? 'unknown reason'}`);

  log(
    `ready: tools=${definitions.length} (lazy until dsh-bricks-master loads) ` +
      `root=${pluginRoot ?? '(per-workspace)'} http=${http.registered ? API_PREFIX : 'off'}`,
  );

  return {
    get service() {
      const resolved = service ?? firstLazyService(services);
      if (resolved === null) {
        // Nothing has resolved a workspace yet and the handle still exposes a service. Fail with the
        // same explicit code every other unresolved path uses — never a cwd-derived guess.
        throw unresolvedWorkspaceError('plugin handle');
      }
      return resolved;
    },
    pluginRootResolved: service !== null,
    pluginRootDir: () => service?.rootDir ?? firstLazyService(services)?.rootDir ?? null,
    services,
    roots,
    activation,
    surface,
    tools: definitions.map((d) => d.name),
    http,
    prompts,
    resolveRootFor: (workspace) => {
      const resolved = rootUnderWorkspace(workspace, config ?? {}, 'session-cwd');
      if (resolved === null) {
        throw new Error(`No brick root resolvable for workspace ${String(workspace)}.`);
      }
      return resolved;
    },
    dispose: () => {
      for (const off of disposers.splice(0)) {
        try {
          off();
        } catch {
          // Disposal must not throw during plugin unload.
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build the host's per-Agent tool registry and include it into `ctx.tools`.
 *
 * `AgentToolRegistry` is the verified host primitive (`dsh-tools/pipeline`): tools registered into it
 * reach only the Agents that `set()` them, and `ctx.tools.include()` makes those tools appear as
 * ordinary inherited tools (so restrictions and catalogues keep working). It is imported lazily by
 * name so a profile without the package still loads the plugin — in that case visibility is not
 * gated, but the in-body activation check still refuses every unauthorized call.
 */
function createAgentToolRegistry(
  ctx: Context,
  definitions: readonly ToolDefinition[],
  log: (message: string) => void,
): { set(agent: AgentLike, names: readonly string[]): void } | null {
  const injected = ctx.get('agentToolRegistryFactory') as
    | ((defs: readonly ToolDefinition[]) => AgentToolRegistryLike | null)
    | undefined;
  const factory = injected ?? defaultAgentToolRegistryFactory;
  try {
    const registry = factory(definitions);
    if (registry === null) return null;
    const tools = ctx.get('tools') as { include?: (source: unknown) => unknown } | undefined;
    if (tools === undefined || typeof tools.include !== 'function') {
      log('tools.include unavailable: brick tools are gated by the in-body activation check only');
      return null;
    }
    tools.include(registry);
    return registry;
  } catch (error) {
    log(`per-agent tool registry unavailable (${String(error)}); in-body gate still applies`);
    return null;
  }
}

/** The subset of the host's `AgentToolRegistry` this plugin uses. */
export interface AgentToolRegistryLike {
  set(agent: AgentLike, names: readonly string[]): void;
}

/**
 * Default factory: build a real `AgentToolRegistry` when the host package is resolvable.
 *
 * `createRequire` is used instead of a static `import` because the plugin is shipped without a
 * dependency on `@deepseek-ai/*` (zero third-party dependencies is a hard constraint); when the
 * package is absent we degrade to the in-body gate rather than failing the whole plugin load.
 */
function defaultAgentToolRegistryFactory(definitions: readonly ToolDefinition[]): AgentToolRegistryLike | null {
  try {
    const require = createRequire(import.meta.url);
    const pipeline = require('@deepseek-ai/dsh-tools/pipeline') as {
      AgentToolRegistry?: new () => {
        register(tool: ToolDefinition): () => void;
        set(agent: AgentLike, names: readonly string[]): void;
      };
    };
    if (typeof pipeline.AgentToolRegistry !== 'function') return null;
    const registry = new pipeline.AgentToolRegistry();
    for (const definition of definitions) registry.register(definition as never);
    return registry;
  } catch {
    return null;
  }
}

/** Restore activation for a resumed Agent from the tools its last request declared. */
function restoreActivation(
  agent: AgentLike,
  definitions: readonly ToolDefinition[],
  activation: ActivationRegistry,
  grant: (agent: AgentLike, names: readonly string[]) => void,
  log: (message: string) => void,
): void {
  if (activation.isActivated(agent)) return;
  const declared = declaredToolNames(agent);
  if (declared.length === 0) return;
  const known = new Set(definitions.map((d) => d.name));
  const hadOurTools = declared.some((name) => known.has(name));
  if (!hadOurTools) return;
  const reason: ActivationReason = 'restored';
  activation.activate(agent, reason);
  grant(agent, declared.filter((name) => known.has(name)));
  log(`restored activation for session ${String(agent.session?.id ?? agent.id ?? '?')}`);
}

function tryResolve(roots: RootResolver, agent: AgentLike | undefined, operation: string): ResolvedRoot | null {
  try {
    return roots.forSession(agent, operation);
  } catch {
    return null;
  }
}

function isSupervisorSession(services: ServiceRegistry, sessionId: string): boolean {
  for (const root of services.roots()) {
    const service = services.get(root);
    try {
      if (service.brickForSupervisorSession(sessionId) !== null) return true;
    } catch {
      // An uninitialized root simply has no bindings.
    }
  }
  return false;
}

/** The repo one tool execution belongs to, or `null` when the session has no workspace. */
function repoForExecution(
  services: ServiceRegistry,
  roots: RootResolver,
  agent: AgentLike | undefined,
): import('./guard.ts').GuardRepo | null {
  const resolved = tryResolve(roots, agent, 'write-guard');
  if (resolved === null) return null;
  return services.get(resolved.rootDir);
}

function firstLazyService(services: ServiceRegistry): BricksService | null {
  const [root] = services.roots();
  return root === undefined ? null : services.get(root);
}

export { BricksService, Orchestrator, API_PREFIX, MASTER_ACTOR, canonicalize };
export type { Actor };
