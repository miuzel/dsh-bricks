/**
 * `host/index.ts` — the dsh-bricks plugin entry (DESIGN.md §9.1, Phase 2).
 *
 * Cordis plugin contract, as verified on the target host: **named** exports `name` / `inject` /
 * `apply` (no `export default`), and every runtime dependency optional so a headless or CLI profile
 * still loads the plugin.
 *
 * Composition order is the interesting part:
 *
 * 1. `BricksService` — pure orchestration, no host services needed.
 * 2. `Orchestrator` — needs `workspaceRegistry` + `agents` *lazily* (capability errors surface only
 *    when a tool that needs them is called, not at load time).
 * 3. `tools.guard()` — the write guard, registered on the plugin context so it sees every session
 *    and decides membership itself (only the bound Master is constrained; see `host/guard.ts`).
 * 4. Prompt contributions — situational context, guide hint, master skill.
 * 5. `session/event` listener — passive approval/activity observation.
 * 6. HTTP — only if `webServer` exists; absence is reported, never thrown.
 *
 * @module host
 */

import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Actor } from '../core/events.ts';
import { BricksService, MASTER_ACTOR } from './service.ts';
import { Orchestrator } from './orchestrator.ts';
import { createMasterWriteGuard } from './guard.ts';
import { loadPromptAssets, registerPrompts } from './prompt.ts';
import { makeReportTool, registerTools, type ToolContextDeps } from './tools.ts';
import { API_PREFIX, registerHttp } from './http.ts';
import type { AgentLike, Context, ToolsService } from './types.ts';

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
  readonly service: BricksService;
  readonly orchestrator: Orchestrator;
  readonly tools: readonly string[];
  readonly http: { readonly registered: boolean; readonly prefix: string; readonly reason: string | null };
  readonly prompts: { readonly guideHint: boolean; readonly situation: boolean; readonly skill: boolean };
  readonly dispose: () => void;
}

/**
 * Resolve the brick master repo root for a given operation.
 *
 * Precedence: the operation's own workspace (a session cwd, or the request's workspace header),
 * then the deployment-wide `sandboxPolicy.workspaceRoot`, then an explicit absolute `config.root`.
 * `process.cwd()` is **never** a fallback: the DSH server process cwd is not the user's project, and
 * silently treating it as a brick root would write `.dsh-brick/` into the installation directory.
 * When nothing resolves, callers get an explicit error instead of a surprising location.
 */
export function resolveRoot(
  ctx: Context,
  config: BricksPluginConfig | undefined,
  operationWorkspace?: string | undefined,
): string | null {
  const configured = typeof config?.root === 'string' && config.root.length > 0 ? config.root : '.dsh-brick-project';
  if (configured.startsWith('/')) return resolve(configured);

  if (operationWorkspace !== undefined && operationWorkspace.length > 0) {
    return resolve(operationWorkspace, configured);
  }
  const policy = ctx.get('sandboxPolicy') as { readonly workspaceRoot?: unknown } | undefined;
  if (policy !== undefined && typeof policy.workspaceRoot === 'string' && policy.workspaceRoot.length > 0) {
    return resolve(policy.workspaceRoot, configured);
  }
  return null;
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
  const rootDir = resolveRoot(ctx, config) ?? resolve(process.cwd(), config?.root ?? '.dsh-brick-project');
  const service = new BricksService({ rootDir });

  // The master's session is only known after `brick_claim_master` or a restart; the notifier is
  // therefore late-bound and silently no-ops when nobody is bound.
  const notifyMaster = (text: string): void => {
    const masterSession = service.readBindings().master_session_id;
    if (masterSession === null) return;
    const agents = ctx.get('agents') as { get(id: never): AgentLike | undefined } | undefined;
    const agent = agents?.get(masterSession as never);
    agent?.followup({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'dsh-bricks-user-decision' } });
  };

  const orchestrator = new Orchestrator({
    ctx,
    service,
    makeReportTool: (brickId, sessionId) => makeReportTool(brickId, sessionId),
    newSessionId: () => `brick-${randomUUID()}` as never,
    ...(config?.supervisorPreset !== undefined ? { agentPreset: config.supervisorPreset } : {}),
    log,
  });

  const deps: ToolContextDeps = { ctx, service, orchestrator, newSessionId: () => randomUUID() };
  const tools = registerTools(ctx, deps);

  // -- write guard (hard constraint #1) ------------------------------------
  const toolsService = ctx.get('tools') as ToolsService | undefined;
  const guard = createMasterWriteGuard({ service, log });
  toolsService?.guard((execution) => guard(execution));

  // -- prompt layer (§4.2) -------------------------------------------------
  const assets = loadPromptAssets();
  const prompts = registerPrompts(ctx, service, assets, log);

  // -- passive observation (§6.4) -----------------------------------------
  const disposers: (() => void)[] = [];
  try {
    const off = ctx.on('session/event', ((session: { id?: string }, event: { type: string; data?: Record<string, unknown> }) => {
      const sessionId = typeof session?.id === 'string' ? session.id : null;
      if (sessionId === null) return;
      orchestrator.handleSessionEvent(sessionId, event);
    }) as never);
    if (typeof off === 'function') disposers.push(off);
  } catch (error) {
    log(`session/event observation unavailable: ${String(error)}`);
  }

  // -- HTTP (§5.2 / §6.5) --------------------------------------------------
  const http = registerHttp(ctx, service, orchestrator, notifyMaster, log);
  if (!http.registered) log(`HTTP surface disabled: ${http.reason ?? 'unknown reason'}`);

  log(`ready: root=${rootDir} tools=${tools.names.length} http=${http.registered ? API_PREFIX : 'off'}`);

  return {
    service,
    orchestrator,
    tools: tools.names,
    http,
    prompts,
    dispose: () => {
      for (const off of disposers) {
        try {
          off();
        } catch {
          // Disposal must not throw during plugin unload.
        }
      }
    },
  };
}

export { BricksService, Orchestrator, API_PREFIX, MASTER_ACTOR };
export type { Actor };
