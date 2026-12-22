#!/usr/bin/env node
/**
 * `scripts/probe-guide-hint.mjs` — the g-022 acceptance scene, re-runnable.
 *
 * The scene the owner cares about: **a subagent session inside the `dsh-bricks` repository must not be
 * told "this directory is a Brick Master Repo"**. A unit test proves the provider's rule; this proves
 * the *deployment*: it loads the plugin's real `host/prompt.ts`, registers its contributions on the
 * **real** host `SystemPrompt` service (from the running DSH installation, same version the profile
 * uses), and renders the prompt for each session shape that matters.
 *
 * Why the plugin is imported from source rather than `dist/host.js`: the bundle has one entry
 * (`apply`) and no way to register contributions against an arbitrary service. Importing the source
 * keeps the *exact* function under test (`renderGuideHint` / `registerPrompts`) in the loop — and Node
 * runs the `.ts` directly, so no build is required for this probe.
 *
 * Usage: node scripts/probe-guide-hint.mjs [--cwd <repo-to-pretend>]
 *
 * Exit code 0 = every expectation held. This is a probe, not a test file: it prints a table a human
 * can read, and its assertions are chosen so that a regression prints `MISMATCH` and exits non-zero.
 */
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const cwdFlag = argv.indexOf('--cwd');
/** The directory the scene pretends the sessions live in (the plugin's own checkout, by default). */
const SCENE_CWD = cwdFlag >= 0 ? argv[cwdFlag + 1] : REPO;

/** Locate the DSH installation's nested `node_modules` — the tree that carries cordis + host packages. */
function dshNodeModules() {
  if (process.env['DSH_NODE_MODULES']) return process.env['DSH_NODE_MODULES'];
  const bin = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim();
  return join(dirname(dirname(bin)), 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules');
}

const nm = dshNodeModules();
const require = createRequire(join(nm, 'noop.cjs'));
const { Context } = require('@deepseek-ai/cordis');
const HostPrompt = require('@deepseek-ai/dsh-system-prompt');

const { GUIDE_HINT_SECTION, SITUATION_CONTEXT, loadPromptAssets, registerPrompts } = await import(
  join(REPO, 'host', 'prompt.ts')
);
const assets = loadPromptAssets();

const MASTER = 'session-master-builder';
const SUBAGENT = 'session-subagent-in-dsh-bricks';
const OTHER = 'session-supervisor-elsewhere';

/** A scratch repo: optionally claimed (`master_session_id`), deliberately **uninitialised**. */
function scratchRepo({ claimed }) {
  const dir = mkdtempSync(join(tmpdir(), 'g022-scene-'));
  if (claimed) {
    const file = join(dir, '.dsh-brick', 'runtime', 'bindings.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ master_session_id: MASTER, bricks: {} })}\n`, 'utf8');
  }
  return dir;
}

/** Boot a real registry and register the plugin's contributions against `service`. */
async function boot(repoDir) {
  const ctx = new Context();
  const states = new WeakMap();
  ctx.provide('sessionProjections', {
    register: async () => ({ stateOf: (session) => states.get(session) ?? { sections: [] } }),
  });
  ctx.plugin(HostPrompt.default, { includeHarnessIdentity: false, includeRuntimeContext: false });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const service = ctx.get('systemPrompt');
  if (!service) throw new Error('the host SystemPrompt service did not activate');

  // The plugin resolves its own service from the assembly's workspace; here the probe supplies it
  // directly, which is the same object `apply()` would hand over.
  // `BricksService` needs the host's service bag; the probe only needs `readBindings()`, so a minimal
  // adapter is enough — and it keeps the probe off the host's tool registry.
  const bindingsFile = join(repoDir, '.dsh-brick', 'runtime', 'bindings.json');
  const serviceAdapter = {
    rootDir: repoDir,
    readBindings: () => {
      try {
        return JSON.parse(readFileSync(bindingsFile, 'utf8'));
      } catch {
        return { master_session_id: null, bricks: {} };
      }
    },
    getSituation: () => ({ initialized: false }),
  };
  registerPrompts({ get: (name) => (name === 'systemPrompt' ? service : undefined) }, serviceAdapter, assets);
  return { ctx, service };
}

const rows = [];
let mismatches = 0;
function expect(label, actual, wanted) {
  const ok = actual === wanted;
  if (!ok) mismatches += 1;
  rows.push(`${ok ? 'ok      ' : 'MISMATCH'}  ${label.padEnd(52)} rendered=${JSON.stringify(actual).slice(0, 40)}`);
}

async function scene(name, { claimed, sessions }) {
  const repo = scratchRepo({ claimed });
  const { ctx, service } = await boot(repo);
  try {
    process.stdout.write(`\n=== ${name}  (repo=${repo}, claimed=${String(claimed)}, cwd=${SCENE_CWD})\n`);
    for (const [sessionId, wantsHint] of sessions) {
      const assembly = await service.assemble({ scope: undefined, session: { id: sessionId } });
      const text = HostPrompt.renderPrompt(assembly);
      // Hints and situations are separate; the hint is the long "Brick Master Repo" text.
      expect(`${sessionId} gets the guide hint`, text.includes(assets.guideHint), wantsHint);
      expect(`${sessionId} gets the situation block`, text.includes('## dsh-bricks state'), false);
    }
  } finally {
    ctx.fiber.dispose();
    rmSync(repo, { recursive: true, force: true });
  }
}

// The claimed case is the one g-022 changes; the unclaimed case is the "no builder at all" control.
await scene('claimed repo', {
  claimed: true,
  sessions: [
    [MASTER, true],
    [SUBAGENT, false],
    [OTHER, false],
  ],
});
await scene('unclaimed repo (no builder yet)', {
  claimed: false,
  sessions: [
    [MASTER, false],
    [SUBAGENT, false],
  ],
});

process.stdout.write(`\n${rows.join('\n')}\n`);
process.stdout.write(
  `\nscene=${SCENE_CWD}\nmismatches=${mismatches}\n` +
    `verdict=${mismatches === 0 ? 'PASS (the builder is the only session told it is in a Brick Master Repo)' : 'FAIL'}\n`,
);
process.exit(mismatches === 0 ? 0 : 1);
