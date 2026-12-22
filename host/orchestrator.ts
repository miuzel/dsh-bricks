/**
 * `host/orchestrator.ts` — nested DSH workspaces + sub-supervisor orchestration (DESIGN.md §6.1–6.4).
 *
 * Three mechanics, deliberately kept apart from the service's domain logic:
 *
 * 1. **Provision** (`brick_provision_workspace`): create the brick's directory (its blueprint path
 *    at the project root, layer-derived when omitted; g-026) as a *real* independent git repository,
 *    write `brick.yaml`, then register it with `ctx.workspaceRegistry.create(path, title)` and persist
 *    the returned workspace id in `.dsh-bricks/.dsh-brick/runtime/bindings.json`.
 *    DSH compares workspaces by `fs.realpath`, so a parent directory and a subdirectory are two
 *    legitimate, independent workspaces — no special casing is needed here.
 *
 * 2. **Bind** (`brick_bind_supervisor`): resolve the model route, then create (or resume) the
 *    supervisor agent with
 *    `ctx.agents.create({ sessionId, meta: { cwd }, agentOptions, setup })` and
 *    `workspace.attachSession(sessionId)`, and — inside `setup`, i.e. on the **agent-scoped**
 *    context — inject the read-only contract context and the session-exclusive `brick_report_brick`
 *    tool. Registering on the agent ctx (not the plugin ctx) is what makes the tool invisible to
 *    unrelated sessions.
 *
 *    **The setup must also compose an Agent preset (g-018).** A preset is what contributes the
 *    Agent's ordinary tools (bash/read/write/edit/glob/grep…) and prompt sections, and the host
 *    mounts it in its *own* setup callback — reached only through `composeAgent`, which the plugin
 *    never goes through. `CreateAgentOptions.setup` is a single field with no merging, so supplying
 *    ours replaces the host's, and a supervisor created that way had `terminal_*` and
 *    `brick_report_brick` and nothing else: a session that looked bound and could not do the work.
 *    So the plugin mounts the preset itself (`agentPresets.mount(agentCtx, resolvedId)`) **before**
 *    registering its own tool — composition is added, never replaced. The id is resolved through the
 *    registry (`resolve(undefined)` = the host's own default), never hard-coded, and both an absent
 *    service and an unusable preset are refused **before** any session exists.
 *
 *    `agentOptions` is not optional decoration: the host loop resolves the step's model with
 *    `AgentModel.current()`, which needs `provider` **and** `model` from somewhere. A session created
 *    without them throws `has no provider/model` on turn 1 (g-015: every dispatched supervisor did
 *    exactly that, while looking successfully bound). The route is read from
 *    `ctx.agentDefaultModel` and validated **before** any session exists.
 *
 * 3. **Dispatch** (`brick_dispatch_directive`): write the directive artifact, then wake the
 *    supervisor via `agent.followup(...)` — one wake-up per directive, never a busy loop.
 *
 * Observation is **passive**: approvals/questions are learned from durable `session/event`
 * notifications and the `user-questions/request` waterfall. This file never polls `agent/status`.
 *
 * Capability honesty: every host service is optional. Missing `workspaceRegistry` / `agents` raises
 * a structured `HOST_CAPABILITY_MISSING` error instead of throwing a TypeError deep in a call chain,
 * so a headless profile still starts and the affected tools fail with an actionable message.
 *
 * @module host/orchestrator
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Blueprint, Brick, BrickDelivery } from '../core/model.ts';
import { effectiveDeliveryBuild } from '../core/model.ts';
import type { Actor } from '../core/events.ts';
import { assertContractsFrozenForDispatch } from '../core/machine.ts';
import { BRICKS_PATHS, pathIn } from '../core/storage.ts';
import { computeSpecHash } from '../core/sync.ts';
import { brickDirectoryOf, defaultBrickPath, deriveBrickPaths, isLegacyBrickPath, moveBrickDirectory } from '../core/layout.ts';
import { HostError } from './errors.ts';
import { makeMessageId } from './message-id.ts';
import type {
  AgentHandle,
  AgentLike,
  AgentOptions,
  AgentPresets,
  AgentRegistry,
  AgentSetup,
  Context,
  Session,
  SessionId,
  SessionTitleService,
  ToolDefinition,
  ToolsService,
  UserMessage,
  Workspace,
  WorkspaceRegistry,
} from './types.ts';
import type { BricksService, SupervisorContractContext } from './service.ts';

/** Approval event names as appended by `dsh-user-approval` (DESIGN.md §6.4). */
const APPROVAL_ASKED = 'approval/asked';
const APPROVAL_DECIDED = 'approval/decided';
const TURN_START = 'turn/start';
const TURN_END = 'turn/end';

/** Result of a provision call, mirroring what the UI needs to render. */
export interface ProvisionResult {
  readonly brickId: string;
  readonly path: string;
  readonly workspaceId: string | null;
  readonly gitInitialized: boolean;
  readonly alreadyInitialized: boolean;
  readonly warnings: readonly string[];
}

/** The outcome of a Master-requested brick directory move (g-013 problem 3). */
export interface RelocateResult {
  readonly brickId: string;
  /** Repo-relative directory before the move. */
  readonly from: string;
  /** Repo-relative directory after the move. */
  readonly to: string;
  readonly revision: number;
  /** Non-fatal notes (e.g. the DSH workspace binding could not be re-pointed). */
  readonly warnings: readonly string[];
}

export interface BindResult {
  readonly brickId: string;
  readonly sessionId: string;
  readonly workspaceId: string | null;
  readonly attached: boolean;
  readonly created: boolean;
  /** The Agent preset composed into the session (resolved before creation, g-018). */
  readonly agentPreset: string;
  /**
   * g-033: the deterministic supervisor session title applied through the host's session-title
   * service (`<brick title or id> · Supervisor`), and what happened to it.
   */
  readonly sessionTitle: {
    readonly title: string;
    readonly status: 'applied' | 'kept-existing' | 'unavailable' | 'failed';
    readonly reason: string | null;
  };
}

export interface DispatchResult {
  readonly brickId: string;
  readonly directiveId: string;
  readonly directivePath: string;
  readonly woken: boolean;
  readonly mockReminders: number;
  /** g-033: did the directive carry the fixed dsh-graph start-up sequence? */
  readonly graphSequence: boolean;
}

/** Dependencies the orchestrator needs; all optional except the service. */
export interface OrchestratorDeps {
  readonly ctx: Context;
  readonly service: BricksService;
  /** Build the agent-scoped tool that only the bound supervisor can see. */
  readonly makeReportTool: (brickId: string, sessionId: string) => ToolDefinition;
  /** Session id factory (injectable for deterministic tests). */
  readonly newSessionId: () => SessionId;
  /**
   * Deployment-wide preset for spawned supervisors (plugin config `supervisorPreset`, g-018).
   *
   * Second in the resolution chain, after the brick project's own
   * `supervisor.default_agent_preset` and before the registry default. Captured once at construction
   * from `insert.config`, which is a static deployment value — the *project* knob is the one read
   * live, so an operator changes that one without a reload.
   */
  readonly agentPreset?: string | undefined;
  readonly log?: ((message: string) => void) | undefined;
}

/**
 * Per-agent-context record of the supervisor injections already applied (g-023).
 *
 * `Agent.ctx` is a real scope: registering the same tool or prompt context twice throws
 * (`ToolCompositionError` / "prompt context ... is already registered"). The plugin now reaches the
 * same Agent from two paths — its own `setup` (create/resume) and the `agent/created` recovery
 * listener (host resume / clear / compaction) — plus an explicit bind repair for an already-live
 * Agent. Keying this record on the **agent context object** makes every path idempotent while a
 * re-created Agent (new context, same session id) correctly receives the injections again.
 *
 * Module-level on purpose: one live Agent can be observed by more than one Orchestrator instance
 * across a plugin reload, and a second registration into the same scope must still be a no-op.
 */
interface SupervisorSurfaceState {
  report: boolean;
  contract: boolean;
  observer: boolean;
}

const supervisorSurfaceStates = new WeakMap<object, SupervisorSurfaceState>();

/** Whether a registration error means "this exact name already exists in this scope". */
function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already registered|duplicate tool|duplicate prompt context/i.test(message);
}

/**
 * Thin, testable wrapper over the host's workspace/agent services.
 *
 * The instance is created during `apply()` and owns the session→brick index used by the passive
 * approval observer.
 */
export class Orchestrator {
  private readonly deps: OrchestratorDeps;
  /** supervisorSessionId -> brickId, for the `session/event` observer. */
  private readonly sessionIndex = new Map<string, string>();
  /** Live handles we created, keyed by session id (kept so a rebind can dispose the old one). */
  private readonly handles = new Map<string, AgentHandle>();
  private questionSeq = 0;
  /** g-033: the titles this plugin has seen the host accept for supervisor sessions (one entry per
   * session we ever named, so it cannot grow with unrelated sessions). Used to tell our own
   * previously applied title from a human/provider title on the next bind/resume. */
  private readonly knownTitles = new Map<string, string>();

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
  }

  private get service(): BricksService {
    return this.deps.service;
  }

  private get workspaceRegistry(): WorkspaceRegistry {
    const registry = this.deps.ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined;
    if (!registry || typeof registry.create !== 'function') {
      throw new HostError(
        'HOST_CAPABILITY_MISSING',
        'This DSH profile exposes no workspaceRegistry; nested brick workspaces cannot be created.',
      );
    }
    return registry;
  }

  private get agents(): AgentRegistry {
    const registry = this.deps.ctx.get('agents') as AgentRegistry | undefined;
    if (!registry || typeof registry.create !== 'function') {
      throw new HostError(
        'HOST_CAPABILITY_MISSING',
        'This DSH profile exposes no agents service; supervisor sessions cannot be created or resumed.',
      );
    }
    return registry;
  }

  // -- 1. provision ---------------------------------------------------------

  /**
   * Create the brick's directory (at the project root, by blueprint layer when no path is declared)
   * as an independent git repository and register it as a nested workspace.
   *
   * Ordering is deliberate: the directory, `git init` and `brick.yaml` all happen **before**
   * `workspaceRegistry.create`, because DSH requires an existing directory it can `realpath`.
   * Failures before registration leave the parent repo untouched apart from the new subdirectory,
   * which is already `.gitignore`d by `brick_init`/migration (the legacy `bricks/` container and
   * any brick directory the blueprint declares) — the parent's own cleanliness invariant is never
   * at risk.
   */
  async provision(brickId: string, actor: Actor): Promise<ProvisionResult> {
    const blueprint = this.service.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new HostError('NOT_INITIALIZED', `Unknown brick "${brickId}".`, { brickId });

    // Where does this brick live? (g-013 problem 3)
    //
    // A brick that already declares `brick.path` keeps it — provisioning must never silently relocate
    // a tree that already has history. A brick without one gets the derived layout path
    // (`L1-base/L1-1-db/database-service`), **written back into the blueprint first** so the recorded
    // path and the on-disk directory cannot disagree even if the next step fails.
    const declared = brick.path;
    // g-026: a brick without a path — or one still declaring the pre-g-026 flat `bricks/<id>` — is
    // laid out by the blueprint's layer structure (`<layer-path>/<leaf>`) at the project root.
    // A brick that already declares any other path keeps it: provisioning must never silently
    // relocate a tree that already has history.
    let relative: string;
    if (declared !== undefined && !isLegacyBrickPath(declared)) {
      relative = declared;
    } else {
      const paths = deriveBrickPaths(blueprint.bricks, blueprint.layers);
      const derived = paths.get(brick.id);
      if (derived === undefined) {
        // Unreachable by construction (`deriveBrickPaths` keys every input brick), so a plain Error
        // is honest: this is a bug, not a user-facing rejection with a recovery code.
        throw new Error(`Could not derive a layout path for brick "${brickId}".`);
      }
      // Blueprint order decides the suffix for any collision, so two bricks in one leaf stay unique.
      const current = this.service.readBlueprint();
      this.service.upsertBrick({ ...brick, path: derived }, { baseRevision: current.revision, actor });
      relative = derived;
    }

    const absolute = pathIn(this.service.rootDir, relative);
    const warnings: string[] = [];
    mkdirSync(absolute, { recursive: true });

    const alreadyInitialized = existsSync(`${absolute}/.git`);
    let gitInitialized = false;
    if (!alreadyInitialized) {
      try {
        runGit(absolute, ['init']);
        gitInitialized = true;
      } catch (error) {
        // A missing git binary must not pretend success: the caller gets a warning and the
        // workspace is still registered (DSH itself does not require the cwd to be a repo).
        warnings.push(`git init failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const manifest = pathIn(absolute, 'brick.yaml');
    if (!existsSync(manifest)) writeFileSync(manifest, renderBrickManifest(brick, blueprint), 'utf8');

    // g-026: a brick directory at the project root must be ignored by the parent repo — derived
    // from the blueprint, so a layered path provisioned after init is ignored just like the legacy
    // `bricks/` container. Idempotent; never throws into the provisioning path.
    ensureBrickIgnored(this.service.rootDir, relative);

    const workspace = await this.workspaceRegistry.create(absolute, brick.title || brick.id);
    const binding = this.service.writeBinding(brick.id, { workspace_id: String(workspace.id) });

    this.service.appendEvent(
      'workspace.provisioned',
      { brick_id: brick.id, path: relative, workspace_id: binding.workspace_id, git_initialized: gitInitialized },
      actor,
    );
    this.service.emit(
      'workspace/provisioned',
      { brickId: brick.id, path: relative, workspaceId: binding.workspace_id },
      brick.id,
    );

    return {
      brickId: brick.id,
      path: relative,
      workspaceId: binding.workspace_id,
      gitInitialized,
      alreadyInitialized,
      warnings,
    };
  }

  // -- 1b. relocate a brick directory (g-013 problem 3) ---------------------

  /**
   * Move a brick's directory and record the new `brick.path`.
   *
   * **Order matters.** Every refusal happens before the first filesystem call, and the directory move
   * happens before the blueprint write:
   *
   * 1. resolve both paths and refuse (source missing / target exists / outside the repo / inside the
   *    control plane / into itself) — all by throwing, with zero side effects;
   * 2. `moveBrickDirectory` — a single `rename(2)` of the whole tree;
   * 3. write `brick.path` through the ordinary CAS path (`upsertBrick`), then record the move.
   *
   * If step 3 fails the tree is already moved, so the move is rolled back rather than leaving the
   * blueprint pointing at a directory that no longer exists.
   *
   * Nothing inside the directory is read, filtered, or rewritten: its `.git`, its untracked files, and
   * any other tool's directory (a nested `.dsh-graph`, say) travel with it byte for byte.
   */
  async relocateBrick(
    brickId: string,
    targetPath: string | undefined,
    actor: Actor,
  ): Promise<RelocateResult> {
    const blueprint = this.service.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new HostError('NOT_INITIALIZED', `Unknown brick "${brickId}".`, { brickId });

    const fromRel = (brick.path ?? defaultBrickPath(brick.id)).replace(/\\/g, '/');
    const toRel =
      targetPath === undefined
        ? // No explicit target: (re)derive the layout path for this brick now.
          deriveBrickPaths(blueprint.bricks, blueprint.layers).get(brickId)
        : targetPath.trim().replace(/\\/g, '/').replace(/\/+$/g, '');
    if (toRel === undefined || toRel.length === 0) {
      throw new HostError('BAD_JSON', `No target path given and none could be derived for brick "${brickId}".`, {
        brickId,
      });
    }

    const warnings: string[] = [];
    this.deps.log?.(`relocate ${brickId}: ${fromRel} -> ${toRel}`);

    try {
      moveBrickDirectory(this.service.rootDir, fromRel, toRel);
    } catch (error) {
      // A refusal is a normal outcome the model must be able to act on, not a stack trace.
      throw new Error(
        `Cannot move brick "${brickId}" from "${fromRel}" to "${toRel}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let revision: number;
    try {
      const current = this.service.readBlueprint();
      const result = this.service.upsertBrick(
        { ...brick, path: toRel },
        { baseRevision: current.revision, actor },
      ) as { readonly revision: number };
      revision = result.revision;
    } catch (error) {
      // The tree moved but the blueprint did not: undo the move so the two never disagree.
      try {
        moveBrickDirectory(this.service.rootDir, toRel, fromRel);
      } catch (rollbackError) {
        warnings.push(
          `blueprint write failed AND the directory could not be moved back: ${String(rollbackError)}`,
        );
      }
      throw error;
    }

    this.service.appendEvent(
      'brick.relocated',
      { brick_id: brickId, from: fromRel, to: toRel, revision },
      actor,
    );

    // A registered DSH workspace still points at the old path. Register the new directory as a
    // workspace so the brick is addressable there (`create` is idempotent per canonical path).
    //
    // The binding file is deliberately **not** rewritten: the goal requires the control plane to
    // change only by the relocation record, and the binding is the user-visible join between a brick
    // and its supervisor session — rebinding is a separate, auditable decision. The caller is told
    // the workspace identity it may need to re-bind.
    const binding = this.service.readBindings().bricks[brickId];
    const workspaceId = binding?.workspace_id ?? null;
    if (workspaceId !== null) {
      try {
        const absolute = pathIn(this.service.rootDir, toRel);
        await this.workspaceRegistry.create(absolute, brick.title || brick.id);
        warnings.push(
          `the existing supervisor binding (workspace ${workspaceId}) still names the old directory "${fromRel}"; ` +
            `the moved tree is registered at "${toRel}" — re-bind the supervisor to work in the new location`,
        );
      } catch (error) {
        warnings.push(`workspace registration for "${toRel}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return { brickId, from: fromRel, to: toRel, revision, warnings };
  }

  // -- 2. bind supervisor ---------------------------------------------------

  /**
   * Create (or resume) the brick's supervisor session and attach it to the nested workspace.
   *
   * The `setup` callback runs on the **agent-scoped** context: the contract context and the
   * session-exclusive `brick_report_brick` tool registered there exist for that session only. That
   * is the mechanism behind the "unrelated sessions cannot see it" requirement — it is not a
   * visibility filter applied later.
   */
  async bindSupervisor(brickId: string, actor: Actor): Promise<BindResult> {
    const blueprint = this.service.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new HostError('NOT_INITIALIZED', `Unknown brick "${brickId}".`, { brickId });

    // The brick's *declared* directory (g-013 problem 3): a provisioned brick has `brick.path`, so a
    // supervisor is never attached to a stale `bricks/<id>` that no longer exists.
    const absolute = brickDirectoryOf(this.service.rootDir, brick);
    if (!existsSync(absolute)) {
      throw new HostError(
        'NOT_INITIALIZED',
        `Brick "${brickId}" has no workspace yet. Call brick_provision_workspace first.`,
        { brickId },
      );
    }

    const context = this.service.getSupervisorContext(brick.id);
    const previous = this.service.readBinding(brick.id)?.supervisor_session_id ?? null;
    const sessionId = (previous ?? this.deps.newSessionId()) as SessionId;

    // The preset is resolved **before** anything is created (g-018). A session whose setup cannot
    // mount a preset has no ordinary tools at all, so creating it first and reporting the failure
    // afterwards would leave exactly the crippled supervisor this target exists to remove. This
    // also runs before `agents.get`, so a refusal is side-effect free even when a live session
    // already exists: an unbound/dangling profile state is reported, not silently half-repaired.
    const preset = await this.resolvePreset();
    const setup = this.makeSetup(brick.id, sessionId, context, preset.id);

    let created = false;
    const existing = previous === null ? null : this.agents.get(sessionId);
    if (existing !== null && existing !== undefined) {
      // Already live: nothing to create; the observer index is still (re)established.
      //
      // g-023: an already-live Agent may have been restored by the host (UI open after a restart,
      // clear/compaction) through the host's own setup, which never runs the plugin's. Re-apply the
      // session-scoped injections here as an explicit repair; `ensureSupervisorSurface` is
      // idempotent, so the normal case (created by this plugin) is a no-op.
      this.sessionIndex.set(String(sessionId), brick.id);
      this.ensureSupervisorSurface(existing, brick.id, String(sessionId), context);
    } else {
      // The model route is resolved **before** any session is created or loaded (g-015).
      //
      // Without `agentOptions` the host's `AgentModel.current()` returns undefined and the loop's
      // `preStep` throws `agent "<id>" has no provider/model` on turn 1: the session is created,
      // looks bound in the UI, and never does any work. Failing here instead keeps a doomed session
      // out of the log and tells the Master exactly what is missing.
      const agentOptions = this.resolveAgentOptions();
      const handle =
        previous !== null
          ? await this.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
          : await this.agents.create({
              sessionId,
              meta: {
                cwd: absolute,
                // Durable session data: the id `setup` mounts into this Agent's scope. It is the
                // *resolved* id (not the raw override), so the header names what was composed.
                agentPreset: preset.id,
              },
              agentOptions,
              setup,
            });
      this.handles.set(String(sessionId), handle);
      this.sessionIndex.set(String(sessionId), brick.id);
      created = true;
    }

    const binding = this.service.writeBinding(brick.id, { supervisor_session_id: String(sessionId) });
    let attached = false;
    const workspaceId = binding.workspace_id;
    if (workspaceId !== null) {
      const workspace = await this.attachToWorkspace(workspaceId, sessionId);
      attached = workspace !== null;
    }

    this.service.appendEvent(
      'supervisor.bound',
      { brick_id: brick.id, session_id: String(sessionId), workspace_id: workspaceId, created, agent_preset: preset.id },
      actor,
    );
    this.service.emit('supervisor/bound', { brickId: brick.id, sessionId: String(sessionId), created }, brick.id);

    // g-033: a deterministic name for a supervisor session created by a machine path (the directive
    // message's source is `dsh-bricks-directive`, not human input, so the host's automatic titling
    // never runs). Applied through the host's formal session-title service, after the session
    // exists; a profile without that service degrades to `unavailable` instead of failing the bind.
    const sessionTitle = this.applySupervisorTitle(brick.id, brick.title, sessionId);

    return {
      brickId: brick.id,
      sessionId: String(sessionId),
      workspaceId,
      attached,
      created,
      agentPreset: preset.id,
      sessionTitle,
    };
  }

  /**
   * Give a supervisor session its deterministic title through `ctx.sessionTitle.rename`, without
   * ever stomping a title a human set (g-033).
   *
   * **Policy.** The planned title is `<brick title or brick id> · Supervisor`. It is applied only
   * when the session's current title is:
   *
   * - absent (`get()` returns nothing) — a fresh machine-path session that the host never titled;
   * - blank / a placeholder such as "Untitled" / "未命名" — a machine-path session the host shows as
   *   untitled;
   * - already exactly the planned title — an idempotent re-bind, nothing to change;
   * - a title this plugin previously applied for this session — its own name, refreshed after a
   *   brick retitle.
   *
   * Anything else is a human (or provider) title and is **kept**: an existing live session renamed by
   * the user, a resumed session with a pinned `user` title canary, a provider-generated title with
   * its own text. A title whose `source.kind === 'user'` is never overwritten unless it is blank,
   * untitled-looking, or exactly the name this plugin set (the host marks BOTH a human rename and
   * this plugin's `rename()` call as `user`, so the text and our own record are what tell them
   * apart).
   *
   * The planned title is a pure function of the brick, so a resumed session re-checks it after the
   * host restores the Agent (`agent/created`): a session with no title gets one; a session with a
   * human title keeps it.
   */
  private applySupervisorTitle(brickId: string, brickTitle: string, sessionId: SessionId): BindResult['sessionTitle'] {
    const title = plannedSupervisorTitle(brickId, brickTitle);
    const service = this.sessionTitleService();
    if (service === null) {
      this.deps.log?.(
        `supervisor title not applied for ${String(sessionId)}: this DSH profile exposes no sessionTitle service`,
      );
      return { title, status: 'unavailable', reason: 'session_title_service_missing' };
    }
    const session = this.sessionOf(sessionId);
    if (session === null) {
      this.deps.log?.(`supervisor title not applied for ${String(sessionId)}: no live Session object reachable`);
      return { title, status: 'unavailable', reason: 'live_session_unavailable' };
    }
    let current: { readonly title: string; readonly source?: { readonly kind: string } } | undefined;
    try {
      current = typeof service.get === 'function' ? service.get(session) : undefined;
    } catch {
      // A `get` failure must not prevent the rename attempt; the rename itself is the guarded step.
      current = undefined;
    }
    const existingTitle = current?.title ?? null;
    const key = String(sessionId);
    const recorded = this.knownTitles.get(key) ?? null;
    // `recorded` is the title the host accepted from this plugin for this session. A title that is
    // neither recorded nor missing/placeholder is a human/provider title and is never replaced.
    if (existingTitle !== null && !shouldReplaceSupervisorTitle(existingTitle, current?.source?.kind, recorded, title)) {
      return { title, status: 'kept-existing', reason: existingTitle === title ? 'already_named' : 'user_title_kept' };
    }
    if (existingTitle === title) {
      this.knownTitles.set(key, existingTitle);
      return { title, status: 'kept-existing', reason: 'already_named' };
    }
    try {
      service.rename(session, title);
      this.knownTitles.set(key, title);
      return { title, status: 'applied', reason: null };
    } catch (error) {
      // A title is never worth failing a bind: the session exists, the binding is written.
      this.deps.log?.(
        `supervisor title rename failed for ${String(sessionId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { title, status: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** `ctx.sessionTitle` (read live through `ctx.get`, like every optional host service). */
  private sessionTitleService(): SessionTitleService | null {
    const service = this.deps.ctx.get('sessionTitle') as SessionTitleService | undefined;
    return service !== undefined && service !== null && typeof service.rename === 'function' ? service : null;
  }

  /** The live `Session` object for a supervisor session, or `null` when none is reachable. */
  private sessionOf(sessionId: SessionId): Session | null {
    const live = this.resolveAgent(String(sessionId));
    const session = live?.session ?? null;
    if (session !== null && session !== undefined) return session;
    const handle = this.handles.get(String(sessionId));
    return handle?.agent.session ?? null;
  }

  /**
   * Ensure an **already-live** supervisor Agent carries the session-scoped setup (g-023).
   *
   * The report tool, the read-only contract context and the question observer are registered on the
   * Agent's own context. `makeSetup` installs them while the Agent is being created/resumed, but the
   * host can also materialize an Agent **without** the plugin's setup: opening a session in the UI
   * after a restart runs `api-session-controller`'s `composeAgent` (model selection + preset mount)
   * only. The `agent/created` listener in `host/index.ts` calls this for every restored Agent, and
   * `bindSupervisor` calls it when `agents.get()` already returns a live Agent.
   *
   * @param agent - live Agent whose `ctx` should be repaired.
   * @param brickId - supervisor brick; read from the durable bindings when omitted.
   * @param sessionId - session identity; read from the Agent when omitted.
   * @param context - pre-loaded contract context (bind/dispatch already have it).
   * @returns `true` when at least one injection was newly applied.
   */
  ensureSupervisorSurface(
    agent: AgentLike,
    brickId?: string,
    sessionId?: string,
    context?: SupervisorContractContext,
  ): boolean {
    const identity = sessionId ?? String(agent.session?.id ?? agent.id ?? '');
    if (identity.length === 0) return false;
    const agentCtx = agent.ctx;
    if (agentCtx === undefined || agentCtx === null) return false;

    let resolvedBrick = brickId ?? null;
    if (resolvedBrick === null) {
      try {
        resolvedBrick = this.service.brickForSupervisorSession(identity);
      } catch {
        resolvedBrick = null;
      }
    }
    if (resolvedBrick === null) return false;

    try {
      const contractContext = context ?? this.service.getSupervisorContext(resolvedBrick);
      return this.installSupervisorSurface(agentCtx, resolvedBrick, identity, contractContext);
    } catch (error) {
      this.deps.log?.(
        `supervisor surface restore failed for session ${identity}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /**
   * g-033: ensure a restored supervisor session shows its deterministic title — without ever
   * overriding a title a human set.
   *
   * The host restores Agents through its own setup (`agent/created`), which does not know about the
   * plugin's title. A session restored from before naming existed gets the deterministic name now;
   * a session with a human title (or a provider title) keeps it. Same policy as {@link bindSupervisor}.
   */
  ensureSupervisorTitle(agent: AgentLike, brickId?: string, sessionId?: string): BindResult['sessionTitle'] | null {
    try {
      const identity = sessionId ?? String(agent.session?.id ?? agent.id ?? '');
      if (identity.length === 0) return null;
      let resolved = brickId ?? null;
      if (resolved === null) resolved = this.service.brickForSupervisorSession(identity);
      if (resolved === null) return null;
      const brick = this.service.readBlueprint().bricks.find((b) => b.id === resolved);
      if (brick === undefined) return null;
      return this.applySupervisorTitle(brick.id, brick.title, identity as SessionId);
    } catch (error) {
      this.deps.log?.(
        `supervisor title restore failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async attachToWorkspace(workspaceId: string, sessionId: SessionId): Promise<Workspace | null> {
    const registry = this.workspaceRegistry;
    const workspace = typeof registry.get === 'function' ? registry.get(workspaceId as never) : undefined;
    if (!workspace) return null;
    await workspace.attachSession(sessionId);
    return workspace;
  }

  /**
   * Resolve the Agent preset a supervisor session will be composed from, or refuse **before**
   * creating one (g-018).
   *
   * Resolution order — two configuration tiers, then the registry's own default:
   *
   * 1. **`.dsh-brick/config.yaml` → `supervisor.default_agent_preset`** (per project, edited through
   *    the plugin, User-Only at the HTTP boundary). This is the real knob; it is read live on every
   *    bind, so a change takes effect on the next `brick_bind_supervisor` without a restart.
   * 2. **Plugin config `supervisorPreset`** — the deployment-wide override in `cordis.patch.yml`,
   *    for a profile that pins every project's supervisors to one preset.
   * 3. **The registry's default** — `resolve(undefined)`, the host's own `requested(undefined)` →
   *    `defaultId` semantics. Deliberately *not* a hard-coded `'standard'`: preset ids are
   *    deployment-defined, and a guess makes `resolve` throw `agent-preset/not-found`.
   *
   * Blank strings count as "not configured" for the same reason the model route refuses them: a
   * whitespace-only row is not a preset id.
   *
   * Fail-loud, all **before** `agents.create`/`resume`:
   *
   * - no `agentPresets` service -> `AGENT_PRESET_UNAVAILABLE` (a minimal headless profile)
   * - `resolve` rejects (`agent-preset/not-found`, `agent-preset/no-default`) -> `AGENT_PRESET_UNAVAILABLE`
   * - `resolve` reports a `broken` diagnostic -> `AGENT_PRESET_UNAVAILABLE` (an unusable row would
   *   make `mount` throw `agent-preset/invalid` later, after the session was already visible)
   *
   * Every refusal carries an actionable `hint`, so the Master reads the fix instead of a stack trace.
   */
  private async resolvePreset(): Promise<{ readonly id: string }> {
    const presets = this.deps.ctx.get('agentPresets') as AgentPresets | undefined;
    if (!presets || typeof presets.resolve !== 'function') {
      throw this.presetError(
        'This DSH profile exposes no agentPresets service, so a supervisor session could be created only ' +
          'without its standard tools (bash/read/write/edit/glob/grep). Refusing to create such a session.',
        {
          reason: 'agent_preset_service_missing',
          hint:
            'Compose @deepseek-ai/dsh-agent-preset-registry with at least one preset row in the profile ' +
            '(dsh-base does this by default), then call brick_bind_supervisor again.',
        },
      );
    }

    const fromProject = this.configuredProjectPreset();
    const fromPlugin = nonBlank(this.deps.agentPreset);
    const requested = fromProject ?? fromPlugin ?? undefined;
    const source =
      fromProject !== null
        ? 'supervisor.default_agent_preset'
        : fromPlugin !== null
          ? 'plugin_config.supervisorPreset'
          : 'agentPresets.default';

    const resolved = await this.awaitPreset(presets.resolve(requested), requested, source);
    const broken = typeof resolved.broken === 'string' && resolved.broken.length > 0 ? resolved.broken : null;
    const id = typeof resolved.id === 'string' && resolved.id.length > 0 ? resolved.id : null;
    if (broken !== null) {
      throw this.presetError(
        `Agent preset "${id ?? requested ?? '(default)'}" resolved but is not usable: ${broken}`,
        {
          reason: 'agent_preset_broken',
          source,
          ...(requested !== undefined ? { agentPreset: requested } : {}),
          diagnostic: broken,
          hint:
            'That preset row failed to activate (one of its plugins is missing or misconfigured). Fix the row ' +
            'in the profile, or point `supervisor.default_agent_preset` / plugin config `supervisorPreset` at a ' +
            'working preset, then call brick_bind_supervisor again.',
        },
      );
    }
    if (id === null) {
      throw this.presetError('The agentPresets service resolved no preset id for the supervisor session.', {
        reason: 'agent_preset_unresolved',
        source,
        ...(requested !== undefined ? { agentPreset: requested } : {}),
      });
    }
    return { id };
  }

  /**
   * Settle `presets.resolve(...)`, turning a rejection into the one actionable refusal.
   *
   * A rejection the registry raises **synchronously** is reported on the spot, before this method's
   * first `await`, which keeps the common misconfiguration (`agent-preset/not-found`,
   * `agent-preset/no-default`) a same-tick refusal — no other bind can interleave with it. An actual
   * asynchronous rejection is awaited and refused the same way before anything is created.
   */
  private awaitPreset(
    pending: Promise<{ readonly id?: string; readonly broken?: string }>,
    requested: string | undefined,
    source: string,
  ): Promise<{ readonly id?: string; readonly broken?: string }> {
    // The registry's `requested()` throws synchronously for the two *configuration* mistakes that
    // matter most (no default configured, unknown id) — before it even returns a promise. Probe that
    // shape first so those stay a same-tick refusal; anything genuinely async is caught below.
    let settled: Promise<{ readonly id?: string; readonly broken?: string }>;
    try {
      settled = Promise.resolve(pending);
    } catch (error) {
      throw this.resolveFailure(requested, source, error);
    }
    return settled.catch((error: unknown) => {
      throw this.resolveFailure(requested, source, error);
    });
  }

  /**
   * `supervisor.default_agent_preset` from the brick project's own config (g-018).
   *
   * An uninitialized or unparsable project is not a preset problem: `brick_bind_supervisor` refuses
   * an uninitialized project on its own path (before this runs), and a broken config is reported by
   * every ordinary read. Returning `null` here keeps this resolver from masking either.
   */
  private configuredProjectPreset(): string | null {
    try {
      return nonBlank(this.service.readConfig().supervisor.default_agent_preset);
    } catch {
      return null;
    }
  }

  /** Turn a `presets.resolve` rejection into the one `AGENT_PRESET_UNAVAILABLE` refusal. */
  private resolveFailure(requested: string | undefined, source: string, error: unknown): HostError {
    const code = remoteErrorCode(error);
    const upstream = error instanceof Error ? error.message : String(error);
    const hint =
      code === 'agent-preset/not-found'
        ? `No agent preset named "${requested ?? '(unset)'}" exists in this profile. Fix the id ` +
          `(${source === 'supervisor.default_agent_preset' ? 'config.yaml → supervisor.default_agent_preset' : 'plugin config supervisorPreset'}) ` +
          "to one of the profile's preset ids, or remove the override so the registry default applies."
        : code === 'agent-preset/no-default'
          ? 'This profile configures no default agent preset. Set `default` on ' +
            '@deepseek-ai/dsh-agent-preset-registry, or pin one with `supervisor.default_agent_preset` / ' +
            'plugin config `supervisorPreset`.'
          : 'Check that @deepseek-ai/dsh-agent-preset-registry is composed with at least one loadable preset ' +
            'row, then call brick_bind_supervisor again.';
    return this.presetError(
      `Could not resolve the agent preset for the supervisor session` +
        `${requested !== undefined ? ` ("${requested}")` : ''}: ${upstream.replace(/\.+$/, '')}. Refusing to ` +
        'create a session without its standard tools.',
      {
        reason: 'agent_preset_unresolved',
        source,
        ...(requested !== undefined ? { agentPreset: requested } : {}),
        ...(code !== null ? { upstreamCode: code } : {}),
        hint,
      },
    );
  }

  /** One constructor for the whole preset refusal family, so every path carries a `hint`. */
  private presetError(message: string, details: Readonly<Record<string, unknown>>): HostError {
    return new HostError('AGENT_PRESET_UNAVAILABLE', message, details);
  }

  /**
   * Resolve the model route for a supervisor session, or refuse **before** creating one (g-015).
   *
   * The route comes from `ctx.agentDefaultModel` — the transport-independent default `dsh-base`
   * composes and every host entry point (`api-session-controller`, `dsh-headless`) already reads for
   * its own Agents. It is read through **live accessors**, not a snapshot: the host captures the
   * getter value at step preparation, so a session created before the operator changes the default
   * still follows the current one (this mirrors the host's own `agentOptions()`).
   *
   * `agentPreset` is deliberately **not** consulted as a model source: a preset row is
   * `{ id, name, description, order, plugins }` — it composes tools and prompt sections and carries
   * no provider/model (verified against `dsh-agent-preset`). Assuming otherwise was exactly the kind
   * of guess that let the original defect reach production.
   *
   * Everything that can be wrong is checked **here**, before `agents.create`/`resume`:
   *
   * - the service is missing (profile composes no `dsh-agent-default-model`) -> `MODEL_SELECTION_UNAVAILABLE`
   * - it reports a blank/absent `provider` or `model` -> `MODEL_SELECTION_UNAVAILABLE`
   *
   * Both cases would otherwise produce a session whose every turn dies in `preStep`. The thrown
   * error carries an actionable `hint`, so the Master sees the fix rather than a stack trace.
   */
  private resolveAgentOptions(): AgentOptions {
    const defaults = this.deps.ctx.get('agentDefaultModel') as Context['agentDefaultModel'];
    if (!defaults || typeof defaults.currentSelection !== 'function') {
      throw new HostError(
        'MODEL_SELECTION_UNAVAILABLE',
        'This DSH profile exposes no agentDefaultModel service, so no provider/model can be chosen for the ' +
          'supervisor session. Refusing to create a session that could not start a turn.',
        {
          hint:
            'Compose @deepseek-ai/dsh-agent-default-model in the profile (dsh-base does this by default) with a ' +
            'valid provider/model, or pick a model in the UI settings, then call brick_bind_supervisor again.',
          reason: 'agent_default_model_service_missing',
        },
      );
    }

    // Live accessors: the host captures these at step preparation (see AgentOptions in host/types.ts).
    const read = (): { provider?: string; model?: string; reasoningEffort?: string } => {
      try {
        return defaults.currentSelection() ?? {};
      } catch {
        // A throwing Config accessor is a deployment fault, reported by the blank-route check below.
        return {};
      }
    };

    const initial = read();
    const blank = nonBlank(initial.provider) === null || nonBlank(initial.model) === null;
    if (blank) {
      throw new HostError(
        'MODEL_SELECTION_UNAVAILABLE',
        'The profile\'s default model selection is empty (no provider and/or model), so the supervisor ' +
          'session would fail its first turn. Refusing to create it.',
        {
          hint:
            'Set a default model in DSH settings (or configure @deepseek-ai/dsh-agent-default-model with ' +
            '`provider` and `model`), then call brick_bind_supervisor again.',
          reason: 'agent_default_model_blank',
          selection: { provider: nonBlank(initial.provider), model: nonBlank(initial.model) },
        },
      );
    }

    const live: AgentOptions = {
      get provider() {
        return read().provider;
      },
      get model() {
        return read().model;
      },
      get reasoningEffort() {
        return read().reasoningEffort;
      },
    };
    return live;
  }

  /** Build the agent-scoped setup: contract context injection + exclusive report tool. */
  private makeSetup(
    brickId: string,
    sessionId: SessionId,
    context: SupervisorContractContext,
    presetId: string,
  ): AgentSetup {
    return async (agentCtx: Context) => {
      // 1. Compose the preset first (g-018): this is what contributes the Agent's ordinary tools
      //    and prompt sections. Everything below is *added* to that composition — the host's own
      //    `composeAgent` setup does exactly these two steps, and this plugin does not pass through
      //    it, so the mount has to happen here or not at all.
      //
      //    The service is looked up on the **agent** context, like the host's setup does (`agentCtx`
      //    is a child of the plugin ctx and sees the same instance). Absence is a hard failure at
      //    this point: a supervisor with no preset is precisely the defect, so do not degrade into
      //    it — throwing here rolls the Agent's scope back, and `create`/`resume` rejects.
      const presets = agentCtx.get('agentPresets') as AgentPresets | undefined;
      if (!presets || typeof presets.mount !== 'function') {
        throw this.presetError(
          `The agent context exposes no agentPresets service, so the agent preset "${presetId}" cannot be ` +
            'composed into this supervisor session. Refusing to create a session without its standard tools.',
          { reason: 'agent_preset_service_missing_on_agent_context', agentPreset: presetId },
        );
      }
      await presets.mount(agentCtx, presetId);

      // 2. Then the session-exclusive report tool, and the read-only contract context.
      this.installSupervisorSurface(agentCtx, brickId, String(sessionId), context);
    };
  }

  /**
   * Apply the three session-scoped supervisor injections, each at most once per Agent context.
   *
   * Shared by `makeSetup` (create/resume), `bindSupervisor` (already-live repair) and the
   * `agent/created` listener (resume/clear/compaction self-heal). Idempotency lives here so every
   * entry point has the same guarantee: no duplicate `tools.register`, no duplicate
   * `dsh-bricks-supervisor-contract` context, no duplicate question observer.
   */
  private installSupervisorSurface(
    agentCtx: Context,
    brickId: string,
    sessionId: string,
    context: SupervisorContractContext,
  ): boolean {
    let state = supervisorSurfaceStates.get(agentCtx);
    if (state === undefined) {
      state = { report: false, contract: false, observer: false };
      supervisorSurfaceStates.set(agentCtx, state);
    }
    let installed = false;

    if (!state.report) {
      const tools = agentCtx.get('tools') as ToolsService | undefined;
      if (tools && typeof tools.register === 'function') {
        try {
          tools.register(this.deps.makeReportTool(brickId, sessionId));
          state.report = true;
          installed = true;
        } catch (error) {
          if (!isAlreadyRegisteredError(error)) throw error;
          // Another registration of the exact exclusive tool already sits in this scope.
          state.report = true;
        }
      }
    }

    if (!state.contract) {
      const systemPrompt = agentCtx.get('systemPrompt') as Context['systemPrompt'] | undefined;
      if (systemPrompt && typeof systemPrompt.context === 'function') {
        try {
          systemPrompt.context({
            name: 'dsh-bricks-supervisor-contract',
            order: 40,
            // Literal text: a brick id or spec path containing `{{` must never be interpolated.
            interpolate: false,
            text: () => renderSupervisorContext(context),
          });
          state.contract = true;
          installed = true;
        } catch (error) {
          if (!isAlreadyRegisteredError(error)) throw error;
          state.contract = true;
        }
      }
    }

    if (!state.observer) {
      if (this.observeQuestions(agentCtx, brickId, sessionId)) {
        state.observer = true;
        installed = true;
      }
    }

    return installed;
  }

  /**
   * Passive `user-questions/request` observer (DESIGN.md §6.4): record then **strictly delegate**.
   *
   * The `finally` clear is the point: whatever the answerer decides — answer, cancel, unavailable —
   * the badge disappears. The observer never resolves the question itself; hijacking the answer
   * would silently steal the human's decision.
   */
  private observeQuestions(agentCtx: Context, brickId: string, sessionId: string): boolean {
    if (typeof agentCtx.on !== 'function') return false;
    try {
      agentCtx.on('user-questions/request', (async (...args: unknown[]) => {
        const next = args.at(-1);
        const request = args[0];
        this.questionSeq += 1;
        const id = `${sessionId}:question-${this.questionSeq}`;
        this.service.markPendingQuestion({ id, brickId, sessionId, prompt: describeQuestion(request) });
        try {
          return typeof next === 'function' ? await (next as () => Promise<unknown>)() : undefined;
        } finally {
          this.service.clearPendingQuestion(id);
        }
      }) as never);
      return true;
    } catch {
      // The waterfall may be absent on older hosts; observation is best-effort by design.
      return false;
    }
  }

  // -- 3. dispatch ---------------------------------------------------------

  /**
   * `brick_dispatch_directive`: gate on frozen contracts, write the directive, wake the supervisor.
   *
   * Hard constraint #3 lives here rather than in the tool body so that the HTTP route (a future
   * UI-triggered "send directive" button) cannot bypass it: one implementation, two callers.
   */
  async dispatch(
    brickId: string,
    directive: { readonly title: string; readonly instructions: string },
    actor: Actor,
  ): Promise<DispatchResult> {
    const blueprint = this.service.readBlueprint();
    const brick = blueprint.bricks.find((b) => b.id === brickId);
    if (!brick) throw new HostError('NOT_INITIALIZED', `Unknown brick "${brickId}".`, { brickId });

    // Gate: throws CONTRACT_NOT_FROZEN with the full report before anything is written.
    const report = assertContractsFrozenForDispatch(blueprint, brick.id, {
      readSpecHash: (contract) => {
        const absolute = pathIn(this.service.rootDir, contract.spec_path);
        if (!existsSync(absolute)) return null;
        try {
          return computeSpecHash(absolute);
        } catch {
          return null;
        }
      },
    });

    const context = this.service.getSupervisorContext(brick.id);
    const graphSequence = context.masterGraphSignal === 'claimed';
    const markdown = renderDirective({ brick, context, blueprint, directive });

    // A cold supervisor will have to be resumed to be woken, and a resume composes a preset (g-018).
    // Resolve it **before** the directive artifact is written: an unusable preset must leave no
    // half-dispatched directive behind for the supervisor to find later, exactly like the contract
    // gate above leaves none.
    const sessionId = this.service.readBinding(brick.id)?.supervisor_session_id ?? null;
    const live = sessionId === null ? null : this.resolveAgent(sessionId);
    const preset = sessionId !== null && live === null ? await this.resolvePreset() : null;

    const artifact = this.service.writeDirective(markdown);

    let woken = false;
    if (sessionId !== null) {
      // A bound supervisor that is not live cannot be woken. Resuming it needs the same model route
      // a fresh create does, so resolve that **first**: if the profile cannot name a model, refuse
      // here instead of writing a directive nobody will ever read (g-015).
      if (live !== null) {
        // g-023: a live supervisor restored by the host (UI open after restart) has no plugin setup;
        // heal the session-scoped injections before waking it, so its first tool call can report.
        this.ensureSupervisorSurface(live, brick.id, sessionId, context);
        live.followup(this.makeDispatchMessage(directive, artifact, brick.id, sessionId, graphSequence));
        woken = true;
      } else {
        // Same ordering as bind: the preset is resolved and refused on **before** the resume, so
        // the wake-up path can never materialize a preset-less supervisor either (g-018).
        const agentOptions = this.resolveAgentOptions();
        const setup = this.makeSetup(brick.id, sessionId as SessionId, context, preset!.id);
        const handle = await this.agents.resume({ resumeSessionId: sessionId as SessionId, agentOptions, setup });
        this.handles.set(sessionId, handle);
        this.sessionIndex.set(sessionId, brick.id);
        handle.agent.followup(this.makeDispatchMessage(directive, artifact, brick.id, sessionId, graphSequence));
        woken = true;
      }
    }

    this.service.appendEvent(
      'directive.dispatched',
      {
        brick_id: brick.id,
        directive_id: artifact.id,
        path: artifact.relativePath,
        woken,
        mock_reminders: report.mockReminders.length,
        graph_sequence: graphSequence,
      },
      actor,
    );
    this.service.emit(
      'directive/dispatched',
      { brickId: brick.id, directiveId: artifact.id, path: artifact.relativePath, woken },
      brick.id,
    );

    return {
      brickId: brick.id,
      directiveId: artifact.id,
      directivePath: artifact.relativePath,
      woken,
      mockReminders: report.mockReminders.length,
      graphSequence,
    };
  }

  /**
   * The wake-up message for one directive.
   *
   * Both paths above build it here, after the session id is known: the message id namespaces by
   * session (see `host/message-id.ts`), so knowing it at construction time is what keeps the two
   * paths from producing distinguishable ids for the same directive.
   */
  private makeDispatchMessage(
    directive: { readonly title: string; readonly instructions: string },
    artifact: { readonly id: string; readonly relativePath: string },
    brickId: string,
    sessionId: string,
    graphSequence: boolean,
  ): UserMessage {
    return makeFollowup(directive, artifact.relativePath, { brickId, directiveId: artifact.id, sessionId, graphSequence });
  }

  /** `ctx.agents.get`, falling back to an explicit resume so a cold session can still be woken. */
  private resolveAgent(sessionId: string): AgentLike | null {
    try {
      return this.agents.get(sessionId as SessionId) ?? null;
    } catch {
      return null;
    }
  }

  // -- passive approval observation ----------------------------------------

  /**
   * Handle one committed `session/event`.
   *
   * Only sessions that are **bound supervisors** are considered, so the observer is O(1) per event
   * and cannot leak other sessions' approvals into the board. `turn/end` sweeps any unsettled
   * approval of that session: a lost `approval/decided` must never leave a permanent badge.
   */
  handleSessionEvent(sessionId: string, event: { readonly type: string; readonly data?: Readonly<Record<string, unknown>> }): void {
    const brickId = this.sessionIndex.get(sessionId) ?? this.service.brickForSupervisorSession(sessionId);
    if (brickId === null || brickId === undefined) return;
    this.sessionIndex.set(sessionId, brickId);
    const data = event.data ?? {};

    switch (event.type) {
      case APPROVAL_ASKED: {
        const id = asString(data['id']);
        if (id === null) return;
        this.service.markApprovalAsked({
          id,
          brickId,
          sessionId,
          toolName: asString(data['toolName']),
          callId: asString(data['callId']),
          reason: asString(data['reason']),
        });
        return;
      }
      case APPROVAL_DECIDED: {
        const id = asString(data['id']);
        if (id === null) return;
        this.service.markApprovalDecided(id, asString(data['outcome']) ?? 'unknown');
        return;
      }
      case TURN_START: {
        this.service.clearApprovalsForSession(sessionId);
        this.service.recordActivity({ sessionId, brickId, state: 'working', eventType: event.type });
        return;
      }
      case TURN_END: {
        this.service.clearApprovalsForSession(sessionId);
        this.service.recordActivity({ sessionId, brickId, state: 'idle', eventType: event.type });
        return;
      }
      default:
        return;
    }
  }

  /** Test/diagnostic accessor: which brick a session is bound to, per this orchestrator. */
  brickForSession(sessionId: string): string | null {
    return this.sessionIndex.get(sessionId) ?? this.service.brickForSupervisorSession(sessionId);
  }
}

// ---------------------------------------------------------------------------
// Rendering helpers (pure; unit-testable without a host)
// ---------------------------------------------------------------------------

/**
 * The deterministic supervisor session title (g-033): `<brick title or brick id> · Supervisor`.
 * A pure function of the brick so the same name is re-derived on every bind/resume/restore.
 */
export function plannedSupervisorTitle(brickId: string, brickTitle: string | undefined | null): string {
  const label = typeof brickTitle === 'string' && brickTitle.trim().length > 0 ? brickTitle.trim() : brickId;
  return `${label} · Supervisor`;
}

/**
 * May the plugin's deterministic title replace what the session currently shows? (g-033)
 *
 * `NO` for anything a human set or a provider generated — the host pins a title on explicit rename
 * (`source.kind === 'user'`) and the plugin's own `rename()` produces the very same source, so
 * the source kind alone cannot tell a human rename from ours: the **text** and our own
 * `lastApplied` record decide. `YES` only for "no title", a blank title, an untitled placeholder,
 * the exact planned title, or the exact title this plugin previously applied for this session.
 */
export function shouldReplaceSupervisorTitle(
  currentTitle: string | null | undefined,
  sourceKind: string | null | undefined,
  lastApplied: string | null | undefined,
  planned: string,
): boolean {
  if (currentTitle === null || currentTitle === undefined) return true;
  const trimmed = currentTitle.trim();
  if (trimmed.length === 0) return true;
  if (isUntitledPlaceholder(trimmed)) return true;
  if (trimmed === planned) return true;
  if (lastApplied !== null && lastApplied !== undefined && trimmed === lastApplied) return true;
  // Everything else is a title someone (human or provider) chose: keep it.
  // (`sourceKind` is not consulted: the host marks both a human rename and this plugin's own
  //  rename() with the `user` source, so the text and the plugin's own record are what decide.)
  void sourceKind;
  return false;
}

/** Titles the host/UI shows for a session that has not been named yet. */
const UNTITLED_PLACEHOLDERS: readonly string[] = [
  'untitled',
  '未命名',
  'new session',
  '新会话',
  '未命名会话',
  '(untitled)',
  'session',
];

function isUntitledPlaceholder(title: string): boolean {
  const lowered = title.toLowerCase();
  return UNTITLED_PLACEHOLDERS.includes(lowered);
}

/**
 * The fixed dsh-graph start-up sequence (g-033), rendered into the supervisor prompt, the directive
 * and the dispatch wake-up message whenever the Brick Master has claimed dsh-graph supervision.
 *
 * The parent→child direction is the 负责人's ruling: "如启用了 dsh-graph 并 claim 成主管，则让子工作区
 * 内主管都 claim 主管". When the master has not claimed, none of this is forced.
 */
export const GRAPH_STARTUP_SEQUENCE = [
  '1. 加载 `dsh-graph-supervisor` 技能（显式调用 skill `dsh-graph-supervisor`）。',
  '2. 调用 `graph_claim_supervisor` 把本砖块工作区的 `.dsh-graph/project.yaml` 的 `supervisor.session` 设为本会话 id。',
  '3. 校验 `supervisor.session` 等于绑定会话 id（`graph_claim_supervisor` 成功后 `graph_*` 日常管理工具才对本会话可见）。',
  '4. 之后再用正式 `graph_*` 工具创建目标与判据。',
].join('\n');

/** One-paragraph variant for the wake-up followup (the message the model reads first). */
export const GRAPH_WAKEUP_LINE =
  '本砖块启用 dsh-graph 主管接管（主工作区 Brick Master 已 claim）：先加载 skill `dsh-graph-supervisor` → ' +
  '调用 `graph_claim_supervisor` → 校验 `.dsh-graph/project.yaml` 的 `supervisor.session` 等于本会话 id → ' +
  '再创建目标和判据；不要用直接 import `core/ops.js`、手写 `project.yaml` 或伪造事件替代正式工具。';

/** The dsh-graph section shared by the supervisor context and the directive (null when optional). */
function renderGraphSection(context: SupervisorContractContext): string[] {
  if (context.masterGraphSignal !== 'claimed') return [];
  const lines = [
    '## dsh-graph 主管接管（主工作区 Brick Master 已启用并 claim 为主管）',
    '',
    '本建筑的主工作区已启用 dsh-graph 且 Brick Master 已 claim 为 graph 主管；因此本砖块也必须在**本砖块工作区**完成正式接管。固定启动序列：',
    '',
    GRAPH_STARTUP_SEQUENCE,
    '',
  ];
  if (context.brickGraphDirPresent) {
    lines.push('本砖块工作区已有 `.dsh-graph/` 目录，直接按上述顺序执行。');
  } else {
    lines.push(
      '本砖块工作区**尚无 `.dsh-graph/` 目录**：上述步骤需要本砖块自己的 dsh-graph 项目（`.dsh-graph/project.yaml` 与 `events.jsonl`）。',
      'dsh-graph 会在本砖块工作区（即你的会话 cwd）首次调用 `graph_*` 工具时惰性初始化 `.dsh-graph/`（`graph_claim_supervisor` 属于 `graph_*`，会顺带建出骨架），',
      '因此直接从上面的第 1 步开始：加载技能后调用 `graph_claim_supervisor` 即可；不得手写 `project.yaml`、伪造 `supervisor.claimed` 事件，或直接 import `dsh-graph/core/ops.js` 绕过正式工具。',
    );
  }
  lines.push(
    '',
    '**禁止替代路径**：不要用直接 import `dsh-graph/core/ops.js`、手写配置、伪造事件、Timeline 或其他任务树来替代上述正式流程；',
    '接管失败就以 `blocked` 回报并说明原因。**Brick `ready` 回执不等于 dsh-graph 验收/交付完成。**',
  );
  return lines;
}

export function renderBrickManifest(brick: Brick, blueprint: Blueprint): string {
  const lines = [
    `# Brick manifest — managed by dsh-bricks (brick_provision_workspace).`,
    `id: ${brick.id}`,
    `title: ${brick.title}`,
    `layer: ${brick.layer}`,
    `kind: ${brick.kind}`,
    `version: ${brick.version}`,
    `status: ${brick.status}`,
    `structure: ${blueprint.structure.id}`,
  ];
  if (brick.delivery !== undefined) {
    lines.push(`delivery: ${brick.delivery.mode}`);
    lines.push(`delivery_build: ${effectiveDeliveryBuild(brick.delivery)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The delivery semantics block shared by the directive template and the supervisor context
 * (g-035). It states the two contracts and the migration expectation, so a supervisor knows
 * whether it ships a built artifact (`frozen`) or may be rebuilt from source (`recompilable`),
 * and — in both cases — that the artifact has to work in another building.
 */
function renderDeliverySection(delivery: BrickDelivery | undefined): string[] {
  if (delivery === undefined) {
    return [
      '- [ ] Delivery semantics: your brick declares no `delivery` block — the integrator will not mount',
      '      anything. Ask the Master which delivery mode applies before reporting `ready`.',
    ];
  }
  const policy = effectiveDeliveryBuild(delivery);
  const lines: string[] = [];
  const semantics = policy === 'frozen'
    ? [
        '**Delivery: `frozen`** — the integrator accepts, extracts, checks and mounts the artifact you',
        'deliver; it does **not** run your source build during integration.',
        '  - Commit the built artifact (matching `delivery.extract_from`, e.g. `dist/**`) together with the',
        '    entry point, dependency manifest, runtime resources and a verifiable source/provenance record.',
        '  - Your `build_cmd` is not executed at integration time (if one is declared, the blueprint is',
        '    inconsistent — remove it or switch to `recompilable`).',
      ]
    : [
        '**Delivery: `recompilable`** — the integrator may rebuild your brick from its committed sources in',
        'a **closed build tree** (a clean `git archive` of HEAD at a different, temporary path).',
        `  - The build command (\`${delivery.build_cmd ?? 'build_cmd'}\`) and every script it runs must read only`,
        '    files inside this brick, plus declared dependencies (lockfile / declared package versions /',
        '    explicitly provided upstream artifacts).',
        '  - Never reference `../`, an absolute path, a parent-directory scan or a temporary path: the',
        '    other buildings / sibling checkouts / plugin staging directory will not exist there.',
        '  - Do not "fix" a build by searching wider (deeper `../` globs, `find ..`, another temp dir).',
        '    If the input belongs to the brick, commit it or declare it as a dependency.',
      ];
  lines.push(...semantics);
  lines.push(
    '  - **Migration acceptance**: the artifact/build must work after moving to another building, another',
    '    absolute path and another temporary extraction path, with no original sibling checkout nearby.',
    '    Passing only where the original siblings happen to exist is not evidence.',
    '  - Your `ready` means "this brick\'s own scope passes" — it is not integration success or full',
    '    acceptance; integration and the overall acceptance are separate gates run by the Master.',
  );
  return lines;
}

export function renderDirective(input: {
  readonly brick: Brick;
  readonly context: SupervisorContractContext;
  readonly blueprint: Blueprint;
  readonly directive: { readonly title: string; readonly instructions: string };
}): string {
  const { brick, context, blueprint, directive } = input;
  const provided = context.providedContracts.length
    ? context.providedContracts
        .map((c) => `- \`${c.id}\` (v${c.version}) — spec \`${c.specPath}\`${c.verifyCmd ? `, verify: \`${c.verifyCmd}\`` : ''}`)
        .join('\n')
    : '- (none)';
  const consumed = context.consumedContracts.length
    ? context.consumedContracts
        .map(
          (c) =>
            `- \`${c.id}\` from \`${c.provider}\` (${c.versionRange}) — spec \`${c.specPath}\`` +
            (c.siblingId !== null ? ` [sibling ${c.siblingId}${c.mockPath !== null ? `, mock ${c.mockPath}` : ''}${c.endpointEnv !== null ? `, env ${c.endpointEnv}` : ''}]` : ''),
        )
        .join('\n')
    : '- (none)';

  return [
    `# Directive: ${directive.title}`,
    '',
    `- Brick: \`${brick.id}\` (${brick.title})`,
    `- Structure: \`${blueprint.structure.id}\` @ revision ${blueprint.revision}`,
    `- Workspace: \`${context.workspacePath}\``,
    '',
    '## Instructions',
    '',
    directive.instructions.trim(),
    '',
    '## Contracts you provide',
    '',
    provided,
    '',
    '## Contracts you consume',
    '',
    consumed,
    '',
    '## Acceptance checklist',
    '',
    '- [ ] Implementation stays inside this brick workspace; contracts are never edited here.',
    '- [ ] Contract verification commands pass (see the specs above).',
    '- [ ] Commit the work in this sub-repository and report `ready` via `brick_report_brick` with the commit sha.',
    '- [ ] The artifact / build is portable: it works in another building, at another absolute path and from',
    '      another temporary extraction location, with no original sibling checkout present.',
    ...renderDeliverySection(brick.delivery),
    '',
    '> If any contract is unclear or needs a change, report `contract-question` via `brick_report_brick`',
    '> instead of editing the interface locally.',
    '',
    ...renderGraphSection(context),
    '',
  ].join('\n');
}

export function renderSupervisorContext(context: SupervisorContractContext): string {
  const provided = context.providedContracts.length
    ? context.providedContracts.map((c) => `- \`${c.id}\` v${c.version}: \`${c.absoluteSpecPath ?? c.specPath}\``).join('\n')
    : '- (none)';
  const consumed = context.consumedContracts.length
    ? context.consumedContracts
        .map((c) => `- \`${c.id}\` from \`${c.provider}\`: \`${c.absoluteSpecPath ?? c.specPath}\``)
        .join('\n')
    : '- (none)';
  const lines = [
    '## dsh-bricks — your brick boundary (read-only)',
    '',
    `You are the supervisor of brick \`${context.brickId}\` (${context.brickTitle}) in structure \`${context.structureId}\`.`,
    `Workspace: \`${context.workspacePath}\` (layer \`${context.layer}\`).`,
    '',
    '**Constraints**',
    '',
    '- Develop only inside this workspace directory.',
    '- Never change a contract interface locally. If a contract is unclear or must change,',
    '  report `contract-question` via `brick_report_brick` and wait for the Master.',
    '- Report progress / blocked / ready via `brick_report_brick` (with the commit sha when ready).',
    '- You own the artifact you deliver: its build inputs, content, entry point and runtime',
    '  dependencies. Never make "a sibling checkout exists" (or a parent directory scan) a runtime',
    '  or build prerequisite — the consumer integrates your brick in another building.',
    '- Delivery semantics and migration acceptance (g-035):',
    ...renderDeliverySection(context.delivery).map((l) => `  ${l.trimStart()}`),
    '',
    '**Contracts you provide**',
    '',
    provided,
    '',
    '**Contracts you consume**',
    '',
    consumed,
  ];
  if (context.upstreamBrickIds.length > 0) {
    lines.push('', `**Upstream bricks**: ${context.upstreamBrickIds.map((id) => `\`${id}\``).join(', ')}`);
  }
  const graphSection = renderGraphSection(context);
  if (graphSection.length > 0) lines.push('', ...graphSection);
  return `${lines.join('\n')}\n`;
}

/**
 * Build the wake-up message for one directive.
 *
 * **Two fields are load-bearing for the session log, not cosmetic (g-015).**
 *
 * A `UserMessage` appended to the inbox is persisted as `agent/inbox/spliced` and then re-validated
 * on every replay. `dsh-session-format`'s `messageValue` requires exactly
 * `{ id, role, content, source }` — an **`id` is mandatory**. The original message here had none, so
 * the record could be written but never read back: opening that session in the UI failed with
 * `failed to project session "…": [{"code":"custom","path":["next-turn",0],"message":"Invalid input"}]`.
 * That is why the log looked fine on disk and the history pane still reported an error.
 *
 * The `id` is derived from the directive id, so a redelivery of the same directive is addressable
 * (`inbox.replace`/`remove` key on it) and replays deterministically. `directive.id` comes from the
 * repo's persistent allocator (`.dsh-brick/next-seq.json`), so it is never reused across a restart.
 * The minting itself lives in `host/message-id.ts` (g-015): the session id is encoded into the id so
 * it is unique **within one session's inbox**, which is the namespace `Inbox.locate/remove` uses.
 *
 * The `source.kind` stays `dsh-bricks-directive`: an unknown kind is accepted by the released format
 * as long as it is a non-empty string (the `default` branch), so it is recorded and displayed verbatim.
 */
function makeFollowup(
  directive: { readonly title: string },
  relativePath: string,
  identity: {
    readonly brickId: string;
    readonly directiveId: string;
    readonly sessionId: string;
    readonly graphSequence?: boolean;
  },
): UserMessage {
  return {
    id: makeMessageId('dsh-bricks-directive', identity.sessionId, identity.directiveId),
    role: 'user',
    content: [
      {
        type: 'text',
        text:
          `新指令单：${directive.title}\n\n` +
          `完整指令单见 \`${relativePath}\`（请先读取后再开始工作）。\n` +
          (identity.graphSequence === true ? `${GRAPH_WAKEUP_LINE}\n` : '') +
          `完成后请用 brick_report_brick 回报 ready 并附上 commit。`,
      },
    ],
    source: { kind: 'dsh-bricks-directive' },
  };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * A model-selection field is only usable when it is a non-blank string.
 *
 * `Volatile<string>` is `string | undefined` at the type level until the Config row validates, and a
 * whitespace-only row is not a route either. Treating `'   '` as present would let a session be
 * created that cannot start — the exact failure this module now refuses to produce (g-015).
 */
function nonBlank(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * The `code` of a host `RemoteError` (`dsh-agent-preset-registry` throws
 * `agent-preset/not-found` / `agent-preset/no-default` / `agent-preset/invalid` with this shape).
 *
 * Structural, like `asBricksError`: the registry lives in the host's module graph, so an `instanceof`
 * test against a class we cannot import would always be false.
 */
function remoteErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function describeQuestion(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return null;
  const record = request as Record<string, unknown>;
  for (const key of ['question', 'prompt', 'title', 'text']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** `git` helper; exported so tests can assert the provisioned repo really is independent. */
export function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Ensure the metadata `.gitignore` lists `relative/` (g-026). Reads the blueprint-derived desired
 * entries, appends only what is missing, and leaves any existing lines untouched. Best-effort:
 * a missing metadata root (cannot happen after an initialized check) is a no-op.
 */
function ensureBrickIgnored(rootDir: string, relative: string): void {
  try {
    const ignoreFile = pathIn(rootDir, BRICKS_PATHS.gitignore);
    if (!existsSync(ignoreFile)) return;
    const line = `${relative.replace(/\\/g, '/').replace(/\/+$/g, '')}/`;
    const base = readFileSync(ignoreFile, 'utf8');
    if (base.split('\n').includes(line)) return;
    writeFileSync(ignoreFile, `${base.endsWith('\n') ? base : `${base}\n`}${line}\n`, 'utf8');
  } catch {
    /* the ignore list is advisory upkeep; provisioning itself must not fail on it */
  }
}
