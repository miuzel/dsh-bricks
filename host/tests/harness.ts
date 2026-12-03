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
import type { Blueprint } from '../../core/model.ts';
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
