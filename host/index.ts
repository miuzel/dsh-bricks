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

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { Actor } from '../core/events.ts';
import { readBindings } from '../core/storage.ts';
import { BricksService, MASTER_ACTOR } from './service.ts';
import { Orchestrator } from './orchestrator.ts';
import { createMasterWriteGuard } from './guard.ts';
import { loadPromptAssets, registerPrompts } from './prompt.ts';
import {
  MASTER_TOOL_SURFACE,
  REPORT_TOOL_NAME,
  SUPERVISOR_TOOL_SURFACE,
  createToolRegistry,
  makeReportTool,
  ToolSurface,
  type ToolContextDeps,
} from './tools.ts';
import {
  ActivationRegistry,
  MASTER_SKILL_NAME,
  declaredToolNames,
  liveAgentOf,
  registerActivation,
  type ActivationReason,
} from './activation.ts';
import {
  DEFAULT_ROOT_DIRNAME,
  LEGACY_ROOT_DIRNAME,
  RootResolver,
  ServiceRegistry,
  canonicalize,
  rootUnderWorkspace,
  sessionCwdOf,
  unresolvedWorkspaceError,
  type ResolvedRoot,
} from './workspaces.ts';
import { API_PREFIX, registerHttp, type HttpRegistration } from './http.ts';
import { createMessageSequence, makeMessageId, type MessageIdProducer } from './message-id.ts';
import {
  REPORT_NOTICE_SOURCE_KIND,
  ReportScanner,
} from './report-scanner.ts';
import {
  installModuleHooks,
  resolveAgentToolRegistry,
  type RegistrySource,
  type ResolutionAttempt,
} from './registry-resolver.ts';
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
   * Brick master **project root** (g-026). Absolute paths are used verbatim; a relative path is
   * resolved against the operation's workspace (session cwd / request workspace), then the
   * deployment workspace root. Default `.dsh-bricks` — the hidden metadata root under the project
   * root (`<project>/.dsh-bricks/`), aligned with `.dsh-graph/`. Brick directories and content
   * live at the project root itself (the workspace), never inside a hidden directory.
   */
  readonly root?: string | undefined;
  /**
   * Agent preset for spawned supervisors (g-018).
   *
   * Precedence for a spawned supervisor: the brick project's own
   * `.dsh-brick/config.yaml → supervisor.default_agent_preset` wins (it is per project and editable
   * through the plugin), then this deployment-wide value, then the host's default preset
   * (`agentPresets.resolve(undefined)`). Leave it unset unless a profile must pin every project's
   * supervisors to one preset; the registry default is the right answer in most deployments.
   *
   * The id is validated against the profile's `agentPresets` registry before any session is created:
   * an unknown id, an unusable preset row, or a profile with no preset service refuses the bind with
   * `AGENT_PRESET_UNAVAILABLE` instead of producing a supervisor that has no ordinary tools.
   */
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
  /**
   * Whether the host registry was actually included (g-012). `degraded` means every session inherits
   * the brick tool names and only the in-body check refuses calls; the reasons are in `attempts`.
   */
  readonly toolVisibility: ToolVisibility;
  /** The tool names known to the registry (the full 22), regardless of who may see them. */
  readonly tools: readonly string[];
  /**
   * The HTTP surface (g-014). Read it live: `status()` is `registered` | `pending` | `failed`, so a
   * profile whose `webServer` activates *after* `apply` is observable as `pending` → `registered`
   * instead of looking permanently broken (or, worse, looking fine while every route 404s).
   */
  readonly http: HttpRegistration;
  readonly prompts: { readonly guideHint: boolean; readonly situation: boolean; readonly skill: boolean };
  /**
   * g-029: the periodic unconsumed-report scanner (stopped by {@link dispose}). Read live state via
   * `scan()`, `isMasterBusy(...)`; tests drive it with injected timers.
   */
  readonly reportScanner: ReportScanner;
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
 * silently treating it as a brick root wrote `.dsh-bricks/` into the home directory (defect D).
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
  // g-024: give every service the registry creates — including roots created lazily on a session's
  // first tool call in a relative-root deployment (`root: .dsh-brick-project`), which `apply()`
  // never saw — the same claim_master → revokeStale listener. The listener is declared below and
  // read through this closure at event time; a root created after its subscription point is
  // covered because the wrapper is consulted at *creation* time, not at `apply()` time.
  const registryWatchers = new Set<(service: BricksService) => void>();
  const services = new ServiceRegistry((rootDir) => {
    const created = new BricksService({ rootDir });
    for (const watch of registryWatchers) watch(created);
    return created;
  });

  /**
   * The plugin-scope service, if — and only if — the deployment itself has a resolvable root.
   *
   * This is used for the *passive* surfaces (prompt situation text, `notifyMaster`) that exist
   * outside any single operation. It is deliberately `null` when nothing resolves, instead of being
   * pointed at `process.cwd()`.
   */
  const pluginRoot = resolveRoot(ctx, config);
  const service: BricksService | null = pluginRoot === null ? null : services.get(pluginRoot);

  /**
   * Per-process sequence for messages with no natural identity (notifications, the activation
   * notice). See `host/message-id.ts`: the discriminator must be unique inside one session's inbox,
   * and a counter is both unique and traceable where a UUID would be neither.
   */
  const nextMessageSeq = createMessageSequence();

  /**
   * One wake-up follow-up to a Master session through `agent.followup`.
   *
   * The message shape is `{ id, role, content, source }` exactly (g-015: the host's inbox replay
   * validates the record with no optional keys). `source.kind` is the producer's own tag so a
   * consumer (UI / prompt) can tell a user-decision notice from the g-029 report wake-up.
   */
  const followupMaster = (
    masterSession: string,
    text: string,
    identity: { readonly id: string; readonly sourceKind: string; readonly reason?: string | undefined },
  ): boolean => {
    const agent = liveAgentOf(ctx, masterSession);
    if (agent === undefined || typeof agent.followup !== 'function') return false;
    try {
      agent.followup({
        // A follow-up is replayed from the inbox on every session load, and the host's projection
        // rejects a message without an id (g-015). Four HTTP routes call this notifier, so a missing
        // id here broke the Master session's history exactly as the directive message did.
        id: identity.id,
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: identity.sourceKind,
          ...(identity.reason !== undefined ? { reason: identity.reason } : {}),
        },
      });
      return true;
    } catch (error) {
      log(`dsh-bricks: Master follow-up could not be delivered (${String(error)})`);
      return false;
    }
  };

  /**
   * Wake the bound Master with one follow-up (the single `notifyMaster` path).
   *
   * The master's session is only known after `brick_claim_master` or a restart; the notifier is
   * therefore late-bound and silently no-ops when nobody is bound (or the Master is not live).
   *
   * Options are for producers that need their own identity: the g-029 report scanner passes a
   * stable batch-derived `messageId` and its own `source.kind` (`dsh-bricks-report-notice`), while
   * the user-decision notifications (HTTP routes, default) keep the `dsh-bricks-user-decision` tag
   * and a per-process sequence id.
   */
  const notifyMaster = (
    text: string,
    options?: {
      readonly service?: BricksService | undefined;
      readonly messageId?: string | undefined;
      readonly sourceKind?: MessageIdProducer | undefined;
      readonly reason?: string | undefined;
    },
  ): boolean => {
    const scope = options?.service ?? service;
    if (scope === null) return false;
    let masterSession: string | null = null;
    try {
      masterSession = scope.readBindings().master_session_id;
    } catch {
      return false;
    }
    if (masterSession === null) return false;
    const sourceKind = options?.sourceKind ?? 'dsh-bricks-user-decision';
    return followupMaster(masterSession, text, {
      id: options?.messageId ?? makeMessageId('dsh-bricks-user-decision', masterSession, `notice-${nextMessageSeq()}`),
      sourceKind,
      ...(options?.reason !== undefined ? { reason: options.reason } : {}),
    });
  };

  /** One orchestrator per root: its service, its sessions, its event log. */
  const orchestrators = new Map<string, Orchestrator>();
  const orchestratorFor = (target: BricksService): Orchestrator => {
    const existing = orchestrators.get(target.rootDir);
    if (existing !== undefined) return existing;
    const created = new Orchestrator({
      ctx,
      service: target,
      // g-029: the report tool writes the durable `directive.reported` event through the root's
      // service — the same event log the scanner reads and the Master consumes from.
      makeReportTool: (brickId, sessionId) => makeReportTool(brickId, sessionId, target),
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
    // Late-bound: the HTTP surface is registered further down, so the tool reads the handle's live
    // state rather than a snapshot taken before the web-app row had a chance to activate (g-014).
    httpRoutes: () => http.status(),
  };
  const definitions = createToolRegistry(deps);

  // -- tool registration (visibility half of §A) ---------------------------
  const toolsService = ctx.get('tools') as ToolsService | undefined;
  // Install the observational hooks *before* resolving: from here on, whatever the running host
  // resolves for `dsh-tools/pipeline` is recorded and preferred over any anchor guess (g-012).
  const hooksInstalled = installModuleHooks();
  const toolRegistry = createAgentToolRegistry(ctx, definitions, log);
  const hostRegistry = toolRegistry.registry;
  const toolVisibility = toolRegistry.visibility;
  if (!hooksInstalled) log('module resolve hooks unavailable (Node without module.registerHooks); anchor resolution only');

  /**
   * `brick_report_brick` is the supervisor's session-exclusive tool: it is registered on that
   * Agent's own context (`makeReportTool`), never in the shared registry (whose definitions are
   * the Master catalogue). Asking the registry to grant it throws "not registered" and would abort
   * the whole grant, so the registry is given only the names it knows while the ledger keeps the
   * full panel.
   */
  const grant = (agent: AgentLike, names: readonly string[]): void => {
    surface.grant(agent, names);
    hostRegistry?.set(agent, names.filter((name) => name !== REPORT_TOOL_NAME));
  };
  const revoke = (agent: AgentLike): void => {
    surface.revoke(agent);
    hostRegistry?.set(agent, []);
  };

  /**
   * Which surface an Agent may hold right now, or `null` for "no brick tool at all".
   *
   * The decision is made from the **repo bindings**, not from the fact that a session loaded the
   * skill (g-024). There are three answers, and only two of them are a surface:
   *
   * - a bound brick supervisor (any repo) sees the read-only four plus its report channel;
   * - the repo's **current** `master_session_id` sees the full Master catalogue;
   * - a repo with **no** Master bound yet (`master_session_id === null`) hands the Master catalogue
   *   to a session that loads the skill: that is the first-Master bootstrap, which ends the moment
   *   the claim is written. This is the one path where loading the skill is still enough.
   * - every other session — an ordinary session, or a **previous** Master that has since been
   *   superseded by another claim — sees nothing.
   *
   * The binding is read live from disk per activation (bindings.json is small), so a claim written
   * by another path is seen at once. This must not depend on `services.roots()` being warm: after a
   * process restart the plugin may not have resolved any root yet, and it is exactly that cold
   * activation (the superseded Master A loading the skill) the defect was about.
   */
  const surfaceFor = (agent: AgentLike): readonly string[] | null => {
    const sessionId = sessionIdOf(agent);
    if (sessionId === null) return null;
    // Supervisors are recognised from bindings on disk too (warm or cold start).
    if (isSupervisorSession(services, sessionId) || findSupervisorTarget(ctx, config, services, agent, sessionId) !== null) {
      return SUPERVISOR_TOOL_SURFACE;
    }
    const own = tryResolve(roots, agent, 'activation');
    if (own !== null) {
      const master = masterOf(own.rootDir);
      if (master === undefined) return null; // an unreadable binding is "not the Master"
      if (master === null) return MASTER_TOOL_SURFACE; // first-Master bootstrap (claim not written yet)
      return master === sessionId ? MASTER_TOOL_SURFACE : null;
    }
    // No resolvable own workspace: examine the known candidate roots. A candidate already bound to
    // someone else means this session is not the Master; with no binding anywhere, the bootstrap
    // stays open (a tool call will answer HOST_WORKSPACE_UNRESOLVED honestly).
    const masters = candidateRootsOf(ctx, config, services, agent).map(masterOf);
    if (masters.includes(sessionId)) return MASTER_TOOL_SURFACE;
    if (masters.some((m) => m !== null)) return null;
    return masters.some((m) => m === undefined) ? null : MASTER_TOOL_SURFACE;
  };

  activation.onActivate((agent, reason, info) => {
    const panel = surfaceFor(agent);
    const sessionId = String(agent.session?.id ?? agent.id ?? '?');
    if (panel === null) {
      // Not the repo's Master and not any brick's supervisor: revoke whatever an earlier binding
      // may have left on this Agent (a superseded Master must not keep brick_* tools) and stay
      // silent. No grant, no activation notice — the session is never woken by a stale identity.
      revoke(agent);
      if (info.isNew) log(`activation ignored for session ${sessionId} via ${reason}: not the bound master or a supervisor`);
      return;
    }
    if (!info.isNew) {
      // Already activated and still entitled: re-apply the current surface quietly. The notice was
      // delivered on the transition; a reload/retry must not wake the session again.
      grant(agent, panel);
      log(`activation re-checked for session ${sessionId} via ${reason}: ${panel.length} tools`);
      return;
    }
    grant(agent, panel);
    if (reason === 'restored') {
      // g-029: the host emits `agent/created` for every session on a DSH restart and plugins
      // restore `activation` from the recorded request header. A restored session was already
      // activated before the restart; sending it the transition notice would be a followup
      // (a wake-up) on every boot — even when the session is idle and its next step is not
      // being prepared. Grant the surface quietly; the notice belongs to the real transition
      // signals (a skill load, a `/dsh-bricks-master` gesture).
      log(`restored activation for session ${sessionId} via ${reason}: ${panel.length} tools (no notice)`);
      return;
    }
    log(`activated session ${sessionId} via ${reason}: ${panel.length} tools`);
    // The catalogue changes for the *next* step (see `host/activation.ts` §3 and
    // `scripts/probe-pre-step-order.mjs`). Say so to the model in the same turn, so it does not read
    // the one-step lag as a gating policy and burn a step hunting for a way to re-inject the tools.
    // `sessionId` is bound here rather than re-derived in the helper: the message id must name the
    // session the notice lands in (g-015).
    // g-034: `info.inStep` selects the delivery channel — see `noteActivationTiming`.
    noteActivationTiming(agent, { sessionId, nextSeq: nextMessageSeq }, reason, panel.length, info.inStep === true, log);
  });

  // -- passive observation (§6.4) + activation -----------------------------
  const disposers: (() => void)[] = [];

  // Activation signals first, so a `skill` result already grants tools in the same step.
  disposers.push(registerActivation(ctx, activation, log));

  /**
   * Re-derive the roster after a Master-binding change (g-024).
   *
   * A Master surface is only valid while the session is the repo's bound `master_session_id`. When
   * a claim moves that binding (a direct `service.bindMaster`, a seeded bindings.json, another path
   * that rewrites it), the superseded Agent must lose the tools immediately — and must not be woken
   * or re-granted on any later activation signal. Entitled sessions (the new Master, supervisors)
   * are topped up to their current panel; everyone else is revoked.
   */
  const revokeStale = (): void => {
    activation.forEach((agent) => {
      const panel = surfaceFor(agent);
      const current = surface.namesOf(agent);
      if (panel === null) {
        if (current.length > 0) {
          revoke(agent);
          log(`revoked tools from superseded session ${String(agent.session?.id ?? agent.id ?? '?')}`);
        }
        return;
      }
      if (!sameNames(current, panel)) grant(agent, panel);
    });
  };

  /**
   * Watch one service for a Master claim. `claim_master` is the moment a live old Master must lose
   * its tools; every service the registry creates — the plugin-scope one and each lazily created
   * relative root — is subscribed here.
   */
  const watchClaims = (target: BricksService): void => {
    try {
      const unsubscribe = target.subscribe((event) => {
        if (event.type === 'state/changed' && event.payload['op'] === 'claim_master') revokeStale();
      });
      disposers.push(unsubscribe);
    } catch {
      // An uninitialized root has nothing to maintain yet.
    }
  };
  // The watcher set is cleared on dispose: the registry wrapper must not subscribe services created
  // after the plugin is gone.
  disposers.push(() => registryWatchers.clear());
  registryWatchers.add(watchClaims);
  // Services that already exist (the plugin-scope service, explicit roots) are watched too; any
  // root created later on a session's first tool call goes through the factory above.
  for (const root of services.roots()) watchClaims(services.get(root));

  // -- g-029: periodic unconsumed-report scanner ---------------------------
  //
  // Every tick (60 s by default) reads each root's event log for `directive.reported` events the
  // Master has not consumed and wakes an **idle** Master through `notifyMaster` (`agent.followup`).
  // A busy Master (turn running) is never interrupted; the next idle tick announces the batch.
  // Timers are injectable for tests through the optional `ctx.get('dshBricksReportScan')` service
  // (the same test-only-service pattern as `dshBricksExecPath`); nothing is armed after dispose.
  const reportScanOverrides = ctx.get('dshBricksReportScan') as
    | {
        readonly setTimeout?: ((callback: () => void, ms: number) => unknown) | undefined;
        readonly clearTimeout?: ((handle: unknown) => void) | undefined;
        readonly intervalMs?: number | undefined;
      }
    | undefined;
  const reportScanner = new ReportScanner({
    listServices: () => services.roots().map((root) => services.get(root)),
    liveAgentOf: (sessionId) => liveAgentOf(ctx, sessionId),
    notify: ({ service: rootService, messageId, text }) =>
      notifyMaster(text, {
        service: rootService,
        messageId,
        sourceKind: REPORT_NOTICE_SOURCE_KIND,
        reason: 'unconsumed-reports',
      }),
    ...(reportScanOverrides?.intervalMs !== undefined ? { intervalMs: reportScanOverrides.intervalMs } : {}),
    ...(reportScanOverrides?.setTimeout !== undefined ? { setTimeout: reportScanOverrides.setTimeout } : {}),
    ...(reportScanOverrides?.clearTimeout !== undefined ? { clearTimeout: reportScanOverrides.clearTimeout } : {}),
    log,
  });
  reportScanner.start();
  disposers.push(() => reportScanner.stop());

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

  try {
    const off = ctx.on('session/event', ((session: { id?: string }, event: { type: string; data?: Record<string, unknown> }) => {
      const sessionId = typeof session?.id === 'string' ? session.id : null;
      if (sessionId === null) return;
      // g-029: the Master's turn state drives the report scanner's busy/idle decision.
      reportScanner.observeSessionEvent(sessionId, event);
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

  // g-029: `agent/status` (`idle` ⇄ `running`) is the host's own busy signal; the scanner folds it
  // into the Master's turn state instead of polling. Absent on older hosts — the session/event
  // turn boundary and the live `agent.status` getter still cover the decision.
  try {
    const off = ctx.on('agent/status', ((payload: { readonly agent?: AgentLike; readonly status?: unknown }) => {
      reportScanner.observeAgentStatus(payload?.agent, payload?.status);
    }) as never);
    if (typeof off === 'function') disposers.push(off);
  } catch (error) {
    log(`agent/status observation unavailable (report scanner uses turn boundaries only): ${String(error)}`);
  }

  /**
   * Re-apply the session-scoped supervisor setup when the host restores an Agent on its own
   * (g-023). The host's `agent/created` fires for fresh creation, resume, clear and compaction; for
   * any of those, a session already recorded as some repo's bound supervisor must keep its report
   * tool, contract context and question observer. This is what removes the dependency on the
   * plugin's own `setup` having run (UI open after restart, session-controller resume).
   */
  const restoreSupervisorSurface = (agent: AgentLike): void => {
    try {
      const sessionId = String(agent?.session?.id ?? agent?.id ?? '');
      if (sessionId.length === 0) return;
      const target = findSupervisorTarget(ctx, config, services, agent, sessionId);
      if (target === null) return;
      const restored = orchestratorFor(target.service).ensureSupervisorSurface(
        agent,
        target.brickId,
        sessionId,
      );
      if (restored) log(`restored supervisor session setup for ${sessionId} (brick ${target.brickId})`);
      // g-033: a restored supervisor session that was never named gets its deterministic title; a
      // human-set title is kept (the applySupervisorTitle policy decides).
      const titled = orchestratorFor(target.service).ensureSupervisorTitle(agent, target.brickId, sessionId);
      if (titled !== null && titled.status === 'applied') {
        log(`restored supervisor session title for ${sessionId} (brick ${target.brickId}): ${titled.title}`);
      }
    } catch (error) {
      // A recovery failure must never reject the host's agent creation; the session simply stays
      // without the injection until the next bind/created edge, which retries.
      log(`supervisor session restore failed: ${String(error)}`);
    }
  };

  // Resumed sessions re-derive activation from their recorded request tools and (g-023) re-apply
  // the supervisor session setup that the host's own resume setup does not know about.
  try {
    const off = ctx.on('agent/created', (({ agent }: { agent: AgentLike }) => {
      restoreActivation(agent, definitions, activation, log);
      restoreSupervisorSurface(agent);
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
      const disposedSession = agent?.session?.id ?? agent?.id;
      if (typeof disposedSession === 'string') reportScanner.forgetSession(disposedSession);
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
      toolVisibility,
      // g-014: `/tool-visibility` reports the surface state so a profile whose `webServer`
      // activated late is distinguishable from one that never registered anything.
      httpStatus: () => http.status(),
    },
    { log },
  );
  if (!http.registered) {
    log(`HTTP surface not registered: ${http.reason ?? 'unknown reason'} (state=${http.status()})`);
  }

  log(
    `ready: tools=${definitions.length} (lazy until dsh-bricks-master loads) ` +
      `visibility=${toolVisibility.toolVisibility}` +
      `${toolVisibility.source === null ? '' : ` (via ${toolVisibility.source})`} ` +
      `root=${pluginRoot ?? '(per-workspace)'} http=${http.status() === 'registered' ? API_PREFIX : `${http.status()}${http.polling() ? `(retrying)` : ''}`}`,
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
    toolVisibility,
    tools: definitions.map((d) => d.name),
    http,
    prompts,
    reportScanner,
    resolveRootFor: (workspace) => {
      const resolved = rootUnderWorkspace(workspace, config ?? {}, 'session-cwd');
      if (resolved === null) {
        throw new Error(`No brick root resolvable for workspace ${String(workspace)}.`);
      }
      return resolved;
    },
    dispose: () => {
      // Stop the registration retry loop and unregister the prefix route (g-014: no timer survives
      // an unload, and a stale route never points at a disposed plugin).
      http.stop();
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
 * ordinary inherited tools (so restrictions and catalogues keep working).
 *
 * g-012: the class is located by {@link resolveAgentToolRegistry} (module hooks first, then profile /
 * installation / entry anchors) instead of a bare `createRequire(import.meta.url)`, which found
 * nothing once the plugin was linked into a profile. Whatever the outcome, it is recorded as a
 * {@link ToolVisibility} and reported in the handle, in `GET /api/dsh-bricks/state` and in the startup
 * log: a profile that lost the registry must be observable, not merely still-correct-by-luck.
 */
/**
 * Tell the model, in its own channel, that its brick tools appear on the **next** step (g-013).
 *
 * The host freezes a step's tool catalogue before any plugin hook runs
 * (`ToolStep.capture()` → `systemPrompt.assemble()` → `agent/pre-step`), so activation can only take
 * effect one step later. That is a host loading granularity, not a policy — and a model that discovers
 * it by hitting `unknown tool` reasonably concludes the opposite ("tools are gated; find a way to
 * re-inject them") and wastes a step. This notice removes that guess.
 *
 * **Delivery (g-034).** The notice is next-step context, not a queued next-turn message.
 * `agent.followup(...)` is `send(message, 'next-turn', true)`: the host makes it "the sole ordinary
 * message of its own turn" — when the Master is already running a turn, the notice sits behind that
 * whole turn and arrives long after the tools it announces. The host's delivery methods
 * (`dsh-agent-loop/src/agent.ts`):
 *
 * - `inject(m)` = `send(m, 'next-step', false)`: claimed by a running driver at the **next pre-step**
 *   (`Inbox.claim` drains `next-step` on every step boundary), no wake-up. This is the delivery for
 *   an activation that happens *after* the step's pre-step — a `skill` tool result, or the
 *   `session/event` observation of the `/dsh-bricks-master` gesture. The model's next action in
 *   that step is a tool call, so the next pre-step is guaranteed to claim the notice. An idle
 *   driver leaves it pending until follow-up/steering wakes it (it is not lost).
 * - `steer(m)` = `send(m, 'next-step', true)`: the same next-step claim, reached with a wake-up.
 *   When activation happens inside the `agent/pre-step` waterfall itself (the gesture is the step's
 *   first message, g-013 ①), that step's inbox batch has **already** been claimed, and the model of
 *   that step may answer with no tool call. The turn loop then checks `inbox.nextStep.length === 0`
 *   and closes the turn: a plain `inject` would sit unread until some later turn (or be discarded
 *   by cancellation/disposal), while the narration in this turn would describe tools that never
 *   arrived. With `steer`, the next-step queue is non-empty, so the loop opens exactly one more step
 *   (still the same turn; `turn()` only re-enters when `inbox.hasPending`, and the steer's wake-up
 *   also covers the idle-driver case). The model reads the notice and the tools in that step. That
 *   is the price of "the model must learn the timing in this turn": one extra step, only on this
 *   path.
 * - `followup(m)`: the last resort for a host without `inject`/`steer`; it never loses the notice,
 *   only delays it.
 *
 * Fallback order: `inject` → `steer` → `followup` on the running-turn path, `steer` → `inject` →
 * `followup` inside the step (a host with only `inject` gets it there too: never lost, possibly
 * late). The message is the same `{ id, role, content, source }` shape on every channel; its
 * `source.kind` stays `dsh-bricks-activation-notice` and its id stays session-unique and replayable
 * (g-015), so a channel switch does not change what the session log contains. A host without any of
 * the three (a stand-in Agent) degrades silently: the notice is an aid, never a correctness
 * dependency.
 */
function noteActivationTiming(
  agent: AgentLike,
  identity: { readonly sessionId: string; readonly nextSeq: () => number },
  reason: ActivationReason,
  toolCount: number,
  inStep: boolean,
  log: (message: string) => void,
): void {
  const surface = agent as AgentLike & {
    readonly inject?: unknown;
    readonly steer?: unknown;
    readonly followup?: unknown;
  };
  const canInject = typeof surface.inject === 'function';
  const canSteer = typeof surface.steer === 'function';
  const canFollowup = typeof surface.followup === 'function';
  // Preferred channel order per delivery context; the first available function wins.
  const order: readonly ('inject' | 'steer' | 'followup')[] = inStep
    ? ['steer', 'inject', 'followup']
    : ['inject', 'steer', 'followup'];
  const channel = order.find(
    (name) => (name === 'inject' && canInject) || (name === 'steer' && canSteer) || (name === 'followup' && canFollowup),
  );
  if (channel === undefined) return;
  const text = [
    `[dsh-bricks] ${MASTER_SKILL_NAME} is loaded (activation: ${reason}). ${toolCount} brick_* tools are now granted to this session.`,
    '',
    '**They appear in your tool list starting with your next step — not this one.** The host freezes each',
    'step\'s tool catalogue before any plugin can react to it, so the tools you see in the current step were',
    'already decided.',
    '',
    'Consequences, so you do not waste a step:',
    '- A `brick_*` call made *in this same step* fails with `unknown tool`. That is expected and says nothing',
    '  about your permissions — do **not** look for a way to re-inject, re-enable or register the tools, and',
    '  do not conclude the policy is "tools are gated on demand".',
    '- Simply continue: read the blueprint with `brick_get_blueprint` from the next step onward.',
    '',
    'Read `prompts/master-skill.md` for the working loop.',
  ].join('\n');
  try {
    const message = {
      // Same reason as `notifyMaster`: a message without an `id` is unreadable on replay (g-015).
      id: makeMessageId('dsh-bricks-activation-notice', identity.sessionId, `notice-${identity.nextSeq()}`),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-bricks-activation-notice', name: MASTER_SKILL_NAME, reason },
    } as const;
    if (channel === 'inject') surface.inject!(message);
    else if (channel === 'steer') surface.steer!(message);
    else surface.followup!(message);
  } catch (error) {
    log(`dsh-bricks: activation notice could not be delivered (${String(error)})`);
  }
}

function createAgentToolRegistry(
  ctx: Context,
  definitions: readonly ToolDefinition[],
  log: (message: string) => void,
): { registry: AgentToolRegistryLike | null; visibility: ToolVisibility } {
  /** One loud, structured record for every way this can fail — never a silent `null`. */
  const degrade = (
    reasons: readonly string[],
    attempts: readonly ResolutionAttempt[],
  ): { registry: null; visibility: ToolVisibility } => {
    const visibility: ToolVisibility = {
      toolVisibility: 'degraded',
      reason: reasons.join('; ') || 'unknown',
      source: null,
      modulePath: null,
      attempts,
    };
    log(
      'TOOL VISIBILITY DEGRADED — per-Agent gating is OFF: the brick_* tool names are inherited by every ' +
        `session and only the in-body TOOL_NOT_ACTIVATED check refuses calls. ${visibility.reason}`,
    );
    return { registry: null, visibility };
  };

  const injected = ctx.get('agentToolRegistryFactory') as
    | ((defs: readonly ToolDefinition[]) => AgentToolRegistryLike | null)
    | undefined;

  let registry: AgentToolRegistryLike | null = null;
  let source: ToolVisibility['source'] = null;
  let modulePath: string | null = null;
  let attempts: readonly ResolutionAttempt[] = [];

  if (injected !== undefined) {
    // A host that hands us a factory is authoritative: the resolver is not consulted at all.
    try {
      registry = injected(definitions);
      source = 'injected';
    } catch (error) {
      return degrade([`injected agentToolRegistryFactory threw: ${String(error)}`], attempts);
    }
    if (registry === null) return degrade(['injected agentToolRegistryFactory returned null'], attempts);
  } else {
    // An explicit installation / executable override may come from the host (diagnostics, tests) —
    // never from cwd. Absent, the resolver derives the running installation from `process.execPath`.
    const override = ctx.get('dshBricksInstallationDir') as string | undefined;
    // `null` is meaningful (derive no installation), so it is forwarded as-is rather than dropped.
    const execPathOverride = ctx.get('dshBricksExecPath') as string | null | undefined;
    // `observedPaths` is a documented injection point: tests isolate the process-wide observation
    // list; production passes nothing and sees whatever the hooks recorded.
    const observed = ctx.get('dshBricksObservedPaths') as readonly string[] | undefined;
    const resolution = resolveAgentToolRegistry({
      ctx,
      entryUrl: import.meta.url,
      ...(Array.isArray(observed) ? { observedPaths: observed } : {}),
      ...(typeof override === 'string' && override.length > 0 ? { installationDir: override } : {}),
      ...(execPathOverride === null || typeof execPathOverride === 'string' ? { execPath: execPathOverride } : {}),
    });
    attempts = resolution.attempts;
    if (resolution.ctor === null) {
      return degrade(
        [
          'no AgentToolRegistry reachable',
          ...resolution.attempts.map((a) => `${a.source}${a.anchor === null ? '' : ` (${a.anchor})`}: ${a.reason}`),
        ],
        attempts,
      );
    }
    try {
      const built = new resolution.ctor();
      for (const definition of definitions) built.register(definition as never);
      registry = built as unknown as AgentToolRegistryLike;
      source = resolution.source;
      modulePath = resolution.modulePath;
    } catch (error) {
      return degrade(
        [`building AgentToolRegistry from ${String(resolution.modulePath)} failed: ${String(error)}`],
        attempts,
      );
    }
  }

  try {
    const tools = ctx.get('tools') as { include?: (source: unknown) => unknown } | undefined;
    if (tools === undefined || typeof tools.include !== 'function') {
      return degrade(['ctx.tools.include is unavailable in this profile'], attempts);
    }
    tools.include(registry);
    const visibility: ToolVisibility = { toolVisibility: 'enforced', reason: null, source, modulePath, attempts };
    log(`tool visibility enforced (registry via ${String(source)}${modulePath === null ? '' : ` at ${modulePath}`})`);
    return { registry, visibility };
  } catch (error) {
    return degrade([`ctx.tools.include(registry) threw: ${String(error)}`], attempts);
  }
}

/**
 * Whether tool visibility is actually gated, and if not, why.
 *
 * `enforced` means the per-Agent registry was included: a session that never loaded the skill sees
 * no `brick_*` tool at all. `degraded` means it was not — the in-body `TOOL_NOT_ACTIVATED` check still
 * refuses every call (safety is intact), but the tool names are advertised to every session. This
 * value is surfaced on {@link BricksPluginHandle.toolVisibility}, in `GET /state` and in the log.
 */
export interface ToolVisibility {
  readonly toolVisibility: 'enforced' | 'degraded';
  /** `null` when enforced; otherwise the concatenated reasons every strategy gave. */
  readonly reason: string | null;
  /** Which strategy supplied the registry (`null` when degraded). */
  readonly source: RegistrySource | null;
  /** Absolute path of the module the class came from (`null` for `injected` / degraded). */
  readonly modulePath: string | null;
  /** Every strategy tried, with its anchor and its failure reason (empty for `injected`). */
  readonly attempts: readonly ResolutionAttempt[];
}

/** The subset of the host's `AgentToolRegistry` this plugin uses. */
export interface AgentToolRegistryLike {
  set(agent: AgentLike, names: readonly string[]): void;
}

/**
 * Restore activation for a resumed Agent from the tools its last request declared.
 *
 * The restore only decides **that the session was activated** (it loaded the skill before the
 * restart); it never decides the tool surface itself. `activation.activate` drives the same
 * roster-checked `onActivate` listener as every other path (g-024), so a resumed session that is
 * no longer the bound Master (or any supervisor) is activated-but-empty, not re-granted.
 */
function restoreActivation(
  agent: AgentLike,
  definitions: readonly ToolDefinition[],
  activation: ActivationRegistry,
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
  log(`restored activation for session ${String(agent.session?.id ?? agent.id ?? '?')}`);
}

function tryResolve(roots: RootResolver, agent: AgentLike | undefined, operation: string): ResolvedRoot | null {
  try {
    return roots.forSession(agent, operation);
  } catch {
    return null;
  }
}

/** The session id an Agent carries, or `null` when it has none (an identity-less stand-in). */
export function sessionIdOf(agent: AgentLike | undefined): string | null {
  if (agent === undefined || agent === null) return null;
  const id = agent.session?.id ?? agent.id ?? null;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** Two tool-name lists are the same set (order is not significant for a grant). */
function sameNames(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((name) => set.has(name));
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

/**
 * Read one repo's `master_session_id` from disk: `string` when bound, `null` when the file is
 * missing or names no Master, `undefined` when the file is unreadable/corrupt (never "bootstrap").
 */
function masterOf(rootDir: string): string | null | undefined {
  try {
    return readBindings(rootDir).master_session_id;
  } catch {
    return undefined;
  }
}

/**
 * Repo roots that could belong to `agent`, discovered read-only (no `services.get`, no writes).
 *
 * The same candidates {@link findSupervisorTarget} walks: roots already resolved by this instance,
 * the absolute configured root, every DSH workspace directory, the sandbox policy root, and every
 * ancestor of the session cwd (a nested brick workspace resolves upward to its master repo).
 * Needed on a cold start, when the plugin has not resolved any root yet (g-024).
 */
function candidateRootsOf(
  ctx: Context,
  config: BricksPluginConfig | undefined,
  services: ServiceRegistry,
  agent: AgentLike,
): readonly string[] {
  const candidates = new Set<string>();
  for (const rootDir of services.roots()) candidates.add(rootDir);

  const configured = typeof config?.root === 'string' && config.root.length > 0 ? config.root : DEFAULT_ROOT_DIRNAME;
  if (isAbsolute(configured)) {
    candidates.add(canonicalize(configured));
    // An absolute configured root is the only repo any operation resolves to.
    return [...candidates];
  }
  const addRootFor = (workspace: string): void => {
    if (!isAbsolute(workspace)) return;
    const canonical = canonicalize(workspace);
    // g-026: the project root is the workspace itself when it carries a metadata root
    // (`.dsh-bricks/`, or the legacy `.dsh-brick-project/` awaiting migration).
    if (configured === DEFAULT_ROOT_DIRNAME) {
      const isProject =
        existsSync(join(canonical, DEFAULT_ROOT_DIRNAME, 'blueprint.yaml')) ||
        existsSync(join(canonical, LEGACY_ROOT_DIRNAME, 'blueprint.yaml')) ||
        existsSync(join(canonical, DEFAULT_ROOT_DIRNAME, 'bricks.lock.json'));
      if (isProject) {
        candidates.add(canonical);
        return;
      }
    }
    candidates.add(canonicalize(resolve(canonical, configured)));
  };

  const workspaceRegistry = ctx.get('workspaceRegistry') as
    | { list?: () => readonly { readonly path?: unknown }[] }
    | undefined;
  if (workspaceRegistry !== undefined && typeof workspaceRegistry.list === 'function') {
    try {
      for (const workspace of workspaceRegistry.list()) {
        if (typeof workspace.path === 'string') addRootFor(workspace.path);
      }
    } catch {
      // The registry is optional; the cwd candidates below still apply.
    }
  }
  const policy = ctx.get('sandboxPolicy') as { readonly workspaceRoot?: unknown } | undefined;
  if (typeof policy?.workspaceRoot === 'string') addRootFor(policy.workspaceRoot);

  const cwd = sessionCwdOf(agent);
  if (cwd !== null) {
    let dir = canonicalize(cwd);
    for (;;) {
      addRootFor(dir);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return [...candidates];
}

/** The repo/brick a bound supervisor session belongs to, for host-initiated Agent restores (g-023). */
interface SupervisorTarget {
  readonly rootDir: string;
  readonly brickId: string;
  readonly service: BricksService;
}

/**
 * Locate the brick repo that has `sessionId` recorded as a supervisor.
 *
 * The plugin context may not have resolved the brick root yet after a process restart, so this
 * searches read-only candidates and never creates anything:
 *
 * 1. roots already known to the plugin (the normal case while the process is warm);
 * 2. the deployment-wide configured root, when absolute;
 * 3. every DSH workspace directory from `workspaceRegistry.list()` (the master workspace is where
 *    the repo lives);
 * 4. the sandbox policy's workspace root;
 * 5. every ancestor of the Agent's session cwd — a supervisor's cwd is the nested brick directory,
 *    which sits *inside* the master repo root, so walking up finds `<master workspace>/<root>`.
 *
 * Only a candidate whose `bindings.json` actually names this session wins; unreadable or unrelated
 * candidates are skipped. `readBindings` returns an empty projection for missing files, so no
 * existence check is needed and nothing is written.
 */
function findSupervisorTarget(
  ctx: Context,
  config: BricksPluginConfig | undefined,
  services: ServiceRegistry,
  agent: AgentLike,
  sessionId: string,
): SupervisorTarget | null {
  const brickIn = (rootDir: string): string | null => {
    try {
      const bindings = readBindings(rootDir);
      for (const [brickId, record] of Object.entries(bindings.bricks)) {
        if (record.supervisor_session_id === sessionId) return brickId;
      }
    } catch {
      // A missing/corrupt candidate is simply not the supervisor's repo.
    }
    return null;
  };

  for (const rootDir of candidateRootsOf(ctx, config, services, agent)) {
    const brickId = brickIn(rootDir);
    if (brickId !== null) return { rootDir, brickId, service: services.get(rootDir) };
  }
  return null;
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
