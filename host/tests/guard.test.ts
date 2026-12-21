/**
 * Hard constraints #1 (out-of-bounds write guard) and #6 (User-Only Gate).
 *
 * These are security properties, so the assertions are **negative-first**: most tests prove that
 * something is refused. A guard that silently allows everything would pass a positive-only suite.
 *
 * @module host/tests/guard.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness, blueprintFixture, sessionStandIn, type Harness } from './harness.ts';
import { GLOBAL_SCOPE } from './mock-host.ts';
import { MASTER_TOOL_NAMES, REPORT_TOOL_NAME, USER_ONLY_CAPABILITIES } from '../tools.ts';
import { describeRoutes, USER_ONLY_ROUTES } from '../http.ts';

const MASTER = 'session-master';

/** Claim the master binding for a session so the guard has someone to constrain. */
async function claimMaster(h: Harness): Promise<void> {
  const result = (await h.call('brick_claim_master', {}, MASTER)) as { ok?: boolean; master_session_id?: string };
  assert.equal(result.ok, true);
}

async function initializedHarness(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  // g-032: a new project's config defaults to `write_guard.enabled: false` (prompt-level soft
  // constraint). These suites assert the optional hard gate, so opt in via the User-Only service
  // entry (`PUT /config` equivalent). The default-off behaviour is asserted in its own suite below.
  h.handle.service.updateConfig({ kind: 'user' }, { write_guard: { enabled: true, allow_paths: [] } } as never);
  await claimMaster(h);
  return h;
}

/** Evaluate the registered guard for one tool call, as the host dispatcher would. */
function guardDecision(h: Harness, tool: string, args: Record<string, unknown>, sessionId: string = MASTER): string | undefined {
  const agent = h.agents.get(sessionId as never) ?? sessionStandIn(sessionId);
  return h.tools.evaluate({ callId: 'c1', name: tool, arguments: args, agent });
}

describe('hard constraint #1 — Master out-of-bounds write guard', () => {
  it('allows top-level deliverables (blueprint.yaml, contracts/, mocks/)', async () => {
    const h = await initializedHarness();
    try {
      for (const path of ['.dsh-bricks/blueprint.yaml', 'contracts/auth.yaml', 'mocks/payments/index.js', 'integration/index.ts']) {
        const denial = guardDecision(h, 'write', { path });
        assert.equal(denial, undefined, `expected "${path}" to be allowed`);
      }
    } finally {
      h.dispose();
    }
  });

  it('allows mocks/ even though the structure declares zero siblings', async () => {
    // `mocks/` must not depend on a sibling existing: a zero-sibling structure may still create it.
    const h = await initializedHarness();
    try {
      assert.equal(guardDecision(h, 'write', { path: 'mocks/anything/fixture.json' }), undefined);
    } finally {
      h.dispose();
    }
  });

  it('denies writes into bricks/<id>/** for the bound Master', async () => {
    const h = await initializedHarness();
    try {
      const denial = guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' });
      assert.ok(denial !== undefined, 'expected the guard to deny a brick source write');
      assert.match(denial, /WRITE_GUARD_DENIED/);
      // The denial must name the remedy, not just refuse: the model needs the next action.
      assert.match(denial, /brick_dispatch_directive/);
    } finally {
      h.dispose();
    }
  });

  it('denies edit/apply_patch on brick sources too', async () => {
    const h = await initializedHarness();
    try {
      assert.ok(guardDecision(h, 'edit', { path: 'bricks/foundation/README.md' }) !== undefined);
      assert.ok(guardDecision(h, 'apply_patch', { path: 'bricks/foundation/x.ts' }) !== undefined);
    } finally {
      h.dispose();
    }
  });

  it('denies a bash redirection that targets a brick source', async () => {
    const h = await initializedHarness();
    try {
      const denial = guardDecision(h, 'bash', { command: 'echo hacked > bricks/foundation/src/index.ts' });
      assert.ok(denial !== undefined);
      assert.match(denial, /WRITE_GUARD_DENIED/);
    } finally {
      h.dispose();
    }
  });

  it('never inspects read-only tools (reading a brick is how the Master learns the interface)', async () => {
    const h = await initializedHarness();
    try {
      for (const tool of ['read', 'grep', 'glob']) {
        assert.equal(guardDecision(h, tool, { path: 'bricks/foundation/src/index.ts' }), undefined);
      }
    } finally {
      h.dispose();
    }
  });

  /**
   * The single most important negative test: the guard must not touch other sessions.
   * A guard that blocked supervisors would make the whole product unusable, and a guard that was
   * never consulted at all would pass every "denied" test above.
   */
  it('does not constrain sessions other than the bound Master (supervisors must write their brick)', async () => {
    const h = await initializedHarness();
    try {
      const supervisorSession = 'session-supervisor-1';
      assert.equal(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }, supervisorSession), undefined);
    } finally {
      h.dispose();
    }
  });

  it('is inert before a Master is bound (so brick_claim_master itself is not self-blocked)', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      // No claim_master yet.
      assert.equal(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }), undefined);
    } finally {
      h.dispose();
    }
  });

  it('records a guard.write_denied audit event when it denies', async () => {
    const h = await initializedHarness();
    try {
      guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' });
      const events = await import('node:fs').then((fs) =>
        fs
          .readFileSync(join(h.root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8')
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as { type: string }),
      );
      assert.ok(
        events.some((event) => event.type === 'guard.write_denied'),
        `expected a guard.write_denied event; saw ${events.map((e) => e.type).join(', ')}`,
      );
    } finally {
      h.dispose();
    }
  });

  it('honours a User-Only unlock window, then denies again after relock', async () => {
    const h = await initializedHarness();
    try {
      // Unlock through the service (the HTTP route is the only production entry; tested in http.test).
      h.handle.service.setWriteGuardUnlock('foundation', { kind: 'user' }, true, 5);
      assert.equal(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }), undefined);

      h.handle.service.setWriteGuardUnlock('foundation', { kind: 'user' }, false);
      assert.ok(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }) !== undefined);
    } finally {
      h.dispose();
    }
  });

  it('stays inert for an uninitialized repo (nothing to protect, and brick_init must run)', async () => {
    const h = createHarness();
    try {
      assert.equal(existsSync(join(h.root, '.dsh-bricks/blueprint.yaml')), false);
      assert.equal(guardDecision(h, 'bash', { command: 'mkdir -p bricks/foundation' }), undefined);
    } finally {
      h.dispose();
    }
  });
});

describe('hard constraint #1 — write guard default off (g-032)', () => {
  it('a newly initialized project has write_guard.enabled === false', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      assert.equal(h.handle.service.readConfig().write_guard.enabled, false);
      assert.equal(h.handle.service.getSituation().writeGuardEnabled, false);
    } finally {
      h.dispose();
    }
  });

  it('is inert on a fresh project until the User-Only config enables it', async () => {
    const h = createHarness();
    try {
      await h.call('brick_init', { blueprint: blueprintFixture() });
      await claimMaster(h);
      // Default off: even a brick source write is allowed by the guard (the prompt/skill steers).
      assert.equal(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }), undefined);
      assert.equal(guardDecision(h, 'bash', { command: 'echo x > bricks/foundation/x.ts' }), undefined);

      // Opt in through the User-Only config update; the guard takes effect immediately.
      h.handle.service.updateConfig({ kind: 'user' }, { write_guard: { enabled: true, allow_paths: [] } } as never);
      const denial = guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' });
      assert.ok(denial !== undefined);
      assert.match(denial, /WRITE_GUARD_DENIED/);
      assert.match(denial, /brick_dispatch_directive/);
    } finally {
      h.dispose();
    }
  });

  it('with the guard enabled, allows writes outside the repo and to device paths', async () => {
    const h = await initializedHarness();
    try {
      // g-032: the guard's remit is brick source trees; outside-root is the host sandbox's job.
      for (const path of ['../outside.txt', '/tmp/scratch.txt', '/etc/hosts']) {
        assert.equal(guardDecision(h, 'write', { path }), undefined, `${path} must be allowed`);
      }
      // Device / pseudo-file targets are never violations.
      for (const command of [
        'echo hi 2>/dev/null',
        'echo hi >/dev/null',
        'echo hi > /dev/null',
        'echo hi | tee /dev/null',
        'echo hi >/dev/stdout',
        'echo hi > /proc/self/fd/1',
        'node script.mjs >/dev/null 2>&1',
      ]) {
        assert.equal(guardDecision(h, 'bash', { command }), undefined, `${command} must be allowed`);
      }
      // But a brick source write is still denied.
      assert.ok(guardDecision(h, 'write', { path: 'bricks/foundation/src/index.ts' }) !== undefined);
      assert.ok(guardDecision(h, 'bash', { command: 'echo x > bricks/foundation/x.ts' }) !== undefined);
      assert.ok(guardDecision(h, 'bash', { command: 'echo x 2>/dev/null > bricks/foundation/x.ts' }) !== undefined);
    } finally {
      h.dispose();
    }
  });
});

describe('hard constraint #6 — User-Only Gate', () => {
  it('offers exactly the documented Master tools (24 after Phase 4 + g-013 + g-026) once activated, and no User-Only capability', () => {
    const h = createHarness();
    try {
      // Target §A: the plugin (global) *layer* offers nothing to a session — a session resolves only
      // what its Agent was granted, and an unactivated one was granted nothing.
      assert.deepEqual([...h.tools.namesIn('agent:never-loaded')], [], 'an unactivated session sees no brick tool');

      // The catalogue is what a bricks-master session sees after loading the skill.
      h.activate('master');
      const registered = h.tools.namesIn('agent:master');
      // Pinned to the catalogue itself: a tool added without updating MASTER_TOOL_NAMES fails here.
      assert.equal(registered.length, MASTER_TOOL_NAMES.length);
      assert.equal(registered.length, 24);
      assert.deepEqual([...registered].sort(), [...MASTER_TOOL_NAMES].sort());

      // The gate is enforced by absence: no registered tool name may encode a user-only capability.
      for (const capability of USER_ONLY_CAPABILITIES) {
        for (const name of registered) {
          assert.ok(
            !name.includes(capability),
            `tool "${name}" looks like a User-Only capability (${capability}); it must exist only as an HTTP route`,
          );
        }
      }
      assert.ok(!registered.includes('brick_approve_proposal'));
      assert.ok(!registered.includes('brick_reject_proposal'));
      assert.ok(!registered.includes('brick_set_write_guard'));
      assert.ok(!registered.includes('brick_update_config'));
    } finally {
      h.dispose();
    }
  });

  it('exposes every User-Only capability as an HTTP route instead', () => {
    const routes = describeRoutes().map((r) => `${r.method} ${r.path}`);
    for (const route of USER_ONLY_ROUTES) {
      assert.ok(routes.includes(`${route.method} ${route.path}`), `missing User-Only route ${route.method} ${route.path}`);
    }
  });

  it('refuses a non-user actor on the User-Only service methods (defence in depth)', async () => {
    const h = await initializedHarness();
    try {
      assert.throws(
        () => h.handle.service.approveProposal('prop-0001', { kind: 'master' }),
        /UNAUTHORIZED|user/i,
      );
      assert.throws(() => h.handle.service.setWriteGuardUnlock('foundation', { kind: 'master' }, true), /UNAUTHORIZED|user/i);
      assert.throws(() => h.handle.service.updateConfig({ kind: 'master' }, { edit_mode: 'direct' } as never), /UNAUTHORIZED|user/i);
    } finally {
      h.dispose();
    }
  });

  it('does not expose brick_report_brick to the plugin scope (only bound supervisors see it)', () => {
    const h = createHarness();
    try {
      assert.ok(!h.tools.namesIn(GLOBAL_SCOPE).includes(REPORT_TOOL_NAME));
    } finally {
      h.dispose();
    }
  });

  it('every registered tool in the plugin scope resolves to a definition the host can execute', () => {
    const h = createHarness();
    try {
      for (const name of h.tools.namesIn()) {
        const tool = h.tools.get(GLOBAL_SCOPE, name);
        assert.ok(tool !== undefined, `tool ${name} missing`);
        assert.equal(typeof tool.execute, 'function');
        assert.equal(tool.output.schema.type, 'object');
      }
    } finally {
      h.dispose();
    }
  });
});
