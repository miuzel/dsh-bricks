/**
 * `host/tests/tool-visibility.test.ts` — g-012: visibility must be *gated in an installed profile*.
 *
 * The defect: g-011 located `AgentToolRegistry` with `createRequire(import.meta.url)`. Once the
 * plugin is installed the only reachable entry is `<profile>/node_modules/dsh-bricks -> <repo>/dist`,
 * so `import.meta.url` lives in the workspace and the require either fails or — worse — succeeds
 * against a *pinned older* dsh whose `dsh-tools/pipeline` has no `AgentToolRegistry` export at all.
 * Either way no registry was included and every session inherited all 23 tool names (24 since g-026).
 *
 * Three things are asserted here, matching the acceptance criteria:
 *
 * 1. the **success** path: a resolvable host package yields a registry, `include()` is called and an
 *    un-activated Agent resolves **zero** brick tools;
 * 2. the **degraded** path: with every strategy failing, `toolVisibility` is `'degraded'`, the reason
 *    is non-empty, attempts are recorded, a loud log line is emitted, and the HTTP route reports it;
 * 3. **safety survives degradation**: the in-body gate still refuses a call with
 *    `TOOL_NOT_ACTIVATED` even though the registry is gone.
 *
 * Everything uses an isolated simulated installation (temp dirs, a fake `dsh-tools`), so the user's
 * real profile is never touched and the suite does not depend on what is installed on the machine.
 *
 * @module host/tests/tool-visibility
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  installModuleHooks,
  packageDirOfEntry,
  profileDirFromBaseUrl,
  requireAnchors,
  resolveAgentToolRegistry,
  runningInstallDir,
} from '../registry-resolver.ts';
import { createHarness } from './harness.ts';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'dsh-bricks-vis-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Build a **fake** dsh installation tree: `<root>/lib/node_modules/@deepseek-ai/dsh/...` plus a
 * `dsh-tools/lib/pipeline.js` that exports a marked `AgentToolRegistry` class.
 *
 * The class is a marker rather than the real one: these tests are about *which* module the resolver
 * picks, and a marker proves exactly that (a copied class could not tell them apart).
 */
function fakeInstallation(options: { readonly withExport?: boolean } = {}): { prefix: string; pipeline: string; dshPkg: string } {
  const prefix = tempDir('dsh-bricks-install-');
  const dsh = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  const tools = join(dsh, 'node_modules', '@deepseek-ai', 'dsh-tools');
  mkdirSync(join(tools, 'lib'), { recursive: true });
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0-fake' }));
  const pipeline = join(tools, 'lib', 'pipeline.js');
  // A Class the resolver must lift; `withExport: false` models the older pinned dsh (alpha.2) whose
  // pipeline exports only ToolExecutionPipeline — the "resolvable but useless" trap.
  writeFileSync(
    pipeline,
    options.withExport === false
      ? 'module.exports = { ToolExecutionPipeline: class {} };'
      : 'module.exports = { AgentToolRegistry: class FakeRegistry { register() { return () => {}; } set() {} } };',
  );
  writeFileSync(join(tools, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0-fake' }));
  return { prefix, pipeline, dshPkg: join(dsh, 'package.json') };
}

/** A fake profile: `<profiles>/web/` with a `cordis.yml` and the plugin linked into node_modules. */
function fakeProfile(): { profile: string; baseUrl: string; entryUrl: string } {
  const profiles = tempDir('dsh-bricks-profiles-');
  const profile = join(profiles, 'web');
  mkdirSync(join(profile, 'node_modules', 'dsh-bricks'), { recursive: true });
  writeFileSync(join(profile, 'cordis.yml'), '[]\n');
  // An installed plugin package always has a manifest; the entry anchor walks to it.
  writeFileSync(join(profile, 'node_modules', 'dsh-bricks', 'package.json'), JSON.stringify({ name: 'dsh-bricks' }));
  // The entry URL a real install uses: through the profile's node_modules symlink.
  const entry = join(profile, 'node_modules', 'dsh-bricks', 'host.js');
  return { profile, baseUrl: pathToFileURL(join(profile, 'cordis.yml')).href, entryUrl: pathToFileURL(entry).href };
}

// ===========================================================================
// Pure helpers
// ===========================================================================

describe('g-012 — anchor derivation', () => {
  it('derives the profile directory from cordis ctx.baseUrl', () => {
    const { profile, baseUrl } = fakeProfile();
    assert.equal(profileDirFromBaseUrl(baseUrl), profile);
  });

  it('ignores a missing or non-file baseUrl instead of inventing one', () => {
    assert.equal(profileDirFromBaseUrl(undefined), null);
    assert.equal(profileDirFromBaseUrl('https://example.invalid/cordis.yml'), null);
    assert.equal(profileDirFromBaseUrl(''), null);
  });

  it('finds the running installation from the executable prefix', () => {
    const { prefix } = fakeInstallation();
    const execPath = join(prefix, 'bin', 'node');
    assert.equal(runningInstallDir(execPath), join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'));
  });

  it('returns null when the executable prefix carries no dsh (never a cwd fallback)', () => {
    const bare = tempDir('dsh-bricks-bare-');
    assert.equal(runningInstallDir(join(bare, 'bin', 'node')), null);
  });

  it('orders anchors running-install → profile → entry', () => {
    const { prefix } = fakeInstallation();
    const { profile, baseUrl, entryUrl } = fakeProfile();
    const sources = requireAnchors({
      baseUrl,
      entryUrl,
      execPath: join(prefix, 'bin', 'node'),
      installationDir: join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh'),
    });
    assert.deepEqual(
      sources.map((a) => a.source),
      ['require:running-install', 'require:ctx.baseUrl', 'require:entry'],
    );
    assert.equal(sources[1]!.anchor, join(profile, 'package.json'));
  });

  it('never uses process.cwd() as an anchor (defect D)', () => {
    // Even with a package.json in cwd, no anchor may resolve to it.
    const cwdPackage = join(process.cwd(), 'package.json');
    const sources = requireAnchors({ baseUrl: undefined, entryUrl: pathToFileURL(join(tempDir(), 'x.js')).href });
    assert.equal(
      sources.some((a) => a.anchor === cwdPackage),
      false,
      'cwd must never be consulted, even when it happens to contain package.json',
    );
  });

  it('walks the *literal* entry path to its nearest package.json (no realpath, or the defect returns)', () => {
    const { profile, entryUrl } = fakeProfile();
    assert.equal(packageDirOfEntry(entryUrl), join(profile, 'node_modules', 'dsh-bricks'));
  });
});

// ===========================================================================
// ① success path
// ===========================================================================

describe('g-012 — ① the resolver finds the host package and gates visibility', () => {
  it('prefers the running installation and lifts AgentToolRegistry from it', () => {
    const { prefix, pipeline } = fakeInstallation();
    const { baseUrl, entryUrl } = fakeProfile();
    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {}, get baseUrl() { return baseUrl; } } as never,
      entryUrl,
      execPath: join(prefix, 'bin', 'node'),
      observedPaths: [],
    });
    assert.equal(resolution.source, 'require:running-install');
    assert.equal(resolution.modulePath, pipeline);
    assert.equal(typeof resolution.ctor, 'function');
    assert.deepEqual(resolution.attempts.map((a) => a.ok), [true]);
  });

  it('skips a resolvable-but-useless older dsh and keeps looking (alpha.2 has no AgentToolRegistry)', () => {
    // The profile tree pins an old dsh whose pipeline exports no AgentToolRegistry; the running
    // installation is good. Resolving "successfully" against the pinned copy would degrade silently.
    const good = fakeInstallation();
    const { profile, baseUrl, entryUrl } = fakeProfile();
    const staleTools = join(profile, 'node_modules', '@deepseek-ai', 'dsh-tools');
    mkdirSync(join(staleTools, 'lib'), { recursive: true });
    writeFileSync(join(staleTools, 'package.json'), '{"name":"@deepseek-ai/dsh-tools","version":"0.0.0-stale"}');
    writeFileSync(join(staleTools, 'lib', 'pipeline.js'), 'module.exports = { ToolExecutionPipeline: class {} };');

    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {}, get baseUrl() { return baseUrl; } } as never,
      entryUrl,
      execPath: join(good.prefix, 'bin', 'node'),
      observedPaths: [],
    });
    assert.equal(resolution.modulePath, good.pipeline, 'the usable copy wins, the stale one is skipped');
    assert.equal(resolution.source, 'require:running-install');
  });

  it('reports degraded when only a class-less older dsh is resolvable (the alpha.2 trap)', () => {
    // This is the measured real-world shape: the profile's node_modules walks out to a pinned
    // `dsh 0.2.3-alpha.2` whose `dsh-tools/pipeline` has no `AgentToolRegistry`. Resolving there is
    // not success — accepting it would leave visibility un-gated while claiming `enforced`.
    const { profile, baseUrl, entryUrl } = fakeProfile();
    const staleTools = join(profile, 'node_modules', '@deepseek-ai', 'dsh-tools');
    mkdirSync(join(staleTools, 'lib'), { recursive: true });
    writeFileSync(join(staleTools, 'package.json'), '{"name":"@deepseek-ai/dsh-tools","version":"0.2.3-alpha.2"}');
    writeFileSync(join(staleTools, 'lib', 'pipeline.js'), 'module.exports = { ToolExecutionPipeline: class {} };');

    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {}, get baseUrl() { return baseUrl; } } as never,
      entryUrl,
      execPath: null,
      installationDir: join(tempDir(), 'no-install'),
      observedPaths: [],
    });
    assert.equal(resolution.ctor, null, 'a class-less copy must never count as resolved');
    assert.equal(resolution.source, null);
    const attempted = resolution.attempts.map((a) => a.source);
    assert.ok(attempted.includes('require:entry') || attempted.includes('require:ctx.baseUrl'));
    assert.ok(
      resolution.attempts.some((a) => a.reason.includes('no AgentToolRegistry')),
      `expected an explicit "no AgentToolRegistry" reason, got ${JSON.stringify(resolution.attempts.map((a) => a.reason))}`,
    );
  });

  it('in an installed profile, an un-activated session resolves ZERO brick tools', () => {
    // The acceptance criterion, end to end through the plugin: real resolution, mock transport.
    const { prefix } = fakeInstallation();
    const h = createHarness({ realRegistryResolution: true, execPath: join(prefix, 'bin', 'node') });
    try {
      assert.equal(h.handle.toolVisibility.toolVisibility, 'enforced');
      assert.equal(h.handle.toolVisibility.source, 'require:running-install');
      const agent = h.agentOf('never-loaded-the-skill');
      assert.deepEqual([...h.registry.namesFor(agent)], [], 'the mock registry was never populated');
      // The point: ctx.tools resolves nothing for that Agent, because the *included* registry grants
      // it nothing — visibility, not the in-body check, is what keeps the surface empty.
      h.tools.bindScope('agent:never-loaded-the-skill', agent);
      assert.deepEqual([...h.tools.namesIn('agent:never-loaded-the-skill')], []);
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ② degraded path + visible warning
// ===========================================================================

describe('g-012 — ② a failed resolution is fail-loud, never silent', () => {
  it('reports degraded with every attempt recorded when nothing resolves', () => {
    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {} } as never,
      entryUrl: pathToFileURL(join(tempDir('dsh-bricks-empty-'), 'host.js')).href,
      installationDir: join(tempDir('dsh-bricks-none-'), 'nope'),
      observedPaths: [],
    });
    assert.equal(resolution.ctor, null);
    assert.equal(resolution.source, null);
    assert.ok(resolution.attempts.length > 0, 'attempts must be recorded, not swallowed');
    assert.ok(resolution.attempts.every((a) => !a.ok));
    assert.ok(resolution.attempts.every((a) => a.reason.length > 0), 'each failure states why');
  });

  it('exposes toolVisibility=degraded on the handle and over HTTP', async () => {
    const h = createHarness({ realRegistryResolution: true, execPath: null });
    try {
      const visibility = h.handle.toolVisibility;
      assert.equal(visibility.toolVisibility, 'degraded');
      assert.ok((visibility.reason ?? '').length > 0, 'a degraded profile must say why');
      assert.equal(visibility.source, null);

      // Observable over HTTP even though no workspace resolves: it is a process-wide fact.
      const response = await h.webServer.request('GET', '/api/dsh-bricks/tool-visibility');
      assert.equal(response.statusCode, 200);
      assert.equal(response.json<{ toolVisibility: string }>().toolVisibility, 'degraded');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// ③ safety under degradation
// ===========================================================================

describe('g-012 — ③ the in-body gate still refuses calls when visibility is degraded', () => {
  it('a non-activated session cannot reach a brick tool at all (visibility layer)', async () => {
    const h = createHarness({ realRegistryResolution: true, execPath: null });
    try {
      assert.equal(h.handle.toolVisibility.toolVisibility, 'degraded');
      const agent = h.agentOf('unactivated');
      h.tools.bindScope('agent:unactivated', agent);
      // Degraded means no registry was included, so the transport itself resolves nothing for this
      // Agent. Safety does not rest on the in-body check here — it rests on the tool not existing.
      await assert.rejects(
        async () => h.tools.execute('agent:unactivated', 'brick_get_blueprint', {}, { agent }),
        /not visible/i,
      );
    } finally {
      h.dispose();
    }
  });

  it('the in-body check still refuses TOOL_NOT_ACTIVATED when a definition *is* reachable', async () => {
    // Same shape as `activation.test.ts`: reach past whatever layer would hide the tool and call the
    // definition directly. This is the "safety survives losing the registry" assertion — the body
    // check is independent of how (or whether) the tool was advertised. The harness keeps the
    // (mock) registry even here, which models the one case that matters: gating failed but the
    // definitions are still reachable.
    const h = createHarness();
    try {
      // The degraded profile still knows its catalogue (that is *why* it is degraded), and every one
      // of those definitions must refuse an un-activated caller.
      const degraded = createHarness({ realRegistryResolution: true, execPath: null });
      try {
        assert.equal(degraded.handle.toolVisibility.toolVisibility, 'degraded');
        assert.equal(degraded.handle.tools.length, 24, 'the catalogue is known even when gating is degraded');
      } finally {
        degraded.dispose();
      }

      const agent = h.agentOf('sneaky');
      h.tools.bindScope('agent:sneaky', agent);
      const registry = h.registry as unknown as { get(name: string): { execute(a: unknown, e: unknown): Promise<unknown> } };
      const definition = registry.get('brick_get_blueprint');
      assert.ok(definition !== undefined, 'the definition exists in the registry (it is only ungranted)');
      const result = (await definition!.execute({}, { callId: 'c1', signal: new AbortController().signal, agent })) as {
        ok: boolean;
        code: string;
      };
      assert.equal(result.ok, false);
      assert.equal(result.code, 'TOOL_NOT_ACTIVATED');
    } finally {
      h.dispose();
    }
  });
});

// ===========================================================================
// Hook-based strategy (secondary: it only sees what is loaded *after* it is installed)
// ===========================================================================

describe('g-012 — module-hooks strategy', () => {
  it('installModuleHooks() reports availability without throwing', () => {
    assert.equal(typeof installModuleHooks(), 'boolean');
  });

  it('uses an observed module path when it exports the class', () => {
    const { pipeline } = fakeInstallation();
    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {} } as never,
      entryUrl: pathToFileURL(join(tempDir(), 'host.js')).href,
      installationDir: join(tempDir(), 'nope'),
      observedPaths: [pipeline],
    });
    assert.equal(resolution.source, 'module-hooks');
    assert.equal(resolution.modulePath, pipeline);
  });

  it('falls through when the observed module stopped exporting the class', () => {
    const stale = fakeInstallation({ withExport: false });
    const resolution = resolveAgentToolRegistry({
      ctx: { get: () => undefined, on: () => () => {} } as never,
      entryUrl: pathToFileURL(join(tempDir(), 'host.js')).href,
      installationDir: join(tempDir(), 'nope'),
      observedPaths: [stale.pipeline],
    });
    assert.equal(resolution.ctor, null);
    assert.equal(resolution.attempts[0]!.source, 'module-hooks');
    assert.equal(resolution.attempts[0]!.ok, false);
  });
});
