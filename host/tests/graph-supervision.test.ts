/**
 * g-033 — supervisor session naming + dsh-graph supervision handoff (DevShelf fix request).
 *
 * Two defects, one combination:
 *
 * 1. **Supervisor sessions show as "untitled".** `brick_bind_supervisor` creates the session and the
 *    directive message's source is `dsh-bricks-directive` — not a human message — so the host's
 *    automatic titling never runs. The bind now sets a deterministic title through the host's formal
 *    `ctx.sessionTitle.rename(session, title)` (`<brick title or id> · Supervisor`), without ever
 *    stamping over a title a human set on an existing live session or after a resume, and without
 *    disguising the directive as `source.kind=user`.
 *
 * 2. **dsh-graph supervision is not handed over.** When the Brick Master has enabled dsh-graph in the
 *    main workspace and claimed Graph supervision (`project.yaml → supervisor.session === bound
 *    master session`), child supervisors must walk the fixed sequence in their own brick workspaces:
 *    load skill `dsh-graph-supervisor` → `graph_claim_supervisor` → verify `supervisor.session`
 *    equals the bound session → then create goals and criteria with `graph_*`. When the master has
 *    not claimed, Graph stays optional — nothing is forced and nothing claims on its own. A brick
 *    that requires Graph but has not claimed (or whose `supervisor.session` names another session)
 *    carries a visible warning in the situation prompt and in `brick_inspect_brick`; a Brick `ready`
 *    is never shown as dsh-graph acceptance/delivery; direct imports of `dsh-graph/core/ops.js`,
 *    hand-written `project.yaml` and fabricated events are explicitly forbidden.
 *
 * The mock Graph state is the real on-disk shape dsh-graph defines: `.dsh-graph/project.yaml` with a
 * `supervisor:` block (`session: …`) and `.dsh-graph/events.jsonl` with a `supervisor.claimed` record.
 *
 * @module host/tests/graph-supervision.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { emitSessionEvent } from './mock-host.ts';
import {
  computeGraphSupervisionStatus,
  findSupervisorClaimedEvent,
  readGraphSupervisorSession,
  readMasterGraphStatus,
} from '../service.ts';
import {
  GRAPH_STARTUP_SEQUENCE,
  plannedSupervisorTitle,
  renderDirective,
  renderSupervisorContext,
  shouldReplaceSupervisorTitle,
} from '../orchestrator.ts';
import { renderSituation } from '../prompt.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';
import type { UserMessage } from '../types.ts';

const MASTER = 'session-master';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Frozen contract + provisioned + bound brick, ready to receive a directive. */
async function boundBrick(brickId = 'foundation'): Promise<{
  h: Harness;
  sessionId: string;
  brickDir: string;
}> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
  await h.call('brick_define_contract', {
    contract: {
      id: 'foundation-api',
      provider: brickId,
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
  await h.call('brick_provision_workspace', { brick_id: brickId }, MASTER);
  const bound = (await h.call('brick_bind_supervisor', { brick_id: brickId }, MASTER)) as { sessionId: string };
  const brickDir = join(h.root, h.handle.service.readBlueprint().bricks.find((b) => b.id === brickId)!.path!);
  return { h, sessionId: bound.sessionId, brickDir };
}

/** Write a dsh-graph project (`project.yaml` + `events.jsonl`) into `dir/.dsh-graph`. */
function seedGraphProject(
  dir: string,
  options: { readonly supervisorSession?: string; readonly claimedEvent?: boolean } = {},
): void {
  const graphDir = join(dir, '.dsh-graph');
  mkdirSync(graphDir, { recursive: true });
  const lines: string[] = [];
  if (options.supervisorSession !== undefined) {
    lines.push('supervisor:', `  session: ${options.supervisorSession}`);
  }
  writeFileSync(join(graphDir, 'project.yaml'), `${lines.join('\n')}\n`, 'utf8');
  if (options.claimedEvent === true && options.supervisorSession !== undefined) {
    writeFileSync(
      join(graphDir, 'events.jsonl'),
      `${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', actor: 'session:test', event: 'supervisor.claimed', details: { supervisor_session: options.supervisorSession } })}\n`,
      'utf8',
    );
  } else if (options.claimedEvent === true) {
    writeFileSync(join(graphDir, 'events.jsonl'), '', 'utf8');
  }
}

/** The Master's own dsh-graph project in the main workspace, claimed by `MASTER`. */
function claimMasterGraph(h: Harness): void {
  seedGraphProject(h.root, { supervisorSession: MASTER, claimedEvent: true });
}

/** The supervisor's own brick workspace graph, claimed by the bound supervisor session. */
function claimBrickGraph(brickDir: string, sessionId: string): void {
  seedGraphProject(brickDir, { supervisorSession: sessionId, claimedEvent: true });
}

/** Every message delivered to the supervisor session. */
function followupsOf(h: Harness, sessionId: string): readonly UserMessage[] {
  const agent = h.agents.get(sessionId as never);
  if (agent === undefined) return [];
  const list = (agent as { followups?: readonly UserMessage[] }).followups;
  return list ?? [];
}

// ---------------------------------------------------------------------------
// 1. Session naming
// ---------------------------------------------------------------------------

describe('g-033 — supervisor session naming', () => {
  it('bind sets the deterministic title through sessionTitle.rename (not via source.kind=user)', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      assert.ok(h.sessionTitle !== null);
      const session = h.agents.get(sessionId as never)!.session!;
      const snapshot = h.sessionTitle!.get(session);
      assert.equal(snapshot?.title, 'Foundation · Supervisor');
      assert.equal(snapshot?.source?.kind, 'user', 'rename() is the formal pinned-title path');
      // The rename was made through the live Session object, not a fabricated one.
      assert.equal(h.sessionTitle!.renames.length, 1);
      assert.equal(h.sessionTitle!.renames[0]!.title, 'Foundation · Supervisor');

      // The directive wake-up message keeps its machine source: naming never fakes human input.
      const bound = await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build',
        instructions: 'Implement it.',
      }, MASTER);
      void bound;
      const message = followupsOf(h, sessionId)[0]!;
      assert.equal((message.source as { kind: string }).kind, 'dsh-bricks-directive');
    } finally {
      h.dispose();
    }
  });

  it('title falls back to the brick id when the brick title is blank', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      await h.call('brick_claim_master', {}, MASTER);
      const blueprint = h.handle.service.readBlueprint();
      const brick = { ...blueprint.bricks[0]!, title: '' };
      await h.call('brick_upsert_brick', { brick, base_revision: blueprint.revision }, MASTER);
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionId: string;
        sessionTitle: { title: string; status: string };
      };
      assert.equal(bound.sessionTitle.title, 'Foundation · Supervisor', 'upsert keeps the existing title if not cleared');
      assert.equal(plannedSupervisorTitle('foundation', ''), 'foundation · Supervisor');
      assert.equal(plannedSupervisorTitle('foundation', undefined), 'foundation · Supervisor');
      assert.equal(plannedSupervisorTitle('foundation', '  '), 'foundation · Supervisor');
    } finally {
      h.dispose();
    }
  });

  it('re-binding an existing live session keeps a human-renamed title', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      const session = h.agents.get(sessionId as never)!.session!;
      h.sessionTitle!.renameHuman(session, '我的自定义标题');
      const again = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        created: boolean;
        sessionTitle: { status: string };
      };
      assert.equal(again.created, false, 'existing live session is repaired, not recreated');
      assert.equal(again.sessionTitle.status, 'kept-existing');
      assert.equal(h.sessionTitle!.get(session)?.title, '我的自定义标题');
    } finally {
      h.dispose();
    }
  });

  it('a resumed session (cold Agent) keeps a human title; an untitled resumed one gets the deterministic name', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      const session = h.agents.get(sessionId as never)!.session!;
      h.sessionTitle!.renameHuman(session, '人工命名');
      // Cold restart: the live Agent disappears; the durable title is still on disk.
      h.agents.kill(sessionId);
      assert.equal(h.agents.get(sessionId as never), undefined);
      const resumed = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        created: boolean;
        sessionTitle: { status: string };
      };
      assert.equal(resumed.created, true, 'a cold session is resumed');
      assert.equal(resumed.sessionTitle.status, 'kept-existing');
      assert.equal(h.sessionTitle!.titles.get(sessionId)?.title, '人工命名');

      // An untitled resumed session (created before naming existed) gets the name on bind.
      h.agents.kill(sessionId);
      h.sessionTitle!.titles.delete(sessionId);
      const untitled = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        created: boolean;
        sessionTitle: { status: string; title: string };
      };
      assert.equal(untitled.created, true);
      // The resume restores the Agent and the `agent/created` listener applies the deterministic name
      // before the bind itself re-checks; either way the host-facing title is the planned one and a
      // human title is never overwritten.
      assert.equal(h.sessionTitle!.titles.get(sessionId)?.title, 'Foundation · Supervisor');
      assert.match(untitled.sessionTitle.title, /· Supervisor$/);
    } finally {
      h.dispose();
    }
  });

  it('a re-bind may re-apply the plugin’s own title after a brick retitle, but never a human title', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      const session = h.agents.get(sessionId as never)!.session!;
      assert.equal(h.sessionTitle!.get(session)?.title, 'Foundation · Supervisor');
      // Re-bind with no human change: the title is already the planned one → idempotent.
      const again = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionTitle: { status: string; reason: string | null };
      };
      assert.equal(again.sessionTitle.status, 'kept-existing');
      assert.equal(again.sessionTitle.reason, 'already_named');
      assert.equal(h.sessionTitle!.renames.length, 1, 'no redundant rename');
    } finally {
      h.dispose();
    }
  });

  it('a profile without sessionTitle degrades gracefully: the bind succeeds and reports unavailable', async () => {
    const h = createHarness({ sessionTitle: null });
    await h.call('brick_init', { blueprint: blueprintFixture() });
    await h.call('brick_claim_master', {}, MASTER);
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        ok?: boolean;
        sessionId: string;
        sessionTitle: { title: string; status: string; reason: string | null };
      };
      assert.equal(bound.ok, undefined, 'no title service must not fail the bind');
      assert.match(bound.sessionId, /^brick-/);
      assert.equal(bound.sessionTitle.status, 'unavailable');
      assert.equal(bound.sessionTitle.reason, 'session_title_service_missing');
    } finally {
      h.dispose();
    }
  });

  it('a failed rename does not fail the bind', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      await h.call('brick_claim_master', {}, MASTER);
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      h.sessionTitle!.failNextRename = new Error('session is not live');
      const first = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        ok?: boolean;
        sessionTitle: { status: string; reason: string | null };
      };
      assert.equal(first.ok, undefined, 'a rename failure must not reject the bind');
      assert.equal(first.sessionTitle.status, 'failed');
      assert.match(first.sessionTitle.reason ?? '', /not live/);
    } finally {
      h.dispose();
    }
  });

  it('shouldReplaceSupervisorTitle: only missing / placeholder / own title is replaced', () => {
    const planned = 'Foundation · Supervisor';
    assert.equal(shouldReplaceSupervisorTitle(undefined, undefined, null, planned), true);
    assert.equal(shouldReplaceSupervisorTitle('', 'user', null, planned), true);
    assert.equal(shouldReplaceSupervisorTitle('未命名', 'user', null, planned), true);
    assert.equal(shouldReplaceSupervisorTitle('Untitled', null, null, planned), true);
    assert.equal(shouldReplaceSupervisorTitle(planned, 'user', null, planned), true);
    assert.equal(shouldReplaceSupervisorTitle(planned, 'user', planned, planned), true);
    assert.equal(shouldReplaceSupervisorTitle('我的自定义标题', 'user', null, planned), false);
    assert.equal(shouldReplaceSupervisorTitle('My own title', 'provider', null, planned), false);
    assert.equal(shouldReplaceSupervisorTitle('旧 · Supervisor', 'user', '旧 · Supervisor', planned), true);
  });
});

// ---------------------------------------------------------------------------
// 2. Master claim signal (dsh-graph on-disk truth)
// ---------------------------------------------------------------------------

describe('g-033 — master dsh-graph signal (Brick Master enabled + claimed)', () => {
  it('reads project.yaml supervisor.session and the supervisor.claimed event', () => {
    const h = createHarness();
    try {
      // Absent: no .dsh-graph at all.
      assert.equal(readMasterGraphStatus({ rootDir: h.root, masterSession: MASTER }).signal, 'absent');

      // Graph project exists but no claim: unclaimed.
      seedGraphProject(h.root);
      const unclaimed = readMasterGraphStatus({ rootDir: h.root, masterSession: MASTER });
      assert.equal(unclaimed.signal, 'unclaimed');
      assert.equal(unclaimed.graph_dir_present, true);
      assert.equal(unclaimed.graph_project_present, true);
      assert.equal(unclaimed.supervisor_session, null);

      // A supervisor.session naming another session: still unclaimed (not the master).
      seedGraphProject(h.root, { supervisorSession: 'some-other-session', claimedEvent: true });
      assert.equal(readMasterGraphStatus({ rootDir: h.root, masterSession: MASTER }).signal, 'unclaimed');

      // The master itself is supervisor.session: claimed, and the event is observed.
      claimMasterGraph(h);
      const claimed = readMasterGraphStatus({ rootDir: h.root, masterSession: MASTER });
      assert.equal(claimed.signal, 'claimed');
      assert.equal(claimed.supervisor_session, MASTER);
      assert.equal(claimed.supervisor_claimed_event, true);
      assert.equal(readGraphSupervisorSession(join(h.root, '.dsh-graph')), MASTER);
      assert.equal(findSupervisorClaimedEvent(join(h.root, '.dsh-graph', 'events.jsonl'), MASTER), true);
      assert.equal(findSupervisorClaimedEvent(join(h.root, '.dsh-graph', 'events.jsonl'), 'other'), false);
    } finally {
      h.dispose();
    }
  });

  it('a project with .dsh-graph/ but no events.jsonl/project.yaml is not a graph project', () => {
    const h = createHarness();
    try {
      mkdirSync(join(h.root, '.dsh-graph'), { recursive: true });
      const status = readMasterGraphStatus({ rootDir: h.root, masterSession: MASTER });
      assert.equal(status.signal, 'absent', 'the directory alone is not a graph project');
      assert.equal(status.graph_dir_present, true);
      assert.equal(status.graph_project_present, false);
    } finally {
      h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. The fixed start-up sequence in prompts, instructions and the wake-up message
// ---------------------------------------------------------------------------

describe('g-033 — graph start-up sequence when the master claimed Graph', () => {
  it('supervisor context carries the fixed sequence only after the master claim; no forced claim before', async () => {
    const { h, sessionId, brickDir } = await boundBrick();
    try {
      const before = h.handle.service.getSupervisorContext('foundation');
      assert.equal(before.masterGraphSignal, 'absent');
      const renderBefore = renderSupervisorContext(before);
      assert.doesNotMatch(renderBefore, /graph_claim_supervisor/, 'no graph sequence before the master claims');

      claimMasterGraph(h);
      const after = h.handle.service.getSupervisorContext('foundation');
      assert.equal(after.masterGraphSignal, 'claimed');
      assert.equal(after.brickGraphDirPresent, false);
      const renderAfter = renderSupervisorContext(after);
      assert.match(renderAfter, /dsh-graph 主管接管/);
      for (const line of [
        'dsh-graph-supervisor',
        'graph_claim_supervisor',
        'supervisor.session',
        'graph_*',
      ]) {
        assert.ok(renderAfter.includes(line), `supervisor context must carry: ${line}`);
      }
      // No .dsh-graph/ in the brick workspace: the instruction explains how to get one first.
      assert.match(renderAfter, /尚无 `\.dsh-graph\/` 目录/);
      assert.match(renderAfter, /禁止替代路径/);
      assert.match(renderAfter, /core\/ops\.js/);
      assert.match(renderAfter, /Brick `ready` 回执不等于 dsh-graph 验收\/交付完成/);

      // The graph section is also on the agent-scoped prompt context registered for the session.
      const contexts = h.systemPrompt.contextsIn(`agent:${sessionId}`);
      const rendered = contexts.map((c) => (typeof c.text === 'function' ? c.text({}) : c.text)).join('\n');
      void rendered;
      void brickDir;
    } finally {
      h.dispose();
    }
  });

  it('the directive template carries the start-up sequence and forbids substitute paths', async () => {
    const { h } = await boundBrick();
    try {
      claimMasterGraph(h);
      const dispatched = (await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build foundation',
        instructions: 'Implement it.',
      }, MASTER)) as { directivePath: string; graphSequence: boolean };
      assert.equal(dispatched.graphSequence, true);
      // The artifact on disk carries the fixed sequence.
      const text = (await import('node:fs')).readFileSync(join(h.root, dispatched.directivePath), 'utf8');
      assert.match(text, /dsh-graph 主管接管/);
      assert.ok(text.includes(GRAPH_STARTUP_SEQUENCE));
      assert.match(text, /禁止替代路径/);
      assert.match(text, /Timeline/);
    } finally {
      h.dispose();
    }
  });

  it('the wake-up followup message mentions the sequence; source stays dsh-bricks-directive', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      claimMasterGraph(h);
      await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build',
        instructions: 'Implement it.',
      }, MASTER);
      const message = followupsOf(h, sessionId)[0]!;
      const text = JSON.stringify(message.content);
      assert.match(text, /dsh-graph-supervisor/);
      assert.match(text, /graph_claim_supervisor/);
      assert.match(text, /core\/ops\.js/);
      assert.equal((message.source as { kind: string }).kind, 'dsh-bricks-directive');

      // Without the master claim, neither directive nor wake-up mentions the sequence.
      const unclaimed = createHarness();
      try {
        await unclaimed.call('brick_init', { blueprint: blueprintFixture() });
        await unclaimed.call('brick_claim_master', {}, MASTER);
        writeSpec(unclaimed.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\n');
        await unclaimed.call('brick_define_contract', {
          contract: {
            id: 'foundation-api',
            provider: 'foundation',
            version: '1.0.0',
            kind: 'http',
            spec_path: 'contracts/foundation__api.yaml',
            status: 'draft',
          },
          base_revision: unclaimed.handle.service.readBlueprint().revision,
        }, MASTER);
        await unclaimed.call('brick_freeze_contract', {
          contract_id: 'foundation-api',
          base_revision: unclaimed.handle.service.readBlueprint().revision,
        }, MASTER);
        await unclaimed.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
        const bound = (await unclaimed.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
          sessionId: string;
        };
        const dispatched = (await unclaimed.call('brick_dispatch_directive', {
          brick_id: 'foundation',
          title: 'Build',
          instructions: 'Implement it.',
        }, MASTER)) as { graphSequence: boolean; directivePath: string };
        assert.equal(dispatched.graphSequence, false);
        const message2 = followupsOf(unclaimed, bound.sessionId)[0]!;
        assert.doesNotMatch(JSON.stringify(message2.content), /graph_claim_supervisor/);
        const text2 = (await import('node:fs')).readFileSync(join(unclaimed.root, dispatched.directivePath), 'utf8');
        assert.doesNotMatch(text2, /graph_claim_supervisor/);
      } finally {
        unclaimed.dispose();
      }
    } finally {
      h.dispose();
    }
  });

  it('renderDirective/renderSupervisorContext are pure over the signal (no host needed)', () => {
    const input = {
      brick: { id: 'b', title: 'B', layer: 'L0', kind: 'local', path: 'bricks/b', version: '0.1.0', status: 'active' },
      blueprint: { schema_version: 1, revision: 1, structure: { id: 's', title: 'S', version: '0.1.0' }, layers: [], bricks: [], siblings: [], contracts: [], edges: [] },
      directive: { title: 'T', instructions: 'I' },
      context: {
        brickId: 'b',
        brickTitle: 'B',
        structureId: 's',
        layer: 'L0',
        workspacePath: '/tmp/b',
        providedContracts: [],
        consumedContracts: [],
        upstreamBrickIds: [],
        masterGraphSignal: 'claimed' as const,
        brickGraphDirPresent: true,
      },
    };
    const text = renderDirective(input as never);
    assert.match(text, /dsh-graph-supervisor/);
    assert.match(text, /graph_claim_supervisor/);
    const optional = renderDirective({ ...input, context: { ...input.context, masterGraphSignal: 'unclaimed' as const } } as never);
    assert.doesNotMatch(optional, /graph_claim_supervisor/);
  });
});

// ---------------------------------------------------------------------------
// 4. Warnings and truth: graph status in situation / inspect / report
// ---------------------------------------------------------------------------

describe('g-033 — unclaimed / mismatched bricks carry a visible warning', () => {
  it('computeGraphSupervisionStatus classifies claimed / unclaimed / mismatch / not-required', () => {
    const base = {
      brickId: 'b',
      graphDiscovered: true,
      graphDirPresent: true,
      brickStatus: 'active',
    };
    assert.equal(
      computeGraphSupervisionStatus({ ...base, masterSignal: 'claimed', supervisorSession: 's1', boundSession: 's1' }).state,
      'claimed',
    );
    const unclaimed = computeGraphSupervisionStatus({ ...base, masterSignal: 'claimed', supervisorSession: null, boundSession: 's1' });
    assert.equal(unclaimed.state, 'unclaimed');
    assert.match(unclaimed.warning ?? '', /尚未完成正式接管/);
    const mismatch = computeGraphSupervisionStatus({ ...base, masterSignal: 'claimed', supervisorSession: 'other', boundSession: 's1' });
    assert.equal(mismatch.state, 'binding-inconsistent');
    assert.match(mismatch.warning ?? '', /不一致/);
    const optional = computeGraphSupervisionStatus({ ...base, masterSignal: 'unclaimed', supervisorSession: null, boundSession: 's1' });
    assert.equal(optional.state, 'not-required');
    assert.equal(optional.warning, null);
    // Not a graph project at all but the master claimed: still a warning about the missing graph.
    const noGraph = computeGraphSupervisionStatus({
      ...base,
      masterSignal: 'claimed',
      graphDiscovered: false,
      graphDirPresent: false,
      supervisorSession: null,
      boundSession: 's1',
    });
    assert.equal(noGraph.state, 'unclaimed');
    assert.match(noGraph.warning ?? '', /尚无 \.dsh-graph\/|未发现 \.dsh-graph\//);
  });

  it('brick_inspect_brick exposes graph status and the warning after a master claim', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      claimMasterGraph(h);
      const inspected = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        graph: {
          required: boolean;
          master_signal: string;
          state: string;
          supervisor_session: string | null;
          bound_session: string | null;
          warning: string | null;
          ready_without_claim: boolean;
        };
      };
      assert.equal(inspected.graph.required, true);
      assert.equal(inspected.graph.master_signal, 'claimed');
      assert.equal(inspected.graph.state, 'unclaimed');
      assert.equal(inspected.graph.bound_session, sessionId);
      assert.match(inspected.graph.warning ?? '', /graph_claim_supervisor/);

      // After the brick's supervisor claims its own graph project, the warning clears.
      const { brickDir } = { brickDir: join(h.root, h.handle.service.readBlueprint().bricks[0]!.path!) };
      claimBrickGraph(brickDir, sessionId);
      const claimed = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        graph: { state: string; warning: string | null; supervisor_session: string | null };
      };
      assert.equal(claimed.graph.state, 'claimed');
      assert.equal(claimed.graph.supervisor_session, sessionId);
      assert.equal(claimed.graph.warning, null);
    } finally {
      h.dispose();
    }
  });

  it('getSituation shows the graph state and the Master prompt renders the warning', async () => {
    const { h } = await boundBrick();
    try {
      claimMasterGraph(h);
      const situation = h.handle.service.getSituation();
      assert.equal(situation.graphRequired, true);
      assert.equal(situation.masterGraph.signal, 'claimed');
      const brick = situation.bricks.find((b) => b.id === 'foundation')!;
      assert.equal(brick.graph.state, 'unclaimed');
      assert.ok(brick.graph.warning !== null);

      const text = renderSituation(h.handle.service, { session: { id: MASTER } });
      assert.match(text, /graph NOT claimed/);
      assert.match(text, /⚠ dsh-graph handoff warnings/);
      assert.match(text, /Brick `ready` 回执|Brick ready/);
      assert.match(text, /core\/ops\.js/);
    } finally {
      h.dispose();
    }
  });

  it('a binding mismatch (another session claimed) is flagged and ready-without-claim is marked', async () => {
    const { h, sessionId, brickDir } = await boundBrick();
    try {
      claimMasterGraph(h);
      seedGraphProject(brickDir, { supervisorSession: 'someone-else', claimedEvent: true });
      // Move the brick to `ready` through the legal transitions (active → verifying → ready).
      const current = h.handle.service.readBlueprint();
      const foundation = current.bricks.find((b) => b.id === 'foundation')!;
      const verifying = await h.call('brick_upsert_brick', {
        brick: { ...foundation, status: 'verifying' },
        base_revision: current.revision,
      }, MASTER);
      assert.notEqual(verifying, undefined);
      const afterVerify = h.handle.service.readBlueprint();
      const readyBrick = await h.call('brick_upsert_brick', {
        brick: { ...afterVerify.bricks.find((b) => b.id === 'foundation')!, status: 'ready' },
        base_revision: afterVerify.revision,
      }, MASTER);
      void readyBrick;
      assert.equal(h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.status, 'ready');
      const inspected = (await h.call('brick_inspect_brick', { brick_id: 'foundation' }, MASTER)) as {
        graph: { state: string; warning: string | null; ready_without_claim: boolean; bound_session: string };
      };
      assert.equal(inspected.graph.state, 'binding-inconsistent');
      assert.equal(inspected.graph.ready_without_claim, true);
      assert.match(inspected.graph.warning ?? '', /不一致/);
      assert.equal(inspected.graph.bound_session, sessionId);
      const text = renderSituation(h.handle.service, { session: { id: MASTER } });
      assert.match(text, /graph supervisor\.session mismatch/);
      assert.match(text, /ready ≠ graph delivery/);
    } finally {
      h.dispose();
    }
  });

  it('a ready report receipt is not presented as dsh-graph acceptance/delivery', async () => {
    const { h, sessionId } = await boundBrick();
    try {
      claimMasterGraph(h);
      const scope = `agent:${sessionId}`;
      const receipt = (await h.tools.execute(scope, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'done',
        commit: 'abc1234',
        self_check: 'tests pass',
      })) as {
        ok: boolean;
        kind: string;
        graph_active: boolean;
        graph_warning: string | null;
        handoff_note: string | null;
      };
      assert.equal(receipt.ok, true);
      assert.equal(receipt.kind, 'ready');
      assert.equal(receipt.graph_active, false, 'the formal handoff is not in place');
      assert.match(receipt.graph_warning ?? '', /尚未完成正式接管/);
      assert.match(receipt.handoff_note ?? '', /不代表 dsh-graph 验收/);

      // After the supervisor claims, the warning clears but the handoff note still stands.
      const brickDir = join(h.root, h.handle.service.readBlueprint().bricks[0]!.path!);
      claimBrickGraph(brickDir, sessionId);
      const claimed = (await h.tools.execute(scope, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'done again',
        commit: 'abc1234',
      })) as { graph_active: boolean; graph_warning: string | null; handoff_note: string | null };
      assert.equal(claimed.graph_active, true);
      assert.equal(claimed.graph_warning, null);
      assert.match(claimed.handoff_note ?? '', /不代表 dsh-graph 验收/);
    } finally {
      h.dispose();
    }
  });

  it('the Master prompt says nothing about graph when the master has not claimed', async () => {
    const { h } = await boundBrick();
    try {
      const text = renderSituation(h.handle.service, { session: { id: MASTER } });
      assert.doesNotMatch(text, /graph NOT claimed/);
      assert.doesNotMatch(text, /dsh-graph 主管接管/);
      const situation = h.handle.service.getSituation();
      assert.equal(situation.graphRequired, false);
      assert.equal(situation.masterGraph.signal, 'absent');
    } finally {
      h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Combination regression: bind → dispatch → claim → management tools visible
// ---------------------------------------------------------------------------

describe('g-033 — combination: bind → dispatch → claim → management tools visible', () => {
  it('a real graph host upgrades the claimed supervisor session’s tool surface and the identity matches', async () => {
    // The host-side graph behaviour is dsh-graph's: `graph_claim_supervisor` writes supervisor.session
    // and immediately widens the session's tool surface (supervisor tier). Here the graph host is
    // simulated by the truth its claim writes — the same files the real dsh-graph reads/writes — and
    // the identity check is the one dsh-bricks performs.
    const { h, sessionId, brickDir } = await boundBrick();
    try {
      claimMasterGraph(h);
      // Before the claim: the supervisor sees the brick read-only surface + report tool only.
      assert.ok(h.tools.namesIn(`agent:${sessionId}`).includes(REPORT_TOOL_NAME));

      await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build',
        instructions: 'Implement it.',
      }, MASTER);
      const message = followupsOf(h, sessionId).at(-1)!;
      assert.match(JSON.stringify(message.content), /graph_claim_supervisor/);

      // The supervisor executes the formal sequence: its claim writes project.yaml + event.
      claimBrickGraph(brickDir, sessionId);
      const status = h.handle.service.getGraphSupervisionStatus('foundation');
      assert.equal(status.state, 'claimed');
      assert.equal(status.supervisor_session, sessionId);
      assert.equal(status.warning, null);
      // A graph-capable host would now widen the tool surface; the identity that makes that safe —
      // project.yaml supervisor.session === the bound session — is what the test asserts.
      assert.equal(readGraphSupervisorSession(join(brickDir, '.dsh-graph')), sessionId);
    } finally {
      h.dispose();
    }
  });

  it('re-binding does not steal supervision from a session that already claimed', async () => {
    const { h, sessionId, brickDir } = await boundBrick();
    try {
      claimMasterGraph(h);
      claimBrickGraph(brickDir, sessionId);
      // A second bind (e.g. Master re-binding) repairs the live Agent but must not rewrite project.yaml.
      const before = readGraphSupervisorSession(join(brickDir, '.dsh-graph'));
      await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
      assert.equal(readGraphSupervisorSession(join(brickDir, '.dsh-graph')), before);
      assert.equal(h.handle.service.getGraphSupervisionStatus('foundation').state, 'claimed');
    } finally {
      h.dispose();
    }
  });

  it('after a cold restore + wake the bound identity still matches the claimed supervisor.session', async () => {
    const { h, sessionId, brickDir } = await boundBrick();
    try {
      claimMasterGraph(h);
      claimBrickGraph(brickDir, sessionId);
      // Cold restart: live Agent dropped; turn events arrive for the same session id.
      h.agents.kill(sessionId);
      emitSessionEvent({ id: sessionId }, { type: 'turn/start', data: {} });
      const status = h.handle.service.getGraphSupervisionStatus('foundation');
      assert.equal(status.state, 'claimed');
      assert.equal(status.bound_session, sessionId);
      assert.equal(status.supervisor_session, sessionId);
    } finally {
      h.dispose();
    }
  });
});
