/**
 * The guidance layer (DESIGN.md §4.2): Master situational injection, the `dsh-bricks-master` skill,
 * and the fact that injected text is always **literal**.
 *
 * The interpolation test is the important one. DSH interpolates `{{name}}` in prompt text by default,
 * so a brick id, spec path or user-authored string containing braces would either throw
 * `unknown prompt variable` (killing the turn) or be silently substituted with unrelated data. Every
 * contribution the plugin registers must therefore be literal (`interpolate: false`).
 *
 * @module host/tests/prompt.test
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { copyRepo, removeCopies } from './repo-copy.ts';

// The build-staleness case works in a scratch copy; clean it up with the suite.
after(removeCopies);
import { GLOBAL_SCOPE } from './mock-host.ts';
import { GUIDE_HINT_SECTION, MASTER_SKILL_NAME, SITUATION_CONTEXT, loadPromptAssets, renderSituation } from '../prompt.ts';
import { BricksService } from '../service.ts';

const MASTER = 'session-master';

/**
 * An assembly for `MASTER`, for the legacy cases below that assert *content* only.
 *
 * Two sessions in one host mean "render this" is under-specified: these cases always meant the
 * builder's view (g-020 made that explicit). The builder/non-builder split has its own describe.
 */
const MASTER_ASSEMBLY = { session: { id: MASTER } } as const;

/**
 * Write the binding file `brick_claim_master` writes, without the claim.
 *
 * Written directly (and not through `writeBindings`, which takes the control lock) because these repos
 * are deliberately **uninitialised**: dsh-bricks creates no `.dsh-bricks/.dsh-brick/` directory before
 * `brick_init`, so there is nothing for the lock to sit in. `readBindings` reads exactly this path.
 */
function bindMaster(service: BricksService, master: string): void {
  // `services.get()` canonicalizes, so write under the canonical root the service actually reads.
  const file = join(service.rootDir, '.dsh-bricks', '.dsh-brick', 'runtime', 'bindings.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ master_session_id: master, bricks: {} }, null, 2)}\n`, 'utf8');
}

/** A repo rooted fresh, with no blueprint and no binding — the reporter's session shape (g-020). */
let serviceSeq = 0;
function newService(h: Harness): BricksService {
  serviceSeq += 1;
  const dir = join(h.root, `repo-${String(serviceSeq)}`);
  mkdirSync(dir, { recursive: true });
  return h.handle.services.get(dir);
}

async function initialized(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  return h;
}

/**
 * The files `brick_init` writes that `getSituation` needs (`blueprint.yaml` + the project config).
 *
 * Captured once from a real `brick_init` so an initialised repo can be produced without going
 * through the tool — which resolves its own root, not the scratch repo a case owns.
 */
let initedFiles: ReadonlyMap<string, string> | null = null;
function initializedFiles(): ReadonlyMap<string, string> {
  if (initedFiles !== null) return initedFiles;
  const h = createHarness();
  try {
    // `brick_init` is synchronous in the harness' tool layer, so this stays a plain helper.
    void h.call('brick_init', { blueprint: blueprintFixture() });
    const dir = h.handle.service.rootDir;
    initedFiles = new Map([
      ['.dsh-bricks/blueprint.yaml', readFileSync(join(dir, '.dsh-bricks/blueprint.yaml'), 'utf8')],
      ['.dsh-bricks/.dsh-brick/config.yaml', readFileSync(join(dir, '.dsh-bricks', '.dsh-brick', 'config.yaml'), 'utf8')],
    ]);
    return initedFiles;
  } finally {
    h.dispose();
  }
}

/** Copy those files into `rootDir`, turning a scratch repo into an initialised one. */
function initializeRepo(rootDir: string): void {
  for (const [relative, text] of initializedFiles()) {
    const file = join(rootDir, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  }
}

/** The same, with a master already bound on a repo this test owns (no claim tool involved). */
function repoBoundTo(h: Harness, master: string): BricksService {
  const service = newService(h);
  bindMaster(service, master);
  return service;
}

describe('Master situational prompt injection', () => {
  it('registers a situational context and a guide section on the plugin scope', () => {
    const h = createHarness();
    try {
      assert.ok(h.systemPrompt.contextsIn(GLOBAL_SCOPE).some((c) => c.name === SITUATION_CONTEXT));
      assert.ok(h.systemPrompt.sections.some((s) => s.name === GUIDE_HINT_SECTION));
    } finally {
      h.dispose();
    }
  });

  it('reports uninitialized state instead of throwing', () => {
    const h = createHarness();
    try {
      // A repo this test owns: the bound-master precondition is what the situation is gated on (g-020).
      const text = renderSituation(repoBoundTo(h, MASTER), MASTER_ASSEMBLY);
      assert.match(text, /No blueprint\.yaml yet/);
      assert.match(text, /brick_init/);
    } finally {
      h.dispose();
    }
  });

  it('summarizes revision, edit_mode, brick statuses and the zero-sibling case', async () => {
    const h = await initialized();
    try {
      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /revision 1/);
      assert.match(text, /edit_mode `proposal-on-breaking`/);
      assert.match(text, /`foundation` — Foundation \[active\]/);
      assert.match(text, /no neighbouring buildings/, 'zero siblings must be stated explicitly, not omitted');
      assert.match(text, /no supervisor/);
    } finally {
      h.dispose();
    }
  });

  it('surfaces drifted and non-frozen contracts as dispatch blockers', async () => {
    const h = await initialized();
    try {
      writeSpec(h.root, 'contracts/a.yaml', 'v: 1\n');
      await h.call('brick_define_contract', {
        contract: {
          id: 'a-contract',
          provider: 'foundation',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/a.yaml',
          status: 'draft',
        },
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);

      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /`a-contract` \[draft\]/);
      assert.match(text, /not dispatch-ready/);
    } finally {
      h.dispose();
    }
  });

  it('flags a spec file that drifted after freezing', async () => {
    const h = await initialized();
    try {
      writeSpec(h.root, 'contracts/a.yaml', 'v: 1\n');
      await h.call('brick_define_contract', {
        contract: {
          id: 'a-contract',
          provider: 'foundation',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/a.yaml',
          status: 'draft',
        },
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);
      await h.call('brick_freeze_contract', {
        contract_id: 'a-contract',
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);
      // Mutate the spec behind the frozen hash.
      writeSpec(h.root, 'contracts/a.yaml', 'v: 2 CHANGED\n');
      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /spec drifted/);
    } finally {
      h.dispose();
    }
  });

  it('lists pending proposals and states that the agent cannot approve them', async () => {
    const h = await initialized();
    try {
      await h.call('brick_upsert_brick', {
        brick: { id: 'temp', title: 'Temp', layer: 'L1', kind: 'local', path: 'bricks/temp', version: '0.1.0', status: 'active' },
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);
      await h.call('brick_remove_brick', {
        brick_id: 'temp',
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER);

      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /Pending proposals/);
      assert.match(text, /prop-\d{4}/);
      assert.match(text, /User-Only/);
    } finally {
      h.dispose();
    }
  });

  it('lists pending sub-supervisor approvals', async () => {
    const h = await initialized();
    try {
      await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
      const bound = (await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER)) as { sessionId: string };
      const { emitSessionEvent } = await import('./mock-host.ts');
      emitSessionEvent({ id: bound.sessionId }, { type: 'approval/asked', data: { id: 'ap-9', toolName: 'bash' } });

      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /approvals waiting for the user/);
      assert.match(text, /`foundation` awaits approval for `bash`/);
    } finally {
      h.dispose();
    }
  });
});

describe('prompt text is always literal (never interpolated)', () => {
  it('marks every contribution interpolate:false', () => {
    const h = createHarness();
    try {
      for (const section of h.systemPrompt.sectionsIn(GLOBAL_SCOPE)) {
        assert.equal(section.interpolate, false, `section "${section.name}" must disable interpolation`);
      }
      for (const context of h.systemPrompt.contextsIn(GLOBAL_SCOPE)) {
        assert.equal(context.interpolate, false, `context "${context.name}" must disable interpolation`);
      }
    } finally {
      h.dispose();
    }
  });

  it('keeps an entity id containing braces intact in the rendered text', async () => {
    // A brick/sibling id with braces would break (or be silently rewritten by) an interpolating host.
    const h = createHarness();
    try {
      const blueprint = blueprintFixture();
      const withBraces = {
        ...blueprint,
        siblings: [
          {
            id: 'svc-{{danger}}',
            title: 'Svc {{danger}}',
            kind: 'external-system',
            protocol: 'http',
          },
        ],
      };
      const init = (await h.call('brick_init', { blueprint: withBraces })) as { ok?: boolean; code?: string };
      assert.equal(init.ok, undefined, `unexpected rejection: ${JSON.stringify(init)}`);
      // The literal text only reaches a session once the repo is claimed (g-020 made it master-only).
      await h.call('brick_claim_master', {}, MASTER);
      const text = renderSituation(h.handle.service, MASTER_ASSEMBLY);
      assert.match(text, /\{\{danger\}\}/, 'brace-bearing ids must survive verbatim');
    } finally {
      h.dispose();
    }
  });
});

/**
 * g-020: the situation block is for the **builder**, not for every session.
 *
 * `systemPrompt.context()` is a global registration, so the host calls this provider for every
 * session in the profile. It used to drop the assembly context entirely and answer "No
 * blueprint.yaml yet — call `brick_init`" to sessions whose workspace is not a brick master repo at
 * all (reporter: a supervisor session in the plugin's own checkout).
 *
 * These cases go through the **real registration**: `h.systemPrompt.renderContext` calls the provider
 * the plugin registered, with the context the host passes (`{session: agent.session, scope: agent}`),
 * so what is asserted is what a session's prompt actually contains. The provider resolves the repo
 * itself, which is why the session identity — not the service argument — is what decides.
 */
describe('the situation block reaches builders only (g-020)', () => {
  /** How the host calls a provider: `{session, scope}` — see `assembleContextFor` (`dsh-agent`). */
  const assemblyFor = (h: Harness, sessionId: string): unknown => {
    const agent = h.agentOf(sessionId);
    return { session: agent.session, scope: agent };
  };

  /** The situation text one session's assembly contributes ('' when it contributes nothing). */
  const situationFor = (h: Harness, sessionId: string): string =>
    h.systemPrompt.renderContext(SITUATION_CONTEXT, assemblyFor(h, sessionId));

  it('the provider is invoked with the assembly context the host passes', () => {
    // The invariant the fix rests on: `PromptContext.text` receives `AssembleContext`
    // (session/scope), not `{}`. Asserted separately so a later regression cannot make the cases
    // below pass for the wrong reason.
    const h = createHarness();
    try {
      const registered = h.systemPrompt.contextsIn(GLOBAL_SCOPE).find((c) => c.name === SITUATION_CONTEXT);
      assert.ok(registered !== undefined, 'the situation context must be registered');
      assert.equal(typeof registered!.text, 'function', 'the text must be a per-assembly provider');
      // A provider that dropped its argument could not tell these two apart — the exact defect.
      const text = registered!.text as (context: unknown) => string;
      assert.equal(text({ session: { id: MASTER }, scope: {} }), '');
      assert.equal(text({ session: { id: 'session-other' }, scope: {} }), '');
    } finally {
      h.dispose();
    }
  });

  it('① a claimed master session receives the situation', async () => {
    const h = await initialized();
    try {
      assert.match(situationFor(h, MASTER), /^## dsh-bricks state/);
    } finally {
      h.dispose();
    }
  });

  it('② a non-master session receives nothing — not even a "you are not the master" notice', async () => {
    const h = await initialized();
    try {
      assert.equal(situationFor(h, 'session-supervisor'), '', 'another session must contribute no text at all');
      // The field report verbatim: a session in a plain checkout was told to call brick_init.
      const prompt = h.systemPrompt.render(assemblyFor(h, 'session-supervisor'));
      assert.doesNotMatch(prompt, /dsh-bricks state/);
      assert.doesNotMatch(prompt, /brick_init/);
    } finally {
      h.dispose();
    }
  });

  it('③ the master of an uninitialized repo is still told to call brick_init', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      assert.equal(service.getSituation().initialized, false, 'this scratch repo has no blueprint yet');
      const text = renderSituation(service, assemblyFor(h, MASTER));
      assert.match(text, /No blueprint\.yaml yet/);
      assert.match(text, /brick_init/);
    } finally {
      h.dispose();
    }
  });

  it('④ a non-master session gets nothing whatever the blueprint state is', async () => {
    // Uninitialized, then initialized: the same non-master session answers the same way. Both states
    // are produced on one repo so the only variable is the blueprint.
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      assert.equal(service.getSituation().initialized, false);
      assert.equal(renderSituation(service, assemblyFor(h, 'session-other')), '', 'uninitialized');
      // A real `brick_init` output, copied in: the point is the prompt, not the init path.
      initializeRepo(service.rootDir);
      assert.equal(service.getSituation().initialized, true, 'the copied repo is initialised');
      assert.equal(renderSituation(service, assemblyFor(h, 'session-other')), '', 'initialized');
    } finally {
      h.dispose();
    }
  });

  it('the master is re-read live, so a re-claim moves the prompt with it', () => {
    const h = createHarness();
    try {
      const service = repoBoundTo(h, MASTER);
      assert.match(renderSituation(service, assemblyFor(h, MASTER)), /^## dsh-bricks state/);
      // What `brick_claim_master` writes. The provider is registered once, before any claim, so an
      // answer cached at registration would leave the first master as the only builder forever.
      bindMaster(service, 'session-second-master');
      assert.equal(renderSituation(service, assemblyFor(h, MASTER)), '', 'the previous master stops being the builder');
      assert.match(renderSituation(service, assemblyFor(h, 'session-second-master')), /^## dsh-bricks state/);
    } finally {
      h.dispose();
    }
  });

  it('a repo with no master bound renders the situation for nobody', () => {
    const h = createHarness();
    try {
      const service = newService(h);
      assert.equal(service.readBindings().master_session_id, null);
      for (const sid of [MASTER, 'session-supervisor']) {
        assert.equal(renderSituation(service, assemblyFor(h, sid)), '', `"${sid}" must not be a builder before claim`);
      }
    } finally {
      h.dispose();
    }
  });

  it('"no workspace context yet" is builder-only too, and registry-only assemblies stay quiet', () => {
    const h = createHarness();
    try {
      const bound = repoBoundTo(h, MASTER);
      assert.equal(renderSituation(null, assemblyFor(h, MASTER)), '', 'a workspace-less profile has no builder to address');
      // A registry-only assembly (the host's `{}`) has no session to be a master with.
      assert.equal(renderSituation(bound, undefined), '');
      assert.equal(renderSituation(bound, {}), '');
    } finally {
      h.dispose();
    }
  });

  it('the guide hint is a section too, and it is builder-only as well (g-022)', async () => {
    // g-020 left the hint global on the believed grounds that a *section* cannot render empty per
    // session. g-022 checked the host: `assemble()` resolves `section.text` with the same
    // `(context) => string` signature it gives a context, so the hint is now builder-only in place.
    // Its own suite (`guide-hint.test.ts`) drives the real host; here we only pin the boundary.
    const h = await initialized();
    try {
      const hint = h.systemPrompt.sections.find((s) => s.name === GUIDE_HINT_SECTION);
      assert.ok(hint !== undefined);
      assert.equal(typeof hint!.text, 'function', 'a constant string would reach every session again');
      assert.ok(h.systemPrompt.render(assemblyFor(h, MASTER)).includes(loadPromptAssets().guideHint));
      assert.ok(!h.systemPrompt.render(assemblyFor(h, 'session-supervisor')).includes(loadPromptAssets().guideHint));
    } finally {
      h.dispose();
    }
  });
});

describe('dsh-bricks-master skill', () => {
  it('registers the skill with a real, non-trivial body', () => {
    const h = createHarness();
    try {
      const skill = h.skills.registered.find((s) => s.name === MASTER_SKILL_NAME);
      assert.ok(skill !== undefined, 'the master skill must be registered');
      assert.ok(skill!.content.length > 500, 'the skill body must be a real guide, not a stub');
      assert.match(skill!.content, /Human Gate/);
      assert.match(skill!.content, /brick_dispatch_directive/);
      // g-027: the guide must steer the Master to delegate brick work, not do it itself.
      assert.match(skill!.content, /brick_bind_supervisor/, 'dispatch sequence must name the bind step');
      assert.match(skill!.content, /brick_inspect_brick/, 'the loop must tell the Master how to verify a report');
      assert.match(skill!.content, /必须分派/, 'the delegate-vs-diy rule must be stated');
      assert.match(skill!.content, /不要.{0,12}代写|不得.{0,12}代写|不要.{0,12}代改|不得.{0,12}代改/, 'self-doing brick work must be forbidden');
      assert.match(skill!.content, /重新冻结/, 'contract-change-then-redispatch path must stay');
    } finally {
      h.dispose();
    }
  });

  it('loads prompt assets from prompts/ and falls back to embedded text when missing', () => {
    const assets = loadPromptAssets();
    assert.ok(assets.masterSkill.includes('Brick Master'));
    assert.ok(assets.guideHint.length > 0);
    // g-027: when the asset cannot be read the fallback must still steer toward dispatch.
    assert.match(assets.guideHint, /brick_dispatch_directive/);
    assert.match(assets.guideHint, /不要.{0,8}代写|never edit/i);

    // A bogus override must degrade to the fallback rather than throw during apply().
    process.env['DSH_BRICKS_PROMPT_DIR'] = '/nonexistent/prompts';
    try {
      const fallback = loadPromptAssets();
      assert.ok(fallback.masterSkill.length > 0, 'a missing asset directory must not yield empty text');
      assert.match(fallback.masterSkill, /brick_dispatch_directive/, 'the fallback must carry the dispatch orientation');
      assert.match(fallback.masterSkill, /brick_bind_supervisor/);
      assert.match(fallback.guideHint, /brick_dispatch_directive/);
    } finally {
      delete process.env['DSH_BRICKS_PROMPT_DIR'];
    }
  });
});

describe('build artifacts', () => {
  it('the built dist/host.js exposes the cordis contract (named exports only)', () => {
    // Runs in its **own copy of the repo** (g-015 att-007). This case builds and then imports
    // `dist/host.js`; against the real tree it would race every other build in the suite (two
    // concurrent `node --test host/tests/prompt.test.ts` failed 4 of 5 rounds with
    // `mv: cannot stat '.../dist/cordis.patch.yml'`). Nothing here depends on the repository's own
    // `dist/`, so the real one is never touched.
    const dir = copyRepo();
    execFileSync('bash', [join('scripts', 'build-host.sh')], { cwd: dir, stdio: 'pipe' });
    const out = execFileSync(
      'node',
      ['-e', "import('./dist/host.js').then(m=>console.log(JSON.stringify({name:m.name,inject:m.inject,apply:typeof m.apply,hasDefault:m.default!==undefined})))"],
      { cwd: dir, encoding: 'utf8' },
    );
    const info = JSON.parse(out.trim()) as { name: string; inject: string[]; apply: string; hasDefault: boolean };
    assert.equal(info.name, 'dsh-bricks-host');
    assert.deepEqual(info.inject, ['tools', 'systemPrompt']);
    assert.equal(info.apply, 'function');
    assert.equal(info.hasDefault, false, 'cordis plugins must not rely on a default export');
  });

  it('the build is reproducible: building twice yields a byte-identical bundle', () => {
    // Same reason as above: two builds that publish into the *real* `dist/` would interleave with any
    // other build running in this suite and read each other's output. A private copy makes the
    // assertion mean what it says — *these two* builds are byte-identical.
    const dir = copyRepo();
    const build = (): void => {
      execFileSync('bash', [join('scripts', 'build-host.sh')], { cwd: dir, stdio: 'pipe' });
    };
    const read = (): string => execFileSync('cat', [join('dist', 'host.js')], { cwd: dir, encoding: 'utf8' });
    build();
    const a = read();
    build();
    const b = read();
    assert.equal(a, b, 'two consecutive builds must produce identical bytes');
  });

  it('--check passes on a fresh build and fails after source changes', () => {
    // Runs in its **own copy of the repo**: while a probe asset exists, any other test's
    // `build-host.sh` would publish it into the shared `dist/`, and a concurrent `--check` would then
    // see a stale artifact. Node runs test files in parallel, so the real `dist/` is not a safe
    // fixture for a test that deliberately makes the source tree dirty (g-015 att-006).
    const dir = copyRepo();
    const build = (): void => {
      execFileSync('bash', [join('scripts', 'build-host.sh')], { cwd: dir, stdio: 'pipe' });
    };
    build();
    execFileSync('bash', [join('scripts', 'build-host.sh'), '--check'], { cwd: dir, stdio: 'pipe' });

    // A prompt asset added after the build is what `--check` treats as staleness.
    const promptFile = join(dir, 'prompts', '__probe.md');
    mkdirSync(join(dir, 'prompts'), { recursive: true });
    writeFileSync(promptFile, '# probe\n', 'utf8');
    try {
      let failed = false;
      try {
        execFileSync('bash', [join('scripts', 'build-host.sh'), '--check'], { cwd: dir, stdio: 'pipe' });
      } catch {
        failed = true;
      }
      assert.equal(failed, true, '--check must fail when dist/prompts is stale');
    } finally {
      execFileSync('rm', ['-f', promptFile]);
    }
    // And it goes green again once the tree is clean and rebuilt.
    build();
    execFileSync('bash', [join('scripts', 'build-host.sh'), '--check'], { cwd: dir, stdio: 'pipe' });
  });
});
