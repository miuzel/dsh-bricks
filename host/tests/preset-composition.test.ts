/**
 * g-018 — a spawned brick supervisor must be composed from an **Agent preset**.
 *
 * The defect this suite pins: `brick_bind_supervisor` created the session through the low-level
 * `ctx.agents.create({ setup })` with the plugin's own setup, which injected the contract context and
 * registered `brick_report_brick` — and nothing else. The host mounts a preset in *its* setup callback
 * (`api-session-controller`'s `composeAgent`, the only `presets.mount` call site), and
 * `CreateAgentOptions.setup` is a single field with no merging, so supplying ours replaced the host's.
 * The observed result on a real profile: the supervisor had `terminal_*` (six host tools) plus
 * `brick_report_brick` and **no bash / read / write / edit / glob / grep** — and it looked bound.
 *
 * Why it reached the test suite invisibly: `MockAgents` never modelled `agentPresets` at all, so a
 * setup that composed nothing was indistinguishable from one that composed everything. The mock now
 * implements the registry's contract (default/not-found/no-default rejection, `broken` diagnostics,
 * `agent-preset/invalid` on mount) *and records every mount per scope*, so "this session composed its
 * preset in its own setup" is an assertion, and dropping the mount turns the suite red.
 *
 * Three assertion groups, one per acceptance criterion:
 *
 * ① the supervisor session's composition ⊇ the preset's tool set, **and** carries `brick_report_brick`
 *    (the plugin's tool is added to the preset, never instead of it);
 * ② a preset that is missing / unknown / unusable / unmountable refuses **before** a session exists;
 * ③ the mutation direction: with the mount removed there is no composition at all, which the same
 *    assertions catch (see the dedicated "mutation" test below).
 *
 * @module host/tests/preset-composition.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blueprintFixture, createHarness, type Harness, type HarnessOptions } from './harness.ts';
import { MockAgentPresets } from './mock-host.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';

const MASTER = 'session-master';

/**
 * The tool set a real standard preset contributes (`dsh-agent-preset`'s `standard` row, as reported
 * from a live profile in the g-018 evidence). Samples, not an exhaustive catalogue: the assertion is
 * "the session sees these *because the preset was composed*", and the mock attributes them to the
 * mount, so this list is what a preset-less session is missing.
 */
const STANDARD_TOOLS = ['bash', 'read', 'write', 'edit', 'glob', 'grep'] as const;

/**
 * `MockAgentPresets` that also contributes the preset's tools, the way a real preset row's `plugins`
 * do (`dsh-tool-terminal`, `dsh-tool-filesystem`, … registered into the Agent's own scope).
 *
 * The base mock records mounts; this one turns a mount into an observable consequence, so ① can be
 * phrased as "the session's tool set contains the standard set" instead of "a function was called".
 */
class ComposingPresetRegistry extends MockAgentPresets {
  /** preset id -> the tool names that preset contributes. */
  readonly toolset: Map<string, readonly string[]>;

  /**
   * `defaultId` is forwarded only when the caller *passed* it: an explicit `undefined` must reach the
   * base mock as "no default configured", which a defaulted parameter would silently turn into
   * `'standard'` (that is exactly the `agent-preset/no-default` case this suite must exercise).
   */
  constructor(toolset: Record<string, readonly string[]> = { standard: STANDARD_TOOLS }, ...defaultId: [] | [string | undefined]) {
    super(Object.keys(toolset), ...defaultId);
    this.toolset = new Map(Object.entries(toolset));
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- structurally identical to the interface
  override async mount(agentCtx: unknown, id: string): Promise<{ readonly id: string }> {
    const outcome = await super.mount(agentCtx as never, id);
    const tools = agentCtx as {
      readonly tools?: { register(tool: { name: string; description: string; parameters: Record<string, unknown>; output: unknown; execute(): Promise<unknown> }): () => void };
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

/** A provisioned brick with its contract frozen, so bind and dispatch can run. */
async function provisionedHarness(options: HarnessOptions = {}): Promise<Harness> {
  const h = createHarness(options);
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
  return h;
}

interface BindPayload {
  readonly ok?: boolean;
  readonly code?: string;
  readonly sessionId?: string;
  readonly agentPreset?: string;
  readonly created?: boolean;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
}

function assertRefused(result: unknown, code: string): BindPayload {
  const payload = result as BindPayload;
  assert.equal(payload.ok, false, `expected a refusal, got ${JSON.stringify(result).slice(0, 300)}`);
  assert.equal(payload.code, code);
  return payload;
}

/**
 * Drop a live supervisor the way a restart does: the Agent **and its scoped context** go away, the
 * durable binding does not.
 *
 * Both halves are required: the host rolls an Agent's fiber back on dispose, which is what releases the
 * tools registered through its setup. Dropping only `lives` leaves `brick_report_brick` behind and a
 * re-bind then hits `duplicate tool` — an artefact of the mock, not of the plugin (it reproduces on the
 * pre-g-018 baseline too), so tests that simulate a restart must dispose the scope as well.
 */
function killLiveAgent(h: Harness, sessionId: string): void {
  // Disposes the whole Agent scope (tools, prompt contexts, scoped listeners), as the real host does.
  h.agents.kill(sessionId);
}

/** Every tool name one agent scope can resolve. */
function toolNamesIn(h: Harness, sessionId: string): readonly string[] {
  return h.tools.namesIn(`agent:${sessionId}`);
}

describe('g-018 ① — the supervisor session is composed from its preset', () => {
  it('bind composes the resolved preset once, in the supervisor scope, and adds brick_report_brick', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      const sessionId = bound.sessionId!;
      assert.notEqual(bound.ok, false, `bind must succeed: ${JSON.stringify(bound)}`);

      // Exactly one composition, in this session's own scope — not the plugin scope, not twice.
      assert.deepEqual(presets.mountsIn(`agent:${sessionId}`), ['standard'], 'the preset must be mounted into the supervisor scope exactly once');
      assert.deepEqual(
        presets.mounts.filter((entry) => entry.scope !== `agent:${sessionId}`).map((entry) => entry.scope),
        [],
        'no other scope may receive the composition',
      );

      // ① the visible tool set ⊇ the preset's tools …
      const visible = toolNamesIn(h, sessionId);
      for (const name of STANDARD_TOOLS) {
        assert.ok(visible.includes(name), `supervisor tool set must contain "${name}"; got ${visible.join(', ')}`);
      }
      // … **and** the plugin's session-exclusive report tool (added to it, never instead of it).
      assert.ok(visible.includes(REPORT_TOOL_NAME), `supervisor must also see ${REPORT_TOOL_NAME}; got ${visible.join(', ')}`);
      assert.equal(bound.agentPreset, 'standard', 'the bind result names the composed preset');
    } finally {
      h.dispose();
    }
  });

  it('the resolved preset id is recorded on the session header, not just mounted', async () => {
    const h = await provisionedHarness({ agentPresets: new ComposingPresetRegistry() });
    try {
      await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
      const record = h.agents.created.at(-1);
      assert.equal(record?.meta.agentPreset, 'standard', 'meta.agentPreset must carry the resolved id');
    } finally {
      h.dispose();
    }
  });

  it('asks the registry for its default (resolve(undefined)) instead of guessing "standard"', async () => {
    // A profile whose default is *not* named "standard": a hard-coded id would resolve to a preset
    // the profile does not have (and the host would throw agent-preset/not-found).
    const presets = new ComposingPresetRegistry({ 'dsh-ops': ['bash', 'read', 'glob'] }, 'dsh-ops');
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'dsh-ops');
      assert.deepEqual(presets.resolved, [undefined], 'the default must be resolved by the registry, not assumed by the plugin');
      assert.ok(toolNamesIn(h, bound.sessionId!).includes('bash'));
    } finally {
      h.dispose();
    }
  });
});

describe('g-018 ④ — supervisor.default_agent_preset is a real, live configuration', () => {
  /** Rewrite the project config the way `PUT /config` would (a User-Only route in production). */
  function setProjectPreset(h: Harness, preset: string): void {
    const file = join(h.root, '.dsh-bricks/.dsh-brick/config.yaml');
    const text = readFileSync(file, 'utf8');
    const next = /default_agent_preset:.*$/m.test(text)
      ? text.replace(/default_agent_preset:.*$/m, `default_agent_preset: ${preset}`)
      : text.replace(/^supervisor:$/m, `supervisor:\n  default_agent_preset: ${preset}`);
    writeFileSync(file, next, 'utf8');
    assert.match(readFileSync(file, 'utf8'), new RegExp(`default_agent_preset:\\s*${preset}`));
  }

  it('overrides the registry default when set in .dsh-bricks/.dsh-brick/config.yaml', async () => {
    const presets = new ComposingPresetRegistry({ standard: STANDARD_TOOLS, minimal: ['read'] });
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      setProjectPreset(h, 'minimal');
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'minimal');
      assert.deepEqual(presets.resolved, ['minimal'], 'the configured project preset must be the one resolved');
      const visible = toolNamesIn(h, bound.sessionId!);
      assert.ok(visible.includes('read'));
      assert.ok(!visible.includes('bash'), 'the "minimal" preset contributes no bash, and nothing else may invent one');
    } finally {
      h.dispose();
    }
  });

  it('the project preset wins over the deployment-wide plugin config, and null defers to the registry default', async () => {
    const presets = new ComposingPresetRegistry({ standard: STANDARD_TOOLS, minimal: ['read'] });
    const h = await provisionedHarness({ agentPresets: presets, supervisorPreset: 'standard' });
    try {
      // Plugin config only: it is the requested id.
      let bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'standard');
      assert.deepEqual(presets.resolved.at(-1), 'standard', 'plugin supervisorPreset is consulted when the project sets none');

      // Project config wins over it.
      setProjectPreset(h, 'minimal');
      bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'minimal');

      // `null` (the schema default) is "not configured": the chain falls through to the next source.
      // Here that is the plugin override — so the registry default is *not* consulted, which is the
      // distinction being asserted (a `null` that still resolved `undefined` would prove no fallthrough).
      const file = join(h.root, '.dsh-bricks/.dsh-brick/config.yaml');
      writeFileSync(file, readFileSync(file, 'utf8').replace(/default_agent_preset:.*$/m, 'default_agent_preset: null'), 'utf8');
      assert.match(readFileSync(file, 'utf8'), /default_agent_preset:\s*null/);
      bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'standard');
      assert.deepEqual(presets.resolved.at(-1), 'standard', 'null must fall through to the plugin override, not stop the chain');
    } finally {
      h.dispose();
    }
  });

  it('is read live: changing it after a bind affects the next bind, with no plugin reload', async () => {
    const presets = new ComposingPresetRegistry({ standard: STANDARD_TOOLS, minimal: ['read'] });
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      let bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'standard');
      setProjectPreset(h, 'minimal');
      // A cold supervisor (as after a restart) is resumed on the next bind; the preset chain must be
      // re-evaluated, not replayed from a snapshot taken by the first bind.
      killLiveAgent(h, bound.sessionId!);
      bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(bound.agentPreset, 'minimal');
      assert.deepEqual(presets.resolved, [undefined, 'minimal']);
    } finally {
      h.dispose();
    }
  });
});

describe('g-018 ② — an unusable preset refuses before any session exists', () => {
  /**
   * The core fail-loud invariant: a refusal leaves **no** session, **no** binding, **no** event.
   *
   * Asserting only the error code would let a "create first, complain afterwards" implementation pass —
   * which is exactly the shape of the original defect (a session that looked bound and was useless).
   */
  function assertNoSessionCreated(h: Harness): void {
    assert.deepEqual(h.agents.created, [], 'no supervisor session may be created');
    assert.deepEqual(h.agents.resumed, [], 'no supervisor session may be resumed');
    const bindings = h.handle.service.readBindings().bricks['foundation'];
    assert.equal(bindings?.supervisor_session_id ?? null, null, 'no supervisor binding may be written');
    const log = readFileSync(join(h.root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8');
    const events = log.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as { type?: string });
    assert.equal(
      events.filter((event) => event.type === 'supervisor.bound').length,
      0,
      'no supervisor.bound event may be recorded',
    );
  }

  it('a profile with no agentPresets service is refused with an actionable hint', async () => {
    const h = await provisionedHarness({ agentPresets: null });
    try {
      const refused = assertRefused(await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER), 'AGENT_PRESET_UNAVAILABLE');
      assert.equal(refused.details?.['reason'], 'agent_preset_service_missing');
      assert.match(String(refused.details?.['hint']), /dsh-agent-preset-registry/);
      assertNoSessionCreated(h);
    } finally {
      h.dispose();
    }
  });

  it('a registry reachable from the plugin but not from the agent scope is refused inside setup', async () => {
    // The pre-check passes (plugin ctx sees the registry) but the mount cannot happen on the agent ctx.
    // Without the setup's own guard, this path would return a session with *no* preset at all — the
    // original defect, reached through a different door.
    const presets = new ComposingPresetRegistry();
    const h = await provisionedHarness({ agentPresets: presets, withholdAgentPresetsFromAgentCtx: true });
    try {
      const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      assert.equal(result.ok, false, `a supervisor composed without its preset must not bind: ${JSON.stringify(result).slice(0, 300)}`);
      assert.match(String(result.message ?? ''), /agentPresets/);
      assert.equal(h.handle.service.readBindings().bricks['foundation']?.supervisor_session_id ?? null, null);
      assert.deepEqual(presets.mounts, [], 'nothing may be composed when the service is unreachable');
    } finally {
      h.dispose();
    }
  });

  it('an unknown configured preset is refused (agent-preset/not-found), not silently defaulted', async () => {
    const h = await provisionedHarness({ agentPresets: new ComposingPresetRegistry(), supervisorPreset: 'does-not-exist' });
    try {
      const refused = assertRefused(await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER), 'AGENT_PRESET_UNAVAILABLE');
      assert.equal(refused.details?.['reason'], 'agent_preset_unresolved');
      assert.equal(refused.details?.['upstreamCode'], 'agent-preset/not-found');
      assert.match(String(refused.details?.['hint']), /supervisorPreset/);
      assertNoSessionCreated(h);
    } finally {
      h.dispose();
    }
  });

  it('a project-configured unknown preset is refused the same way, naming the project knob', async () => {
    const h = await provisionedHarness({ agentPresets: new ComposingPresetRegistry() });
    try {
      const file = join(h.root, '.dsh-bricks/.dsh-brick/config.yaml');
      writeFileSync(file, readFileSync(file, 'utf8').replace(/default_agent_preset:.*$/m, 'default_agent_preset: nope'), 'utf8');
      const refused = assertRefused(await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER), 'AGENT_PRESET_UNAVAILABLE');
      assert.equal(refused.details?.['source'], 'supervisor.default_agent_preset');
      assert.match(String(refused.details?.['hint']), /default_agent_preset/);
      assertNoSessionCreated(h);
    } finally {
      h.dispose();
    }
  });

  it('a profile with no default preset is refused (agent-preset/no-default)', async () => {
    const presets = new ComposingPresetRegistry({ standard: STANDARD_TOOLS }, undefined);
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const refused = assertRefused(await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER), 'AGENT_PRESET_UNAVAILABLE');
      assert.equal(refused.details?.['upstreamCode'], 'agent-preset/no-default');
      assertNoSessionCreated(h);
    } finally {
      h.dispose();
    }
  });

  it('a preset that resolves but is broken (activation diagnostic) is refused', async () => {
    const presets = new ComposingPresetRegistry();
    presets.markBroken('standard', 'row "dsh-tool-bash" is waiting for an absent service');
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const refused = assertRefused(await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER), 'AGENT_PRESET_UNAVAILABLE');
      assert.equal(refused.details?.['reason'], 'agent_preset_broken');
      assert.match(String(refused.details?.['diagnostic']), /absent service/);
      assertNoSessionCreated(h);
    } finally {
      h.dispose();
    }
  });

  it('a mount that throws rejects the bind and does not publish a half-composed session', async () => {
    const presets = new ComposingPresetRegistry();
    presets.failNextMount = Object.assign(new Error('preset mount exploded'), { code: 'agent-preset/invalid' });
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      // The host rolls the Agent's scope back when setup rejects, so the bind must not report success.
      assert.equal(result.ok, false, `a failed mount must not produce a bound supervisor: ${JSON.stringify(result).slice(0, 300)}`);
      assert.equal(h.handle.service.readBindings().bricks['foundation']?.supervisor_session_id ?? null, null);
    } finally {
      h.dispose();
    }
  });

  it('dispatch resumes a cold supervisor with the preset too (the wake-up path cannot skip composition)', async () => {
    const presets = new ComposingPresetRegistry();
    const h = await provisionedHarness({ agentPresets: presets });
    try {
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      const sessionId = bound.sessionId!;
      // Cold supervisor (as after a restart): the Agent and its scoped composition are gone.
      killLiveAgent(h, sessionId);

      // A preset that would now be unusable must refuse the wake-up rather than resume a bare session.
      presets.markBroken('standard', 'row failed');
      const refused = await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'd',
        instructions: 'do it',
      }, MASTER).catch((error: unknown) => error);
      assert.equal((refused as BindPayload).ok, false, 'dispatch must refuse when the preset cannot be resolved');
      assert.equal((refused as BindPayload).code, 'AGENT_PRESET_UNAVAILABLE');
      // Refused *before* the artifact: an unusable preset must not leave a directive on disk for the
      // supervisor to pick up later (the same "no side effects on refusal" rule as the contract gate).
      const directivesDir = join(h.root, '.dsh-bricks/.dsh-brick/directives');
      assert.deepEqual(existsSync(directivesDir) ? readdirSync(directivesDir) : [], [], 'no directive artifact may be written');

      // Restored: the resume path composes it exactly like a fresh bind.
      presets.presets.set('standard', undefined);
      await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'd',
        instructions: 'do it',
      }, MASTER);
      assert.deepEqual(h.agents.resumed.map((entry) => entry.sessionId), [sessionId]);
      assert.deepEqual(presets.mountsIn(`agent:${sessionId}`), ['standard', 'standard'], 'both composition points mount it');
    } finally {
      h.dispose();
    }
  });
});

describe('g-018 ③ — the mutation this suite exists to catch', () => {
  /**
   * Replays the defect *on the observable contract*: a setup that registers `brick_report_brick` but
   * never mounts a preset.
   *
   * It cannot be produced by editing the implementation from a test, so it is produced the way the
   * host produced it — by making the registry reachable but unused. The mock attributes the standard
   * tools to the **mount**, so if the implementation ever stops mounting (the exact one-line mutation
   * `await presets.mount(...)` removed), the tool-set assertions of ① fail: there is no other source
   * for `bash`/`read`/`write`/`edit`/`glob`/`grep` in a supervisor scope.
   *
   * The test below states that causal link explicitly, so a reader of a red suite knows what broke.
   */
  it('without the mount the standard tools are absent: the mount is the only source of them', async () => {
    const presets = new ComposingPresetRegistry();
    const withMount = await provisionedHarness({ agentPresets: presets });
    const withoutMount = await provisionedHarness({ agentPresets: new ComposingPresetRegistry() });
    try {
      const bound = (await withMount.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as BindPayload;
      const visible = toolNamesIn(withMount, bound.sessionId!);
      for (const name of STANDARD_TOOLS) assert.ok(visible.includes(name), `${name} must come from the mount`);

      // Now the same session shape with the composition absent, which is what the defect looked like.
      const manualSession = 'brick-manual-no-preset';
      await withoutMount.agents.create({
        sessionId: manualSession as never,
        meta: { cwd: withoutMount.root },
        setup: (agentCtx) => {
          // The pre-g-018 setup, verbatim: the report tool and nothing else.
          (agentCtx.get('tools') as { register(tool: { name: string }): void }).register(
            withoutMount.handle.tools.includes(REPORT_TOOL_NAME)
              ? { name: REPORT_TOOL_NAME }
              : { name: REPORT_TOOL_NAME },
          );
        },
      });
      const crippled = toolNamesIn(withoutMount, manualSession);
      for (const name of STANDARD_TOOLS) {
        assert.ok(!crippled.includes(name), `${name} must NOT be reachable without the mount (got ${crippled.join(', ')})`);
      }
      assert.ok(crippled.includes(REPORT_TOOL_NAME), 'the report tool is all the pre-fix setup provided');
      assert.deepEqual(withoutMount.agentPresets?.mounts ?? [], [], 'nothing was composed in this harness');
    } finally {
      withMount.dispose();
      withoutMount.dispose();
    }
  });
});
