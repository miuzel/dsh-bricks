/**
 * Host surface for Phase-4 cross-project reuse (DESIGN.md §8.2): `brick_pack`, `brick_publish` (a
 * *request*, not a push), `brick_import_brick`, and the User-Only approval that is the only route
 * from "requested" to "pushed".
 *
 * Two things this suite exists to prove, both of them about the gate rather than about packaging:
 *
 * 1. **The Agent cannot publish.** There is no tool that pushes; `brick_publish` registers a
 *    pending request and says so. The only push is `POST .../bricks/:id/publish/approve`, and that
 *    route's actor is `user` by construction plus `assertUserActor` inside both the service and the
 *    engine (`approvePublish`). The negative controls below try every non-human path.
 * 2. **An imported node is read-only through both callers.** `assertImportReadOnly` runs inside
 *    `BricksService.applyChange`, so the Agent tool and the User-Only HTTP route are refused by the
 *    *same* code — a UI click cannot rewrite a pinned source any more than an agent can.
 *
 * @module host/tests/pack
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { API_PREFIX } from '../http.ts';
import { MASTER_TOOL_NAMES, USER_ONLY_CAPABILITIES } from '../tools.ts';
import { createHarness, layeredBlueprintFixture, writeSpec } from './harness.ts';
import type { Blueprint } from '../../core/model.ts';

const createdHarnesses: { dispose(): void }[] = [];
after(() => {
  for (const harness of createdHarnesses.splice(0)) harness.dispose();
});

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(`expected an object, got ${String(value)}`);
  return value as Record<string, unknown>;
}

/**
 * Build a harness whose project config points `registry.local_dir` at an in-temp registry, and whose
 * blueprint has the layered fixture with frozen contracts so a brick is actually publishable.
 */
async function bootPublishable(): Promise<{
  harness: ReturnType<typeof createHarness>;
  registry: string;
  root: string;
  http: (method: string, path: string, body?: unknown) => Promise<{ json(): unknown; statusCode: number }>;
}> {
  const harness = createHarness();
  createdHarnesses.push(harness);
  const registry = join(harness.root, '..', `registry-${Date.now()}`);
  mkdirSync(registry, { recursive: true });

  const blueprint = layeredBlueprintFixture();
  // Spec files must exist before any contract can be frozen.
  for (const contract of blueprint.contracts) writeSpec(harness.root, contract.spec_path, `# ${contract.id}\n\nContract spec for ${contract.id}.\n`);

  await harness.call('brick_init', { blueprint });
  // Point the project at the isolated registry, exactly as a user would in config.yaml.
  const configPath = join(harness.root, '.dsh-bricks/.dsh-brick/config.yaml');
  writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(/local_dir:.*$/m, `local_dir: "${registry}"`));

  // Every brick needs a real git repo for `pack` (git-archive cleanliness) — board is L0/local.
  // g-013: the directory is whatever the blueprint records (the derived layout path), never a
  // guessed `bricks/<id>`.
  const boardPath = harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.path!;
  const board = join(harness.root, boardPath);
  mkdirSync(board, { recursive: true });
  writeFileSync(join(board, 'index.mjs'), 'export const bus = 1;\n');
  const { execFileSync } = await import('node:child_process');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  execFileSync('git', ['-C', board, 'init', '--quiet', '--initial-branch=main'], { env: gitEnv });
  execFileSync('git', ['-C', board, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', board, '-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '--quiet', '--no-gpg-sign', '-m', 'init'], {
    env: gitEnv,
  });

  // Declare a real delivery: without one the packager falls back to `dist/**`, which this fixture
  // does not build. `git-archive` ships the committed source and needs no build step.
  {
    const current = harness.handle.service.readBlueprint();
    const declared: Blueprint = {
      ...current,
      bricks: current.bricks.map((b) =>
        b.id === 'board' ? { ...b, delivery: { mode: 'git-archive' as const, mount_to: 'integration/vendor/board' } } : b,
      ),
    };
    const applied = asRecord(
      await harness.call('brick_upsert_brick', { brick: declared.bricks.find((b) => b.id === 'board'), base_revision: current.revision }),
    );
    assert.equal(asRecord(applied['outcome'])['kind'], 'applied', JSON.stringify(applied).slice(0, 300));
  }

  let revision = harness.handle.service.readBlueprint().revision;
  for (const contract of harness.handle.service.readBlueprint().contracts.slice(0, 1)) {
    const frozen = asRecord(await harness.call('brick_freeze_contract', { contract_id: contract.id, base_revision: revision }));
    revision = Number(frozen['revision']);
  }
  // Walk the real lifecycle to a publishable status. `ready` is not reachable from `active` in one
  // step (§3.1 requires active -> verifying -> ready), so the fixture steps through `verifying`
  // rather than teleporting: a shortcut here would have been testing an illegal state.
  for (const status of ['verifying', 'ready'] as const) {
    const current = harness.handle.service.readBlueprint();
    const next: Blueprint = {
      ...current,
      bricks: current.bricks.map((b) => (b.id === 'board' ? { ...b, status } : b)),
    };
    // The brick ships its whole clean source tree (`git-archive`), which is what `index.mjs` is.
    const applied = asRecord(
      await harness.call('brick_upsert_brick', { brick: next.bricks.find((b) => b.id === 'board'), base_revision: current.revision }),
    );
    // A mutator answers `{ outcome: { kind } }` on success and `{ ok: false, code }` on refusal.
    assert.equal(asRecord(applied['outcome'])['kind'], 'applied', `stepping board to ${status} failed: ${JSON.stringify(applied).slice(0, 400)}`);
  }
  assert.equal(harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.status, 'ready');
  return {
    harness,
    registry,
    root: harness.root,
    http: (method, path, body) => harness.webServer.request(method, `${API_PREFIX}${path}`, body),
  };
}

describe('host: brick_pack', () => {
  it('is an Agent tool that packages locally and changes no lifecycle state', async () => {
    const { harness, registry } = await bootPublishable();
    const before = harness.handle.service.readBlueprint();
    const result = asRecord(await harness.call('brick_pack', { brick_id: 'board' }));
    assert.equal(result['ok'], true);
    assert.match(String(result['artifactPath']), /board-0\.1\.0\.brick\.tgz$/);
    assert.ok(existsSync(String(result['artifactPath'])));
    // A package is a local artifact: no revision bump, and nothing in the registry.
    assert.equal(harness.handle.service.readBlueprint().revision, before.revision);
    assert.equal(existsSync(join(registry, 'board')), false);
  });

  it('surfaces the engine’s stable error codes instead of throwing', async () => {
    const { harness } = await bootPublishable();
    const unknown = asRecord(await harness.call('brick_pack', { brick_id: 'not-a-brick' }));
    assert.equal(unknown['ok'], false);
    assert.equal(unknown['code'], 'INVALID_INPUT');
  });
});

describe('host: brick_publish is a request, never a push (User-Only Gate)', () => {
  it('registers a pending request and pushes nothing', async () => {
    const { harness, registry, http } = await bootPublishable();
    const result = asRecord(await harness.call('brick_publish', { brick_id: 'board' }));
    const request = asRecord(result['request']);
    assert.equal(request['status'], 'pending');
    assert.equal(request['brick_id'], 'board');
    assert.match(String(result['approval_route']), /\/bricks\/board\/publish\/approve$/);

    // No bytes reached the registry and the brick is still `ready`.
    assert.equal(existsSync(join(registry, 'board', '0.1.0')), false);
    assert.equal(harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.status, 'ready');
    const listed = asRecord((await http('GET', '/publish/requests')).json());
    assert.equal((listed['requests'] as unknown[]).length, 1);
  });

  it('has no tool in the catalogue that approves or performs a publish', () => {
    // The gate is structural: the capability names below must not exist as tools at all.
    assert.ok(!(MASTER_TOOL_NAMES as readonly string[]).includes('brick_approve_publish'));
    assert.ok(!(MASTER_TOOL_NAMES as readonly string[]).includes('brick_approve_proposal'));
    for (const capability of USER_ONLY_CAPABILITIES) {
      for (const name of MASTER_TOOL_NAMES) {
        assert.ok(!name.includes(capability), `${name} leaks user-only capability ${capability}`);
      }
    }
    // `brick_publish` exists but is a request tool, and its description says so out loud.
    assert.ok((MASTER_TOOL_NAMES as readonly string[]).includes('brick_publish'));
  });

  it('refuses to push without a human: the engine re-checks the actor (UNAUTHORIZED_ACTOR)', async () => {
    const { harness, registry } = await bootPublishable();
    const requested = asRecord(asRecord(await harness.call('brick_publish', { brick_id: 'board' }))['request']);
    const requestId = String(requested['id']);

    // Every non-user actor kind is refused by the service gate, and again by the engine gate.
    for (const actor of [{ kind: 'master' as const }, { kind: 'supervisor' as const }, { kind: 'system' as const }]) {
      assert.throws(
        () => harness.handle.service.approvePublishRequest(requestId, actor),
        /human user actor/,
        `${actor.kind} must not approve a publish`,
      );
    }
    assert.equal(existsSync(join(registry, 'board', '0.1.0')), false);

    // Positive control: the user actor (what the HTTP route always passes) gets through.
    const approved = harness.handle.service.approvePublishRequest(requestId, { kind: 'user' });
    assert.equal(approved.ref, 'board@0.1.0');
    assert.ok(existsSync(join(registry, 'board', '0.1.0')));
  });

  it('the SERVICE itself refuses a non-user approver, independently of the engine gate', async () => {
    // Two layers guard the push: `BricksService.approvePublishRequest` (this test) and the engine's
    // `approvePublish` -> `assertUserActor` (the test above). Verified by mutation: removing only the
    // engine check must still turn the suite red, and removing only the service check must too.
    // Without this second pin, deleting the service gate alone stayed green.
    const { harness, registry } = await bootPublishable();
    const requestId = String(asRecord(asRecord(await harness.call('brick_publish', { brick_id: 'board' }))['request'])['id']);
    // The two gates produce their own distinguishable fingerprints:
    //  - the service gate refuses BEFORE the request is looked up, so even an unknown request id
    //    yields UNAUTHORIZED_ACTOR rather than "unknown publish request";
    //  - the engine gate runs after lookup, so it would reach the packer/registry path.
    let error: { code?: string; message?: string } | null = null;
    try {
      harness.handle.service.approvePublishRequest(requestId, { kind: 'master' });
    } catch (thrown) {
      error = thrown as { code?: string; message?: string };
    }
    assert.ok(error !== null, 'the service must refuse an agent actor');
    assert.equal(error!.code, 'UNAUTHORIZED_ACTOR');
    assert.match(String(error!.message), /publish_brick/);

    // ...and it refuses before doing *anything* else: an unknown id is refused the same way.
    assert.throws(
      () => harness.handle.service.approvePublishRequest('pub-does-not-exist', { kind: 'supervisor' }),
      (thrown: { code?: string }) => thrown.code === 'UNAUTHORIZED_ACTOR',
      'the service gate must run before the request lookup, not after it',
    );

    assert.equal(existsSync(join(registry, 'board', '0.1.0')), false, 'nothing may reach the registry');
    // The request is still pending, so the human can still act on it afterwards.
    assert.equal(harness.handle.service.getPublishRequest(requestId).status, 'pending');
  });

  it('a rejected request leaves the registry and blueprint untouched', async () => {
    const { harness, registry, http } = await bootPublishable();
    const requestId = String(asRecord(asRecord(await harness.call('brick_publish', { brick_id: 'board' }))['request'])['id']);
    const rejected = asRecord((await http('POST', '/bricks/board/publish/reject', { request_id: requestId, comment: 'not yet' })).json());
    assert.equal(asRecord(rejected['request'])['status'], 'rejected');
    assert.equal(existsSync(join(registry, 'board')), false);
    assert.equal(harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.status, 'ready');
    // A decided request cannot be approved afterwards.
    assert.throws(() => harness.handle.service.approvePublishRequest(requestId, { kind: 'user' }), /rejected/);
  });

  it('the User-Only approve route publishes, promotes the brick, and reports the result', async () => {
    const { harness, http } = await bootPublishable();
    const requestId = String(asRecord(asRecord(await harness.call('brick_publish', { brick_id: 'board' }))['request'])['id']);
    const response = await http('POST', '/bricks/board/publish/approve', { request_id: requestId });
    const body = asRecord(response.json());
    assert.equal(body['ok'], true);
    assert.equal(body['ref'], 'board@0.1.0');
    assert.equal(body['registry'], 'local-registry');
    // `published` is terminal in §3.1, so the brick really left `ready`.
    assert.equal(harness.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.status, 'published');
  });

  it('publishing an impossible brick fails at request time, not at approval time', async () => {
    const { harness } = await bootPublishable();
    // `cpu` is `active`, which is not a publishable status.
    const refused = asRecord(await harness.call('brick_publish', { brick_id: 'cpu' }));
    assert.equal(refused['ok'], false);
    assert.equal(refused['code'], 'INVALID_TRANSITION');
    // Nothing was queued, so a human is never asked to approve something that cannot happen.
    assert.equal(harness.handle.service.listPublishRequests().length, 0);
  });
});

describe('host: brick_import_brick and the read-only guard', () => {
  it('imports a published brick and refuses to rewrite its pinned source through any caller', async () => {
    const producer = await bootPublishable();
    const requestId = String(asRecord(asRecord(await producer.harness.call('brick_publish', { brick_id: 'board' }))['request'])['id']);
    producer.harness.handle.service.approvePublishRequest(requestId, { kind: 'user' });

    // Second, independent Structure sharing the same registry directory.
    const consumer = createHarness();
    createdHarnesses.push(consumer);
    const consumerHttp = (method: string, path: string, body?: unknown) =>
      consumer.webServer.request(method, `${API_PREFIX}${path}`, body);
    const blueprint = layeredBlueprintFixture();
    // The consumer only declares the layers; it will import `board` into L0.
    const bare: Blueprint = { ...blueprint, bricks: [], contracts: [], edges: [], siblings: [] };
    await consumer.call('brick_init', { blueprint: bare });
    const configPath = join(consumer.root, '.dsh-bricks/.dsh-brick/config.yaml');
    writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(/local_dir:.*$/m, `local_dir: "${producer.registry}"`));

    const imported = asRecord(await consumer.call('brick_import_brick', { brick_id: 'board', layer: 'L0' }));
    assert.equal(imported['readOnly'], true);
    assert.equal(imported['ref'], 'board@0.1.0');

    const node = consumer.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!;
    assert.equal(node.kind, 'external-published');
    assert.equal(node.source!.registry, 'local-registry');
    assert.ok(existsSync(join(consumer.root, 'integration/vendor/board/index.mjs')));

    // -- the Agent caller is refused ------------------------------------------------------
    const rewritten = asRecord(
      await consumer.call('brick_upsert_brick', {
        brick: { ...node, source: { ...node.source!, ref: 'board@9.9.9' } },
        base_revision: consumer.handle.service.readBlueprint().revision,
      }),
    );
    assert.equal(rewritten['ok'], false);
    assert.equal(rewritten['code'], 'WRITE_GUARD_DENIED');

    // -- the User-Only HTTP caller is refused by the SAME rule ----------------------------
    const viaHttp = (await consumerHttp('POST', '/blueprint/bricks', {
      brick: { ...node, source: { ...node.source!, integrity: `sha256:${'0'.repeat(64)}` } },
      base_revision: consumer.handle.service.readBlueprint().revision,
    })).json() as Record<string, unknown>;
    assert.equal(viaHttp['ok'], false);
    assert.equal(viaHttp['code'], 'WRITE_GUARD_DENIED');

    // -- removing the node is refused too -----------------------------------------------
    const removed = asRecord(
      await consumer.call('brick_remove_brick', {
        brick_id: 'board',
        base_revision: consumer.handle.service.readBlueprint().revision,
      }),
    );
    assert.equal(removed['code'], 'WRITE_GUARD_DENIED');

    // -- positive control: a mutable field still passes through --------------------------
    const renamed = asRecord(
      await consumer.call('brick_upsert_brick', {
        brick: { ...node, title: 'Board (imported)' },
        base_revision: consumer.handle.service.readBlueprint().revision,
      }),
    );
    assert.equal(asRecord(renamed['outcome'])['kind'], 'applied', JSON.stringify(renamed).slice(0, 400));
    assert.equal(consumer.handle.service.readBlueprint().bricks.find((b) => b.id === 'board')!.title, 'Board (imported)');
  });

  it('a tampered registry artifact fails the import with the stable tamper code', async () => {
    const producer = await bootPublishable();
    const requestId = String(asRecord(asRecord(await producer.harness.call('brick_publish', { brick_id: 'board' }))['request'])['id']);
    producer.harness.handle.service.approvePublishRequest(requestId, { kind: 'user' });

    const packageFile = join(producer.registry, 'board', '0.1.0', 'board-0.1.0.brick.tgz');
    const bytes = readFileSync(packageFile);
    const forged = Buffer.from(bytes);
    const middle = Math.floor(forged.length / 2);
    forged[middle] = (forged[middle] ?? 0) ^ 0xff;
    writeFileSync(packageFile, forged);

    const consumer = createHarness();
    createdHarnesses.push(consumer);
    await consumer.call('brick_init', { blueprint: { ...layeredBlueprintFixture(), bricks: [], contracts: [], edges: [], siblings: [] } });
    const configPath = join(consumer.root, '.dsh-bricks/.dsh-brick/config.yaml');
    writeFileSync(configPath, readFileSync(configPath, 'utf8').replace(/local_dir:.*$/m, `local_dir: "${producer.registry}"`));

    const result = asRecord(await consumer.call('brick_import_brick', { brick_id: 'board', layer: 'L0' }));
    assert.equal(result['ok'], false);
    assert.equal(result['code'], 'CONTRACT_HASH_MISMATCH');
    // Zero side effects.
    assert.equal(consumer.handle.service.readBlueprint().bricks.length, 0);
    assert.equal(existsSync(join(consumer.root, 'integration/vendor/board')), false);
  });
});
