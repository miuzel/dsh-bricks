/**
 * g-036 — lock upgrade (rebase) and `build` passthrough in the host layer.
 *
 * The core API gained `IntegrateOptions.acceptHead` (an explicit lock upgrade: a brick whose
 * sub-repo HEAD moved is accepted through the HEAD gate and the new lock records the delivered
 * commit; every other gate still applies) and already had `build: false`. This suite proves the
 * capability reaches the tool layer: `BricksService.integrate()` passes both through, the
 * `brick_integrate` tool accepts `accept_head` / `build`, the schema describes them, the tool's
 * result and the audit event expose the rebase facts, and parameter validation matches the schema.
 *
 * A stub service records the exact options the tool hands to `service.integrate`, so a missing
 * passthrough or a silently-dropped argument fails here instead of hiding behind a passing
 * integration.
 *
 * @module host/tests/g036-integrate-upgrade
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { initStructure, readBlueprintYaml } from '../../core/storage.ts';
import { readEvents } from '../../core/events.ts';
import type { Blueprint } from '../../core/model.ts';
import type { IntegrateOptions, IntegrateResult } from '../../core/integrate.ts';
import type { BricksServiceEvent } from '../service.ts';
import type { Context, ToolDefinition, ToolRunContext } from '../types.ts';
import { createToolRegistry } from '../tools.ts';

const SKIP_NO_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return false;
  } catch {
    return 'git unavailable';
  }
})();

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
};

function git(dir: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
}

const roots: string[] = [];
after(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeTree(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function initRepo(dir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  writeTree(dir, files);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '--quiet', '--no-gpg-sign', '-m', 'init']);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

/** One minimal project: one `git-archive` brick at `ready`, lock seeded at its HEAD. */
function project(): { root: string; head: string; advance: () => string } {
  const root = makeRoot('dsh-bricks-g036-host-');
  const head = initRepo(join(root, 'bricks/foundation'), { 'index.mjs': 'export const bus = 1;\n' });
  const blueprint: Blueprint = {
    schema_version: 1,
    revision: 1,
    structure: { id: 'acme', title: 'ACME', version: '0.1.0' },
    layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
    bricks: [
      {
        id: 'foundation',
        title: 'Foundation',
        layer: 'L0',
        kind: 'local',
        path: 'bricks/foundation',
        version: '0.1.0',
        status: 'ready',
        delivery: { mode: 'git-archive', mount_to: 'integration/vendor/foundation' },
      },
    ],
    siblings: [],
    contracts: [],
    edges: [],
  } as Blueprint;
  initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
  seedState(root, { foundation: head });
  const advance = (): string => {
    writeTree(join(root, 'bricks/foundation'), { 'index.mjs': 'export const bus = 2;\n' });
    git(join(root, 'bricks/foundation'), ['add', '-A']);
    git(join(root, 'bricks/foundation'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'deliver v2']);
    return git(join(root, 'bricks/foundation'), ['rev-parse', 'HEAD']).trim();
  };
  return { root, head, advance };
}

/** Bind the stub Master session and seed the lock with the given commits. */
function seedState(root: string, commits: Record<string, string>): void {
  writeTree(root, {
    '.dsh-bricks/.dsh-brick/runtime/bindings.json': `${JSON.stringify({ master_session_id: 'stub-session', bricks: {} }, null, 2)}\n`,
    '.dsh-bricks/bricks.lock.json': `${JSON.stringify(
      { schema_version: 1, bricks: Object.fromEntries(Object.entries(commits).map(([id, commit]) => [id, { commit }])) },
      null,
      2,
    )}\n`,
  });
}

function eventsOf(root: string): { type: string; payload?: Record<string, unknown> }[] {
  const file = join(root, '.dsh-bricks/.dsh-brick/events.jsonl');
  if (!existsSync(file)) return [];
  return readEvents({ file }) as unknown as { type: string; payload?: Record<string, unknown> }[];
}

interface StubCall {
  readonly options: Record<string, unknown>;
}

interface StubService {
  integrate: (options: Record<string, unknown>) => Promise<unknown>;
  brickForSupervisorSession?: (sessionId: string) => unknown;
  readBindings: () => { master_session_id: string | null };
}

function toolFor(service: StubService, rootDir = '/tmp/stub-root'): ToolDefinition {
  const resolved = { rootDir, workspace: rootDir, source: 'configured' };
  const deps = {
    ctx: {} as Context,
    services: { get: () => service },
    roots: { forSession: () => resolved },
    orchestratorFor: () => ({}),
    activation: { isActivated: () => true },
    newSessionId: () => 'stub-session',
  };
  const registry = createToolRegistry(deps as never);
  const tool = registry.find((t) => t.name === 'brick_integrate');
  assert.ok(tool, 'brick_integrate must be registered');
  return tool;
}

function execAt(cwd: string): ToolRunContext {
  return { agent: { id: 'stub-session', session: { id: 'stub-session', header: { cwd } } } } as unknown as ToolRunContext;
}
const stubExec = execAt('/tmp/stub-root');

// ---------------------------------------------------------------------------
// 1. Schema + description
// ---------------------------------------------------------------------------

describe('g-036: brick_integrate tool schema and description', () => {
  it('declares accept_head and build as booleans and describes their semantics', () => {
    const stub = { integrate: async () => ({ ok: true }), readBindings: () => ({ master_session_id: 'stub-session' }), brickForSupervisorSession: () => null };
    const tool = toolFor(stub);
    const props = ((tool.parameters['properties'] ?? {}) as Record<string, Record<string, unknown>>);
    assert.equal(props['accept_head']?.['type'], 'boolean');
    assert.equal(props['build']?.['type'], 'boolean');
    assert.equal(props['sibling_mode']?.['type'], 'string');
    assert.equal(props['release']?.['type'], 'boolean');
    const desc = tool.description;
    assert.match(desc, /SUBREPO_HEAD_MISMATCH/);
    assert.match(desc, /accept_head: true/);
    assert.match(desc, /lockRebased/);
    assert.match(desc, /NEVER hand-edit bricks\.lock\.json/);
    assert.match(desc, /build: false/);
    assert.match(desc, /frozen .*never built/i);
    // The g-035 semantics the description must keep saying.
    assert.match(desc, /NEVER run/);
    assert.match(desc, /CROSS_BUILD_DEPENDENCY/);
  });

  it('prompt assets and DESIGN.md document the lock-upgrade flow and forbid hand-editing the lock', () => {
    const repoRoot = join(import.meta.dirname, '..', '..');
    const skill = readFileSync(join(repoRoot, 'prompts/master-skill.md'), 'utf8');
    assert.match(skill, /accept_head: true/);
    assert.match(skill, /禁止手改 `bricks\.lock\.json`/);
    assert.match(skill, /SUBREPO_HEAD_MISMATCH/);
    assert.match(skill, /lockRebased/);
    assert.match(skill, /build: false/);
    assert.match(skill, /frozen/);
    const design = readFileSync(join(repoRoot, 'DESIGN.md'), 'utf8');
    assert.match(design, /升级锁/);
    assert.match(design, /accept_head: true/);
    assert.match(design, /禁止手改 `bricks\.lock\.json`/);
    assert.match(design, /lockRebased/);
    assert.match(design, /build: false/);
  });
});

// ---------------------------------------------------------------------------
// 2. Parameter validation + passthrough (stub service)
// ---------------------------------------------------------------------------

describe('g-036: brick_integrate argument validation and passthrough', () => {
  it('passes accept_head and build through to service.integrate only when supplied', async () => {
    const calls: StubCall[] = [];
    const stub = {
      integrate: async (options: Record<string, unknown>) => {
        calls.push({ options });
        return { ok: true, lockRebased: [] };
      },
      readBindings: () => ({ master_session_id: 'stub-session' }),
      brickForSupervisorSession: () => null,
    };
    const tool = toolFor(stub, '/tmp/stub-root');
    // (the stub service is bound to the calling session so the tool's entitlement gate passes)
    await tool.execute({}, stubExec);
    await tool.execute({ accept_head: true, build: false }, stubExec);
    await tool.execute({ accept_head: false, build: true }, stubExec);
    await tool.execute({ sibling_mode: 'live', release: true }, stubExec);

    assert.deepEqual(calls[0]!.options, { siblingMode: 'mock', release: false });
    assert.deepEqual(calls[1]!.options, { siblingMode: 'mock', release: false, acceptHead: true, build: false });
    // Explicit false/true stay explicit: build: true is a deliberate choice the core must see.
    assert.deepEqual(calls[2]!.options, { siblingMode: 'mock', release: false, build: true });
    assert.deepEqual(calls[3]!.options, { siblingMode: 'live', release: true });
  });

  it('ignores values that do not match the schema types (accept_head: "yes" / build: 1 are not booleans)', async () => {
    const calls: StubCall[] = [];
    const stub = {
      integrate: async (options: Record<string, unknown>) => {
        calls.push({ options });
        return { ok: true, lockRebased: [] };
      },
      readBindings: () => ({ master_session_id: 'stub-session' }),
      brickForSupervisorSession: () => null,
    };
    const tool = toolFor(stub);
    await tool.execute({ accept_head: 'yes', build: 1 }, stubExec);
    assert.deepEqual(calls[0]!.options, { siblingMode: 'mock', release: false });
  });
});

// ---------------------------------------------------------------------------
// 3. Service passthrough (real service + real core integration)
// ---------------------------------------------------------------------------

describe('g-036: BricksService.integrate passthrough and tool result', { skip: SKIP_NO_GIT }, () => {
  async function bindService(root: string): Promise<{
    service: {
      integrate: (o: Record<string, unknown>) => Promise<IntegrateResult>;
      subscribe: (l: (e: BricksServiceEvent) => void) => () => void;
    };
    events: BricksServiceEvent[];
  }> {
    const { BricksService } = await import('../service.ts');
    const service = new BricksService({ rootDir: root } as never) as unknown as {
      integrate: (o: Record<string, unknown>) => Promise<IntegrateResult>;
      subscribe: (l: (e: BricksServiceEvent) => void) => () => void;
    };
    const events: BricksServiceEvent[] = [];
    service.subscribe((e) => events.push(e));
    return { service, events };
  }

  it('brick_integrate without accept_head still refuses SUBREPO_HEAD_MISMATCH (default unchanged)', async () => {
    const { root, head, advance } = project();
    const newHead = advance();
    const { service } = await bindService(root);
    const tool = toolFor(service as unknown as StubService, root);
    const result = (await tool.execute({}, execAt(root))) as IntegrateResult;
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.code === 'SUBREPO_HEAD_MISMATCH' && f.subject === 'foundation'), JSON.stringify(result.failures));
    assert.deepEqual(result.lockRebased, []);
    // Zero side effects: lock bytes unchanged, no integration event, nothing mounted.
    const lockText = readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8');
    assert.equal((JSON.parse(lockText) as { bricks: { foundation: { commit: string } } }).bricks.foundation.commit, head);
    assert.equal(existsSync(join(root, 'integration/vendor')), false);
    assert.equal(eventsOf(root).some((e) => e.type === 'integration.executed'), false);
    assert.notEqual(newHead, head);
  });

  it('brick_integrate { accept_head: true } upgrades the lock, exposes lockRebased, and emits the rebase on state/changed', async () => {
    const { root, head, advance } = project();
    const newHead = advance();
    const { service, events } = await bindService(root);
    const tool = toolFor(service as unknown as StubService, root);
    const result = (await tool.execute({ accept_head: true }, execAt(root))) as IntegrateResult;
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.deepEqual(result.lockRebased.map((r) => ({ ...r })), [{ brickId: 'foundation', from: head, to: newHead }]);
    assert.match(result.summary, /1 lock commit\(s\) rebased/);
    const lock = JSON.parse(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8')) as {
      bricks: { foundation: { commit: string } };
    };
    assert.equal(lock.bricks.foundation.commit, newHead);
    // The tool's rendered text carries the rebase facts to the caller.
    const rendered = tool.output.render({}, result).map((b) => (b.type === 'text' ? b.text : '')).join('');
    assert.match(rendered, /"lockRebased"/);
    assert.match(rendered, new RegExp(newHead));
    // The durable audit event records the parameter and the rebase.
    const executed = eventsOf(root).filter((e) => e.type === 'integration.executed');
    assert.equal(executed.length, 1);
    assert.equal(executed[0]!.payload?.['accept_head'], true);
    assert.deepEqual(executed[0]!.payload?.['lock_rebased'], [{ brick_id: 'foundation', from: head, to: newHead }]);
    // The live state event carries the rebase summary.
    const changed = events.filter((e) => e.type === 'state/changed' && e.payload['op'] === 'integrate');
    assert.equal(changed.length, 1);
    assert.equal(changed[0]!.payload['ok'], true);
    assert.equal(changed[0]!.payload['acceptHead'], true);
    assert.deepEqual(changed[0]!.payload['lockRebased'], [{ brickId: 'foundation', from: head, to: newHead }]);
  });

  it('service.integrate({ build: false }) skips a recompilable build_cmd and records build_ran: false', async () => {
    const root = makeRoot('dsh-bricks-g036-build-');
    // recompilable: build.mjs would overwrite dist with `built`; the committed dist says `committed`.
    const head = initRepo(join(root, 'bricks/engine'), {
      'build.mjs': `import { writeFileSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/index.mjs', 'export const builtMarker = true;\\n');
`,
      'dist/index.mjs': 'export const committedMarker = true;\n',
      // The committed dist must NOT carry this marker: it is written only by build.mjs, so the
      // mounted bytes prove which path ran (build: true → marker; build: false → "committed").
    });
    const blueprint: Blueprint = {
      schema_version: 1,
      revision: 1,
      structure: { id: 'acme', title: 'ACME', version: '0.1.0' },
      layers: [{ id: 'L0', level: 0, title: 'Foundation' }],
      bricks: [
        {
          id: 'engine',
          title: 'Engine',
          layer: 'L0',
          kind: 'local',
          path: 'bricks/engine',
          version: '0.1.0',
          status: 'ready',
          delivery: {
            mode: 'dist-extract',
            build: 'recompilable',
            build_cmd: 'node build.mjs',
            extract_from: 'dist/**',
            mount_to: 'integration/vendor/engine',
          },
        },
      ],
      siblings: [],
      contracts: [],
      edges: [],
    } as Blueprint;
    initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
    seedState(root, { engine: head });

    const { service } = await bindService(root);
    const tool = toolFor(service as unknown as StubService, root);
    const result = (await tool.execute({ build: false }, execAt(root))) as IntegrateResult;
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const engine = result.bricks.find((b) => b.brickId === 'engine')!;
    assert.equal(engine.deliveryBuild, 'recompilable');
    assert.equal(engine.buildRan, false, 'build: false reaches the core through the tool');
    const mounted = await import(`file://${join(root, 'integration/vendor/engine/index.mjs')}?skip=1`);
    assert.equal(mounted['builtMarker'], undefined, 'build: false must mount the committed dist, not a rebuilt one');
    assert.equal(mounted['committedMarker'], true);
    const lock = JSON.parse(readFileSync(join(root, '.dsh-bricks/bricks.lock.json'), 'utf8')) as {
      bricks: { engine: { build_ran: boolean } };
    };
    assert.equal(lock.bricks.engine.build_ran, false);
    const executed = eventsOf(root).filter((e) => e.type === 'integration.executed');
    assert.equal(executed[0]!.payload?.['build'], false);
    assert.equal(executed[0]!.payload?.['accept_head'], false);

    // Control: with build: true (default) the same project rebuilds and mounts the built artifact.
    const rebuilt = (await tool.execute({ build: true }, execAt(root))) as IntegrateResult;
    assert.equal(rebuilt.ok, true, JSON.stringify(rebuilt.failures));
    assert.equal(rebuilt.bricks.find((b) => b.brickId === 'engine')!.buildRan, true);
    // Clean the ESM cache so the rebuilt tree is read fresh.
    const mountedBuilt = await import(`file://${join(root, 'integration/vendor/engine/index.mjs')}?rebuilt=1`);
    assert.equal(mountedBuilt['builtMarker'], true, 'build: true rebuilds from src and mounts the built artifact');
  });
});

// keep imports honest for types only used in annotations
void ({} as IntegrateOptions);
void readBlueprintYaml;
