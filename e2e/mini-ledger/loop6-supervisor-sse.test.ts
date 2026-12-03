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

import { GLOBAL_SCOPE } from '../../host/tests/mock-host.ts';
import { REPORT_TOOL_NAME } from '../../host/tools.ts';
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
      const brickDir = join(host.root, 'bricks/ledger-cli');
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

      // Idempotent rebind: same session, not a second agent.
      const again = asRecord(await host.call(MASTER, 'brick_bind_supervisor', { brick_id: 'ledger-cli' }));
      assert.equal(again['sessionId'], supervisorSession);
      assert.equal(host.agents.created.filter((a) => a.sessionId === supervisorSession).length, 1);
    } finally {
      host.dispose();
    }
  });

  /**
   * Pins the CURRENT supervisor contract-context behaviour, including a known defect.
   *
   * `BricksService.getSupervisorContext` derives both `consumedContracts` and `upstreamBrickIds`
   * from **inbound** edges (`e.to === brickId`), while the blueprint draws internal edges from the
   * consumer (`from`) to the provider (`to`) — see DESIGN.md §694. Consequences, verified below:
   *
   *   - `consumedContracts` is empty for every brick, so a supervisor is never told which upstream
   *     interface it depends on (nor the Sibling `endpoint_env` / `mocks/` wiring it must call);
   *   - `upstreamBrickIds` is inverted: `money-core` (L0) is told its *consumer* is its upstream.
   *
   * This test asserts the observed behaviour so a future fix shows up as an intentional change
   * rather than silently flipping. It is reported to the supervisor, not patched here: fixing it
   * changes `host/` behaviour, which this attempt is explicitly not allowed to touch.
   */
  it('pins the supervisor contract context: providers are complete, consumers are (defectively) empty', async () => {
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
      // KNOWN DEFECT: the consumer half is empty, including the FX sibling wiring.
      assert.deepEqual(host.handle.service.getSupervisorContext('ledger-cli').consumedContracts, []);
      // KNOWN DEFECT: `upstreamBrickIds` is the reverse of the real dependency direction.
      assert.deepEqual(host.handle.service.getSupervisorContext('money-core').upstreamBrickIds, ['ledger-engine']);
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

  it('streams a question raised on the supervisor session and clears it when answered', async () => {
    const { host } = await boot();
    try {
      // Questions arrive through the `user-questions/request` waterfall observer.
      const service = host.handle.service;
      const frames = await collectSse(host, async () => {
        service.markPendingQuestion({ id: 'q1', brickId: 'ledger-cli', sessionId: 'sup', prompt: 'which rounding?' });
        service.clearPendingQuestion('q1');
      });
      const joined = frames.join('');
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
  const parsed = JSON.parse(readText(host.root, '.dsh-brick/runtime/bindings.json')) as {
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
