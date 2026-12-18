/**
 * Orchestration: nested sub-workspaces, supervisor binding, directive wake-up and passive approval
 * observation (DESIGN.md §6.1–6.4, Phase-2 acceptance ②③④).
 *
 * The heavy assertions are about *what the host actually did to the filesystem and the services*:
 * a real independent git repo, a real `workspaceRegistry.create` call, a real `followup`, and a
 * session-scoped tool that genuinely does not exist in other scopes.
 *
 * @module host/tests/orchestrator.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness, blueprintFixture, layeredBlueprintFixture, writeSpec, type Harness } from './harness.ts';
import { emitScopedWaterfall, emitSessionEvent, GLOBAL_SCOPE } from './mock-host.ts';
import { REPORT_TOOL_NAME } from '../tools.ts';

const MASTER = 'session-master';

async function baseHarness(): Promise<Harness> {
  const h = createHarness();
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
  return h;
}

describe('nested workspaces and supervisor orchestration', () => {
  it('provision creates a real independent git repository and registers a nested workspace', async () => {
    const h = await baseHarness();
    try {
      const result = (await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER)) as {
        path: string;
        gitInitialized: boolean;
        workspaceId: string | null;
        warnings: string[];
      };

      const brickDir = join(h.root, result.path);
      assert.equal(existsSync(join(brickDir, '.git')), true, 'the brick directory must be its own git repo');
      assert.equal(result.gitInitialized, true);
      assert.equal(existsSync(join(brickDir, 'brick.yaml')), true, 'brick.yaml manifest must be written');

      // Real registry call with the absolute brick path (DSH compares canonical realpaths).
      assert.equal(h.workspaces.created.length, 1);
      assert.equal(h.workspaces.created[0]!.path, brickDir);
      assert.equal(result.workspaceId, 'ws-1');

      // The sub-repo is independent: committing inside it must not touch the parent repo.
      const head = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: brickDir, encoding: 'utf8' }).trim();
      assert.equal(head, 'true');
      // The sub-repo's top level is the brick dir, never the master repo: `git rev-parse
      // --show-toplevel` from inside bricks/<id> must return the brick dir itself.
      const toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: brickDir, encoding: 'utf8' }).trim();
      assert.equal(toplevel, brickDir, 'the brick workspace must be its own repository root');

      // The master repo is untouched by provisioning: `bricks/` is gitignored by brick_init.
      assert.equal(existsSync(join(h.root, '.dsh-bricks', '.gitignore')), true);
      const gitignore = readFileSync(join(h.root, '.dsh-bricks', '.gitignore'), 'utf8');
      assert.match(gitignore, /^bricks\/$/m, 'bricks/ must be ignored so provisioning cannot dirty the master repo');
    } finally {
      h.dispose();
    }
  });

  it('refuses to bind a supervisor before the workspace exists', async () => {
    const h = await baseHarness();
    try {
      const result = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        ok?: boolean;
        code?: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'NOT_INITIALIZED');
    } finally {
      h.dispose();
    }
  });

  it('bind_supervisor creates a session, attaches it to the workspace and injects session-scoped context', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as {
        sessionId: string;
        workspaceId: string;
        attached: boolean;
        created: boolean;
      };

      assert.equal(bound.created, true);
      assert.equal(bound.attached, true);
      assert.match(bound.sessionId, /^brick-/);

      // attachSession really happened on the nested workspace.
      const workspace = h.workspaces.get(bound.workspaceId as never) as { attached: string[] } | undefined;
      assert.deepEqual(workspace?.attached, [bound.sessionId]);

      // The supervisor's cwd is the brick directory — the one the blueprint records (g-013: the
      // derived layout path, not the legacy `bricks/<id>`).
      const recordedPath = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.path!;
      const created = h.agents.created.find((record) => record.sessionId === bound.sessionId);
      assert.equal(created?.meta.cwd, join(h.root, recordedPath));

      // brick_report_brick exists in THAT session's scope...
      assert.ok(h.tools.namesIn(`agent:${bound.sessionId}`).includes(REPORT_TOOL_NAME));
      // ...and nowhere else.
      assert.ok(!h.tools.namesIn(GLOBAL_SCOPE).includes(REPORT_TOOL_NAME));
      assert.ok(!h.tools.namesIn(`agent:${MASTER}`).includes(REPORT_TOOL_NAME));
    } finally {
      h.dispose();
    }
  });

  it('injects the read-only contract context into the supervisor scope', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };

      // The supervisor's setup registered its context on the agent-scoped ctx, i.e. under the
      // `agent:<sessionId>` scope — not in the plugin scope where the Master's situation lives.
      const supervisorContexts = h.systemPrompt.contextsIn(`agent:${bound.sessionId}`);
      assert.equal(supervisorContexts.length, 1, 'exactly one contract context per supervisor session');
      const rendered = supervisorContexts.map((c) => (typeof c.text === 'function' ? c.text({}) : c.text)).join('\n');
      assert.match(rendered, /foundation-api/, 'the supervisor must see the contract it provides');
      assert.match(rendered, /your brick boundary/i);
      const recordedPath = h.handle.service.readBlueprint().bricks.find((b) => b.id === 'foundation')!.path!;
      assert.ok(rendered.includes(recordedPath), `the workspace path must be explicit (${recordedPath})`);
      // The Master's situational context must NOT leak the supervisor's contract body.
      const masterView = h.systemPrompt.contextsIn(GLOBAL_SCOPE).map((c) => (typeof c.text === 'function' ? c.text({}) : c.text)).join('\n');
      assert.doesNotMatch(masterView, /your brick boundary/i);
    } finally {
      h.dispose();
    }
  });

  it('renders the supervisor context with zero siblings and with a mock-less sibling', async () => {
    const h = await baseHarness();
    try {
      // Zero siblings: must render without error and say so.
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const ctxZero = h.handle.service.getSupervisorContext('foundation');
      assert.equal(ctxZero.consumedContracts.length, 0);

      // Add a sibling WITHOUT a mock: still optional and supported.
      await h.call('brick_upsert_sibling', {
        sibling: {
          id: 'payments',
          title: 'Payments',
          kind: 'external-system',
          protocol: 'http',
          endpoint_env: 'PAYMENTS_URL',
        },
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);
      const result = (await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build',
        instructions: 'Implement it.',
      }, MASTER)) as { ok?: boolean; code?: string };
      assert.equal(result.ok, undefined, 'a mock-less sibling must not block dispatch');

      const reminder = h.handle.service.evaluateDispatch('foundation');
      assert.equal(reminder.mockReminders.length, 0, 'no mock configured => no mock reminder');
    } finally {
      h.dispose();
    }
  });

  /**
   * Edge direction regression guard (DESIGN.md §4: `from` = consumer, `to` = provider).
   *
   * The derivation used to read *incoming* edges, which made `consumedContracts` empty for every
   * brick and reported each brick's consumers as its upstream. The fixture below is a three-layer
   * chain plus a Sibling hop, so a correct implementation must fill both halves at `L2` (one internal
   * hop + one cross-structure hop), at `L1` (one internal hop) and leave `L0` empty.
   */
  it('derives consumedContracts/upstreamBrickIds from outgoing edges across layers', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: layeredBlueprintFixture() });
      // The fixture must be a legal blueprint, not just one that happens to parse: the layering
      // invariant (`level(from) > level(to)`) is what makes the chain a real dependency direction.
      const validation = (await h.call('brick_validate')) as { ok: boolean };
      assert.equal(validation.ok, true);

      // L2: consumes the L1 contract AND the Sibling contract, with the Sibling wiring attached.
      const app = h.handle.service.getSupervisorContext('app');
      assert.deepEqual(app.consumedContracts.map((c) => c.id), ['cpu/isa', 'billing/invoice']);
      assert.deepEqual(app.consumedContracts.map((c) => c.provider), ['cpu', 'billing']);
      assert.deepEqual(app.upstreamBrickIds, ['cpu'], 'a Sibling is a consumer target, not an upstream brick');
      assert.deepEqual(app.providedContracts.map((c) => c.id), ['app/cli']);
      const invoice = app.consumedContracts.find((c) => c.id === 'billing/invoice')!;
      assert.equal(invoice.siblingId, 'billing');
      assert.equal(invoice.endpointEnv, 'BILLING_URL');
      assert.equal(invoice.mockPath, 'mocks/billing');
      assert.equal(app.consumedContracts.find((c) => c.id === 'cpu/isa')!.siblingId, null);

      // L1: consumes exactly its own provider's contract; the old code emptied this list.
      const cpu = h.handle.service.getSupervisorContext('cpu');
      assert.deepEqual(cpu.consumedContracts.map((c) => c.id), ['board/bus']);
      assert.deepEqual(cpu.upstreamBrickIds, ['board']);

      // L0: the leaf consumes nothing and — the inversion in the old code — has no upstream.
      const board = h.handle.service.getSupervisorContext('board');
      assert.deepEqual(board.consumedContracts, []);
      assert.deepEqual(board.upstreamBrickIds, []);

      // Multi-hop does not flatten: L2 must not be told it consumes L0's contract.
      assert.equal(app.consumedContracts.some((c) => c.id === 'board/bus'), false);
      assert.equal(app.upstreamBrickIds.includes('board'), false);
    } finally {
      h.dispose();
    }
  });

  /**
   * g-009: the `providedContracts` derivation used to carry a second, "compensating" edge loop.
   *
   * It iterated outgoing edges (`edge.from === brickId`) and re-added the contract when
   * `contract.provider === brickId`. That conjunction is impossible to satisfy usefully *and* is a
   * subset of the plain contract scan above it, so the loop could never change the result: it was
   * dead code pretending to handle a case the first loop already covered. It has been removed; this
   * test pins the behaviour that removal must preserve — ownership comes from `contract.provider`
   * alone, whether or not any edge exists, and owning a contract is never mistaken for consuming it.
   */
  it('derives providedContracts from contract.provider alone (no edge required, none double-counted)', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: layeredBlueprintFixture() });
      // `app` owns `app/cli` and, in this fixture, no edge points at it from `app` itself.
      const app = h.handle.service.getSupervisorContext('app');
      assert.deepEqual(app.providedContracts.map((c) => c.id), ['app/cli']);
      // A contract the brick provides is not also reported as consumed.
      assert.equal(app.consumedContracts.some((c) => c.id === 'app/cli'), false);
      // ...and the provided entry carries the spec + verify wiring the supervisor needs to work.
      const provided = app.providedContracts[0]!;
      assert.equal(provided.version, '1.0.0');
      assert.match(provided.specPath, /app__cli\.md$/);
      // This fixture defines the contract in memory without a spec file on disk, so the absolute
      // path is legitimately `null` while the relative `specPath` is always present.
      assert.equal(provided.absoluteSpecPath, null, 'no spec file on disk -> no absolute path');

      // Every brick that provides a contract sees exactly its own — one entry each, no duplicates
      // (the removed loop re-`Set.add`ed ids, which could not have created one anyway).
      for (const [brickId, contractId] of [
        ['board', 'board/bus'],
        ['cpu', 'cpu/isa'],
      ] as const) {
        const ctx = h.handle.service.getSupervisorContext(brickId);
        assert.deepEqual(ctx.providedContracts.map((c) => c.id), [contractId]);
      }
    } finally {
      h.dispose();
    }
  });

  it('dispatch_directive wakes the supervisor exactly once via followup', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const agent = h.agents.get(bound.sessionId as never) as unknown as { followups: unknown[] };
      assert.equal(agent.followups.length, 0, 'binding alone must not wake the supervisor');

      const dispatched = (await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Implement the API',
        instructions: 'Write the handler and tests.',
      }, MASTER)) as { woken: boolean; directivePath: string };

      assert.equal(dispatched.woken, true);
      assert.equal(agent.followups.length, 1, 'exactly one wake-up per directive (no polling, no retries)');
      const message = JSON.stringify(agent.followups[0]);
      assert.match(message, /dir-\d{4}\.md/, 'the follow-up must point at the directive artifact');
      assert.match(message, /brick_report_brick/);

      // The directive on disk carries the instructions and the acceptance checklist.
      const text = readFileSync(join(h.root, dispatched.directivePath), 'utf8');
      assert.match(text, /Write the handler and tests\./);
      assert.match(text, /brick_report_brick/);
      assert.match(text, /Acceptance checklist/);
    } finally {
      h.dispose();
    }
  });

  it('does not wake anything when the brick has no supervisor bound', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const dispatched = (await h.call('brick_dispatch_directive', {
        brick_id: 'foundation',
        title: 'Build',
        instructions: 'Go.',
      }, MASTER)) as { woken: boolean; directivePath: string };
      assert.equal(dispatched.woken, false);
      assert.equal(existsSync(join(h.root, dispatched.directivePath)), true, 'the artifact is still written');
    } finally {
      h.dispose();
    }
  });

  it('brick_report_brick is callable only from the bound supervisor scope', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };

      const report = (await h.callAs(bound.sessionId, REPORT_TOOL_NAME, {
        kind: 'ready',
        message: 'done',
        commit: 'abc1234',
        self_check: 'npm test 42/42',
      })) as { ok: boolean; brick_id: string; commit: string };
      assert.equal(report.ok, true);
      assert.equal(report.brick_id, 'foundation');
      assert.equal(report.commit, 'abc1234');

      await assert.rejects(
        () => h.callAs(MASTER, REPORT_TOOL_NAME, { kind: 'progress', message: 'x' }),
        /not visible/,
        'an unrelated session must not be able to call the report tool',
      );
    } finally {
      h.dispose();
    }
  });

  it('rejects a ready report without a commit', async () => {
    const h = await baseHarness();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const result = (await h.callAs(bound.sessionId, REPORT_TOOL_NAME, { kind: 'ready', message: 'done' })) as {
        ok: boolean;
        code?: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'INVALID_INPUT');
    } finally {
      h.dispose();
    }
  });
});

describe('approval observation (DESIGN.md §6.4)', () => {
  async function boundHarness(): Promise<{ h: Harness; sessionId: string }> {
    const h = await baseHarness();
    await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
    const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
    return { h, sessionId: bound.sessionId };
  }

  it('tracks approval/asked -> approval/decided and clears the pending badge', async () => {
    const { h, sessionId } = await boundHarness();
    try {
      const events: string[] = [];
      h.handle.service.subscribe((event) => events.push(event.type));

      emitSessionEvent({ id: sessionId }, {
        type: 'approval/asked',
        data: { id: 'ap-1', toolName: 'bash', callId: 'call-9', reason: 'needs network' },
      });
      const pending = h.handle.service.pendingApprovalList();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.brickId, 'foundation');
      assert.equal(pending[0]!.toolName, 'bash');
      assert.equal(pending[0]!.reason, 'needs network');

      emitSessionEvent({ id: sessionId }, { type: 'approval/decided', data: { id: 'ap-1', outcome: 'allowed-once' } });
      assert.equal(h.handle.service.pendingApprovalList().length, 0);
      assert.ok(events.includes('acceptance/asked'));
      assert.ok(events.includes('acceptance/decided'));
    } finally {
      h.dispose();
    }
  });

  it('clears leftover approvals at turn/end (no zombie badge after a lost decided event)', async () => {
    const { h, sessionId } = await boundHarness();
    try {
      emitSessionEvent({ id: sessionId }, { type: 'approval/asked', data: { id: 'ap-orphan', toolName: 'write' } });
      assert.equal(h.handle.service.pendingApprovalList().length, 1);
      // The decided event never arrives; the turn ends instead.
      emitSessionEvent({ id: sessionId }, { type: 'turn/end', data: {} });
      assert.equal(h.handle.service.pendingApprovalList().length, 0);
    } finally {
      h.dispose();
    }
  });

  it('ignores approvals from sessions that are not bound supervisors', async () => {
    const { h } = await boundHarness();
    try {
      emitSessionEvent({ id: 'some-unrelated-session' }, {
        type: 'approval/asked',
        data: { id: 'ap-x', toolName: 'bash' },
      });
      assert.equal(h.handle.service.pendingApprovalList().length, 0, 'unrelated sessions must not leak approvals into the board');
    } finally {
      h.dispose();
    }
  });

  it('tracks supervisor activity from turn events without polling', async () => {
    const { h, sessionId } = await boundHarness();
    try {
      emitSessionEvent({ id: sessionId }, { type: 'turn/start', data: {} });
      assert.equal(h.handle.service.getActivity(sessionId)?.state, 'working');
      emitSessionEvent({ id: sessionId }, { type: 'turn/end', data: {} });
      assert.equal(h.handle.service.getActivity(sessionId)?.state, 'idle');
    } finally {
      h.dispose();
    }
  });

  it('observes user-questions passively and always clears (strict delegation)', async () => {
    const { h, sessionId } = await boundHarness();
    try {
      // Dispatch the real waterfall to the supervisor scope. The observer must mark the question
      // while the answerer is deciding, and clear it afterwards no matter the outcome.
      let pendingDuringAnswer: number | null = null;
      await emitScopedWaterfall(
        `agent:${sessionId}`,
        'user-questions/request',
        { question: 'Which port should the service use?' },
        () => {
          // This is the "answerer": observe the board exactly while the question is open.
          pendingDuringAnswer = h.handle.service.pendingQuestionList().length;
          return 'port 8080';
        },
      );
      assert.equal(pendingDuringAnswer, 1, 'the question must be pending while the answerer runs');
      assert.equal(h.handle.service.pendingQuestionList().length, 0, 'the badge must clear after the answer');
    } finally {
      h.dispose();
    }
  });

  it('clears the pending question even when the answerer throws', async () => {
    const { h, sessionId } = await boundHarness();
    try {
      await assert.rejects(() =>
        emitScopedWaterfall(
          `agent:${sessionId}`,
          'user-questions/request',
          { question: 'boom?' },
          () => {
            throw new Error('answerer failed');
          },
        ),
      );
      assert.equal(h.handle.service.pendingQuestionList().length, 0, 'a failed answer must not leave a zombie badge');
    } finally {
      h.dispose();
    }
  });
});
