/**
 * Harness: one wired Mock Host + a real brick master repo on disk.
 *
 * Everything the plugin touches is real except the host services: the repo, the event log, git
 * sub-repositories and the prompt assets are genuine, so a passing test means the plugin actually
 * wrote/read the files the kernel expects — not that a stub agreed with itself.
 *
 * @module host/tests/harness
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Blueprint, Brick } from '../../core/model.ts';
import type { AgentLike, Context, ToolDefinition } from '../types.ts';
import { apply, type BricksPluginHandle } from '../index.ts';
import { MockAgentToolRegistry } from './mock-agent-tools.ts';
import {
  MockAgents,
  MockSkills,
  MockSystemPrompt,
  MockTools,
  MockAgentDefaultModel,
  MockAgentPresets,
  MockSessionTitle,
  MockWebServer,
  MockWorkspaceRegistry,
  makeContext,
  newContextNamespace,
  releaseContextNamespace,
  emitToolResult,
  type AgentDefaultModelSelection,
  type ContextNamespace,
  type ContextParts,
} from './mock-host.ts';

export interface Harness {
  readonly root: string;
  readonly tools: MockTools;
  readonly agents: MockAgents;
  /** `ctx.agentDefaultModel` stand-in; `null` when the simulated profile exposes none (g-015). */
  readonly agentDefaultModel: MockAgentDefaultModel | null;
  /**
   * `ctx.agentPresets` stand-in; `null` when the simulated profile exposes no preset registry.
   *
   * Hosts may hand the harness its own instance (to pre-mark rows broken or arm `failNextMount`).
   */
  readonly agentPresets: MockAgentPresets | null;
  readonly workspaces: MockWorkspaceRegistry;
  readonly systemPrompt: MockSystemPrompt;
  readonly skills: MockSkills;
  readonly webServer: MockWebServer;
  /** g-033: `ctx.sessionTitle` stand-in; `null` when the simulated profile exposes none. */
  readonly sessionTitle: MockSessionTitle | null;
  readonly registry: MockAgentToolRegistry;
  readonly handle: BricksPluginHandle;
  /**
   * The plugin context, so a test can assert what `ctx.get(...)` answers — the surface that used to
   * be shared process-wide between harnesses (g-015 att-006).
   */
  readonly ctx: Context;
  /** Present only with `deferWebServer`: the late web-app row (see {@link DeferredWebServer}). */
  readonly deferred: DeferredWebServer | null;
  /** Plugin-scope tool invocation. */
  call(name: string, args?: unknown, sessionId?: string): Promise<unknown>;
  /** Invoke a tool in an agent's own scope (how the host dispatches for a session). */
  callAs(sessionId: string, name: string, args?: unknown): Promise<unknown>;
  /**
   * Emit the host signal that makes a session a bricks-master (a successful `skill` result).
   *
   * Tests call this explicitly so the "no skill load ⇒ no tools" side stays observable; `call` and
   * `callAs` activate implicitly because the whole suite acts as the Master.
   */
  activate(sessionId: string): void;
  /** The Agent object the harness uses for a session (created on first use). */
  agentOf(sessionId: string): AgentLike;
  /**
   * Register a session whose workspace is `cwd` and return its Agent identity.
   *
   * Resolution tests need a session in a *specific* workspace; the default stand-ins live in
   * `process.cwd()`, which is exactly the fallback those tests exist to rule out.
   */
  agentInWorkspace(sessionId: string, cwd: string): AgentLike;
  dispose(): void;
}

export interface HarnessOptions {
  /** Omit `webServer` to simulate a headless profile. */
  readonly headless?: boolean;
  /** Absolute root override (defaults to a fresh temp dir). */
  readonly root?: string;
  /**
   * The profile's default model selection, exposed as `ctx.agentDefaultModel` (g-015).
   *
   * Defaults to a valid `{provider, model}` because every real profile composes
   * `@deepseek-ai/dsh-agent-default-model` (`dsh-base`) with one. Pass `null` for a profile that
   * exposes **no** such service, or `{}`/blank values for one whose selection is empty — both are
   * the fail-loud cases the orchestrator must refuse before creating a session.
   */
  readonly agentDefaultModel?: AgentDefaultModelSelection | null;
  /**
   * The profile's agent-preset registry (g-018).
   *
   * Defaults to a mock with one usable `standard` preset that is also the default — a deployed
   * profile (`dsh-base`) always composes the registry. Pass `null` to model a profile that exposes
   * no preset service at all (the fail-loud case), or an instance the test has marked `broken` /
   * armed to fail a mount. Omitting it is *not* the same as passing `null`: omission means "a normal
   * profile".
   */
  readonly agentPresets?: MockAgentPresets | null;
  /**
   * Publish `agentPresets` on the plugin context but **not** on child agent contexts.
   *
   * Models a host whose service hierarchy does not reach the Agent's setup scope. The plugin must then
   * refuse inside `setup` (rather than create a supervisor with no composition and no error), which is
   * what this option exists to prove.
   */
  readonly withholdAgentPresetsFromAgentCtx?: boolean;
  /**
   * Load the plugin the way a real profile does: **no** absolute `root` in the config.
   *
   * The default harness pins an absolute root so single-repo tests are deterministic. Resolution
   * tests need the deployed shape instead, where each operation resolves the project root from the
   * session cwd (`<session cwd>` carrying `.dsh-bricks/`, or nearest declared brick cwd).
   */
  readonly perWorkspaceRoot?: boolean;
  readonly supervisorPreset?: string;
  /**
   * Do **not** inject `agentToolRegistryFactory`, so the plugin runs its own resolver (g-012).
   *
   * The default harness injects a mock factory, which is right for every behavioural test but hides
   * the resolution path entirely. The visibility suite uses this to exercise the real strategies.
   */
  readonly realRegistryResolution?: boolean;
  /** Value exposed as cordis' `ctx.baseUrl` (the profile anchor) in this harness. */
  readonly baseUrl?: string;
  /** Module paths the hook strategy may consider (default `[]`: suites stay independent). */
  readonly observedPaths?: readonly string[];
  /**
   * Environment overrides for the real-resolution path: the executable used to derive the running
   * installation. `null` means "pretend no installation is derivable" (the degraded case).
   */
  readonly execPath?: string | null;
  /**
   * Make the mock host behave like the real one in the g-014 race: `webServer` is provided on a
   * *later* row, so `ctx.get('webServer')` is `undefined` while `apply()` runs.
   */
  readonly deferWebServer?: boolean;
  /**
   * `ctx.inject` implementation for the plugin context (see {@link DeferredWebServer}). Omitted ⇒
   * the context has no `inject`, so only the retry loop can recover the surface.
   */
  readonly injectImpl?: Context['inject'];
  /**
   * g-029: injectable timers (and optional interval) for the report scanner. Installed as the
   * test-only `dshBricksReportScan` service so tests never arm a real 60 s timer.
   */
  readonly reportScan?: {
    readonly setTimeout?: (callback: () => void, ms: number) => unknown;
    readonly clearTimeout?: (handle: unknown) => void;
    readonly intervalMs?: number;
  };
  /**
   * g-033: the profile's session-title service. Defaults to a mock (a normal profile composes
   * `@deepseek-ai/dsh-session-title`); pass `null` to model a profile without it (graceful degrade).
   */
  readonly sessionTitle?: MockSessionTitle | null;
}

/**
 * The web-app row arriving late, and the two signals a real cordis 4 host emits when it does.
 *
 * `fire()` is the activation callback of `ctx.inject(['webServer'], cb)`; `provide()` is
 * `ctx.reflect.provide(name, value)` publishing the service the way `Service`'s constructor does.
 * A test drives them in either order, which is what makes "the loop and the watch cannot both
 * register" a fact rather than a hope.
 */
export interface DeferredWebServer {
  readonly server: MockWebServer;
  /** The row finished activating: publish the service *and* let the watch run (the real order). */
  provide(): void;
  /** Publish only — for a host with no `inject`, where the retry loop must find it instead. */
  provideServerOnly(): void;
  /** The activation callback alone, for hosts/tests that drive the two signals separately. */
  fire(): void;
  readonly fired: number;
  readonly disposals: number;
}

/** The session id session-less harness calls act as (target §A: no global tool surface any more). */
export const DEFAULT_MASTER = 'harness-master';

/** A minimal, valid blueprint: two layers, one brick, no siblings (siblings are optional). */
export function blueprintFixture(): Blueprint {
  return {
    schema_version: 1,
    revision: 1,
    structure: { id: 'acme', title: 'ACME platform', version: '0.1.0' },
    layers: [
      { id: 'L0', level: 0, title: 'Foundation' },
      { id: 'L1', level: 1, title: 'Core' },
    ],
    bricks: [
      {
        id: 'foundation',
        title: 'Foundation',
        layer: 'L0',
        kind: 'local',
        path: 'bricks/foundation',
        version: '0.1.0',
        status: 'active',
      },
    ],
    siblings: [],
    contracts: [],
    edges: [],
  } as Blueprint;
}

/**
 * A three-layer blueprint whose edges are drawn the way DESIGN.md draws them — `from` is the
 * **consumer**, `to` is the **provider** — so both the multi-hop internal chain and the
 * cross-structure (Sibling) edge are present in one graph:
 *
 * ```text
 *   app (L2) ──> cpu (L1) ──> board (L0)      internal: consumer -> provider
 *   app (L2) ──> billing (sibling)            cross-structure: brick -> sibling
 * ```
 *
 * Every hop crosses a layer boundary (`level(from) > level(to)`), which is exactly the invariant
 * `brick_validate` enforces, so the fixture is a legal blueprint rather than a convenient one.
 */
export function layeredBlueprintFixture(): Blueprint {
  const brick = (id: string, layer: string): Brick => ({
    id,
    title: id,
    layer,
    kind: 'local',
    path: `bricks/${id}`,
    version: '0.1.0',
    status: 'active',
  });
  return {
    schema_version: 1,
    revision: 1,
    structure: { id: 'layered', title: 'Layered', version: '0.1.0' },
    layers: [
      { id: 'L0', level: 0, title: 'Hardware' },
      { id: 'L1', level: 1, title: 'Kernel' },
      { id: 'L2', level: 2, title: 'App' },
    ],
    bricks: [brick('board', 'L0'), brick('cpu', 'L1'), brick('app', 'L2')],
    siblings: [
      {
        id: 'billing',
        title: 'Billing',
        kind: 'external-system',
        protocol: 'http',
        endpoint_env: 'BILLING_URL',
        mock: { strategy: 'local-server', path: 'mocks/billing', start_cmd: 'node server.mjs' },
      },
    ],
    contracts: [
      {
        id: 'board/bus',
        provider: 'board',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: 'contracts/board__bus.md',
        verify_cmd: 'node -e "process.exit(0)"',
        status: 'draft',
      },
      {
        id: 'cpu/isa',
        provider: 'cpu',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: 'contracts/cpu__isa.md',
        verify_cmd: 'node -e "process.exit(0)"',
        status: 'draft',
      },
      {
        id: 'app/cli',
        provider: 'app',
        version: '1.0.0',
        kind: 'cli',
        spec_path: 'contracts/app__cli.md',
        verify_cmd: 'node -e "process.exit(0)"',
        status: 'draft',
      },
      {
        id: 'billing/invoice',
        provider: 'billing',
        version: '1.0.0',
        kind: 'http',
        spec_path: 'contracts/billing__invoice.md',
        verify_cmd: 'node -e "process.exit(0)"',
        status: 'draft',
      },
    ],
    edges: [
      { id: 'e-cpu-board', from: 'cpu', to: 'board', contract_id: 'board/bus', version_range: '^1.0.0' },
      { id: 'e-app-cpu', from: 'app', to: 'cpu', contract_id: 'cpu/isa', version_range: '^1.0.0' },
      { id: 'e-app-billing', from: 'app', to: 'billing', contract_id: 'billing/invoice', version_range: '^1.0.0' },
    ],
  } as Blueprint;
}

/**
 * Build the harness.
 *
 * The agent-scoped contexts are created by `MockAgents`; each one shares the harness' tools and
 * prompt services (as in the real host, where the agent ctx is a child of the plugin ctx), but with
 * its own scope label so tool visibility is decided per session.
 */
export function createHarness(options: HarnessOptions = {}): Harness {
  // Each harness owns a fresh service namespace (g-015 att-006). It used to start with a global
  // `resetMockHost()`, which is a process-wide wipe: two harnesses alive at once (concurrent
  // `describe({concurrency:true})` tests, or a test that builds two) shared the one `GLOBAL_SCOPE`
  // row, so the later `makeContext` replaced the earlier one's services and wiped its listeners.
  // Probe on the pre-fix tree: after `h2 = createHarness()`, `h1.ctx.get('agentDefaultModel')`
  // answered `undefined`. Under `--test-concurrency` the whole suite went 120 pass / 76 fail.
  const namespace: ContextNamespace = newContextNamespace();
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'dsh-bricks-host-'));
  mkdirSync(root, { recursive: true });

  const tools = new MockTools();
  const agents = new MockAgents();
  // Everything this harness creates belongs to its own namespace: events it emits reach its
  // listeners only, so a concurrent test reusing a session id cannot see them (g-015 att-006).
  agents.namespace = namespace;
  const workspaces = new MockWorkspaceRegistry();
  const systemPrompt = new MockSystemPrompt();
  const skills = new MockSkills();
  const webServer = new MockWebServer();
  const sessionTitle = options.sessionTitle === undefined ? new MockSessionTitle() : options.sessionTitle;

  // Agent-scoped contexts share the same tool registry object; the *scope label* is what differs,
  // and the harness records registrations per scope (see MockTools.register).
  agents.toolsFor = () => tools;
  // Agent contexts are children of the plugin context: they inherit these service instances.
  // `agentPresets` belongs here too (g-018): in the real host an agent ctx is a *child* of the plugin
  // ctx, so the setup callback sees the same registry instance and can `mount` into its own scope.
  agents.sharedFor = () => ({
    systemPrompt,
    skills,
    ...(sessionTitle === null ? {} : { sessionTitle }),
    // `withheldFromAgentCtx` models a host that publishes the registry on the plugin context but not on
    // the child agent context — the only way to reach the setup's own fail-loud branch.
    ...(agentPresets === null || options.withholdAgentPresetsFromAgentCtx === true ? {} : { agentPresets }),
  });

  // The per-Agent registry the plugin fills and includes (target §A). Built here so the harness can
  // assert "this Agent was granted exactly these tools" without reaching into plugin internals.
  const registry = new MockAgentToolRegistry();
  // A real profile always composes a default model (`dsh-base` ships one). Tests that exercise the
  // fail-loud path opt out explicitly with `agentDefaultModel: null` / `{}` (g-015).
  const defaultModelSelection =
    options.agentDefaultModel === undefined ? { provider: 'deepseek-official', model: 'deepseek-flash' } : options.agentDefaultModel;
  const agentDefaultModel = defaultModelSelection === null ? undefined : new MockAgentDefaultModel(defaultModelSelection);
  // g-018: a deployed profile composes dsh-agent-preset-registry, so the default harness provides one
  // with a single usable `standard` preset (also the default). `null` models a profile without it.
  const agentPresets = options.agentPresets === undefined ? new MockAgentPresets() : options.agentPresets;
  const parts: ContextParts = {
    tools,
    agents,
    ...(agentDefaultModel === undefined ? {} : { agentDefaultModel }),
    ...(agentPresets === null ? {} : { agentPresets }),
    workspaceRegistry: workspaces,
    systemPrompt,
    skills,
    ...(sessionTitle === null ? {} : { sessionTitle }),
    // `deferWebServer`: the web-app row is still activating, so `apply` must not see the service.
    ...(options.headless === true || options.deferWebServer === true ? {} : { webServer }),
    services: {
      // A deployed profile without a deployment-wide workspace root is the honest default for
      // resolution tests: nothing is known until an operation supplies its own workspace.
      ...(options.perWorkspaceRoot === true ? {} : { sandboxPolicy: { workspaceRoot: root } }),
      // Same contract as the real factory: build a registry and register every definition into it.
      // The real-resolution path takes the executable (and optional profile anchor) from here, so a
      // test can simulate an installation without touching the machine.
      ...(options.execPath !== undefined ? { dshBricksExecPath: options.execPath } : {}),
      // The hook observation list is process-wide; tests pin it so suites cannot leak into each other.
      dshBricksObservedPaths: options.observedPaths ?? [],
      ...(options.baseUrl !== undefined ? { dshBricksBaseUrl: options.baseUrl } : {}),
      ...(options.reportScan !== undefined ? { dshBricksReportScan: options.reportScan } : {}),
      ...(options.realRegistryResolution === true
        ? {}
        : {
            agentToolRegistryFactory: (defs: readonly ToolDefinition[]) => {
              for (const definition of defs) registry.register(definition);
              return registry;
            },
          }),
    },
  };
  const deferredCallbacks: (() => void)[] = [];
  const deferredState = { fired: 0, disposals: 0, provided: false };
  // g-014: the deferred row's `ctx.inject` implementation. It records the callback while the
  // service is unpublished (exactly what cordis does with a non-ACTIVE provider) and hands it the
  // published service afterwards, as `notify()` → `fiber._refresh()` would.
  const deferredInject = ((deps: readonly string[], callback: () => void) => {
    if (!deps.includes('webServer')) throw new Error(`unexpected inject deps ${deps.join(',')}`);
    deferredCallbacks.push(callback);
    return {
      dispose: () => {
        deferredState.disposals += 1;
        const index = deferredCallbacks.indexOf(callback);
        if (index >= 0) deferredCallbacks.splice(index, 1);
      },
    };
  }) as NonNullable<Context['inject']>;
  const inject = options.injectImpl ?? (options.deferWebServer === true ? deferredInject : undefined);
  // Mutable on purpose: `deferred.provide()` later adds `webServer` to this same object, which is
  // how the mock context models a provider becoming ACTIVE after the plugin was applied.
  const contextParts = {
    ...parts,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
  } as { -readonly [K in keyof ContextParts]: ContextParts[K] };
  const ctx = makeContext(contextParts, { namespace, ...(inject !== undefined ? { inject } : {}) });
  const publishWebServer = (): void => {
    contextParts.webServer = webServer;
  };

  // g-014: with `deferWebServer` the web-app row has not provided `webServer` yet while `apply`
  // runs, so the plugin must recover through its watch/retry instead of a lucky `ctx.get`.
  const deferred: DeferredWebServer | null =
    options.deferWebServer !== true
      ? null
      : {
          server: webServer,
          provide: () => {
            deferredState.provided = true;
            publishWebServer();
            for (const callback of deferredCallbacks.splice(0)) callback();
          },
          provideServerOnly: () => {
            deferredState.provided = true;
            // `ctx.reflect.provide('webServer', value)` publishes the service to every reader; the
            // mock models "published & ACTIVE" as "the context now returns it".
            publishWebServer();
          },
          fire: () => {
            deferredState.fired += 1;
            for (const callback of deferredCallbacks.splice(0)) callback();
          },
          get fired() {
            return deferredState.fired;
          },
          get disposals() {
            return deferredState.disposals;
          },
        };

  const handle = apply(ctx, {
    // Absolute root: deterministic and independent of cwd. `perWorkspaceRoot` drops it so the
    // plugin behaves exactly as deployed: one root per operation workspace (defect D).
    ...(options.perWorkspaceRoot === true ? {} : { root }),
    ...(options.supervisorPreset !== undefined ? { supervisorPreset: options.supervisorPreset } : {}),
  });

  /** Stable stand-in identities so repeated calls for one session share an activation. */
  const standIns = new Map<string, AgentLike>();

  /** The stable Agent identity for a session (host-created, or a stand-in). */
  const agentOf = (sessionId: string): AgentLike => {
    const live = agents.get(sessionId as never);
    if (live !== undefined) return live;
    let agent = standIns.get(sessionId);
    if (agent === undefined) {
      agent = sessionStandIn(sessionId);
      standIns.set(sessionId, agent);
    }
    return agent;
  };

  /** A session whose workspace is `cwd` (overrides any earlier stand-in for the same id). */
  const agentInWorkspace = (sessionId: string, cwd: string): AgentLike => {
    const live = agents.get(sessionId as never);
    if (live !== undefined) return live;
    const agent: AgentLike = {
      id: sessionId as never,
      session: { id: sessionId as never, header: { cwd } },
      followup: () => {
        /* stand-ins are not addressable */
      },
    };
    standIns.set(sessionId, agent);
    tools.bindScope(`agent:${sessionId}`, agent);
    return agent;
  };

  /** Emit `tools/result` for a successful use of the `skill` tool on dsh-bricks-master. */
  const activate = (sessionId: string): void => {
    // Make the mock tool view resolve `agent:<id>` to this identity, so a grant is observable there.
    tools.bindScope(`agent:${sessionId}`, agentOf(sessionId));
    emitToolResult(
      { callId: 'activate', name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent: agentOf(sessionId) },
      { name: 'dsh-bricks-master', content: '' },
    );
  };

  return {
    root,
    deferred,
    tools,
    registry,
    activate,
    agentOf,
    agentInWorkspace,
    agents,
    agentDefaultModel: agentDefaultModel ?? null,
    agentPresets,
    workspaces,
    systemPrompt,
    skills,
    sessionTitle,
    webServer,
    handle,
    ctx,
    // A call with no explicit session acts as the harness' default Master: target §A removed the
    // global tool surface, so "session-less" is no longer a place a brick tool can be invoked from.
    call: (name, args, sessionId) => {
      const acting = sessionId ?? DEFAULT_MASTER;
      activate(acting);
      const agent = agentOf(acting);
      return tools.execute(`agent:${acting}`, name, args ?? {}, { agent });
    },
    callAs: (sessionId, name, args) => {
      activate(sessionId);
      tools.bindScope(`agent:${sessionId}`, agentOf(sessionId));
      const agent = agentOf(sessionId);
      return tools.execute(`agent:${sessionId}`, name, args ?? {}, { agent });
    },
    dispose: () => {
      handle.dispose();
      // Release this instance's service row so a long suite does not accumulate one per harness.
      releaseContextNamespace(namespace);
      if (options.root === undefined) rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * An agent stand-in for sessions the host did not create (e.g. the calling Master session, which
 * exists before any supervisor is provisioned). Only identity is needed by the tool layer.
 */
export function sessionStandIn(sessionId: string): AgentLike {
  return {
    id: sessionId as never,
    session: { id: sessionId as never, header: { cwd: process.cwd() } },
    followup: () => {
      // Session stand-ins are not addressable; nothing to deliver to.
    },
  };
}

/** Write a contract spec file (content of the frozen `spec_hash`). */
export function writeSpec(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, 'utf8');
}

/**
 * `brick_publish` needs a *publishable* project, and building one is ~60 lines of fixtures: a real
 * git repo per brick (git-archive cleanliness), a delivery declaration, an isolated registry, a
 * frozen contract and the legal lifecycle walk `active → verifying → ready`.
 *
 * g-014 reuses it from here so the *timing* suite can call the real `brick_publish` tool instead of
 * re-deriving what the tool would have answered (the previous test asserted the pure function and
 * never touched the tool — which is exactly why a wiring mutation went undetected). `pack.test.ts`
 * keeps its own copy on purpose: tools under test and their fixtures stay in one file there.
 */
export async function bootPublishable(
  options: HarnessOptions = {},
): Promise<{ harness: Harness; registry: string; root: string }> {
  const harness = createHarness(options);
  const registry = join(harness.root, '..', `registry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(registry, { recursive: true });

  const asRecord = (value: unknown): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) throw new Error(`expected an object, got ${String(value)}`);
    return value as Record<string, unknown>;
  };

  const blueprint = layeredBlueprintFixture();
  for (const contract of blueprint.contracts) {
    writeSpec(harness.root, contract.spec_path, `# ${contract.id}\n\nContract spec for ${contract.id}.\n`);
  }
  await harness.call('brick_init', { blueprint });
  // g-032: the default config has the write guard off; the shared fixture is used by suites that
  // assert the guard, so opt in explicitly here.
  const initialConfigPath = join(harness.root, '.dsh-bricks/.dsh-brick/config.yaml');
  writeFileSync(
    initialConfigPath,
    readFileSync(initialConfigPath, 'utf8').replace(/enabled: false/m, 'enabled: true'),
  );
  const configPath = join(harness.root, '.dsh-bricks/.dsh-brick/config.yaml');
  writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(/local_dir:.*$/m, `local_dir: "${registry}"`));

  const boardPath = harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.path!;
  const board = join(harness.root, boardPath);
  mkdirSync(board, { recursive: true });
  writeFileSync(join(board, 'index.mjs'), 'export const bus = 1;\n');
  const { execFileSync } = await import('node:child_process');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  execFileSync('git', ['-C', board, 'init', '--quiet', '--initial-branch=main'], { env: gitEnv });
  execFileSync('git', ['-C', board, 'add', '-A'], { env: gitEnv });
  execFileSync(
    'git',
    ['-C', board, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '--quiet', '--no-gpg-sign', '-m', 'init'],
    { env: gitEnv },
  );

  {
    const current = harness.handle.service.readBlueprint();
    const declared: Blueprint = {
      ...current,
      bricks: current.bricks.map((b) =>
        b.id === 'board' ? { ...b, delivery: { mode: 'git-archive' as const, mount_to: 'integration/vendor/board' } } : b,
      ),
    };
    const applied = asRecord(
      await harness.call('brick_upsert_brick', {
        brick: declared.bricks.find((b) => b.id === 'board'),
        base_revision: current.revision,
      }),
    );
    if (asRecord(applied['outcome'])['kind'] !== 'applied') {
      throw new Error(`declaring board's delivery failed: ${JSON.stringify(applied).slice(0, 300)}`);
    }
  }

  let revision = harness.handle.service.readBlueprint().revision;
  for (const contract of harness.handle.service.readBlueprint().contracts.slice(0, 1)) {
    const frozen = asRecord(await harness.call('brick_freeze_contract', { contract_id: contract.id, base_revision: revision }));
    revision = Number(frozen['revision']);
  }
  for (const status of ['verifying', 'ready'] as const) {
    const current = harness.handle.service.readBlueprint();
    const next: Blueprint = {
      ...current,
      bricks: current.bricks.map((b) => (b.id === 'board' ? { ...b, status } : b)),
    };
    const applied = asRecord(
      await harness.call('brick_upsert_brick', {
        brick: next.bricks.find((b) => b.id === 'board'),
        base_revision: current.revision,
      }),
    );
    if (asRecord(applied['outcome'])['kind'] !== 'applied') {
      throw new Error(`stepping board to ${status} failed: ${JSON.stringify(applied).slice(0, 400)}`);
    }
  }
  if (harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.status !== 'ready') {
    throw new Error('bootPublishable: board did not reach `ready`');
  }
  return { harness, registry, root: harness.root };
}
