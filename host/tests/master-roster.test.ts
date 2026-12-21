/**
 * `host/tests/master-roster.test.ts` — g-024: only the repo's **current** Master holds the Master
 * tool surface.
 *
 * The defect: `surfaceFor` fell back to `MASTER_TOOL_SURFACE` for every non-supervisor session, so
 * once a session had loaded `dsh-bricks-master` (or was restored as having done so) it was granted
 * the 23 `brick_*` tools and the `dsh-bricks-master is loaded (activation: restored)` notice **even
 * after another session had become the Master** (`bindings.master_session_id`). The old Master A was
 * re-awakened on every plugin activation / skill call although B was the owner.
 *
 * What is asserted here, one section per acceptance criterion:
 *
 * 1. a session that is neither the bound Master nor any brick's supervisor gets **no** `brick_*`
 *    tool and **no** activation notice on **any** trigger path (skill tool result, skill-invocation
 *    session event, pre-step gesture, `agent/created` restore);
 * 2. only the current `master_session_id` gets `MASTER_TOOL_SURFACE`; a supervisor still gets
 *    exactly `SUPERVISOR_TOOL_SURFACE` (and never a Master-only tool);
 * 3. when the binding moves to a new owner, a live old Master's tools are revoked immediately and
 *    it is never re-granted/re-woken afterwards;
 * 4. `brick_claim_master` from a non-owner never silently overwrites the current Master; the
 *    current Master re-claiming and the first claim still work, as does an explicit takeover
 *    (binding cleared, then claim);
 * 5. an ordinary (non-bricks) session is never granted a tool nor notified, whatever happens.
 *
 * @module host/tests/master-roster.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { emitAgentCreated, emitScopedWaterfall, emitSessionEvent, emitToolResult } from './mock-host.ts';
import {
  MASTER_ONLY_TOOL_NAMES,
  MASTER_TOOL_NAMES,
  MASTER_TOOL_SURFACE,
  REPORT_TOOL_NAME,
  SUPERVISOR_READ_ONLY_TOOL_NAMES,
  SUPERVISOR_TOOL_SURFACE,
} from '../tools.ts';
import { MASTER_SKILL_NAME } from '../activation.ts';
import type { AgentLike, UserMessage } from '../types.ts';

const A = 'session-master-a';
const B = 'session-master-b';

/**
 * How many `dsh-bricks-activation-notice` messages one session has received, across **every** channel
 * the notice may use (g-034: `inject` for a running turn, `steer` for a step-triggered activation,
 * `followup` for a host without either). Counting only `followup` would make the "no notice" cases
 * below vacuous as soon as the notice moves channel.
 */
function noticesOf(h: Harness, sessionId: string): number {
  const isNotice = (message: UserMessage): boolean =>
    (message.source as { kind?: unknown } | undefined)?.kind === 'dsh-bricks-activation-notice';
  return [
    ...h.agents.followupsOf(sessionId),
    ...h.agents.injectionsOf(sessionId),
    ...h.agents.steersOf(sessionId),
  ].filter(isNotice).length;
}

/** Every brick tool a session can currently resolve (grants + agent-scoped registrations). */
function brickToolsOf(h: Harness, sessionId: string): readonly string[] {
  return [...h.tools.namesIn(`agent:${sessionId}`)].filter((name) => name.startsWith('brick_'));
}

/** The surface the plugin's own ledger granted this Agent (the visibility half). */
function granted(h: Harness, agent: AgentLike): string[] {
  return [...h.registry.namesFor(agent)];
}

/**
 * A repo with a live, activated Master `master`: the real flow (`brick_init` → `brick_claim_master`)
 * so the Master holds the 23 tools and can receive follow-ups.
 */
async function repoWithMaster(master: string = A): Promise<Harness> {
  const h = createHarness();
  await h.agents.create({ sessionId: master as never, meta: { cwd: h.root } });
  await h.call('brick_init', { blueprint: blueprintFixture() }, master);
  await h.call('brick_claim_master', {}, master);
  assert.deepEqual(
    granted(h, h.agentOf(master)).sort(),
    [...MASTER_TOOL_NAMES].sort(),
    'bootstrap: the first Master holds the full Master surface',
  );
  return h;
}

/** Rewrite one field of bindings.json directly — the out-of-band way a binding moves. */
function rewriteMasterBinding(h: Harness, masterSessionId: string | null): void {
  const file = join(h.handle.service.rootDir, '.dsh-bricks', '.dsh-brick', 'runtime', 'bindings.json');
  const current = JSON.parse(readFileSync(file, 'utf8')) as { master_session_id: string | null; bricks: Record<string, unknown> };
  writeFileSync(file, `${JSON.stringify({ ...current, master_session_id: masterSessionId }, null, 2)}\n`, 'utf8');
}

/** What every activation trigger path looks like, driven exactly the way the host drives it. */
type TriggerPath = 'skill-tool' | 'skill-invocation' | 'pre-step-gesture' | 'restored';

/**
 * Drive one activation trigger for `sessionId` and return the live Agent it landed on.
 *
 * `restored` models the resume path (g-023): a fresh Agent whose last request header declared brick
 * tools — the shape that used to re-grant A the Master surface after a restart.
 */
async function driveActivation(h: Harness, sessionId: string, path: TriggerPath): Promise<AgentLike> {
  if (path === 'restored') {
    if (h.agents.get(sessionId as never) === undefined) {
      await h.agents.create({ sessionId: sessionId as never, meta: { cwd: h.root } });
    }
    const live = h.agents.get(sessionId as never)!;
    (live.session as { requestHeader?: () => unknown }).requestHeader = () => ({
      tools: [{ name: 'brick_get_blueprint' }, { name: 'brick_validate' }],
    });
    emitAgentCreated(live, 'resume');
    return live;
  }
  if (h.agents.get(sessionId as never) === undefined) {
    await h.agents.create({ sessionId: sessionId as never, meta: { cwd: h.root } });
  }
  const live = h.agents.get(sessionId as never)!;
  if (path === 'skill-tool') {
    emitToolResult(
      { callId: 'skill-load', name: 'skill', arguments: { name: MASTER_SKILL_NAME }, agent: live },
      { name: MASTER_SKILL_NAME, content: '' },
    );
    return live;
  }
  if (path === 'skill-invocation') {
    emitSessionEvent(
      { id: sessionId },
      {
        type: 'user/message',
        data: { source: { kind: 'skill-invocation', name: MASTER_SKILL_NAME } },
      },
    );
    return live;
  }
  await emitScopedWaterfall(
    `agent:${sessionId}`,
    'agent/pre-step',
    {
      agent: live,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '/dsh-bricks-master claim' }],
          source: { kind: 'skill-invocation', name: MASTER_SKILL_NAME },
        },
      ],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    },
    () => ({ kind: 'enter' }),
  );
  return live;
}

const TRIGGER_PATHS: readonly TriggerPath[] = ['skill-tool', 'skill-invocation', 'pre-step-gesture', 'restored'];

// ===========================================================================
// ① — a superseded Master A gets no tool and no notice on ANY trigger path
// ===========================================================================

describe('g-024 ① — a superseded Master is never re-granted or woken', () => {
  for (const path of TRIGGER_PATHS) {
    it(`A (not master, not supervisor) gets nothing via ${path}`, async () => {
      const h = await repoWithMaster(A);
      try {
        // B takes over: clear the binding, then B claims (the agreed explicit takeover).
        rewriteMasterBinding(h, null);
        await h.call('brick_init', { blueprint: blueprintFixture() }, B).catch(() => undefined);
        const claim = (await h.call('brick_claim_master', {}, B)) as { ok?: boolean; master_session_id?: string };
        assert.equal(claim.ok, true, `B must be able to take over after the binding is cleared: ${JSON.stringify(claim)}`);
        assert.equal(h.handle.service.readBindings().master_session_id, B);

        // A's live Agent lost its surface at takeover (criterion ③ below re-asserts this in detail).
        assert.deepEqual(brickToolsOf(h, A), [], 'A must not keep brick_* tools after B took over');

        // Now trigger activation for A through the given path, on a fresh Agent identity (restart).
        h.agents.kill(A);
        const liveA = await driveActivation(h, A, path);

        assert.deepEqual(
          granted(h, liveA),
          [],
          `${path}: a superseded Master must not be granted any brick tool`,
        );
        assert.deepEqual(brickToolsOf(h, A), [], `${path}: no brick tool may be visible to A`);
        assert.equal(noticesOf(h, A), 0, `${path}: A must not receive an activation notice`);

        // And even reaching the definition directly is refused at the body.
        const registry = h.registry as unknown as { get(name: string): { execute(a: unknown, e: unknown): Promise<unknown> } };
        const definition = registry.get('brick_get_blueprint');
        assert.ok(definition !== undefined);
        const result = (await definition!.execute({}, { callId: 'c1', signal: new AbortController().signal, agent: liveA })) as {
          ok: boolean;
          code: string;
        };
        assert.equal(result.ok, false, `${path}: the in-body gate must refuse the superseded Master too`);
        assert.equal(result.code, 'TOOL_NOT_ACTIVATED');
      } finally {
        h.dispose();
      }
    });
  }

  it('a never-master session that loads the skill while another Master is bound gets nothing', async () => {
    const h = await repoWithMaster(A);
    try {
      const intruder = await driveActivation(h, 'session-intruder', 'skill-tool');
      assert.deepEqual(granted(h, intruder), [], 'not the bound Master, not a supervisor: no surface');
      assert.deepEqual(brickToolsOf(h, 'session-intruder'), []);
      assert.equal(noticesOf(h, 'session-intruder'), 0, 'and no activation notice either');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ② — only the current master_session_id gets MASTER_TOOL_SURFACE; supervisors unchanged
// ===========================================================================

describe('g-024 ② — the Master surface belongs to the current master_session_id only', () => {
  it('the bound Master holds exactly MASTER_TOOL_SURFACE; a non-master activated session holds nothing', async () => {
    const h = await repoWithMaster(A);
    try {
      const a = h.agentOf(A);
      assert.deepEqual(granted(h, a).sort(), [...MASTER_TOOL_SURFACE].sort());
      // Re-triggering an already-activated Master does not duplicate or change its grant.
      await driveActivation(h, A, 'skill-tool');
      assert.deepEqual(granted(h, a).sort(), [...MASTER_TOOL_SURFACE].sort());

      const other = await driveActivation(h, 'session-other', 'skill-tool');
      assert.deepEqual(granted(h, other), [], 'a different session gets no Master surface');
    } finally {
      h.dispose();
    }
  });

  it('a bound supervisor keeps exactly SUPERVISOR_TOOL_SURFACE (no Master-only tool, no Master surface)', async () => {
    const h = await repoWithMaster(A);
    try {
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
      }, A);
      await h.call('brick_freeze_contract', {
        contract_id: 'foundation-api',
        base_revision: h.handle.service.readBlueprint().revision,
      }, A);
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, A);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, A)) as {
        ok?: boolean;
        sessionId?: string;
      };
      assert.equal(bound.ok ?? true, true, `bind must succeed: ${JSON.stringify(bound)}`);
      const supervisor = bound.sessionId!;

      // Restart the supervisor Agent (host-only materialization: the bind's own report tool is
      // gone), then activate it through the ordinary skill path: it must land on the smaller panel.
      h.agents.kill(supervisor);
      await h.agents.create({ sessionId: supervisor as never, meta: { cwd: h.root } });
      const live = h.agents.get(supervisor as never)!;
      emitToolResult(
        { callId: 'skill-load', name: 'skill', arguments: { name: MASTER_SKILL_NAME }, agent: live },
        { name: MASTER_SKILL_NAME, content: '' },
      );

      // Registry half: only the read-only four (the report tool lives in the Agent's own scope).
      assert.deepEqual(
        granted(h, live).sort(),
        [...SUPERVISOR_READ_ONLY_TOOL_NAMES].sort(),
        'a supervisor holds only the read-only four in the shared registry',
      );
      // Ledger half: the full supervisor panel (read-only four + report channel).
      assert.deepEqual(
        [...h.handle.surface.namesOf(live)].sort(),
        [...SUPERVISOR_TOOL_SURFACE].sort(),
        'the ledger records exactly the supervisor surface (read-only four + report channel)',
      );
      // Merged view: what the supervisor session can actually resolve.
      assert.deepEqual(
        [...brickToolsOf(h, supervisor)].sort(),
        [...SUPERVISOR_TOOL_SURFACE].sort(),
        'the supervisor keeps exactly the supervisor surface (read-only four + report channel)',
      );
      for (const name of MASTER_ONLY_TOOL_NAMES) {
        assert.equal(brickToolsOf(h, supervisor).includes(name), false, `a supervisor must never get Master-only tool "${name}"`);
      }
      assert.ok(brickToolsOf(h, supervisor).includes(REPORT_TOOL_NAME));
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ③ — superseding a live Master revokes its tools immediately
// ===========================================================================

describe('g-024 ③ — a live old Master loses its tools when the binding moves', () => {
  it('takes over from a live A: A is revoked at the moment of the claim', async () => {
    const h = await repoWithMaster(A);
    try {
      const liveA = h.agentOf(A);
      assert.equal(granted(h, liveA).length, MASTER_TOOL_NAMES.length, 'bootstrap: A holds the 23 tools');

      // Agreed takeover: clear the binding, then B claims through the tool.
      rewriteMasterBinding(h, null);
      const claimB = (await h.call('brick_claim_master', {}, B)) as { ok?: boolean; master_session_id?: string };
      assert.equal(claimB.ok, true, JSON.stringify(claimB));
      assert.equal(h.handle.service.readBindings().master_session_id, B);

      // The moment the claim lands, the live old Master loses everything.
      assert.deepEqual(granted(h, liveA), [], 'the superseded live Master must lose its grant immediately');
      assert.deepEqual(brickToolsOf(h, A), [], 'and no brick tool is visible to it any more');
      const surface = h.handle.surface.namesOf(liveA);
      assert.deepEqual([...surface], [], 'the plugin surface ledger is empty for the old Master too');

      // Calling a brick tool as A is refused now (not only hidden).
      h.tools.bindScope(`agent:${A}`, liveA);
      await assert.rejects(
        async () => h.tools.execute(`agent:${A}`, 'brick_get_blueprint', {}, { agent: liveA }),
        /not visible/i,
        'a revoked Master cannot even resolve a brick tool',
      );
      const registry = h.registry as unknown as { get(name: string): { execute(a: unknown, e: unknown): Promise<unknown> } };
      const definition = registry.get('brick_get_blueprint');
      assert.ok(definition !== undefined);
      const body = (await definition!.execute({}, { callId: 'c1', signal: new AbortController().signal, agent: liveA })) as {
        ok: boolean;
        code: string;
      };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'TOOL_NOT_ACTIVATED');

      // The new Master B has the surface.
      assert.deepEqual(granted(h, h.agentOf(B)).sort(), [...MASTER_TOOL_SURFACE].sort());

      // Re-triggering activation for A after the takeover grants nothing and wakes nobody.
      const noticesBefore = noticesOf(h, A);
      await driveActivation(h, A, 'skill-tool');
      await driveActivation(h, A, 'restored');
      assert.deepEqual(granted(h, liveA), [], 'A stays empty after further activation attempts');
      assert.equal(noticesOf(h, A), noticesBefore, 'and is not woken again');
    } finally {
      h.dispose();
    }
  });

  it('relative-root deploy (perWorkspaceRoot): the lazily created root revokes the old live Master on claim', async () => {
    // Production shape: the bundle configures `root: .dsh-brick-project` and the profile has no
    // override, so at apply() time `services.roots()` is empty; the repo's root (and its
    // BricksService, with its claim_master subscription) is created lazily on a session's first
    // tool call. The claim-event revocation must cover that lazily created service too.
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      // The harness default cwd is the process cwd; pin A and B to the temp workspace so the
      // relative root is `<workspace>/.dsh-brick-project` (deterministic, cleaned up on dispose).
      await h.agents.create({ sessionId: A as never, meta: { cwd: h.root } });
      await h.agents.create({ sessionId: B as never, meta: { cwd: h.root } });
      const liveA = h.agentOf(A);
      assert.equal(liveA.session?.id, A);

      // The relative root is created lazily by A's first resolved operation. Activation without a
      // prior repo root is the bootstrap path (no binding anywhere → Master surface granted), so
      // drive it the way the host does (skill activation), then init and claim through the tools.
      assert.equal(h.handle.services.roots().length, 0, 'precondition: no root exists at apply() time');
      await driveActivation(h, A, 'skill-tool');
      const rootDir = h.handle.roots.forSession(liveA, 'test').rootDir;
      const hadService = h.handle.services.has(rootDir);
      await h.call('brick_init', { blueprint: blueprintFixture() }, A);
      await h.call('brick_claim_master', {}, A);
      assert.equal(hadService, false, 'the root did not exist at apply() time (or before the first tool call)');
      assert.ok(h.handle.services.has(rootDir), 'the relative-root service was created lazily');
      assert.equal(h.handle.pluginRootResolved, false, 'precondition: the root was not resolvable at apply() time');
      assert.equal(h.handle.services.get(rootDir).readBindings().master_session_id, A);
      assert.equal(h.registry.namesFor(liveA).length, MASTER_TOOL_NAMES.length, 'precondition: A holds the 23 tools');
      assert.deepEqual([...h.handle.surface.namesOf(liveA)].sort(), [...MASTER_TOOL_NAMES].sort(), 'precondition: A holds the surface ledger');

      // B takes over: an explicit out-of-band clear of bindings.json, then B's claim.
      const bindingsFile = join(rootDir, '.dsh-bricks', '.dsh-brick', 'runtime', 'bindings.json');
      const current = JSON.parse(readFileSync(bindingsFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(bindingsFile, `${JSON.stringify({ ...current, master_session_id: null }, null, 2)}\n`, 'utf8');
      await h.call('brick_init', { blueprint: blueprintFixture() }, B).catch(() => undefined);
      const claimB = (await h.call('brick_claim_master', {}, B)) as { ok?: boolean; master_session_id?: string };
      assert.equal(claimB.ok, true, `B must be able to claim after the binding was cleared: ${JSON.stringify(claimB)}`);
      assert.equal(h.handle.services.get(rootDir).readBindings().master_session_id, B);

      assert.deepEqual([...h.registry.namesFor(liveA)], [], 'A\'s live registry grant must be revoked on claim_master');
      assert.deepEqual(brickToolsOf(h, A), [], 'A\'s live tools must be revoked on claim_master');
      assert.deepEqual([...h.handle.surface.namesOf(liveA)], [], 'A\'s plugin surface ledger must be revoked on claim_master');

      // The new Master B holds the surface; A is never woken by a later activation.
      assert.deepEqual(granted(h, h.agentOf(B)).sort(), [...MASTER_TOOL_SURFACE].sort());
      const noticesBefore = noticesOf(h, A);
      await driveActivation(h, A, 'skill-tool');
      assert.deepEqual(granted(h, liveA), [], 'A stays empty after re-activation');
      assert.equal(noticesOf(h, A), noticesBefore, 'and receives no notice');
    } finally {
      h.dispose();
    }
  });

  it('a direct bindMaster rewrite (no claim tool) also revokes the old Master', async () => {
    const h = await repoWithMaster(A);
    try {
      const liveA = h.agentOf(A);
      assert.equal(granted(h, liveA).length, MASTER_TOOL_NAMES.length);
      // The service-level takeover any future owner-switch path would use.
      h.handle.service.bindMaster(B);
      assert.deepEqual(granted(h, liveA), [], 'bindMaster itself must revoke the superseded live Master');
    } finally {
      h.dispose();
    }
  });

  it('a re-triggered activation of a superseded Master revokes its stale surface (no claim event)', async () => {
    const h = await repoWithMaster(A);
    try {
      const liveA = h.agentOf(A);
      assert.equal(granted(h, liveA).length, MASTER_TOOL_NAMES.length, 'precondition: A holds the 23 tools');

      // The binding moves on disk WITHOUT any service event (a seeded bindings.json after a
      // restart): revokeStale is not triggered, so A's stale surface is still in place…
      rewriteMasterBinding(h, B);
      assert.equal(h.handle.service.readBindings().master_session_id, B);
      assert.equal(granted(h, liveA).length, MASTER_TOOL_NAMES.length, 'a raw file rewrite fires no event');

      // …and the next activation trigger for A is what must revoke it: onActivate sees panel=null.
      const noticesBefore = noticesOf(h, A);
      await driveActivation(h, A, 'skill-tool');
      assert.deepEqual(granted(h, liveA), [], 'activation re-check must revoke a superseded Master');
      assert.equal(noticesOf(h, A), noticesBefore, 'and must not wake it with a notice');

      // Activation via the restore path revokes too (a second stale-surface trigger).
      h.agents.kill(A);
      // The killed Agent's predecessor no longer holds a grant; bind again as A to create a stale
      // case for the restored Agent: grant it while A is still considered Master is impossible now,
      // so this half only proves the restore path leaves a superseded Agent empty.
      const restored = await driveActivation(h, A, 'restored');
      assert.deepEqual(granted(h, restored), [], 'the restored superseded Agent gets nothing');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ④ — brick_claim_master ownership semantics
// ===========================================================================

describe('g-024 ④ — brick_claim_master does not silently overwrite the current Master', () => {
  it('another session cannot claim: the tool is not even visible, and the binding stays with A', async () => {
    const h = await repoWithMaster(A);
    try {
      const before = h.handle.service.readBindings().master_session_id;
      assert.equal(before, A);

      // B (activated by the skill, but neither the Master nor a supervisor) sees no brick tool at all.
      await driveActivation(h, B, 'skill-tool');
      assert.deepEqual(granted(h, h.agentOf(B)), [], 'B must not gain the Master surface');
      assert.equal(brickToolsOf(h, B).includes('brick_claim_master'), false, 'brick_claim_master must not be visible to B');
      await assert.rejects(
        async () => h.call('brick_claim_master', {}, B),
        /not visible/i,
        'B cannot reach brick_claim_master through the tool layer',
      );
      assert.equal(h.handle.service.readBindings().master_session_id, A, 'the binding is untouched');

      // Even if a stale catalogue put the definition in B's hands, the body refuses to steal it.
      const definition = h.registry.get('brick_claim_master');
      assert.ok(definition !== undefined);
      const result = (await definition!.execute({}, {
        callId: 'stale-claim',
        signal: new AbortController().signal,
        agent: h.agentOf(B),
      })) as { ok: boolean; code?: string; details?: Record<string, unknown> };
      assert.equal(result.ok, false, 'B must not be allowed to silently steal the Master binding');
      assert.equal(result.code, 'MASTER_ALREADY_CLAIMED');
      assert.equal(h.handle.service.readBindings().master_session_id, A, 'the binding is untouched');
      assert.equal(result.details?.['master_session_id'], A);
      // The refused caller still did not gain the surface.
      assert.deepEqual(granted(h, h.agentOf(B)), []);
      // And the current Master is unaffected.
      assert.deepEqual(granted(h, h.agentOf(A)).sort(), [...MASTER_TOOL_SURFACE].sort());
    } finally {
      h.dispose();
    }
  });

  it('the current Master re-claiming itself is idempotent and keeps its surface', async () => {
    const h = await repoWithMaster(A);
    try {
      const again = (await h.call('brick_claim_master', {}, A)) as { ok?: boolean; master_session_id?: string };
      assert.equal(again.ok, true, `the current Master re-claiming must succeed: ${JSON.stringify(again)}`);
      assert.equal(again.master_session_id, A);
      assert.equal(h.handle.service.readBindings().master_session_id, A);
      assert.deepEqual(granted(h, h.agentOf(A)).sort(), [...MASTER_TOOL_SURFACE].sort());
    } finally {
      h.dispose();
    }
  });

  it('the first claim (no Master bound) is takeable, and the bootstrap session is that Master', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() }, A);
      // Bootstrap: no binding yet, so the activated session holds the Master surface to init/claim.
      assert.equal(h.handle.service.readBindings().master_session_id, null);
      assert.deepEqual(granted(h, h.agentOf(A)).sort(), [...MASTER_TOOL_SURFACE].sort());
      const claim = (await h.call('brick_claim_master', {}, A)) as { ok?: boolean; master_session_id?: string };
      assert.equal(claim.ok, true);
      assert.equal(h.handle.service.readBindings().master_session_id, A);
    } finally {
      h.dispose();
    }
  });

  it('the agreed takeover (cleared binding, then claim) works and leaves the old Master empty', async () => {
    const h = await repoWithMaster(A);
    try {
      // Release: the documented out-of-band action — write/clear `.dsh-brick/runtime/bindings.json`.
      rewriteMasterBinding(h, null);
      // With the binding cleared, the losing session is a bootstrap candidate again — but the new
      // owner claims immediately; what matters is that B can take the binding and A ends empty.
      const claimB = (await h.call('brick_claim_master', {}, B)) as { ok?: boolean; master_session_id?: string };
      assert.equal(claimB.ok, true);
      assert.equal(h.handle.service.readBindings().master_session_id, B);
      assert.deepEqual(granted(h, h.agentOf(A)), [], 'A holds nothing after the takeover');
      assert.deepEqual(granted(h, h.agentOf(B)).sort(), [...MASTER_TOOL_SURFACE].sort(), 'B is the Master');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ⑤ — ordinary (non-bricks) sessions are never granted or woken
// ===========================================================================

describe('g-024 ⑤ — an ordinary session is never granted a brick tool nor notified', () => {
  it('never-loaded session: no tools, no notices, before and after a Master is bound', async () => {
    const h = createHarness();
    try {
      await h.agents.create({ sessionId: 'session-plain' as never, meta: { cwd: h.root } });
      const ordinary = h.agentOf('session-plain');
      assert.deepEqual(granted(h, ordinary), [], 'a plain session holds no brick tool');
      assert.deepEqual(brickToolsOf(h, 'session-plain'), []);
      assert.equal(noticesOf(h, 'session-plain'), 0, 'and no activation notice');

      // Even once a Master is bound elsewhere, the plain session stays untouched.
      await h.call('brick_init', { blueprint: blueprintFixture() }, A);
      await h.call('brick_claim_master', {}, A);
      assert.deepEqual(granted(h, ordinary), []);
      assert.deepEqual(brickToolsOf(h, 'session-plain'), []);
      assert.equal(noticesOf(h, 'session-plain'), 0);

      // An unrelated user message / session event does not wake it either.
      emitSessionEvent({ id: 'session-plain' }, { type: 'user/message', data: { source: { kind: 'user-input' } } });
      await emitScopedWaterfall(
        'agent:session-plain',
        'agent/pre-step',
        { agent: ordinary, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], turn: 1, step: 1, signal: new AbortController().signal },
        () => ({ kind: 'enter' }),
      );
      assert.deepEqual(granted(h, ordinary), [], 'still nothing after unrelated triggers');
      assert.equal(noticesOf(h, 'session-plain'), 0);
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ⑥ — a restored activation is silent (g-029): no follow-up on DSH restart
// ===========================================================================

describe('g-029 — restoring an already-activated Master does not wake the session', () => {
  it('a restored Master gets its surface quietly: no activation-notice follow-up', async () => {
    const h = createHarness();
    try {
      // A real bound Master (so the surface is positive) ...
      await h.call('brick_init', { blueprint: blueprintFixture() }, A);
      await h.call('brick_claim_master', {}, A);
      // ... then a fresh Agent identity for the same session, as the host makes on a restart.
      h.agents.kill(A);
      const before = noticesOf(h, A);
      const restored = await driveActivation(h, A, 'restored');

      assert.deepEqual(
        granted(h, h.agentOf(A)).sort(),
        [...MASTER_TOOL_SURFACE].sort(),
        'the restored Master keeps its full surface',
      );
      assert.equal(noticesOf(h, A), before, 'a restored activation must not send the activation notice');
      assert.equal(h.agents.followupsOf(A).length, before, 'and no follow-up of any kind');
      assert.equal((restored.session as { id?: string }).id, A);
    } finally {
      h.dispose();
    }
  });

  it('a real skill load still gets the one-step notice (only restored is silent)', async () => {
    const h = createHarness();
    try {
      // A fresh Agent created while no repo is bound yet: this is the session that will load the
      // skill and become the first Master (the bootstrap path — the only one where a load grants).
      await h.agents.create({ sessionId: 'session-fresh' as never, meta: { cwd: h.root } });
      assert.equal(noticesOf(h, 'session-fresh'), 0, 'no notice before the skill load');
      h.activate('session-fresh');
      assert.equal(noticesOf(h, 'session-fresh'), 1, 'a skill load gets exactly one notice');
      // Binding the claim afterwards must not add another notice.
      await h.call('brick_init', { blueprint: blueprintFixture() }, 'session-fresh');
      await h.call('brick_claim_master', {}, 'session-fresh');
      assert.equal(noticesOf(h, 'session-fresh'), 1, 'claiming does not re-notify');
    } finally {
      h.dispose();
    }
  });
});
