/**
 * `client/tests/hooks.test.ts` — navigation degradation and the uiWorkspace probe.
 *
 * Criterion 3's "优雅降级不抛错" lives entirely in `navigateToSupervisor` / `probeUiWorkspace`, so it is
 * tested directly here (a render test cannot exercise a throwing host callback).
 *
 * @module client/tests/hooks.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { navigateToSupervisor, probeUiWorkspace } from '../hooks.ts';

describe('uiWorkspace navigation', () => {
  it('opens the bound supervisor session', () => {
    const opened: unknown[] = [];
    const result = navigateToSupervisor(
      { openSession: (target) => opened.push(target) },
      { sessionId: 'session-auth', workspaceId: 'ws-auth' },
    );
    assert.deepEqual(result, { opened: true, reason: 'opened' });
    assert.deepEqual(opened, ['session-auth']);
  });

  it('degrades to the workspace when no session is bound yet', () => {
    const opened: string[] = [];
    const result = navigateToSupervisor(
      { openWorkspace: async (id) => { opened.push(id); } },
      { sessionId: null, workspaceId: 'ws-auth' },
    );
    assert.equal(result.opened, true);
    assert.deepEqual(opened, ['ws-auth']);
  });

  it('returns opened:false (never throws) when uiWorkspace is absent', () => {
    for (const missing of [null, undefined]) {
      const result = navigateToSupervisor(missing, { sessionId: 's', workspaceId: 'w' });
      assert.equal(result.opened, false);
      assert.equal(result.reason, 'no-ui-workspace');
    }
  });

  it('returns opened:false when nothing is bound', () => {
    const result = navigateToSupervisor({ openSession() {} }, { sessionId: null, workspaceId: null });
    assert.equal(result.opened, false);
    assert.equal(result.reason, 'no-target');
  });

  it('contains a throwing openSession instead of letting it escape into render', () => {
    const result = navigateToSupervisor(
      {
        openSession: () => {
          throw new Error('host navigation exploded');
        },
      },
      { sessionId: 's', workspaceId: null },
    );
    assert.equal(result.opened, false);
    assert.equal(result.reason, 'threw');
  });

  it('does not surface a rejected openWorkspace promise as an unhandled rejection', async () => {
    const result = navigateToSupervisor(
      { openWorkspace: async () => { throw new Error('nope'); } },
      { sessionId: null, workspaceId: 'ws-auth' },
    );
    assert.equal(result.opened, true);
    // Let the rejection settle; the test passing without an unhandledRejection is the assertion.
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe('honest limitations are stated, not faked', () => {
  it('the edge-write gap has user-facing text naming both endpoints', async () => {
    const { zh, en } = await import('../i18n.ts');
    assert.match(zh['edge.routeMissing']!, /\{from\}.*\{to\}/);
    assert.match(en['edge.routeMissing']!, /\{from\}.*\{to\}/);
    // It must tell the user what to do instead, not merely that it failed.
    assert.match(zh['edge.routeMissing']!, /brick_/);
    assert.match(en['edge.routeMissing']!, /brick_/);
  });

  it('the freeze gap likewise points at the agent tool', async () => {
    const { zh, en } = await import('../i18n.ts');
    assert.match(zh['contract.freezeRouteMissing']!, /brick_freeze_contract/);
    assert.match(en['contract.freezeRouteMissing']!, /brick_freeze_contract/);
  });
});

describe('probeUiWorkspace', () => {
  it('reads the capability through ctx.get', () => {
    const service = { openSession() {} };
    assert.equal(probeUiWorkspace({ get: (name: string) => (name === 'uiWorkspace' ? service : undefined) }), service);
  });

  it('returns null when the service is absent or the probe throws', () => {
    assert.equal(probeUiWorkspace({ get: () => undefined }), null);
    assert.equal(probeUiWorkspace({ get: () => { throw new Error('not provided'); } }), null);
    assert.equal(probeUiWorkspace(null), null);
    assert.equal(probeUiWorkspace({}), null);
  });

  it('never touches the ctx property (cordis throws without inject)', () => {
    // A getter that explodes on property access — the `g-425` failure mode. The probe must not read it.
    const hostile = {
      get: () => undefined,
      get uiWorkspace(): never {
        throw new Error('cannot get property "uiWorkspace" without inject');
      },
    };
    assert.doesNotThrow(() => probeUiWorkspace(hostile));
    assert.equal(probeUiWorkspace(hostile), null);
  });
});
