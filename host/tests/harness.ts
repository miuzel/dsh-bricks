/**
 * Harness: one wired Mock Host + a real brick master repo on disk.
 *
 * Everything the plugin touches is real except the host services: the repo, the event log, git
 * sub-repositories and the prompt assets are genuine, so a passing test means the plugin actually
 * wrote/read the files the kernel expects — not that a stub agreed with itself.
 *
 * @module host/tests/harness
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Blueprint, Brick } from '../../core/model.ts';
import type { AgentLike } from '../types.ts';
import { apply, type BricksPluginHandle } from '../index.ts';
import {
  MockAgents,
  MockSkills,
  MockSystemPrompt,
  MockTools,
  MockWebServer,
  MockWorkspaceRegistry,
  GLOBAL_SCOPE,
  makeContext,
  resetMockHost,
  type ContextParts,
} from './mock-host.ts';

export interface Harness {
  readonly root: string;
  readonly tools: MockTools;
  readonly agents: MockAgents;
  readonly workspaces: MockWorkspaceRegistry;
  readonly systemPrompt: MockSystemPrompt;
  readonly skills: MockSkills;
  readonly webServer: MockWebServer;
  readonly handle: BricksPluginHandle;
  /** Plugin-scope tool invocation. */
  call(name: string, args?: unknown, sessionId?: string): Promise<unknown>;
  /** Invoke a tool in an agent's own scope (how the host dispatches for a session). */
  callAs(sessionId: string, name: string, args?: unknown): Promise<unknown>;
  dispose(): void;
}

export interface HarnessOptions {
  /** Omit `webServer` to simulate a headless profile. */
  readonly headless?: boolean;
  /** Absolute root override (defaults to a fresh temp dir). */
  readonly root?: string;
  readonly supervisorPreset?: string;
}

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
  resetMockHost();
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'dsh-bricks-host-'));
  mkdirSync(root, { recursive: true });

  const tools = new MockTools();
  const agents = new MockAgents();
  const workspaces = new MockWorkspaceRegistry();
  const systemPrompt = new MockSystemPrompt();
  const skills = new MockSkills();
  const webServer = new MockWebServer();

  // Agent-scoped contexts share the same tool registry object; the *scope label* is what differs,
  // and the harness records registrations per scope (see MockTools.register).
  agents.toolsFor = () => tools;
  // Agent contexts are children of the plugin context: they inherit these service instances.
  agents.sharedFor = () => ({ systemPrompt, skills });

  const parts: ContextParts = {
    tools,
    agents,
    workspaceRegistry: workspaces,
    systemPrompt,
    skills,
    ...(options.headless === true ? {} : { webServer }),
    services: { sandboxPolicy: { workspaceRoot: root } },
  };
  const ctx = makeContext(parts);

  const handle = apply(ctx, {
    // Absolute root: deterministic and independent of cwd.
    root,
    ...(options.supervisorPreset !== undefined ? { supervisorPreset: options.supervisorPreset } : {}),
  });

  return {
    root,
    tools,
    agents,
    workspaces,
    systemPrompt,
    skills,
    webServer,
    handle,
    call: (name, args, sessionId) =>
      tools.execute(
        GLOBAL_SCOPE,
        name,
        args ?? {},
        sessionId !== undefined ? { agent: agents.get(sessionId as never) ?? sessionStandIn(sessionId) } : undefined,
      ),
    callAs: (sessionId, name, args) => {
      const agent = agents.get(sessionId as never) ?? sessionStandIn(sessionId);
      return tools.execute(`agent:${sessionId}`, name, args ?? {}, { agent });
    },
    dispose: () => {
      handle.dispose();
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
