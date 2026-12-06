/**
 * `host/tests/dist-artifact.test.ts` — defect E: the **built artifact** must be usable.
 *
 * Every other suite imports TypeScript from `core/` and `host/`, so `import.meta.url` resolves to
 * the source tree and `core/script-templates/` is found by accident. The shipped plugin has no
 * source tree: `import.meta.url` is `dist/host.js`, so `core/scripts.ts` reads
 * `dist/script-templates/`, and when the build did not copy that directory `brick_init` fails with
 * `ENOENT ... dist/script-templates/scripts-runtime.js` (code `INTERNAL_ERROR`).
 *
 * That is exactly why the whole existing suite stayed green while the installed plugin could not
 * initialize anything. This file therefore boots the **real `dist/host.js`** and runs a genuine
 * `brick_init` into a temp directory, asserting the generated standalone scripts exist and are
 * non-empty.
 *
 * It also asserts the packaging contract (the templates directory is present with the same file set
 * as the source, and both `files` lists publish it), so a regression is caught by three independent
 * signals rather than one.
 *
 * Skipping policy: if `dist/host.js` has not been built this suite **fails**, not skips — a silently
 * skipped packaging regression is how defect E shipped in the first place.
 *
 * @module host/tests/dist-artifact
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { blueprintFixture } from './harness.ts';
import { MockAgentToolRegistry } from './mock-agent-tools.ts';
import { MockAgents, MockSkills, MockSystemPrompt, MockTools, MockWebServer, MockWorkspaceRegistry, makeContext, newContextNamespace, resetMockHost } from './mock-host.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const DIST = join(REPO_ROOT, 'dist');
const DIST_HOST = join(DIST, 'host.js');
const SOURCE_TEMPLATES = join(REPO_ROOT, 'core', 'script-templates');
const DIST_TEMPLATES = join(DIST, 'script-templates');

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-bricks-dist-'));
  tempDirs.push(dir);
  return dir;
}

/** File names in a directory (empty when it does not exist). */
function names(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .sort();
}

describe('defect E — the dist artifact carries its runtime template assets', () => {
  it('dist/host.js exists (the packaging suite must not silently skip)', () => {
    assert.equal(
      existsSync(DIST_HOST),
      true,
      `dist/host.js is missing; run "bash scripts/build-host.sh". A packaging regression must fail here, never skip.`,
    );
  });

  it('dist/script-templates/ has exactly the source template set (set equality, not a count)', () => {
    const source = names(SOURCE_TEMPLATES, '.js');
    const built = names(DIST_TEMPLATES, '.js');
    assert.ok(source.length > 0, 'sanity: the source template directory is not empty');
    assert.deepEqual(built, source, 'dist/script-templates/ must mirror core/script-templates/ exactly');
  });

  it('publishes script-templates in BOTH release manifests', () => {
    const distManifest = JSON.parse(readFileSync(join(DIST, 'package.json'), 'utf8')) as { files?: string[] };
    assert.ok(
      Array.isArray(distManifest.files) && distManifest.files.includes('script-templates'),
      `dist/package.json "files" must include "script-templates" (got ${JSON.stringify(distManifest.files)})`,
    );

    // The client build rewrites the same manifest; assert the source of that rewrite too, so the
    // check holds even before a client build has run.
    const clientScript = readFileSync(join(REPO_ROOT, 'scripts', 'build-client.sh'), 'utf8');
    assert.match(
      clientScript,
      /pkg\.files\s*=\s*\[[^\]]*"script-templates"/,
      'scripts/build-client.sh must include "script-templates" in pkg.files',
    );
  });

  it('runs brick_init through dist/host.js and generates all three standalone scripts', async () => {
    // Load the *built* module, so `import.meta.url` is inside dist/ exactly as in a real install.
    const built = (await import(pathToFileURL(DIST_HOST).href)) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => { dispose: () => void };
    };
    assert.equal(typeof built.apply, 'function', 'dist/host.js must export apply()');

    const tools = new MockTools();
    const agents = new MockAgents();
    const skills = new MockSkills();
    const systemPrompt = new MockSystemPrompt();
    const workspaces = new MockWorkspaceRegistry();
    const webServer = new MockWebServer();
    const registry = new MockAgentToolRegistry();
    agents.toolsFor = () => tools;
    agents.sharedFor = () => ({ systemPrompt, skills });
    resetMockHost();
    // Its own service/listener namespace, exactly as `createHarness` does: without one this raw
    // fixture would share `GLOBAL_SCOPE` with whatever else the process runs (g-015 att-006).
    const namespace = newContextNamespace();
    agents.namespace = namespace;

    const ctx = makeContext({
      tools,
      agents,
      workspaceRegistry: workspaces,
      systemPrompt,
      skills,
      webServer,
      services: {
        agentToolRegistryFactory: (defs: readonly import('../types.ts').ToolDefinition[]) => {
          for (const definition of defs) registry.register(definition);
          return registry;
        },
      },
    }, { namespace });

    // No absolute root and no sandbox policy: the deployed shape where the root comes from the
    // session workspace (defect D) — the same code path an installed plugin runs.
    const handle = built.apply(ctx, {});
    const workspace = tempDir();
    try {
      const agent = {
        id: 'dist-session' as never,
        session: { id: 'dist-session' as never, header: { cwd: workspace } },
        followup: () => {},
      };
      tools.bindScope('agent:dist-session', agent as never);
      // Activate the session exactly as the host does (a successful `skill` load).
      const { emitToolResult } = await import('./mock-host.ts');
      emitToolResult({ name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent: agent as never }, { name: 'dsh-bricks-master' });

      const result = (await tools.execute('agent:dist-session', 'brick_init', { blueprint: blueprintFixture() }, { agent: agent as never })) as {
        ok?: boolean;
        code?: string;
        message?: string;
        createdFiles?: readonly string[];
      };

      assert.notEqual(
        result.ok,
        false,
        `brick_init through dist/host.js failed: ${result.code ?? ''} ${result.message ?? JSON.stringify(result).slice(0, 400)}`,
      );

      const scripts = join(workspace, '.dsh-brick-project', 'scripts');
      for (const name of ['verify.mjs', 'integrate.mjs', 'install-git-hooks.mjs']) {
        const file = join(scripts, name);
        assert.equal(existsSync(file), true, `${name} must be generated by brick_init`);
        assert.ok(statSync(file).size > 0, `${name} must be non-empty`);
      }
      // The generated verify script must at least be parseable by Node (it is ESM with a shebang).
      execFileSync(process.execPath, ['--check', join(scripts, 'verify.mjs')], { stdio: 'pipe' });
      execFileSync(process.execPath, ['--check', join(scripts, 'integrate.mjs')], { stdio: 'pipe' });
    } finally {
      handle.dispose();
    }
  });

  it('would have caught the defect: with the template directory hidden, brick_init fails loudly', async () => {
    // A negative control run entirely inside a copy of dist/, so the real build is never mutated:
    // without `script-templates/` the same call must fail with an ENOENT-shaped error.
    const sandbox = tempDir();
    const fakeDist = join(sandbox, 'dist');
    execFileSync('cp', ['-r', DIST, fakeDist], { stdio: 'pipe' });
    rmSync(join(fakeDist, 'script-templates'), { recursive: true, force: true });

    const built = (await import(`${pathToFileURL(join(fakeDist, 'host.js')).href}?defect-e-negative=1`)) as {
      apply: (ctx: unknown, config?: Record<string, unknown>) => { dispose: () => void };
    };

    const tools = new MockTools();
    const agents = new MockAgents();
    const skills = new MockSkills();
    const systemPrompt = new MockSystemPrompt();
    const registry = new MockAgentToolRegistry();
    agents.toolsFor = () => tools;
    agents.sharedFor = () => ({ systemPrompt, skills });
    resetMockHost();
    const negativeNamespace = newContextNamespace();
    agents.namespace = negativeNamespace;
    const ctx = makeContext({
      tools,
      agents,
      workspaceRegistry: new MockWorkspaceRegistry(),
      systemPrompt,
      skills,
      services: {
        agentToolRegistryFactory: (defs: readonly import('../types.ts').ToolDefinition[]) => {
          for (const definition of defs) registry.register(definition);
          return registry;
        },
      },
    }, { namespace: negativeNamespace });
    const handle = built.apply(ctx, {});
    const workspace = tempDir();
    try {
      const agent = {
        id: 'negative-session' as never,
        session: { id: 'negative-session' as never, header: { cwd: workspace } },
        followup: () => {},
      };
      tools.bindScope('agent:negative-session', agent as never);
      const { emitToolResult } = await import('./mock-host.ts');
      emitToolResult({ name: 'skill', arguments: { name: 'dsh-bricks-master' }, agent: agent as never }, { name: 'dsh-bricks-master' });

      const result = (await tools.execute('agent:negative-session', 'brick_init', { blueprint: blueprintFixture() }, { agent: agent as never })) as {
        ok?: boolean;
        code?: string;
        message?: string;
      };
      assert.equal(result.ok, false, 'without dist/script-templates the init must fail (this is defect E)');
      assert.match(String(result.message), /script-templates|ENOENT/, `expected an ENOENT about script-templates, got ${result.message}`);
    } finally {
      handle.dispose();
    }
  });
});
