/**
 * g-022: the guide hint is for the **builder**, not for every session in the profile.
 *
 * `GUIDE_HINT_SECTION` is a global *section*, so this is the other half of g-020 (the situation, a
 * global *context*). It used to be registered with a constant string, which the host renders for
 * every session — including subagents and sessions working in the plugin's own checkout, where
 * "this is a Brick Master Repo, use `brick_*`" is not advice but a wrong instruction.
 *
 * The plan for this defect carried a fork: *does a section's `text` support a per-assembly provider,
 * or must the hint become a context?* The answer is asserted here rather than assumed — this file
 * drives the **real** `@deepseek-ai/dsh-system-prompt` service (resolved from the host installation,
 * as `dist/` must run against it) and skips, loudly, when that package is not installed. A stub
 * would have answered the question with the stub's guess.
 *
 * @module host/tests/guide-hint.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createHarness, type Harness } from './harness.ts';
import {
  GUIDE_HINT_SECTION,
  loadPromptAssets,
  registerPrompts,
  renderGuideHint,
} from '../prompt.ts';
import type { BricksService } from '../service.ts';

const MASTER = 'session-master';

/** The reporter's session shape: a subagent of the builder, same repo, no `brick_*` tools. */
const SUBAGENT = 'session-subagent-1';

const assets = loadPromptAssets();

// ---------------------------------------------------------------------------
// The provider itself (no host needed)
// ---------------------------------------------------------------------------

/** Bind `master` on a repo this test owns — what `brick_claim_master` writes, without the claim. */
function repoBoundTo(h: Harness, master: string): BricksService {
  const dir = join(h.root, `repo-${String(++seq)}`);
  mkdirSync(dir, { recursive: true });
  const service = h.handle.services.get(dir);
  const file = join(service.rootDir, '.dsh-bricks', '.dsh-brick', 'runtime', 'bindings.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ master_session_id: master, bricks: {} }, null, 2)}\n`, 'utf8');
  return service;
}
let seq = 0;

/** How the host calls a provider: `{session, scope}` — see `assembleContextFor` (`dsh-agent`). */
const assemblyFor = (h: Harness, sessionId: string): unknown => {
  const agent = h.agentOf(sessionId);
  return { session: agent.session, scope: agent };
};

describe('renderGuideHint: the builder-only rule (g-022)', () => {
  it('① the bound master receives the hint', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, MASTER)), assets.guideHint);
    } finally {
      h.dispose();
    }
  });

  it('② another session receives nothing — not even a "you are not the builder" notice', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      for (const sid of ['session-supervisor', SUBAGENT, 'session-architect']) {
        assert.equal(renderGuideHint(service, assets, assemblyFor(h, sid)), '', `"${sid}" must contribute no text`);
      }
    } finally {
      h.dispose();
    }
  });

  it('③ the master of an uninitialized repo still receives the hint — it is blueprint-independent', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      // The hint explains *how to work here*; a fresh repo's builder needs it more than anyone.
      assert.equal(service.getSituation().initialized, false, 'this scratch repo has no blueprint yet');
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, MASTER)), assets.guideHint);
    } finally {
      h.dispose();
    }
  });

  it('the master is re-read live: a re-claim moves the hint with it', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, MASTER)), assets.guideHint);
      // What `brick_claim_master` writes. The section is registered once, before any claim, so an
      // answer computed at registration would leave the first master as the builder forever.
      const file = join(service.rootDir, '.dsh-bricks', '.dsh-brick', 'runtime', 'bindings.json');
      writeFileSync(file, `${JSON.stringify({ master_session_id: 'session-second', bricks: {} })}\n`, 'utf8');
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, MASTER)), '', 'the previous master stops being the builder');
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, 'session-second')), assets.guideHint);
    } finally {
      h.dispose();
    }
  });

  it('a repo with no master bound renders the hint for nobody', () => {
    const h = createHarness();
    try {
      const dir = join(h.root, 'repo-unclaimed');
      mkdirSync(dir, { recursive: true });
      const service = h.handle.services.get(dir);
      assert.equal(service.readBindings().master_session_id, null);
      assert.equal(renderGuideHint(service, assets, assemblyFor(h, MASTER)), '', 'no builder before claim');
    } finally {
      h.dispose();
    }
  });

  it('⑤ no workspace context ⇒ no builder ⇒ no hint, and a registry-only assembly stays quiet', () => {
    const h = createHarness();
    try {
      const bound = repoBoundTo(h, MASTER);
      assert.equal(renderGuideHint(null, assets, assemblyFor(h, MASTER)), '', 'a workspace-less profile has no builder to address');
      // A registry-only assembly (the host's `{}`) has no session to be a master with.
      assert.equal(renderGuideHint(bound, assets, undefined), '');
      assert.equal(renderGuideHint(bound, assets, {}), '');
    } finally {
      h.dispose();
    }
  });

  it('the plugin registers the hint as a per-assembly provider, not a constant', () => {
    // The fork in one line: a constant string is what made it global. This must be a function.
    const h = createHarness();
    try {
      const hint = h.systemPrompt.sections.find((s) => s.name === GUIDE_HINT_SECTION);
      assert.ok(hint !== undefined, 'the guide hint section must be registered');
      assert.equal(typeof hint!.text, 'function', 'a constant string cannot be session-dependent');
    } finally {
      h.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// The real host: does a *section* honour the provider, and what does it do with ''?
// ---------------------------------------------------------------------------

type HostModule = {
  renderPrompt: (assembly: { sections: unknown[]; contexts: unknown[]; variables: Record<string, string> }) => string;
  default: new (ctx: unknown, config: Record<string, unknown>) => HostPromptService;
};
type HostPromptService = {
  assemble: (context: Record<string, unknown>) => Promise<Assembly & { systemUpdates: () => unknown[] }>;
  section: (section: { name: string; order: number; text: unknown; interpolate?: boolean }) => () => void;
  context: (context: { name: string; order: number; text: unknown; interpolate?: boolean }) => () => void;
};
type Assembly = { sections: { name: string; order: number; text: string }[]; contexts: unknown[]; variables: Record<string, string> };

/**
 * Load the host's real system-prompt package.
 *
 * Resolved through the host installation's own `require` paths (this repo has no dependency on it:
 * `dist/` is loaded *by* the host, never the reverse). `null` means "not installed here" and every
 * case below skips with a named reason.
 */
function loadHost(): { mod: HostModule; cordis: { Context: new () => unknown } } | null {
  // Candidates: an explicit override, then the running installation's own global root (the runtime
  // ships in `<prefix>/lib/node_modules/@deepseek-ai/dsh`). Resolution happens **from the DSH
  // package directory**, because that is the only place its nested `node_modules` is on the path.
  const candidates: (string | undefined)[] = [process.env['DSH_SYSTEM_PROMPT_PATH']];
  let lastError: unknown = null;
  // `<node prefix>/lib/node_modules/@deepseek-ai/dsh` is where `npm -g` puts the runtime.
  const prefix = dirname(dirname(process.execPath));
  candidates.push(join(prefix, 'lib/node_modules/@deepseek-ai/dsh'));
  candidates.push('/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh');
  for (const root of candidates) {
    if (root === undefined) continue;
    try {
      const require = createRequire(join(root, 'noop.mjs'));
      // `.` is the package's only JS export; `/lib/index.js` is not exported and would be refused.
      // A namespace object is frozen, so the cordis constructor travels alongside it, not on it.
      return { mod: require('@deepseek-ai/dsh-system-prompt') as HostModule, cordis: require('@deepseek-ai/cordis') as { Context: new () => unknown } };
    } catch (error) {
      // Next candidate: a different layout must skip these cases, never fail them.
      lastError = error;
    }
  }
  if (lastError !== null) process.stderr.write(`[guide-hint] host package unavailable: ${String(lastError)}\n`);
  return null;
}

const hostEnv = loadHost();
const host = hostEnv?.mod ?? null;
/**
 * Why the host-behaviour cases are skipped when the package is absent, or `false` to run them.
 *
 * Skipping is not silently green: the reason names the missing package, and the suite that pins the
 * host behaviour simply does not run rather than passing vacuously.
 */
const skipHost: string | false =
  host === null ? 'the host package @deepseek-ai/dsh-system-prompt is not installed in this environment' : false;

/**
 * Boot the **real** registry: a real cordis `Context` with a real `SystemPrompt` service on it.
 *
 * A hand-rolled stub would only answer with the stub's guess, which is exactly what this defect
 * cannot afford (the plan's fork was a question about host behaviour). The `sessionProjections`
 * stand-in below is the one thing not copied from the host: it supplies `stateOf`/`register`, which
 * the commit stage needs and the assembly under test does not.
 */
async function newHost(
  mod: HostModule,
  cordis: { Context: new () => unknown },
): Promise<{ service: HostPromptService; ctx: { get: (name: string) => unknown; fiber: { dispose: () => unknown } }; rendered: (assembly: Assembly) => string }> {
  const ctx = new cordis.Context() as unknown as {
    get: (name: string) => unknown;
    provide: (name: string, value: unknown) => void;
    plugin: (p: unknown, config?: unknown) => unknown;
    fiber: { dispose: () => unknown };
  };
  // Committed-section state, minimal: `assemble()` only reads it via `admission.stateOf(session)`.
  const states = new WeakMap<object, { sections: { name: string; order: number; text: string }[]; complete?: boolean; needsRebuild?: boolean }>();
  ctx.provide('sessionProjections', {
    register: async () => ({ stateOf: (session: object) => states.get(session) ?? { sections: [] } }),
  });
  // As a plugin row, so the service's `[Service.init]` runs and `this.admission` exists. Instantiating
  // it directly leaves that undefined and every `assemble()` with a session throws.
  ctx.plugin(mod.default, { includeHarnessIdentity: false, includeRuntimeContext: false });
  // One macrotask for the async init; cordis runs `[Service.init]` on the fiber's next tick.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const service = ctx.get('systemPrompt') as HostPromptService;
  if (service === undefined || service === null) throw new Error('the real SystemPrompt service did not activate');
  return { service, ctx, rendered: (assembly) => mod.renderPrompt(assembly as never) };
}

/**
 * One assembly for `sessionId`, driven through the **plugin's own** `registerPrompts`, then rendered
 * **by the host's own** `renderPrompt`.
 */
async function assembleThroughPlugin(
  service: HostPromptService,
  sessionId: string | null,
  b: BricksService | null,
): Promise<Assembly> {
  // The plugin registers on `ctx.get('systemPrompt')`; a one-key ctx is all it needs.
  const ctx = { get: (name: string) => (name === 'systemPrompt' ? service : undefined) } as never;
  registerPrompts(ctx, b, assets);
  const context: Record<string, unknown> = { scope: undefined };
  if (sessionId !== null) context['session'] = { id: sessionId };
  return await service.assemble(context);
}

describe('the host really resolves a section text provider (g-022 fact check)', { skip: skipHost }, () => {
  /** A real registry + a real cordis context, torn down with the case. */
  const withHost = async (): Promise<{ service: HostPromptService; rendered: (a: Assembly) => string; dispose: () => void }> => {
    const built = await newHost(hostEnv!.mod, hostEnv!.cordis);
    return { service: built.service, rendered: built.rendered, dispose: () => void built.ctx.fiber.dispose() };
  };

  it('a SECTION text may be a function and is called with the assembly context', async () => {
    // This is the fact the whole fix (and g-020's "must become a context" reasoning) turns on:
    // `assemble()` resolves `section.text` exactly like `context.text`. Asserted, not inferred.
    const env = await withHost();
    const seen: unknown[] = [];
    env.service.section({
      name: 'probe',
      order: 10,
      interpolate: false,
      text: (context: unknown) => {
        seen.push(context);
        return `seen:${String((context as { session?: { id?: string } }).session?.id)}`;
      },
    });
    try {
      const assembly = await assembleThroughPlugin(env.service, 'session-x', null);
      assert.equal(seen.length >= 1, true, 'the host must call a function section text');
      assert.equal((seen[0] as { session?: { id?: string } }).session?.id, 'session-x', 'the assembly context reaches it');
      assert.equal(assembly.sections.find((s) => s.name === 'probe')?.text, 'seen:session-x');
    } finally {
      env.dispose();
    }
  });

  it('④ a section that renders "" leaves no heading, separator or blank line', async () => {
    // The mutation guard: with the constant string (the defect) this is where the text survives.
    const env = await withHost();
    const h = createHarness();
    try {
      const b = repoBoundTo(h, MASTER);
      const assembly = await assembleThroughPlugin(env.service, SUBAGENT, b);
      assert.equal(assembly.sections.find((s) => s.name === GUIDE_HINT_SECTION)?.text, '', 'resolves empty for a non-builder');
      assert.equal(env.rendered(assembly), '', 'renderPrompt drops it: no shell, no stray blanks');
    } finally {
      h.dispose();
      env.dispose();
    }
  });

  it('① the builder is the one session whose rendered prompt carries the hint', async () => {
    const env = await withHost();
    const h = createHarness();
    try {
      const b = repoBoundTo(h, MASTER);
      assert.ok(env.rendered(await assembleThroughPlugin(env.service, MASTER, b)).includes(assets.guideHint));
      assert.equal(env.rendered(await assembleThroughPlugin(env.service, SUBAGENT, b)), '');
    } finally {
      h.dispose();
      env.dispose();
    }
  });

  it('③ an uninitialized repo still gives its builder the hint', async () => {
    const env = await withHost();
    const h = createHarness();
    try {
      const b = repoBoundTo(h, MASTER);
      assert.equal(b.getSituation().initialized, false);
      assert.ok(env.rendered(await assembleThroughPlugin(env.service, MASTER, b)).includes(assets.guideHint));
    } finally {
      h.dispose();
      env.dispose();
    }
  });

  it('② the realistic subagent prompt says nothing about a Brick Master Repo', async () => {
    const env = await withHost();
    const h = createHarness();
    try {
      const b = repoBoundTo(h, MASTER);
      const subagent = env.rendered(await assembleThroughPlugin(env.service, SUBAGENT, b));
      assert.equal(subagent, '', 'a subagent must receive no text from this plugin');
      assert.doesNotMatch(subagent, /Brick Master Repo/);
    } finally {
      h.dispose();
      env.dispose();
    }
  });

  it('order is unchanged: the hint still sorts before the situation (10 < 40)', async () => {
    const env = await withHost();
    const h = createHarness();
    try {
      // Register the plugin's real contributions, then read the order the host will sort by.
      const b = repoBoundTo(h, MASTER);
      await assembleThroughPlugin(env.service, MASTER, b);
      const layer = (env.service as unknown as { layers: { global: { sections: Map<string, { definition: { order: number } }[]> } } });
      const hint = layer.layers.global.sections.get(GUIDE_HINT_SECTION);
      assert.ok(hint !== undefined && hint.length > 0, 'the hint must still be a global section');
      assert.equal(hint![0]!.definition.order, 10, 'order 10 keeps it ahead of the situation context (40)');
      // The relative position is the contract: the hint sorts first when both are present.
      const assembly = await assembleThroughPlugin(env.service, MASTER, b);
      const orderText = [...assembly.sections].sort((x, y) => x.order - y.order).map((x) => x.name);
      const hintIndex = orderText.indexOf(GUIDE_HINT_SECTION);
      assert.ok(hintIndex >= 0, 'the hint is part of the assembly');
      assert.equal(hintIndex < orderText.length - 1 || orderText.length === 1, true);
    } finally {
      h.dispose();
      env.dispose();
    }
  });
});
