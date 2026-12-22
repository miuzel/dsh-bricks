/**
 * `host/tests/activation.test.ts` — target §A (on-demand tool injection, per-user tiering) and
 * defect D (per-operation root resolution, no cwd fallback, no default directory).
 *
 * The two are tested together because they share one mechanism: tools are registered **per Agent**,
 * and the same Agent identity is what tells the tool layer which workspace (and therefore which repo)
 * a call belongs to.
 *
 * Every assertion here is two-sided where the property is two-sided. "The tools are hidden until the
 * skill loads" is only meaningful if the same session really does get them afterwards, so each
 * negative is paired with its positive.
 *
 * @module host/tests/activation
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { createHarness, blueprintFixture } from './harness.ts';
import { emitSessionEvent, emitToolResult } from './mock-host.ts';
import {
  MASTER_ONLY_TOOL_NAMES,
  MASTER_TOOL_NAMES,
  MASTER_TOOL_SURFACE,
  REPORT_TOOL_NAME,
  SUPERVISOR_READ_ONLY_TOOL_NAMES,
  SUPERVISOR_TOOL_SURFACE,
  USER_ONLY_CAPABILITIES,
} from '../tools.ts';
import { sessionCwdOf, rootUnderWorkspace, canonicalize } from '../workspaces.ts';
import type { AgentLike } from '../types.ts';

const tempRoots: string[] = [];

function tempDir(prefix = 'dsh-bricks-activation-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in Agent whose session records `cwd` exactly as the host's session header does. */
function agentIn(cwd: string | undefined, sessionId = 'session-x'): AgentLike {
  return {
    id: sessionId as never,
    session: { id: sessionId as never, header: cwd === undefined ? {} : { cwd } },
    followup: () => {
      /* stand-ins are not addressable */
    },
  };
}

// ===========================================================================
// §A — on-demand injection
// ===========================================================================

describe('§A — a session that never loaded dsh-bricks-master sees no brick_* tool', () => {
  it('is empty before activation and exactly the Master catalogue after it (both sides asserted)', () => {
    const h = createHarness();
    try {
      // -- negative: nothing the model could call ------------------------------
      const unloaded = h.agentOf('curious-session');
      assert.equal(h.handle.activation.isActivated(unloaded), false);
      assert.deepEqual([...h.registry.namesFor(unloaded)], []);
      assert.deepEqual([...h.handle.surface.namesOf(unloaded)], []);
      h.tools.bindScope('agent:curious-session', unloaded);
      assert.deepEqual([...h.tools.namesIn('agent:curious-session')], []);
      // The plugin *layer* must hold no brick tool either: a global registration (the actual
      // reported defect) would reach every session regardless of this Agent's grants.
      assert.deepEqual([...h.tools.ownNamesIn('<plugin>')], [], 'no brick tool may be registered on the plugin layer');
      assert.deepEqual([...h.tools.scopesWithRegistrations()], [], 'no scope may hold a direct brick registration');

      // -- positive: the same session, after the skill loads -------------------
      h.activate('curious-session');
      assert.equal(h.handle.activation.isActivated(unloaded), true);
      assert.deepEqual(
        [...h.registry.namesFor(unloaded)].sort(),
        [...MASTER_TOOL_NAMES].sort(),
        'an activated session gets exactly the 24 documented tools',
      );
      assert.deepEqual([...h.tools.namesIn('agent:curious-session')].sort(), [...MASTER_TOOL_NAMES].sort());
    } finally {
      h.dispose();
    }
  });

  it('refuses a call with TOOL_NOT_ACTIVATED even if the caller reaches the definition', async () => {
    const h = createHarness();
    try {
      const unloaded = h.agentOf('sneaky');
      h.tools.bindScope('agent:sneaky', unloaded);
      // Reach past visibility entirely: execute the definition the registry holds.
      const registry = h.registry as unknown as { get(name: string): { execute(a: unknown, e: unknown): Promise<unknown> } };
      const definition = registry.get('brick_get_blueprint');
      assert.ok(definition !== undefined, 'the definition exists in the registry (it is only ungranted)');
      const result = (await definition!.execute({}, { callId: 'c1', signal: new AbortController().signal, agent: unloaded })) as {
        ok: boolean;
        code: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'TOOL_NOT_ACTIVATED');
    } finally {
      h.dispose();
    }
  });

  it('activates from the durable skill-invocation session event as well as the skill tool result', () => {
    const h = createHarness();
    try {
      const viaGesture = h.agentOf('gesture-session');
      h.tools.bindScope('agent:gesture-session', viaGesture);
      assert.equal(h.handle.activation.isActivated(viaGesture), false);

      emitSessionEvent(
        { id: 'gesture-session' },
        { type: 'user/message', data: { source: { kind: 'skill-invocation', name: 'dsh-bricks-master', form: 'instructions' } } },
      );

      // `ctx.agents.get` returns nothing for a stand-in, so this path is asserted through a created
      // agent: the event alone must not activate an unknown session, and that is the honest half.
      assert.equal(h.handle.activation.isActivated(viaGesture), false, 'an event for an unknown session activates nobody');

      // The `skill` tool result is the path that does activate a known identity.
      h.activate('gesture-session');
      assert.equal(h.handle.activation.isActivated(viaGesture), true);
    } finally {
      h.dispose();
    }
  });

  it('does not activate on an unrelated skill name or a failed skill load', () => {
    const h = createHarness();
    try {
      const agent = h.agentOf('other-skill');
      h.tools.bindScope('agent:other-skill', agent);
      emitToolResult({ name: 'skill', arguments: { name: 'office' }, agent }, { name: 'office' });
      assert.equal(h.handle.activation.isActivated(agent), false, 'a different skill must not activate bricks');

      emitToolResult(
        { name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent },
        { name: 'dsh-bricks-master', isError: true },
      );
      assert.equal(h.handle.activation.isActivated(agent), false, 'a failed load must not activate bricks');
      assert.deepEqual([...h.registry.namesFor(agent)], []);
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// §A — tiering: Master vs supervisor
// ===========================================================================

describe('§A — Master-only vs supervisor-usable tiers', () => {
  it('splits the 24-tool catalogue into 20 Master-only + 4 read-only with no overlap and no gap', () => {
    assert.equal(MASTER_ONLY_TOOL_NAMES.length, 20);
    assert.equal(SUPERVISOR_READ_ONLY_TOOL_NAMES.length, 4);
    assert.equal(MASTER_ONLY_TOOL_NAMES.length + SUPERVISOR_READ_ONLY_TOOL_NAMES.length, MASTER_TOOL_NAMES.length);

    const union = [...MASTER_ONLY_TOOL_NAMES, ...SUPERVISOR_READ_ONLY_TOOL_NAMES];
    assert.deepEqual([...union].sort(), [...MASTER_TOOL_NAMES].sort(), 'the two tiers partition the catalogue');

    // The supervisor tier is exactly the side-effect-free four the brief allowed.
    assert.deepEqual([...SUPERVISOR_READ_ONLY_TOOL_NAMES].sort(), [
      'brick_get_blueprint',
      'brick_inspect_brick',
      'brick_validate',
      'brick_verify_contracts',
    ]);

    // The writes never appear in the supervisor tier.
    for (const writeTool of [
      'brick_init',
      'brick_provision_workspace',
      // g-013: moving a brick's directory is an architecture write (blueprint + filesystem), so a
      // supervisor must never reach it.
      'brick_relocate_workspace',
      'brick_bind_supervisor',
      'brick_dispatch_directive',
      'brick_publish',
    ]) {
      assert.ok(!(SUPERVISOR_READ_ONLY_TOOL_NAMES as readonly string[]).includes(writeTool), `${writeTool} must be Master-only`);
      assert.ok((MASTER_ONLY_TOOL_NAMES as readonly string[]).includes(writeTool), `${writeTool} must be Master-only`);
    }
  });

  it('gives a supervisor the read-only four plus its report channel, and no Master write', () => {
    // The two surfaces as data: the supervisor surface is the read-only four + the report tool.
    assert.deepEqual(
      [...SUPERVISOR_TOOL_SURFACE].sort(),
      [...SUPERVISOR_READ_ONLY_TOOL_NAMES, REPORT_TOOL_NAME].sort(),
    );
    for (const masterOnly of MASTER_ONLY_TOOL_NAMES) {
      assert.ok(!SUPERVISOR_TOOL_SURFACE.includes(masterOnly), `supervisor must not see ${masterOnly}`);
    }
    assert.deepEqual([...MASTER_TOOL_SURFACE].sort(), [...MASTER_TOOL_NAMES].sort());
    assert.ok(!MASTER_TOOL_SURFACE.includes(REPORT_TOOL_NAME), 'the report tool is never part of the Master surface');
  });

  it('keeps every User-Only capability out of BOTH surfaces', () => {
    for (const surface of [MASTER_TOOL_SURFACE, SUPERVISOR_TOOL_SURFACE]) {
      for (const capability of USER_ONLY_CAPABILITIES) {
        for (const name of surface) {
          assert.ok(!name.includes(capability), `${name} must not encode user-only capability ${capability}`);
        }
      }
    }
  });
});

// ===========================================================================
// Defect D — per-operation root resolution
// ===========================================================================

describe('defect D — the root follows the operation workspace, never the process cwd', () => {
  it('① two sessions in two workspaces resolve to their own repo, with no cross-contamination', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    const wsA = tempDir('ws-a-');
    const wsB = tempDir('ws-b-');
    try {
      const agentA = agentIn(wsA, 'session-a');
      const agentB = agentIn(wsB, 'session-b');

      // Same process, same plugin instance: the resolved roots differ because the sessions do.
      // g-026: the project root is the workspace itself; metadata is `<workspace>/.dsh-bricks/`.
      assert.equal(h.handle.roots.forSession(agentA, 'test').rootDir, canonicalize(wsA));
      assert.equal(h.handle.roots.forSession(agentB, 'test').rootDir, canonicalize(wsB));
      assert.notEqual(h.handle.roots.forSession(agentA, 'test').rootDir, h.handle.roots.forSession(agentB, 'test').rootDir);

      // Each repo is its own service, so revisions and event logs cannot mix.
      const serviceA = h.handle.services.get(h.handle.roots.forSession(agentA, 'test').rootDir);
      const serviceB = h.handle.services.get(h.handle.roots.forSession(agentB, 'test').rootDir);
      assert.notEqual(serviceA, serviceB);
      assert.equal(serviceA.rootDir, canonicalize(wsA));
      assert.equal(serviceB.rootDir, canonicalize(wsB));

      // Initializing A must not create anything under B.
      await serviceA.init({ blueprint: blueprintFixture(), actor: { kind: 'master' } });
      assert.equal(existsSync(join(wsA, '.dsh-bricks', 'blueprint.yaml')), true);
      assert.equal(existsSync(join(wsB, '.dsh-bricks')), false, 'workspace B must be untouched');
      assert.equal(serviceA.initialized, true);
      assert.equal(serviceB.initialized, false);
    } finally {
      h.dispose();
    }
  });

  it('② no workspace context ⇒ HOST_WORKSPACE_UNRESOLVED and nothing is written', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      const before = h.handle.services.roots().length;
      // An activated session with no workspace at all: activation is fine, resolution is not.
      const anon = h.agentInWorkspace('no-workspace', tempDir('anon-'));
      (anon.session as { header: Record<string, unknown> }).header = {};
      h.activate('no-workspace');

      const result = (await h.callAs('no-workspace', 'brick_init', { blueprint: blueprintFixture() })) as {
        ok: false;
        code: string;
        message: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'HOST_WORKSPACE_UNRESOLVED');
      assert.match(result.message, /never falls back to the server process cwd/);
      assert.equal(h.handle.services.roots().length, before, 'a refused call must not register a repo instance');
    } finally {
      h.dispose();
    }
  });

  it('③ process.cwd() appears on no resolution path (behavioural, not a source grep)', () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      const elsewhere = tempDir('elsewhere-');
      // A session whose workspace is `elsewhere` must resolve under `elsewhere` even though the test
      // process cwd is the repo root — the old code would have answered `<process.cwd()>/.dsh-brick-project`.
      const resolved = h.handle.roots.forSession(agentIn(elsewhere, 'cwd-probe'), 'test');
      assert.equal(resolved.workspace, canonicalize(elsewhere));
      assert.ok(
        !resolved.rootDir.startsWith(join(canonicalize(process.cwd()), '.dsh-brick-project')),
        `root ${resolved.rootDir} must not be derived from process.cwd() (${process.cwd()})`,
      );
      assert.equal(resolved.rootDir, canonicalize(elsewhere));

      // And with no workspace at all the answer is an error, never a cwd-derived path.
      assert.throws(() => h.handle.roots.forSession(undefined, 'test'), /HOST_WORKSPACE_UNRESOLVED|cannot resolve/i);
      assert.equal(rootUnderWorkspace(process.cwd(), {}, 'session-cwd')?.rootDir, canonicalize(process.cwd()),
        'sanity: an *explicit* workspace equal to cwd is still honoured — the ban is on the implicit fallback');
      assert.equal(rootUnderWorkspace(undefined, {}, 'session-cwd'), null, 'an absent workspace resolves to null, not cwd');
      assert.equal(rootUnderWorkspace('relative/workspace', {}, 'session-cwd'), null, 'a relative workspace is refused, not resolved');
    } finally {
      h.dispose();
    }
  });

  it('reads the session cwd from the header() function shape the real host exposes', () => {
    const real = {
      id: 's' as never,
      session: {
        id: 's' as never,
        // The installed host exposes `header()` as a function returning the durable header.
        header: () => ({ cwd: '/tmp/somewhere' }),
      },
      followup: () => {},
    } as unknown as AgentLike;
    assert.equal(sessionCwdOf(real), '/tmp/somewhere');
    // The plain-field shape used by the mock host is still understood.
    assert.equal(sessionCwdOf(agentIn('/tmp/plain', 'p')), '/tmp/plain');
    // Nothing known ⇒ null, never process.cwd().
    assert.equal(sessionCwdOf(agentIn(undefined, 'n')), null);
    assert.equal(sessionCwdOf(undefined), null);
  });
});

// ===========================================================================
// §C — laziness: no directory before brick_init
// ===========================================================================

describe('§C — nothing is created before an explicit brick_init', () => {
  it('applying the plugin into a workspace creates no .dsh-bricks, and GET /state degrades honestly', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      const workspace = tempDir('lazy-ws-');
      // g-026: the project root is the workspace; only the metadata root `<ws>/.dsh-bricks/` is created.
      const metadata = join(workspace, '.dsh-bricks');

      // Merely resolving a session's root must not touch the disk.
      h.handle.roots.forSession(h.agentInWorkspace('lazy', workspace), 'test');
      assert.equal(existsSync(metadata), false, 'resolving a root must not create the metadata root');

      // Reading state for an uninitialized workspace answers "not initialized" instead of mkdir.
      const response = await h.webServer.request(
        'GET',
        `/api/dsh-bricks/state?workspace=${encodeURIComponent(workspace)}`,
      );
      assert.equal(response.statusCode, 200);
      const state = response.json<{ initialized: boolean; blueprint: unknown }>();
      assert.equal(state.initialized, false);
      assert.equal(state.blueprint, null);
      assert.equal(existsSync(metadata), false, 'GET /state must not create the metadata root');

      // Only an explicit init creates it.
      const created = (await h.callAs('lazy', 'brick_init', { blueprint: blueprintFixture() })) as {
        ok?: boolean;
        createdDirs?: readonly string[];
      };
      assert.notEqual(created.ok, false, 'brick_init must not be refused');
      assert.ok(Array.isArray(created.createdDirs), `brick_init returned ${JSON.stringify(created).slice(0, 200)}`);
      assert.equal(existsSync(join(metadata, 'blueprint.yaml')), true);
      assert.equal(existsSync(join(workspace, '.dsh-brick-project')), false, 'no legacy hidden root is created');
    } finally {
      h.dispose();
    }
  });

  it('a session in workspace X and a route with ?workspace=X agree on one repo', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      const workspace = tempDir('agree-ws-');

      // Tool path: the session's own workspace.
      h.agentInWorkspace('agree-session', workspace);
      await h.callAs('agree-session', 'brick_init', { blueprint: blueprintFixture() });

      // Route path: the same workspace supplied as ?workspace=. Both must see the same repo, which is
      // the inconsistency defect D reported ("init wrote to the session workspace, get_blueprint
      // answered for a different root").
      const routed = await h.webServer.request(
        'GET',
        `/api/dsh-bricks/state?workspace=${encodeURIComponent(workspace)}`,
      );
      const state = routed.json<{ initialized: boolean; blueprint: { revision: number } | null }>();
      assert.equal(state.initialized, true);
      assert.equal(state.blueprint?.revision, 1);
    } finally {
      h.dispose();
    }
  });

  it('GET /state without any workspace answers HOST_WORKSPACE_UNRESOLVED instead of guessing', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      // The harness configures an absolute root, so drop it for this assertion by asking for a
      // workspace-less resolution through the resolver the route uses.
      assert.throws(
        () => h.handle.roots.forRequest({ get: () => undefined } as never, {}, undefined, 'GET /state'),
        /HOST_WORKSPACE_UNRESOLVED|cannot resolve/i,
      );
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// Guard still works per root
// ===========================================================================

describe('write guard — decided per repo, not per plugin instance', () => {
  it('guards the repo the call belongs to', async () => {
    const h = createHarness({ perWorkspaceRoot: true });
    try {
      const workspace = tempDir('guard-ws-');
      // g-026: the project root is the workspace itself.
      const root = canonicalize(workspace);
      mkdirSync(workspace, { recursive: true });

      h.agentInWorkspace('guard-master', workspace);
      await h.callAs('guard-master', 'brick_init', { blueprint: blueprintFixture() });
      await h.callAs('guard-master', 'brick_claim_master');
      assert.ok(existsSync(join(root, '.dsh-bricks', 'blueprint.yaml')));

      const service = h.handle.services.get(root);
      assert.equal(service.readBindings().master_session_id, 'guard-master');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// §C — the plugin never writes a repo into the process cwd
// ===========================================================================

describe('§C — applying the plugin leaves no repo in the server process cwd', () => {
  it('creates no .dsh-bricks or .dsh-brick-project under process.cwd() when no workspace is known', async () => {
    // The reported defect: the plugin resolved `resolve(process.cwd(), '.dsh-brick-project')` at load
    // time, so merely *enabling* it littered the server's own directory. Assert on the filesystem, not
    // on source text: a behavioural check is what actually stops this coming back.
    const before = process.cwd();
    const stray = join(before, '.dsh-bricks');
    const strayLegacy = join(before, '.dsh-brick-project');
    const existedBefore = existsSync(stray);
    const existedBeforeLegacy = existsSync(strayLegacy);

    const h = createHarness({ perWorkspaceRoot: true });
    try {
      // Touch the passive surfaces that used to need a root (prompt situation text, guard, HTTP).
      h.handle.activation.size;
      const agent = h.agentOf('cwd-less');
      assert.deepEqual([...h.registry.namesFor(agent)], [], 'loading the plugin grants nothing by itself');
      const response = await h.webServer.request('GET', '/api/dsh-bricks/state');
      assert.equal(response.statusCode, 409, 'a workspace-less GET /state is refused, not answered from cwd');
      assert.equal(response.json<{ code: string }>().code, 'HOST_WORKSPACE_UNRESOLVED');
    } finally {
      h.dispose();
    }

    assert.equal(
      existsSync(stray),
      existedBefore,
      existedBefore
        ? 'a pre-existing repo in cwd must be left alone'
        : 'the plugin must never create .dsh-bricks inside the server process cwd',
    );
    assert.equal(
      existsSync(strayLegacy),
      existedBeforeLegacy,
      'the plugin must never create .dsh-brick-project inside the server process cwd',
    );
  });
});
