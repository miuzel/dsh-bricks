/**
 * `host/tests/state-drift.test.ts` — the additive `contractDrift` field on `GET /state`.
 *
 * The blueprint view needs to answer "which contracts' on-disk specs have drifted from their frozen
 * hash?" to colour the contract light and to name *which* consumers a re-freeze would move. That
 * answer is computed by the host (it already owns `computeSpecHash`), so the client does not have to
 * re-implement hashing — a second implementation would be a second truth.
 *
 * This field is **read-only and additive**: it never writes, never bumps `revision`, and its absence
 * in an older host is tolerated by the client (`contractDrift?`). These tests pin exactly that.
 *
 * @module host/tests/state-drift.test
 */

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { API_PREFIX } from '../http.ts';
import { blueprintFixture, createHarness, writeSpec } from './harness.ts';

const MASTER = 'session-master';

/** A harness with one frozen contract whose spec file exists on disk. */
async function frozenHarness(): Promise<{ readonly h: ReturnType<typeof createHarness>; readonly spec: string }> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation\n');
  await h.call(
    'brick_define_contract',
    {
      contract: {
        id: 'core-api',
        provider: 'foundation',
        version: '1.0.0',
        kind: 'http',
        spec_path: 'contracts/foundation__api.yaml',
        verify_cmd: 'node -e "process.exit(0)"',
        status: 'draft',
      },
      base_revision: h.handle.service.readBlueprint().revision,
    },
    MASTER,
  );
  await h.call(
    'brick_freeze_contract',
    { contract_id: 'core-api', base_revision: h.handle.service.readBlueprint().revision },
    MASTER,
  );
  // `writeSpec` writes relative to the harness root, which is where `brick_init` places the project.
  return { h, spec: join(h.root, 'contracts', 'foundation__api.yaml') };
}

describe('GET /state: contractDrift', () => {
  it('reports false for a frozen contract whose spec is unchanged', async () => {
    const { h } = await frozenHarness();
    try {
      const res = await h.webServer.request('GET', `${API_PREFIX}/state`);
      const body = res.json<{ contractDrift: Record<string, boolean> }>();
      assert.equal(body.contractDrift['core-api'], false);
    } finally {
      h.dispose();
    }
  });

  it('reports true once the spec file changes on disk (drift is observed, not assumed)', async () => {
    const { h, spec } = await frozenHarness();
    try {
      writeFileSync(spec, 'openapi: 3.0.0\ninfo:\n  title: foundation\n  version: 9\n', 'utf8');
      const res = await h.webServer.request('GET', `${API_PREFIX}/state`);
      const body = res.json<{ contractDrift: Record<string, boolean> }>();
      assert.equal(body.contractDrift['core-api'], true);
    } finally {
      h.dispose();
    }
  });

  it('is a read-only projection: reading state never bumps the revision', async () => {
    const { h } = await frozenHarness();
    try {
      const before = h.handle.service.readBlueprint().revision;
      await h.webServer.request('GET', `${API_PREFIX}/state`);
      await h.webServer.request('GET', `${API_PREFIX}/state`);
      assert.equal(h.handle.service.readBlueprint().revision, before);
    } finally {
      h.dispose();
    }
  });

  it('is present (empty) before initialization so the client never has to special-case it', async () => {
    const h = createHarness();
    try {
      const state = h.handle.service.getState();
      assert.equal(state.initialized, false);
      assert.deepEqual(state.contractDrift, {});
    } finally {
      h.dispose();
    }
  });

  it('covers every contract, including draft (unfrozen) ones which report false', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      await h.call('brick_claim_master', {}, MASTER);
      writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\n');
      await h.call(
        'brick_define_contract',
        {
          contract: {
            id: 'core-api',
            provider: 'foundation',
            version: '1.0.0',
            kind: 'http',
            spec_path: 'contracts/foundation__api.yaml',
            verify_cmd: 'node -e "process.exit(0)"',
            status: 'draft',
          },
          base_revision: h.handle.service.readBlueprint().revision,
        },
        MASTER,
      );
      const drift = h.handle.service.getState().contractDrift;
      assert.equal(Object.keys(drift).length, 1);
      assert.equal(drift['core-api'], false, 'an unfrozen contract cannot have drifted');
    } finally {
      h.dispose();
    }
  });
});
