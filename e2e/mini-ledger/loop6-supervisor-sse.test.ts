/**
 * Loop ⑥ — sub-supervisor binding, directive dispatch, the exclusive receipt tool, and SSE.
 *
 * The orchestrator's guarantees are scope-shaped, so every assertion here is about *where* a thing
 * exists rather than merely that it exists:
 *
 * - the supervisor session is created with the **brick workspace as its cwd** and attached to the
 *   nested workspace;
 * - `brick_report_brick` exists in the supervisor's own scope and in **no other** scope — an
 *   unrelated session cannot report as a brick even by guessing the tool name;
 * - a directive wakes the supervisor exactly once, and the receipt it then files is recorded;
 * - pending approvals / questions raised *on the supervisor session* reach the UI through the SSE
 *   aggregate, and clear again when decided or when the turn ends.
 *
 * @module e2e/mini-ledger/loop6-supervisor-sse
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { GLOBAL_SCOPE, emitScopedWaterfall } from '../../host/tests/mock-host.ts';
import { REPORT_TOOL_NAME } from '../../host/tools.ts';
import { renderSupervisorContext } from '../../host/orchestrator.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  exists,
  makeMiniLedgerBlueprint,
  masterFiles,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

interface Booted {
  readonly host: E2EHost;
  readonly supervisorSession: string;
}

/** Boot frozen contracts + a provisioned and bound `ledger-cli` supervisor. */
async function boot(): Promise<Booted> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');

  const contractIds = host.handle.service.readBlueprint().contracts.map((c) => c.id);
  for (const contractId of contractIds) {
    // `brick_freeze_contract` answers `{ revision, specHash }` directly (no outcome envelope).
    const frozen = asRecord(
      await host.call(MASTER, 'brick_freeze_contract', {
        contract_id: contractId,
        base_revision: host.handle.service.readBlueprint().revision,
      }),
    );
    assert.match(String(frozen['specHash']), /^sha256:[0-9a-f]{64}$/, JSON.stringify(frozen).slice(0, 300));
  }

  asRecord(await host.call(MASTER, 'brick_provision_workspace', { brick_id: 'ledger-cli' }));
  const bound = asRecord(await host.call(MASTER, 'brick_bind_supervisor', { brick_id: 'ledger-cli' }));
  return { host, supervisorSession: String(bound['sessionId']) };
}

/** Collect the SSE frames a fresh subscription receives while `action` runs. */
async function collectSse(host: E2EHost, action: () => Promise<unknown>, query = ''): Promise<string[]> {
  const response = await host.http('GET', `/events${query}`);
  assert.equal(response.statusCode, 200);
  try {
    await action();
  } finally {
    // Events are pushed synchronously by the service, so the frames are already captured here.
  }
  return response.chunks.slice();
}

describe('loop 6 — supervisor binding', () => {
  it('binds a supervisor whose cwd is the brick workspace and attaches it to the nested workspace', async () => {
    const { host, supervisorSession } = await boot();
    try {
      // g-026: the supervisor's cwd is the brick directory at its layered blueprint path.
      const brick = host.handle.service.readBlueprint().bricks.find((b) => b.id === 'ledger-cli')!;
      const brickDir = join(host.root, brick.path!);
      const agent = host.agents.lives.get(supervisorSession);
      assert.ok(agent !== undefined, 'the supervisor agent was not created');
      assert.equal(agent.session.header.cwd, brickDir);

      // The nested workspace had the session attached (the mock registry records attachments).
      const bindingsFile = readBinding(host, 'ledger-cli');
      assert.equal(bindingsFile.supervisor_session_id, supervisorSession);
      const workspaceId = String(bindingsFileWorkspaceId(host, 'ledger-cli'));
      const workspace = host.workspaces.get(workspaceId as never) as { attached?: string[] } | undefined;
      assert.ok(workspace !== undefined, `workspace ${workspaceId} was not registered`);
      assert.deepEqual(workspace!.attached, [supervisorSession]);

      // g-018: the session is composed from an Agent preset **in its own setup**, which is the only
      // thing that gives a supervisor its ordinary tools. Without the mount this session had
      // `brick_report_brick` and the host's terminal tools and nothing else.
      assert.deepEqual(
        host.agentPresets.mountsIn(`agent:${supervisorSession}`),
        ['standard'],
        'the supervisor scope must compose its preset exactly once',
      );
      // The plugin's own tool is added to that composition, never instead of it.
      assert.equal(host.visible(supervisorSession, REPORT_TOOL_NAME), true);

      // Idempotent rebind: same session, not a second agent.
      const again = asRecord(await host.call(MASTER, 'brick_bind_supervisor', { brick_id: 'ledger-cli' }));
      assert.equal(again['sessionId'], supervisorSession);
      assert.equal(host.agents.created.filter((a) => a.sessionId === supervisorSession).length, 1);
      // An already-live supervisor is not re-composed: still exactly one mount for this scope.
      assert.deepEqual(host.agentPresets.mountsIn(`agent:${supervisorSession}`), ['standard']);
    } finally {
      host.dispose();
    }
  });

  /**
   * Supervisor contract context follows the blueprint's real edge direction (DESIGN.md §4):
   * `from` is the consumer, `to` is the provider. Both halves of the injection must therefore be
   * derived from *outgoing* edges — the consumer side from `e.from === brickId` (the provider is the
   * other end), ownership from `contract.provider`.
   *
   * Regression guard for the inverted-derivation defect found by this suite (g-006 缺陷A), which
   * reported `consumes: []` for every brick and told `money-core` (L0) that its own consumer was
   * its upstream. The multi-hop shape is covered on purpose: `ledger-cli → ledger-engine → money-core`
   * means the CLI consumes `posting` (direct) and must still not be told it consumes `money`.
   */
  it('derives the supervisor contract context from outgoing edges (consumer -> provider)', async () => {
    const { host } = await boot();
    try {
      const expects: Record<string, string> = {
        'money-core': 'money-core/money',
        'ledger-engine': 'ledger-engine/posting',
        'ledger-cli': 'ledger-cli/report',
      };
      for (const [brickId, contractId] of Object.entries(expects)) {
        const context = host.handle.service.getSupervisorContext(brickId);
        assert.deepEqual(context.providedContracts.map((c) => c.id), [contractId]);
      }

      // L0 leaf: provides, consumes nothing, and has no upstream brick. The old derivation told it
      // that its consumer `ledger-engine` was upstream — the inversion this test exists to catch.
      const money = host.handle.service.getSupervisorContext('money-core');
      assert.deepEqual(money.consumedContracts, []);
      assert.deepEqual(money.upstreamBrickIds, []);

      // L1: consumes the L0 contract from the provider named by the edge's `to`.
      const engine = host.handle.service.getSupervisorContext('ledger-engine');
      assert.deepEqual(engine.consumedContracts.map((c) => c.id), ['money-core/money']);
      assert.deepEqual(engine.consumedContracts.map((c) => c.provider), ['money-core']);
      assert.deepEqual(engine.upstreamBrickIds, ['money-core']);
      // An internal upstream names no sibling and carries no mock wiring.
      assert.equal(engine.consumedContracts[0]!.siblingId, null);
      assert.equal(engine.consumedContracts[0]!.endpointEnv, null);

      // L2: one internal hop plus the Sibling contract, with the Sibling's mock/env wiring attached.
      const cli = host.handle.service.getSupervisorContext('ledger-cli');
      assert.deepEqual(cli.consumedContracts.map((c) => c.id), ['ledger-engine/posting', 'fx-gateway/quote']);
      assert.deepEqual(cli.consumedContracts.map((c) => c.provider), ['ledger-engine', 'fx-gateway']);
      assert.deepEqual(cli.upstreamBrickIds, ['ledger-engine']);
      const fx = cli.consumedContracts.find((c) => c.id === 'fx-gateway/quote')!;
      assert.equal(fx.siblingId, 'fx-gateway');
      assert.equal(fx.endpointEnv, 'FX_GATEWAY_URL');
      assert.match(String(fx.mockPath), /^mocks\/fx-gateway/);
      // Multi-hop does not flatten: the CLI must not be told it consumes the L0 money contract.
      assert.equal(cli.consumedContracts.some((c) => c.id === 'money-core/money'), false);
      // ...and it must not be told it consumes its own provided contract.
      assert.equal(cli.consumedContracts.some((c) => c.id === 'ledger-cli/report'), false);

      // g-009: the entry names its *provider*. The field used to be `from`, which read as the edge's
      // source — i.e. this brick, the consumer — and was mistaken for the consumer end. The rename
      // must hold on the wire (no `from` left) and in what the supervisor is told.
      for (const entry of cli.consumedContracts) {
        assert.equal(Object.prototype.hasOwnProperty.call(entry, 'from'), false, 'the consumer-side `from` field must be gone');
      }
      const renderedConsumed = renderSupervisorContext(cli);
      assert.match(renderedConsumed, /`ledger-engine\/posting` from `ledger-engine`/);
      assert.match(renderedConsumed, /`fx-gateway\/quote` from `fx-gateway`/);
      assert.doesNotMatch(renderedConsumed, /from `ledger-cli`/, 'a brick is never told it provides to itself');
    } finally {
      host.dispose();
    }
  });

  it('refuses to bind a supervisor for a brick that has no workspace yet', async () => {
    const { host } = await boot();
    try {
      const result = asRecord(await host.call(MASTER, 'brick_bind_supervisor', { brick_id: 'money-core' }));
      assert.equal(result['ok'], false);
      assert.equal(result['code'], 'NOT_INITIALIZED');
      assert.match(String(result['message']), /brick_provision_workspace/);
    } finally {
      host.dispose();
    }
  });
});

describe('loop 6 — the exclusive receipt tool', () => {
  it('exists in the supervisor scope and in no other scope', async () => {
    const { host, supervisorSession } = await boot();
    try {
      assert.ok(host.tools.namesIn(`agent:${supervisorSession}`).includes(REPORT_TOOL_NAME));
      assert.equal(host.tools.namesIn(GLOBAL_SCOPE).includes(REPORT_TOOL_NAME), false);
      assert.equal(host.tools.namesIn(`agent:${MASTER}`).includes(REPORT_TOOL_NAME), false);
      assert.equal(host.visible(supervisorSession, REPORT_TOOL_NAME), true);
      assert.equal(host.visible(MASTER, REPORT_TOOL_NAME), false);
    } finally {
      host.dispose();
    }
  });

  it('accepts a progress/ready receipt from the supervisor and refuses one without a commit', async () => {
    const { host, supervisorSession } = await boot();
    try {
      const progress = asRecord(
        await host.callScoped(supervisorSession, REPORT_TOOL_NAME, { kind: 'progress', message: 'started' }),
      );
      assert.equal(progress['ok'], true);
      assert.equal(progress['brick_id'], 'ledger-cli');
      assert.equal(progress['session_id'], supervisorSession);

      // A `ready` receipt must carry the commit sha — otherwise it is unverifiable.
      const missingCommit = asRecord(
        await host.callScoped(supervisorSession, REPORT_TOOL_NAME, { kind: 'ready', message: 'done' }),
      );
      assert.equal(missingCommit['ok'], false);
      assert.match(String(missingCommit['message']), /commit/i);

      const ok = asRecord(
        await host.callScoped(supervisorSession, REPORT_TOOL_NAME, {
          kind: 'ready',
          message: 'implemented',
          commit: 'a'.repeat(40),
          self_check: 'unit tests pass',
        }),
      );
      assert.equal(ok['ok'], true);
      assert.equal(ok['commit'], 'a'.repeat(40));

      // An unknown kind is rejected rather than silently accepted.
      const bogus = asRecord(await host.callScoped(supervisorSession, REPORT_TOOL_NAME, { kind: 'vibes', message: 'x' }));
      assert.equal(bogus['ok'], false);
    } finally {
      host.dispose();
    }
  });

  it('an unrelated session cannot call the receipt tool at all', async () => {
    const { host } = await boot();
    try {
      // Even dispatching in that session's own scope, the definition does not exist there.
      await assert.rejects(
        async () => host.callScoped('some-other-session', REPORT_TOOL_NAME, { kind: 'progress', message: 'x' }),
        /not visible in scope/i,
      );
    } finally {
      host.dispose();
    }
  });
});

describe('loop 6 — directive dispatch and SSE aggregation', () => {
  it('wakes the supervisor exactly once per directive and writes the artifact', async () => {
    const { host, supervisorSession } = await boot();
    try {
      const dispatched = asRecord(
        await host.call(MASTER, 'brick_dispatch_directive', {
          brick_id: 'ledger-cli',
          title: 'Batch 1',
          instructions: 'Implement the reporting CLI.',
        }),
      );
      assert.equal(dispatched['woken'], true);
      const artifact = String(dispatched['directivePath']);
      assert.equal(exists(host.root, artifact), true);
      assert.match(readText(host.root, artifact), /Contract spec|Contracts you provide/);

      assert.equal(host.agents.lives.get(supervisorSession)!.followups.length, 1);

      // A second directive wakes it again — two directives, two wakes, no coalescing.
      await host.call(MASTER, 'brick_dispatch_directive', {
        brick_id: 'ledger-cli',
        title: 'Batch 2',
        instructions: 'Add multi-currency totals.',
      });
      assert.equal(host.agents.lives.get(supervisorSession)!.followups.length, 2);
    } finally {
      host.dispose();
    }
  });

  it('streams pending approvals raised by the supervisor, and clears the badge when decided', async () => {
    const { host, supervisorSession } = await boot();
    try {
      const frames = await collectSse(host, async () => {
        // The host commits `approval/asked` when the supervisor asks to run a guarded tool.
        host.emitSessionEvent(supervisorSession, {
          type: 'approval/asked',
          data: { id: 'appr-1', toolName: 'bash', callId: 'call-9', reason: 'rm -rf dist' },
        });
      });

      const joined = frames.join('');
      assert.match(joined, /event: hello/);
      assert.match(joined, /event: acceptance\/asked/);
      assert.match(joined, /"id":"appr-1"/);

      // The same fact is in the state projection the UI renders on mount.
      const state = (await host.http('GET', '/state')).json<{ pendingApprovals: { id: string; brickId: string }[] }>();
      assert.equal(state.pendingApprovals.length, 1);
      assert.equal(state.pendingApprovals[0]!.brickId, 'ledger-cli');

      // Deciding it clears the badge immediately (no polling).
      const cleared = await collectSse(host, async () => {
        host.emitSessionEvent(supervisorSession, { type: 'approval/decided', data: { id: 'appr-1', outcome: 'allow' } });
      });
      assert.match(cleared.join(''), /event: acceptance\/decided/);
      const after = (await host.http('GET', '/state')).json<{ pendingApprovals: unknown[] }>();
      assert.deepEqual(after.pendingApprovals, []);
    } finally {
      host.dispose();
    }
  });

  it('sweeps an unsettled approval when the supervisor turns over (no zombie badge)', async () => {
    const { host, supervisorSession } = await boot();
    try {
      host.emitSessionEvent(supervisorSession, { type: 'approval/asked', data: { id: 'appr-zombie' } });
      let state = (await host.http('GET', '/state')).json<{ pendingApprovals: unknown[] }>();
      assert.equal(state.pendingApprovals.length, 1);

      // A turn that ends without a decision must clear it.
      host.emitSessionEvent(supervisorSession, { type: 'turn/end', data: {} });
      state = (await host.http('GET', '/state')).json<{ pendingApprovals: unknown[] }>();
      assert.deepEqual(state.pendingApprovals, []);
    } finally {
      host.dispose();
    }
  });

  it('ignores approval events from sessions that are not bound supervisors', async () => {
    const { host } = await boot();
    try {
      host.emitSessionEvent('unrelated-session', { type: 'approval/asked', data: { id: 'appr-other' } });
      const state = (await host.http('GET', '/state')).json<{ pendingApprovals: unknown[] }>();
      assert.deepEqual(state.pendingApprovals, [], 'a non-supervisor session must not pollute the board');
    } finally {
      host.dispose();
    }
  });

  it('records live supervisor activity from session events, visible in state and the Master prompt', async () => {
    const { host, supervisorSession } = await boot();
    try {
      host.emitSessionEvent(supervisorSession, { type: 'turn/start', data: {} });
      const state = (await host.http('GET', '/state')).json<{ activity: { state: string; brickId: string }[] }>();
      assert.equal(state.activity.length, 1);
      assert.equal(state.activity[0]!.state, 'working');
      assert.equal(state.activity[0]!.brickId, 'ledger-cli');

      host.emitSessionEvent(supervisorSession, { type: 'turn/end', data: {} });
      const after = (await host.http('GET', '/state')).json<{ activity: { state: string }[] }>();
      assert.equal(after.activity[0]!.state, 'idle');

      // The Master's situational prompt sees the same, so it can reason about who is busy.
      const situation = host.handle.service.getSituation();
      const brick = situation.bricks.find((b) => b.id === 'ledger-cli');
      assert.equal(brick?.supervisorSessionId, supervisorSession);
      assert.equal(brick?.activity, 'idle');
    } finally {
      host.dispose();
    }
  });

  it('streams a question raised on the supervisor waterfall and clears it when answered', async () => {
    const { host, supervisorSession } = await boot();
    try {
      // Drive the REAL `user-questions/request` waterfall on the supervisor's own scope, exactly as
      // the host does — not `service.markPendingQuestion` directly. The old version of this test
      // called the service and therefore proved nothing about `observeQuestions`: the observer could
      // have been deleted and the test would still pass.
      let pendingWhileOpen = 0;
      const frames = await collectSse(host, async () => {
        await emitScopedWaterfall(
          `agent:${supervisorSession}`,
          'user-questions/request',
          { question: 'which rounding?' },
          () => {
            // This stands in for the answerer: sample the board while the question is still open.
            pendingWhileOpen = host.handle.service.pendingQuestionList().length;
            return 'round half up';
          },
        );
      });
      const joined = frames.join('');
      assert.equal(pendingWhileOpen, 1, 'the waterfall observer must record the question while it is open');
      assert.match(joined, /event: question\/asked/);
      assert.match(joined, /event: question\/cleared/);

      const state = (await host.http('GET', '/state')).json<{ pendingQuestions: unknown[] }>();
      assert.deepEqual(state.pendingQuestions, []);
    } finally {
      host.dispose();
    }
  });
});

interface BindingRecordView {
  workspace_id: string | null;
  supervisor_session_id: string | null;
}

function bindingsOf(host: E2EHost): Record<string, BindingRecordView> {
  const parsed = JSON.parse(readText(host.root, '.dsh-bricks/.dsh-brick/runtime/bindings.json')) as {
    bricks: Record<string, BindingRecordView>;
  };
  return parsed.bricks;
}

function readBinding(host: E2EHost, brickId: string): BindingRecordView {
  return bindingsOf(host)[brickId] ?? { workspace_id: null, supervisor_session_id: null };
}

function bindingsFileWorkspaceId(host: E2EHost, brickId: string): string | null {
  return readBinding(host, brickId).workspace_id;
}
