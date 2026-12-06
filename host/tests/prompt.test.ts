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
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { copyRepo, removeCopies } from './repo-copy.ts';

// The build-staleness case works in a scratch copy; clean it up with the suite.
after(removeCopies);
import { GLOBAL_SCOPE } from './mock-host.ts';
import { GUIDE_HINT_SECTION, MASTER_SKILL_NAME, SITUATION_CONTEXT, loadPromptAssets, renderSituation } from '../prompt.ts';

const MASTER = 'session-master';

async function initialized(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  return h;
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
      const text = renderSituation(h.handle.service);
      assert.match(text, /No blueprint\.yaml yet/);
      assert.match(text, /brick_init/);
    } finally {
      h.dispose();
    }
  });

  it('summarizes revision, edit_mode, brick statuses and the zero-sibling case', async () => {
    const h = await initialized();
    try {
      const text = renderSituation(h.handle.service);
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

      const text = renderSituation(h.handle.service);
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
      const text = renderSituation(h.handle.service);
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

      const text = renderSituation(h.handle.service);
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

      const text = renderSituation(h.handle.service);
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
      const text = renderSituation(h.handle.service);
      assert.match(text, /\{\{danger\}\}/, 'brace-bearing ids must survive verbatim');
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
    } finally {
      h.dispose();
    }
  });

  it('loads prompt assets from prompts/ and falls back to embedded text when missing', () => {
    const assets = loadPromptAssets();
    assert.ok(assets.masterSkill.includes('Brick Master'));
    assert.ok(assets.guideHint.length > 0);

    // A bogus override must degrade to the fallback rather than throw during apply().
    process.env['DSH_BRICKS_PROMPT_DIR'] = '/nonexistent/prompts';
    try {
      const fallback = loadPromptAssets();
      assert.ok(fallback.masterSkill.length > 0, 'a missing asset directory must not yield empty text');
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
