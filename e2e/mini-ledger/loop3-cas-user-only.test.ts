/**
 * Loop ③ — CAS concurrency + the User-Only approval gate.
 *
 * Two distinct guarantees are proved together because they share one surface:
 *
 * - **CAS (hard constraint #4).** Two would-be writers that both read revision N cannot both win.
 *   The winner bumps the revision; the loser gets `REVISION_CONFLICT` with the intervening change
 *   summary, and *nothing* of its candidate is written. This is asserted for the agent tool path
 *   and for the HTTP path, since "one operation, two callers" is the whole design point.
 *
 * - **User-Only Gate (hard constraint #6).** A destructive change becomes a Proposal; approving it
 *   exists **only** as an HTTP route that supplies a user actor. The agent cannot approve it — not
 *   because a runtime check says no, but because no such tool is registered anywhere. Both halves
 *   are asserted: the absence (registry scan) and the refusal (engine `assertUserActor`).
 *
 * @module e2e/mini-ledger/loop3-cas-user-only
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

import { MASTER_TOOL_NAMES, REPORT_TOOL_NAME, USER_ONLY_CAPABILITIES } from '../../host/tools.ts';
import { API_PREFIX, USER_ONLY_ROUTES } from '../../host/http.ts';
import {
  asRecord,
  cleanupTempRoots,
  createE2EHost,
  makeMiniLedgerBlueprint,
  masterFiles,
  outcomeOf,
  readJson,
  readText,
  writeTree,
  type E2EHost,
} from './fixtures.ts';

after(() => cleanupTempRoots());

const MASTER = 'master-session';

async function boot(): Promise<E2EHost> {
  const host = createE2EHost();
  const blueprint = makeMiniLedgerBlueprint();
  writeTree(host.root, masterFiles(blueprint));
  await host.call(MASTER, 'brick_init', { blueprint });
  await host.call(MASTER, 'brick_claim_master');
  return host;
}

/** A legal, non-destructive change payload (adding a brick that nothing depends on yet). */
function addPeerBrick(baseRevision: number, title = 'Ledger CLI Peer'): Record<string, unknown> {
  return {
    brick: {
      id: 'ledger-cli-peer',
      title,
      layer: 'application',
      kind: 'local',
      path: 'bricks/ledger-cli-peer',
      version: '1.0.0',
      status: 'ready',
    },
    base_revision: baseRevision,
  };
}

describe('loop 3 — CAS concurrency conflict', () => {
  it('the second of two writers holding the same base_revision is refused with REVISION_CONFLICT', async () => {
    const host = await boot();
    try {
      const revision = host.handle.service.readBlueprint().revision;
      assert.equal(revision, 1);

      // Writer A (agent tool) wins.
      const a = outcomeOf(await host.call(MASTER, 'brick_upsert_brick', addPeerBrick(revision, 'Peer A')));
      assert.equal(a.kind, 'applied');
      assert.equal(a.revision, 2);

      // Writer B (HTTP surface, same stale base_revision) loses — and the failure names the conflict.
      const response = await host.http('POST', '/blueprint/bricks', addPeerBrick(revision, 'Peer B'));
      assert.equal(response.statusCode, 409);
      const body = response.json<{ ok: boolean; code: string; details: { expected: number; actual: number } }>();
      assert.equal(body.ok, false);
      assert.equal(body.code, 'REVISION_CONFLICT');
      assert.equal(body.details.expected, 1);
      assert.equal(body.details.actual, 2);

      // The winner's content survived; the loser's title was never written.
      const bp = host.handle.service.readBlueprint();
      assert.equal(bp.revision, 2);
      assert.equal(bp.bricks.find((b) => b.id === 'ledger-cli-peer')?.title, 'Peer A');
    } finally {
      host.dispose();
    }
  });

  it('the conflict payload summarises the intervening changes so the caller can re-read', async () => {
    const host = await boot();
    try {
      const revision = host.handle.service.readBlueprint().revision;
      await host.call(MASTER, 'brick_upsert_brick', addPeerBrick(revision, 'Peer A'));

      const loser = asRecord(await host.call(MASTER, 'brick_upsert_brick', addPeerBrick(revision, 'Peer B')));
      assert.equal(loser['ok'], false);
      assert.equal(loser['code'], 'REVISION_CONFLICT');

      const details = asRecord(loser['details']);
      assert.equal(details['expected'], 1);
      assert.equal(details['actual'], 2);
      // `changes` is the revision-range summary, so the agent learns *what* it missed.
      const changes = asRecord(details['changes']);
      assert.equal(changes['baseRevision'], 1);
      assert.equal(changes['currentRevision'], 2);
      assert.equal(changes['totalChanges'], 1);
      const events = changes['events'];
      assert.ok(Array.isArray(events) && events.length === 1, `expected one intervening event, got ${JSON.stringify(events)}`);
      assert.equal(asRecord(events[0])['type'], 'blueprint.brick_upserted');
    } finally {
      host.dispose();
    }
  });

  it('a stale-base_revision refusal leaves the file byte-identical (no partial write)', async () => {
    const host = await boot();
    try {
      const revision = host.handle.service.readBlueprint().revision;
      await host.call(MASTER, 'brick_upsert_brick', addPeerBrick(revision, 'Peer A'));
      const before = readText(host.root, '.dsh-bricks/blueprint.yaml');
      const eventsBefore = readText(host.root, '.dsh-bricks/.dsh-brick/events.jsonl');

      const response = await host.http('POST', '/blueprint/bricks', addPeerBrick(revision, 'Peer B'));
      assert.equal(response.statusCode, 409);

      assert.equal(readText(host.root, '.dsh-bricks/blueprint.yaml'), before);
      assert.equal(readText(host.root, '.dsh-bricks/.dsh-brick/events.jsonl'), eventsBefore);
    } finally {
      host.dispose();
    }
  });
});

describe('loop 3 — User-Only approval gate', () => {
  it('exposes NO agent tool for any user-only capability (absence, not a runtime veto)', () => {
    const host = E2E_FREE();
    try {
      const registered = new Set([...MASTER_TOOL_NAMES, REPORT_TOOL_NAME]);
      for (const capability of USER_ONLY_CAPABILITIES) {
        assert.equal(registered.has(capability as never), false);
        assert.equal(registered.has(`brick_${capability}` as never), false);
        // Also absent from the live registry, in every scope that exists.
        assert.equal(host.visibleGlobal(`brick_${capability}`), false);
        assert.equal(host.visibleGlobal(capability), false);
      }
      // And the documented User-Only routes are exactly this set (Phase 4 adds publish approve/reject).
      assert.deepEqual([...USER_ONLY_ROUTES].map((r) => `${r.method} ${r.path}`).sort(), [
        `POST ${API_PREFIX}/bricks/:id/publish/approve`,
        `POST ${API_PREFIX}/bricks/:id/publish/reject`,
        `POST ${API_PREFIX}/bricks/:id/write-guard`,
        `POST ${API_PREFIX}/proposals/:id/approve`,
        `POST ${API_PREFIX}/proposals/:id/reject`,
        `PUT ${API_PREFIX}/config`,
      ]);
    } finally {
      host.dispose();
    }
  });

  /**
   * The *engine-side* half of the gate.
   *
   * "No agent tool exists" is necessary but not sufficient: if the permission check were removed,
   * an approval would succeed for ANY actor, and the absence of a tool would stop meaning anything.
   * This test drives the service directly with an agent actor and asserts the engine refuses with
   * `UNAUTHORIZED_ACTOR`, leaving the proposal pending and the blueprint untouched.
   */
  it('the engine itself refuses a non-user actor on approve / reject / unlock (UNAUTHORIZED_ACTOR)', async () => {
    const host = await boot();
    try {
      await host.http('PUT', '/config', { edit_mode: 'proposal-always' });
      const revision = host.handle.service.readBlueprint().revision;
      outcomeOf(
        await host.call(MASTER, 'brick_propose_changes', {
          title: 'Add a peer CLI brick',
          base_revision: revision,
          bricks: [
            {
              id: 'ledger-cli-peer',
              title: 'Ledger CLI Peer',
              layer: 'application',
              kind: 'local',
              path: 'bricks/ledger-cli-peer',
              version: '1.0.0',
              status: 'ready',
            },
          ],
        }),
      );
      const state = (await host.http('GET', '/state')).json<{ proposals: { id: string }[] }>();
      const proposalId = state.proposals[0]!.id;
      const service = host.handle.service;

      const master = { kind: 'master' as const, session_id: MASTER };
      for (const [label, run] of [
        ['approve', () => service.approveProposal(proposalId, master as never)],
        ['reject', () => service.rejectProposal(proposalId, master as never, 'nope')],
        ['write-guard', () => service.setWriteGuardUnlock('ledger-cli', master as never, true)],
        ['update_config', () => service.updateConfig(master as never, { edit_mode: 'direct' })],
      ] as const) {
        assert.throws(run, (error: unknown) => {
          const code = (error as { code?: string }).code;
          assert.equal(code, 'UNAUTHORIZED_ACTOR', `${label} accepted an agent actor`);
          return true;
        });
      }

      // The proposal is still pending and nothing advanced.
      const after = (await host.http('GET', '/state')).json<{
        proposals: { id: string; status: string }[];
        config: { edit_mode: string };
      }>();
      assert.equal(after.proposals[0]!.status, 'pending');
      assert.equal(after.config.edit_mode, 'proposal-always', 'a rejected config update must not apply');
      assert.equal(host.handle.service.readBlueprint().revision, revision);
    } finally {
      host.dispose();
    }
  });

  it('routes a destructive change to a Proposal, then a user approves it over HTTP and the revision advances', async () => {
    const host = await boot();
    try {
      // `proposal-always` is a User-Only config; enabling it via the HTTP route is itself part of
      // the gate, so the whole loop is exercised through the human surface.
      const config = await host.http('PUT', '/config', { edit_mode: 'proposal-always' });
      assert.equal(config.statusCode, 200);
      assert.equal(config.json<{ config: { edit_mode: string } }>().config.edit_mode, 'proposal-always');

      const revision = host.handle.service.readBlueprint().revision;
      const proposed = await host.call(MASTER, 'brick_propose_changes', {
        title: 'Add a peer CLI brick',
        base_revision: revision,
        bricks: [
          {
            id: 'ledger-cli-peer',
            title: 'Ledger CLI Peer',
            layer: 'application',
            kind: 'local',
            path: 'bricks/ledger-cli-peer',
            version: '1.0.0',
            status: 'ready',
          },
        ],
      });
      const outcome = outcomeOf(proposed);
      assert.equal(outcome.kind, 'proposal', 'propose_changes must always become a proposal');
      // Nothing applied yet: the blueprint revision is untouched.
      assert.equal(host.handle.service.readBlueprint().revision, revision);

      const state = (await host.http('GET', '/state')).json<{ proposals: { id: string; status: string }[] }>();
      assert.equal(state.proposals.length, 1);
      assert.equal(state.proposals[0]!.status, 'pending');
      const proposalId = state.proposals[0]!.id;

      // The agent cannot approve: there is no tool. The closest it can do is an unknown tool call.
      await assert.rejects(
        async () => host.call(MASTER, `brick_approve_proposal`, { proposal_id: proposalId }),
        /not visible in scope|not exist/i,
      );

      // The human approves through the documented HTTP route.
      const approve = await host.http('POST', `/proposals/${proposalId}/approve`, { note: 'lgtm' });
      assert.equal(approve.statusCode, 200, approve.body);
      const approved = approve.json<{ proposal: { status: string }; revision: number }>();
      assert.equal(approved.proposal.status, 'approved');
      assert.equal(approved.revision, revision + 1);

      // The change is now durable, and the proposal is no longer pending.
      const bp = host.handle.service.readBlueprint();
      assert.ok(bp.bricks.some((b) => b.id === 'ledger-cli-peer'));
      const after = (await host.http('GET', '/proposals?status=pending')).json<{ proposals: unknown[] }>();
      assert.deepEqual(after.proposals, []);
    } finally {
      host.dispose();
    }
  });

  it('a rejected proposal is recorded and never applied', async () => {
    const host = await boot();
    try {
      await host.http('PUT', '/config', { edit_mode: 'proposal-always' });
      const revision = host.handle.service.readBlueprint().revision;
      outcomeOf(
        await host.call(MASTER, 'brick_propose_changes', {
          title: 'Add a peer CLI brick',
          base_revision: revision,
          bricks: [
            {
              id: 'ledger-cli-peer',
              title: 'Ledger CLI Peer',
              layer: 'application',
              kind: 'local',
              path: 'bricks/ledger-cli-peer',
              version: '1.0.0',
              status: 'ready',
            },
          ],
        }),
      );
      const state = (await host.http('GET', '/state')).json<{ proposals: { id: string }[] }>();
      const proposalId = state.proposals[0]!.id;

      const reject = await host.http('POST', `/proposals/${proposalId}/reject`, { comment: 'not now' });
      assert.equal(reject.statusCode, 200, reject.body);
      assert.equal(reject.json<{ proposal: { status: string } }>().proposal.status, 'rejected');

      const bp = host.handle.service.readBlueprint();
      assert.equal(bp.revision, revision, 'a rejected proposal must not advance the blueprint');
      assert.equal(bp.bricks.some((b) => b.id === 'ledger-cli-peer'), false);
    } finally {
      host.dispose();
    }
  });

  it('the user-only write-guard route refuses an unknown brick rather than silently succeeding', async () => {
    const host = await boot();
    try {
      const response = await host.http('POST', '/bricks/ghost-brick/write-guard', { unlocked: true });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json<{ code: string }>().code, 'INVALID_INPUT');

      // A real brick is accepted, and the unlock lands in the bindings file the guard reads.
      const ok = await host.http('POST', '/bricks/ledger-cli/write-guard', { unlocked: true, minutes: 5 });
      assert.equal(ok.statusCode, 200, ok.body);
      const bindings = readJson<{ bricks: Record<string, { write_guard_unlocked_until: string | null }> }>(
        host.root,
        '.dsh-bricks/.dsh-brick/runtime/bindings.json',
      );
      assert.equal(typeof bindings.bricks['ledger-cli']!.write_guard_unlocked_until, 'string');
    } finally {
      host.dispose();
    }
  });
});

/** A host with no repo content, for pure registry assertions. */
function E2E_FREE(): E2EHost {
  return createE2EHost();
}
