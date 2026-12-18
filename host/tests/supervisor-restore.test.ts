/**
 * g-023 — a supervisor restored by the host must get its session-scoped setup back.
 *
 * The defect: a supervisor session opened after a DSH restart is resumed by the host's own
 * `api-session-controller` setup (`composeAgent`: model selection + preset mount). The plugin's
 * `makeSetup` never runs, so `brick_report_brick`, the `dsh-bricks-supervisor-contract` prompt
 * context and the question observer are all missing — and re-binding did not repair a live Agent
 * either (`agents.get()` returning a live Agent skipped setup entirely).
 *
 * Two repair paths are asserted here, both idempotent and keyed on `agent.ctx`:
 *
 * - **B** — the `agent/created` listener heals every host-initiated restore (resume / clear /
 *   compaction) without a bind. This is the path a UI-open after restart takes.
 * - **A** — `brick_bind_supervisor` explicitly repairs an already-live Agent that has no report
 *   tool (e.g. an Agent materialized before the listener existed), without mounting the preset a
 *   second time.
 *
 * The negative side is asserted too: non-supervisor sessions (master, ordinary sessions, children)
 * never get the report tool or the contract context, and repeated triggers never double-register.
 *
 * @module host/tests/supervisor-restore.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import {
  MockAgentPresets,
  emitAgentCreated,
  emitScopedWaterfall,
  GLOBAL_SCOPE,
} from './mock-host.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';

const MASTER = 'session-master';
const CONTRACT_CONTEXT = 'dsh-bricks-supervisor-contract';
const STANDARD_TOOLS = ['bash', 'read', 'write', 'edit', 'glob', 'grep'] as const;

/** A preset registry that contributes ordinary tools the way a real preset row does. */
class ComposingPresetRegistry extends MockAgentPresets {
  readonly toolset: Map<string, readonly string[]>;

  constructor(toolset: Record<string, readonly string[]> = { standard: STANDARD_TOOLS }) {
    super(Object.keys(toolset));
    this.toolset = new Map(Object.entries(toolset));
  }

  override async mount(agentCtx: unknown, id: string): Promise<{ readonly id: string }> {
    const outcome = await super.mount(agentCtx as never, id);
    const tools = agentCtx as {
      readonly tools?: {
        register(tool: { name: string; description: string; parameters: Record<string, unknown>; output: unknown; execute(): Promise<unknown> }): () => void;
      };
    };
    for (const name of this.toolset.get(id) ?? []) {
      tools.tools?.register({
        name,
        description: `${name} (contributed by preset "${id}")`,
        parameters: {},
        output: { schema: {}, render: () => [] },
        execute: async () => ({ ok: true }),
      });
    }
    return outcome;
  }
}

async function readyHarness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const h = createHarness(options);
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation\n');
  await h.call('brick_define_contract', {
    contract: {
      id: 'foundation-api',
      provider: 'foundation',
      version: '1.0.0',
      kind: 'http',
      spec_path: 'contracts/foundation__api.yaml',
      verify_cmd: 'node -e "process.exit(0)"',
      status: 'draft',
    },
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  await h.call('brick_freeze_contract', {
    contract_id: 'foundation-api',
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
  return h;
}

interface BindResult {
  readonly ok?: boolean;
  readonly code?: string;
  readonly sessionId?: string;
  readonly created?: boolean;
  readonly agentPreset?: string;
}

function toolNamesIn(h: Harness, sessionId: string): readonly string[] {
  return h.tools.namesIn(`agent:${sessionId}`);
}

function contractContextsIn(h: Harness, sessionId: string): readonly { name: string; text: unknown }[] {
  return h.systemPrompt
    .contextsIn(`agent:${sessionId}`)
    .filter((c) => c.name === CONTRACT_CONTEXT);
}

function renderContract(h: Harness, sessionId: string): string {
  return contractContextsIn(h, sessionId)
    .map((c) => (typeof c.text === 'function' ? (c.text as (context: unknown) => string)({}) : String(c.text)))
    .join('\n');
}

/**
 * The setup the host's `api-session-controller` composes for a resume: model selection + preset
 * mount. It deliberately does NOT include anything from the plugin — that is the defect.
 */
function hostResumeSetup(presets: MockAgentPresets, presetId: string): (agentCtx: never) => Promise<void> {
  return async (agentCtx: never) => {
    await presets.mount(agentCtx, presetId);
  };
}

/** The preset a legacy session without an `agentPreset` header still gets from the host default. */
async function resumeByHost(
  h: Harness,
  sessionId: string,
  presets: MockAgentPresets,
): Promise<void> {
  await h.agents.resume({
    resumeSessionId: sessionId as never,
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    setup: hostResumeSetup(presets, 'standard') as never,
  });
}

async function pendingQuestionCountDuring(
  h: Harness,
  sessionId: string,
  question: string,
): Promise<number> {
  let pendingDuringAnswer = -1;
  await emitScopedWaterfall(
    `agent:${sessionId}`,
    'user-questions/request',
    { question },
    () => {
      pendingDuringAnswer = h.handle.service.pendingQuestionList().length;
      return 'answered';
    },
  );
  return pendingDuringAnswer;
}

// ===========================================================================
// ① B — the host restores a supervisor Agent; `agent/created` heals it
// ===========================================================================

describe('g-023 ① — host-initiated restore self-heals via agent/created', () => {
  it('a resumed supervisor (host setup only) gets report tool, contract context and question observer', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      assert.equal(bound.ok ?? true, true, `bind must succeed: ${JSON.stringify(bound)}`);
      const sessionId = bound.sessionId!;
      assert.ok(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME), 'bootstrap: bind installed the report tool');
      assert.equal(contractContextsIn(h, sessionId).length, 1, 'bootstrap: bind installed the contract context');

      // Restart: the Agent and its scoped registrations disappear; the durable binding stays.
      h.agents.kill(sessionId);
      assert.equal(h.agents.get(sessionId as never), undefined);
      assert.equal(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME), false, 'the scope is gone with the Agent');
      assert.equal(contractContextsIn(h, sessionId).length, 0, 'the contract context is gone with the Agent');

      // The host resumes with its own composition only (UI open after a restart).
      const mountsBefore = presets.mountsIn(`agent:${sessionId}`).length;
      await resumeByHost(h, sessionId, presets);
      const live = h.agents.get(sessionId as never);
      assert.ok(live, 'the session must be live after the host resume');

      // ① the report tool is back, reachable and executable.
      assert.ok(
        toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME),
        `the restored supervisor must see ${REPORT_TOOL_NAME}; got ${toolNamesIn(h, sessionId).join(', ')}`,
      );
      const report = (await h.callAs(sessionId, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'restored',
        commit: 'abc1234',
        self_check: 'done',
      })) as { ok?: boolean; brick_id?: string; kind?: string };
      assert.equal(report.ok, true, `the restored tool must execute, got ${JSON.stringify(report)}`);
      assert.equal(report.brick_id, 'foundation');
      assert.equal(report.kind, 'ready');

      // ② standard tools still come from the host's preset mount; the plugin added no second mount.
      for (const name of STANDARD_TOOLS) {
        assert.ok(toolNamesIn(h, sessionId).includes(name), `standard tool "${name}" must survive the restore`);
      }
      assert.equal(
        presets.mountsIn(`agent:${sessionId}`).length,
        mountsBefore + 1,
        'restore must mount the host preset exactly once and never re-mount it from recovery',
      );

      // ⑤ the contract context is restored, exactly once, with the brick contract text.
      assert.equal(contractContextsIn(h, sessionId).length, 1, 'the contract context must be restored exactly once');
      const rendered = renderContract(h, sessionId);
      assert.match(rendered, /foundation-api/, 'the restored context must carry the brick contract');
      assert.match(rendered, /your brick boundary/i);

      // ⑤ the question observer is restored too.
      assert.equal(
        await pendingQuestionCountDuring(h, sessionId, 'Which port?'),
        1,
        'the restored observer must mark the question pending while the answerer decides',
      );
      assert.equal(h.handle.service.pendingQuestionList().length, 0, 'and clear it afterwards');
    } finally {
      h.dispose();
    }
  });

  it('a second host resume after clear/compaction (new Agent, same session) heals again without duplicates', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const sessionId = bound.sessionId!;

      for (const source of ['resume', 'clear', 'compact'] as const) {
        h.agents.kill(sessionId);
        await resumeByHost(h, sessionId, presets);
        const live = h.agents.get(sessionId as never);
        assert.ok(live, `${source}: the host must have materialized an Agent`);
        assert.ok(
          toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME),
          `${source}: ${REPORT_TOOL_NAME} must be present`,
        );
        assert.equal(contractContextsIn(h, sessionId).length, 1, `${source}: exactly one contract context`);
        // A repeated announcement on the same live Agent must be a no-op (idempotency, ④).
        const before = toolNamesIn(h, sessionId).length;
        emitAgentCreated(live!, source);
        assert.equal(toolNamesIn(h, sessionId).length, before, `${source}: re-announce must not register anything again`);
        assert.equal(contractContextsIn(h, sessionId).length, 1, `${source}: re-announce must not duplicate the context`);
        assert.equal(
          await pendingQuestionCountDuring(h, sessionId, 'still one observer?'),
          1,
          `${source}: re-announce must not attach a second observer`,
        );
      }
    } finally {
      h.dispose();
    }
  });

  it('a legacy session restored without any preset header still gets its plugin setup (host default preset)', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const sessionId = bound.sessionId!;
      h.agents.kill(sessionId);
      // Historical session: created before g-018, so its durable header records no `agentPreset`.
      h.agents.forgetAgentPreset(sessionId);
      await resumeByHost(h, sessionId, presets);
      assert.equal(h.agents.resumedRecords.at(-1)?.meta.agentPreset, undefined, 'no preset header on this resume');
      assert.ok(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME), 'a legacy session must recover its report tool');
      assert.ok(toolNamesIn(h, sessionId).includes('bash'), 'the host default preset still composes ordinary tools');
      assert.equal(contractContextsIn(h, sessionId).length, 1);
      const report = (await h.callAs(sessionId, REPORT_TOOL_NAME, {
        kind: 'progress',
        message: 'working after legacy restore',
      })) as { ok?: boolean; kind?: string };
      assert.equal(report.ok, true);
      assert.equal(report.kind, 'progress');
    } finally {
      h.dispose();
    }
  });

  it('a fresh plugin process finds the repo from the session cwd when the configured root is relative', async () => {
    // Deployment shape (g-026): `config.root` is the default `.dsh-bricks` metadata root, so the
    // project root is `<workspace>` and metadata lives in `<workspace>/.dsh-bricks/`. After a restart
    // the plugin has resolved no root yet; the supervisor's own cwd (the layered brick directory at
    // the project root) must lead the recovery to it.
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-bricks-g023-relative-'));
    try {
      const firstPresets = new ComposingPresetRegistry();
      const h1 = createHarness({ root: workdir, perWorkspaceRoot: true, agentPresets: firstPresets });
      let sessionId: string;
      let brickDir: string;
      try {
        h1.agentInWorkspace(MASTER, workdir);
        await h1.call('brick_init', { blueprint: blueprintFixture() }, MASTER);
        await h1.call('brick_claim_master', {}, MASTER);
        await h1.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
        const bound = (await h1.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
        sessionId = bound.sessionId!;
        const created = h1.agents.created.find((record) => record.sessionId === sessionId);
        brickDir = created!.meta.cwd!;
      } finally {
        h1.dispose();
      }

      // A second harness is a new plugin process: no brick root has been resolved in it yet.
      const secondPresets = new ComposingPresetRegistry();
      const h2 = createHarness({ root: workdir, perWorkspaceRoot: true, agentPresets: secondPresets });
      try {
        assert.equal(h2.handle.services.roots().length, 0, 'a fresh process knows no brick root before an operation');
        assert.equal(h2.handle.pluginRootResolved, false, 'the relative root resolves per workspace, not at load time');
        // The durable header the host loads on resume.
        h2.agents.rememberSessionMeta(sessionId, { cwd: brickDir });
        await resumeByHost(h2, sessionId, secondPresets);
        assert.ok(h2.agents.get(sessionId as never), 'the host restored the Agent');
        assert.ok(
          toolNamesIn(h2, sessionId).includes(REPORT_TOOL_NAME),
          'cwd-ancestor discovery must find the relative-root repo and restore the report tool',
        );
        assert.equal(contractContextsIn(h2, sessionId).length, 1);
        const report = (await h2.callAs(sessionId, REPORT_TOOL_NAME, {
          kind: 'progress',
          message: 'restored from a fresh process',
        })) as { ok?: boolean; brick_id?: string };
        assert.equal(report.ok, true);
        assert.equal(report.brick_id, 'foundation');
      } finally {
        h2.dispose();
      }
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});

// ===========================================================================
// ① A — explicit bind repair for an already-live Agent without the tool
// ===========================================================================

describe('g-023 ① — brick_bind_supervisor repairs an already-live supervisor', () => {
  it('a live Agent missing the report tool gets it, without re-mounting the preset or duplicating setup', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const sessionId = bound.sessionId!;

      // Model an Agent that became live while the plugin's listener was not in place: the host
      // materialized it with its own setup (preset only), without announcing agent/created to us.
      h.agents.kill(sessionId);
      h.agents.suppressCreatedEvents = true;
      try {
        await resumeByHost(h, sessionId, presets);
      } finally {
        h.agents.suppressCreatedEvents = false;
      }
      assert.ok(h.agents.get(sessionId as never), 'precondition: the Agent is live');
      assert.equal(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME), false, 'precondition: it lacks the report tool');
      for (const name of STANDARD_TOOLS) {
        assert.ok(toolNamesIn(h, sessionId).includes(name), `precondition: host preset gave it "${name}"`);
      }
      assert.equal(contractContextsIn(h, sessionId).length, 0, 'precondition: it lacks the contract context');
      assert.equal(
        await pendingQuestionCountDuring(h, sessionId, 'precondition?'),
        0,
        'precondition: no question observer is attached',
      );

      const mountsBefore = presets.mountsIn(`agent:${sessionId}`).length;
      const rebound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      assert.equal(rebound.ok ?? true, true, `re-bind must succeed: ${JSON.stringify(rebound)}`);
      assert.equal(rebound.sessionId, sessionId, 're-bind must keep the bound session');
      assert.equal(rebound.created, false, 'the existing live Agent is reused, not recreated');
      assert.equal(h.agents.resumed.length, 1, 'no second resume: the live Agent was repaired in place');
      assert.equal(
        presets.mountsIn(`agent:${sessionId}`).length,
        mountsBefore,
        'repair must not mount the preset again (the host already composed it)',
      );

      // ① tool callable now.
      assert.ok(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME));
      const report = (await h.callAs(sessionId, REPORT_TOOL_NAME, {
        kind: 'progress',
        message: 'repaired',
      })) as { ok?: boolean };
      assert.equal(report.ok, true);
      // ⑤ contract context and observer restored.
      assert.equal(contractContextsIn(h, sessionId).length, 1);
      assert.match(renderContract(h, sessionId), /foundation-api/);
      assert.equal(await pendingQuestionCountDuring(h, sessionId, 'after repair?'), 1);

      // ④ repeating the repair is idempotent: another live bind + another announcement.
      const again = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      assert.equal(again.ok ?? true, true, `repeat bind must not throw: ${JSON.stringify(again)}`);
      const live = h.agents.get(sessionId as never);
      assert.ok(live);
      emitAgentCreated(live, 'resume');
      assert.equal(contractContextsIn(h, sessionId).length, 1, 'repeated repair must not duplicate the context');
      assert.equal(await pendingQuestionCountDuring(h, sessionId, 'repeat?'), 1, 'repeated repair must not duplicate the observer');
    } finally {
      h.dispose();
    }
  });

  it('a live supervisor resumed normally is repaired by bind without errors (sanity)', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const sessionId = bound.sessionId!;
      h.agents.kill(sessionId);
      await resumeByHost(h, sessionId, presets);
      const second = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      assert.equal(second.ok ?? true, true, `bind on a normally restored live supervisor must succeed: ${JSON.stringify(second)}`);
      assert.equal(second.created, false);
      assert.equal(contractContextsIn(h, sessionId).length, 1);
      assert.ok(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME));
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ③ — report tool / contract context stay supervisor-exclusive
// ===========================================================================

describe('g-023 ③ — non-supervisor sessions never receive the supervisor setup', () => {
  it('master, ordinary sessions and child agents get no report tool and no contract context', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const supervisor = bound.sessionId!;

      // Ordinary session and a subagent-like child, both created through the host's own setup and
      // announced via agent/created (so the recovery listener observes them too).
      for (const sid of ['plain-session', 'child-session', 'session-master']) {
        if (h.agents.get(sid as never) === undefined) {
          await h.agents.create({
            sessionId: sid as never,
            meta: { cwd: h.root },
            agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
            setup: hostResumeSetup(presets, 'standard') as never,
          });
        }
        assert.ok(h.agents.get(sid as never), `"${sid}" must be live`);
        assert.equal(
          toolNamesIn(h, sid).includes(REPORT_TOOL_NAME),
          false,
          `"${sid}" must not see ${REPORT_TOOL_NAME}; got ${toolNamesIn(h, sid).join(', ')}`,
        );
        assert.equal(contractContextsIn(h, sid).length, 0, `"${sid}" must not see the supervisor contract context`);
        assert.equal(
          await pendingQuestionCountDuring(h, sid, 'not for you?'),
          0,
          `"${sid}" must not get a supervisor question observer`,
        );
      }

      // And the supervisor is the counter-example: it really has all three.
      assert.ok(toolNamesIn(h, supervisor).includes(REPORT_TOOL_NAME));
      assert.equal(contractContextsIn(h, supervisor).length, 1);
      // The tool is never registered on the plugin's global layer.
      assert.equal(h.tools.namesIn(GLOBAL_SCOPE).includes(REPORT_TOOL_NAME), false);
      assert.equal(h.tools.ownNamesIn(GLOBAL_SCOPE).includes(REPORT_TOOL_NAME), false);
      assert.equal(
        h.tools.scopesWithRegistrations().includes(GLOBAL_SCOPE),
        false,
        'no direct registration may land in the plugin scope',
      );
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ② — fresh/cold behavior unchanged
// ===========================================================================

describe('g-023 ② — fresh and cold supervisor behavior is unchanged', () => {
  it('a fresh bind still composes the preset once and carries report tool + contract context + observer', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await readyHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindResult;
      const sessionId = bound.sessionId!;
      assert.equal(bound.created, true);
      assert.equal(bound.agentPreset, 'standard');
      assert.deepEqual(presets.mountsIn(`agent:${sessionId}`), ['standard'], 'the preset mounts exactly once');
      for (const name of STANDARD_TOOLS) assert.ok(toolNamesIn(h, sessionId).includes(name));
      assert.ok(toolNamesIn(h, sessionId).includes(REPORT_TOOL_NAME));
      assert.equal(contractContextsIn(h, sessionId).length, 1);
      assert.equal(await pendingQuestionCountDuring(h, sessionId, 'fresh?'), 1);
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// Real-host fact check — the same mechanism against the installed DSH packages
// ===========================================================================

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { apply } from '../index.ts';
import { BricksService, MASTER_ACTOR } from '../service.ts';

type RealContext = {
  provide(name: string, value: unknown): unknown;
  plugin(plugin: unknown, config?: unknown): unknown;
  get(name: string): unknown;
  on(event: string, listener: (...args: unknown[]) => void): () => void;
  fiber: { dispose(): unknown };
};

type RealTools = {
  setRoot(registry: unknown): unknown;
  get(name: string, scope?: unknown): { readonly name: string } | undefined;
  getAll(scope?: unknown): readonly { readonly name: string }[];
  register(tool: unknown): () => void;
};

type RealSystemPrompt = {
  assemble(context: Record<string, unknown>): Promise<{
    readonly sections: readonly { readonly name: string }[];
    readonly contexts: readonly { readonly name: string; readonly text: string }[];
  }>;
  context(context: { name: string; order: number; text: unknown }): () => void;
  section(section: { name: string; order: number; text: unknown }): () => void;
};

type RealAgents = {
  enter(agent: unknown): () => void;
  announce(agent: unknown, source: string): Promise<void>;
  get(id: string): unknown;
};

type RealScopeModule = {
  createScope(ctx: unknown, key: object): {
    readonly ctx: { get(name: string): unknown; on(event: string, listener: (...args: unknown[]) => void): () => void };
    dispose(): Promise<void>;
  };
};

type RealHostModules = {
  readonly cordis: { Context: new () => RealContext };
  readonly prompt: { default: unknown };
  readonly tools: { default: unknown };
  readonly agents: { default: unknown };
  readonly pipeline: {
    AgentToolRegistry: new () => { register(tool: unknown): () => void; set(agent: unknown, names: readonly string[]): void };
    NativeToolRegistry: new (label?: string) => unknown;
    ToolStep: { capture(tools: unknown, agent: unknown): { readonly declarations: readonly { readonly name: string }[] } };
  };
  readonly scope: RealScopeModule;
};

function loadRealHost(): RealHostModules | null {
  const candidates: (string | undefined)[] = [process.env['DSH_INSTALL_DIR']];
  const prefix = dirname(dirname(process.execPath));
  candidates.push(join(prefix, 'lib/node_modules/@deepseek-ai/dsh'));
  candidates.push('/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh');
  let lastError: unknown = null;
  for (const root of candidates) {
    if (root === undefined) continue;
    try {
      const requireFromInstall = createRequire(join(root, 'noop.mjs'));
      return {
        cordis: requireFromInstall('@deepseek-ai/cordis') as { Context: new () => RealContext },
        prompt: requireFromInstall('@deepseek-ai/dsh-system-prompt') as { default: unknown },
        tools: requireFromInstall('@deepseek-ai/dsh-tools') as { default: unknown },
        agents: requireFromInstall('@deepseek-ai/dsh-agent') as { default: unknown },
        pipeline: requireFromInstall('@deepseek-ai/dsh-tools/pipeline') as RealHostModules['pipeline'],
        scope: requireFromInstall('@deepseek-ai/dsh-scope') as RealScopeModule,
      };
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError !== null) process.stderr.write(`[supervisor-restore] host packages unavailable: ${String(lastError)}\n`);
  return null;
}

const realHostEnvironment = loadRealHost();
const skipRealHost: string | false =
  realHostEnvironment === null
    ? 'the installed DSH host packages (@deepseek-ai/cordis + dsh-tools + dsh-system-prompt + dsh-agent) are unavailable'
    : false;

/** One minimal tool definition the real dsh-tools validator accepts. */
function realTool(name: string): unknown {
  return {
    name,
    description: `${name} (probe tool)`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
    execute: async () => ({ ok: true }),
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('g-023 real host — agent/created can register into agent.ctx after publication', { skip: skipRealHost }, () => {
  it('restores the report tool + contract context on a real cordis/dsh-tools/dsh-system-prompt/dsh-agent stack', async () => {
    const mods = realHostEnvironment!;
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-bricks-g023-real-'));
    // g-026: the project root is the workspace itself.
    const rootDir = workspace;
    mkdirSync(rootDir, { recursive: true });
    const sessionId = 'brick-real-restore-1';
    const plainSessionId = 'plain-real-session';
    const service = new BricksService({ rootDir });
    service.init({ blueprint: blueprintFixture(), actor: MASTER_ACTOR });
    service.writeBinding('foundation', { supervisor_session_id: sessionId });
    mkdirSync(join(rootDir, 'L0-foundation', 'L0-1-foundation-foundation'), { recursive: true });

    const ctx = new mods.cordis.Context();
    let pluginHandle: ReturnType<typeof apply> | null = null;
    const scopes: { dispose(): Promise<void> }[] = [];
    try {
      ctx.provide('sessionProjections', {
        register: async () => ({ stateOf: () => ({ sections: [] }) }),
      });
      ctx.provide('sandboxPolicy', { workspaceRoot: workspace });
      ctx.plugin(mods.prompt.default, { includeHarnessIdentity: false });
      await tick();
      ctx.plugin(mods.tools.default);
      await tick();
      ctx.plugin(mods.agents.default);
      await tick();

      const tools = ctx.get('tools') as RealTools;
      const systemPrompt = ctx.get('systemPrompt') as RealSystemPrompt;
      const agents = ctx.get('agents') as RealAgents;
      tools.setRoot(new mods.pipeline.NativeToolRegistry('g023-test-root'));

      // Real AgentToolRegistry so the plugin's include() path is the host one.
      ctx.provide('agentToolRegistryFactory', (definitions: readonly { name: string }[]) => {
        const registry = new mods.pipeline.AgentToolRegistry();
        for (const definition of definitions) registry.register(definition);
        return registry;
      });

      pluginHandle = apply(ctx as unknown as Parameters<typeof apply>[0], { root: rootDir });

      const sources: string[] = [];
      ctx.on('agent/created', (...args: unknown[]) => {
        const payload = args[0] as { readonly source?: string };
        if (typeof payload?.source === 'string') sources.push(payload.source);
      });

      const makeAgent = (id: string): {
        readonly id: string;
        readonly session: { readonly id: string; readonly header: { readonly cwd: string } };
        readonly status: string;
        followup(): void;
        ctx: unknown;
      } => {
        const agent = {
          id,
          session: { id, header: { cwd: join(rootDir, 'L0-foundation', 'L0-1-foundation-foundation') } },
          status: 'idle',
          followup: () => {},
          ctx: undefined as unknown,
        };
        const scope = mods.scope.createScope(ctx, agent);
        scopes.push(scope);
        agent.ctx = scope.ctx;
        return agent;
      };

      // Supervisor: the host's own setup mounts ordinary tools (preset equivalent) and the Agent
      // is announced as a resume — the plugin's setup never runs.
      const supervisor = makeAgent(sessionId);
      const supervisorTools = supervisor.ctx as { get(name: string): unknown };
      (supervisorTools.get('tools') as RealTools).register(realTool('bash'));
      assert.deepEqual(
        tools.getAll(supervisor).map((tool) => tool.name),
        ['bash'],
        'precondition: before announce only the host setup tool exists',
      );
      agents.enter(supervisor);
      await agents.announce(supervisor, 'resume');

      assert.deepEqual(sources, ['resume'], 'agent/created carries the resume source');
      assert.ok(
        tools.get(REPORT_TOOL_NAME, supervisor) !== undefined,
        'the agent/created listener must register brick_report_brick into agent.ctx after publication',
      );
      const declared = mods.pipeline.ToolStep.capture(tools, supervisor).declarations.map((d) => d.name);
      assert.ok(declared.includes(REPORT_TOOL_NAME), `the next step declares the restored tool; got ${declared.join(', ')}`);
      assert.ok(declared.includes('bash'), 'the host-composed ordinary tool is still there');

      // The restored contract context renders in the supervisor's own assembly only.
      const assembly = await systemPrompt.assemble({ session: supervisor.session, scope: supervisor });
      const contract = assembly.contexts.find((entry) => entry.name === CONTRACT_CONTEXT);
      assert.ok(contract !== undefined, 'dsh-bricks-supervisor-contract must be registered on the real prompt service');
      assert.match(contract!.text, /your brick boundary/i);
      assert.match(contract!.text, /foundation/);
      const globalAssembly = await systemPrompt.assemble({ session: supervisor.session });
      assert.equal(
        globalAssembly.contexts.some((entry) => entry.name === CONTRACT_CONTEXT),
        false,
        'the contract context must stay agent-scoped, not global',
      );

      // Host fact: duplicates within one scope throw, which is why the injection must be idempotent.
      assert.throws(
        () => (supervisorTools.get('tools') as RealTools).register(realTool(REPORT_TOOL_NAME)),
        /already registered/,
        'registering the same tool name in the same scope is rejected by the real dsh-tools',
      );
      assert.throws(
        () => (supervisorTools.get('systemPrompt') as RealSystemPrompt).context({
          name: CONTRACT_CONTEXT,
          order: 40,
          text: 'duplicate',
        }),
        /already registered/,
        'registering the same prompt context in the same scope is rejected by the real systemPrompt',
      );

      // Non-supervisor Agent on the same real stack gets none of it.
      const plain = makeAgent(plainSessionId);
      ((plain.ctx as { get(name: string): unknown }).get('tools') as RealTools).register(realTool('bash'));
      agents.enter(plain);
      await agents.announce(plain, 'startup');
      assert.equal(
        tools.getAll(plain).some((tool) => tool.name === REPORT_TOOL_NAME),
        false,
        'a non-supervisor session must not see the report tool on the real host',
      );
      const plainAssembly = await systemPrompt.assemble({ session: plain.session, scope: plain });
      assert.equal(plainAssembly.contexts.some((entry) => entry.name === CONTRACT_CONTEXT), false);
      // The report tool is not a global registration either.
      assert.equal(tools.get(REPORT_TOOL_NAME), undefined, 'brick_report_brick must not exist outside its agent scope');
    } finally {
      for (const scope of scopes.splice(0).reverse()) await scope.dispose().catch(() => {});
      pluginHandle?.dispose();
      await Promise.resolve(ctx.fiber.dispose()).catch(() => {});
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('source fact check: a live session rejects a second resume (write ownership) and resume announces agent/created', async () => {
    const mods = realHostEnvironment!;
    // Fact 1: dsh-agent-loop's resume takes write ownership before constructing the Agent, and the
    // persistence backend throws SessionAlreadyOwnedError while a live Agent holds that writer.
    const root = [process.env['DSH_INSTALL_DIR'], join(dirname(dirname(process.execPath)), 'lib/node_modules/@deepseek-ai/dsh')]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    let loopSource: string | null = null;
    for (const dir of root) {
      try {
        const requireFromInstall = createRequire(join(dir, 'noop.mjs'));
        const resolved = requireFromInstall.resolve('@deepseek-ai/dsh-agent-loop/package.json');
        const { readFileSync } = await import('node:fs');
        loopSource = readFileSync(join(dirname(resolved), 'src/index.ts'), 'utf8');
        break;
      } catch {
        // try the next candidate
      }
    }
    assert.ok(loopSource !== null, 'the installed dsh-agent-loop source must be reachable for the fact check');
    assert.match(
      loopSource!,
      /Taking write ownership FIRST excludes a concurrent resume/,
      'resume must take write ownership before constructing the Agent',
    );
    assert.match(loopSource!, /mode: 'write'/, 'resume opens the session data in write mode');
    assert.match(loopSource!, /source: 'resume'/, 'a resume announces agent/created with source "resume"');

    // Walk the ownership chain the comment relies on: the write handle claims the id, and a second
    // claim throws SessionAlreadyOwnedError (not "return the existing Agent").
    let persistenceSource: string | null = null;
    for (const dir of root) {
      try {
        const requireFromInstall = createRequire(join(dir, 'noop.mjs'));
        const resolved = requireFromInstall.resolve('@deepseek-ai/dsh-session-persistence-jsonl/package.json');
        const { readFileSync } = await import('node:fs');
        persistenceSource = readFileSync(join(dirname(resolved), 'src/storage.ts'), 'utf8');
        break;
      } catch {
        // try the next candidate
      }
    }
    assert.ok(persistenceSource !== null, 'the installed JSONL persistence source must be reachable');
    assert.match(
      persistenceSource!,
      /claimWrite\(id: SessionId\): void \{\s*if \(this\.writers\.has\(id\)\) throw new SessionAlreadyOwnedError\(id\)/,
      'claimWrite rejects a second writer with SessionAlreadyOwnedError',
    );
    // Sanity: the package is loadable (this suite is not asserting an invented path).
    assert.equal(typeof mods.scope.createScope, 'function');
  });
});
