/**
 * g-035 — delivery semantics in the host layer: tool descriptions, directive/supervisor templates
 * and the prompt assets must express the same two delivery semantics as `core/delivery.ts`.
 *
 * The point is consistency: a Master reading `brick_upsert_brick`'s description, a supervisor
 * reading its directive / context, and a user reading `prompts/master-skill.md` must all learn
 * the same thing — `frozen` = the integrator only mounts the committed artifact and never runs
 * `build_cmd`; `recompilable` = the integrator may rebuild in a closed scratch tree, with no
 * `../`, absolute path, parent scan or temp dir.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';

import { renderBrickManifest, renderDirective, renderSupervisorContext } from '../orchestrator.ts';
import { loadPromptAssets } from '../prompt.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

function directiveInput(delivery: unknown): Parameters<typeof renderDirective>[0] {
  return {
    brick: {
      id: 'b',
      title: 'B',
      layer: 'L0',
      kind: 'local',
      path: 'bricks/b',
      version: '0.1.0',
      status: 'active',
      ...(delivery !== undefined ? { delivery } : {}),
    },
    blueprint: {
      schema_version: 1,
      revision: 1,
      structure: { id: 's', title: 'S', version: '0.1.0' },
      layers: [],
      bricks: [],
      siblings: [],
      contracts: [],
      edges: [],
    },
    directive: { title: 'T', instructions: 'I' },
    context: {
      brickId: 'b',
      brickTitle: 'B',
      structureId: 's',
      layer: 'L0',
      workspacePath: '/tmp/b',
      providedContracts: [],
      consumedContracts: [],
      upstreamBrickIds: [],
      masterGraphSignal: 'unclaimed' as const,
      brickGraphDirPresent: false,
      ...(delivery !== undefined ? { delivery } : {}),
    },
  } as never;
}

describe('g-035: directive and supervisor templates carry the delivery semantics', () => {
  it('renderDirective states frozen semantics for a frozen brick (no build at integration)', () => {
    const text = renderDirective(directiveInput({ mode: 'dist-extract', build: 'frozen', extract_from: 'dist/**' }));
    assert.match(text, /Delivery: `frozen`/);
    assert.match(text, /does \*\*not\*\* run your source build/);
    assert.match(text, /Commit the built artifact/);
    assert.match(text, /Migration acceptance/, 'migration acceptance checklist item');
    assert.match(text, /another building/, 'the migration criterion names another building');
    // A frozen brick's checklist must not promise a rebuild.
    assert.doesNotMatch(text, /closed build tree/);
  });

  it('renderDirective states recompilable semantics for a recompilable brick', () => {
    const text = renderDirective(directiveInput({ mode: 'dist-extract', build: 'recompilable', build_cmd: 'node build.mjs', extract_from: 'dist/**' }));
    assert.match(text, /Delivery: `recompilable`/);
    assert.match(text, /closed build tree/);
    assert.match(text, /Never reference `\.\.\/`/);
    assert.match(text, /another temporary extraction path/);
    assert.match(text, /not integration success or full/);
  });

  it('renderDirective infers the policy for a backward-compatible brick (build omitted)', () => {
    // dist-extract + build_cmd, no `build` field ⇒ inference is recompilable.
    const inferred = renderDirective(directiveInput({ mode: 'dist-extract', build_cmd: 'node build.mjs' }));
    assert.match(inferred, /Delivery: `recompilable`/);
    // dist-extract without build_cmd ⇒ frozen.
    const chatty = renderDirective(directiveInput({ mode: 'dist-extract' }));
    assert.match(chatty, /Delivery: `frozen`/);
  });

  it('renderDirective handles a brick with no delivery block without crashing', () => {
    const text = renderDirective(directiveInput(undefined));
    assert.match(text, /declares no `delivery` block/);
  });

  it('renderSupervisorContext states the supervisor owns its artifact and the migration rule', () => {
    const text = renderSupervisorContext(directiveInput({ mode: 'dist-extract', build: 'frozen' }).context);
    assert.match(text, /You own the artifact you deliver/);
    assert.match(text, /Never make "a sibling checkout exists"/);
    assert.match(text, /Delivery semantics and migration acceptance/);
    assert.match(text, /Delivery: `frozen`/);
  });

  it('renderBrickManifest records the effective delivery build policy', () => {
    const manifest = renderBrickManifest(
      { id: 'b', title: 'B', layer: 'L0', kind: 'local', version: '0.1.0', status: 'active', delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs' } },
      { schema_version: 1, revision: 1, structure: { id: 's', title: 'S', version: '0.1.0' }, layers: [], bricks: [], siblings: [], contracts: [], edges: [] },
    );
    assert.match(manifest, /delivery: dist-extract/);
    assert.match(manifest, /delivery_build: recompilable/);
  });
});

describe('g-035: prompt assets carry the delivery rules', () => {
  it('master-skill.md states the two semantics, the role boundary and the migration criterion', () => {
    const asset = readFileSync(join(REPO_ROOT, 'prompts/master-skill.md'), 'utf8');
    assert.match(asset, /冻结产物/);
    assert.match(asset, /允许重编译/);
    assert.match(asset, /delivery\.build/);
    assert.match(asset, /CROSS_BUILD_DEPENDENCY/);
    assert.match(asset, /暴露为交付约束/);
    assert.match(asset, /迁移验收/);
    assert.match(asset, /不要取消门禁/);
    assert.match(asset, /整体验收通过/);
  });

  it('supervisor-context.md states the supervisor owns the artifact and cannot rely on siblings', () => {
    const asset = readFileSync(join(REPO_ROOT, 'prompts/supervisor-context.md'), 'utf8');
    assert.match(asset, /delivery\.build/);
    assert.match(asset, /不能.*兄弟仓库/);
    assert.match(asset, /迁移验收/);
  });

  it('DESIGN.md documents both delivery semantics, the conflict/inference rules and the lock fields', () => {
    const design = readFileSync(join(REPO_ROOT, 'DESIGN.md'), 'utf8');
    assert.match(design, /冻结产物/);
    assert.match(design, /允许重编译/);
    assert.match(design, /`delivery\.build`/);
    assert.match(design, /DELIVERY_POLICY_CONFLICT/);
    assert.match(design, /CROSS_BUILD_DEPENDENCY/);
    assert.match(design, /delivery_build/);
    assert.match(design, /build_ran/);
    assert.match(design, /迁移验收/);
  });

  it('the embedded fallback master skill also carries the delivery rules', () => {
    // loadPromptAssets with an empty override dir exercises the fallback path.
    const prev = process.env['DSH_BRICKS_PROMPT_DIR'];
    process.env['DSH_BRICKS_PROMPT_DIR'] = '/nonexistent-dir-for-g035';
    try {
      const assets = loadPromptAssets();
      assert.match(assets.masterSkill, /frozen/);
      assert.match(assets.masterSkill, /recompilable/);
      assert.match(assets.masterSkill, /another building/);
    } finally {
      if (prev === undefined) delete process.env['DSH_BRICKS_PROMPT_DIR'];
      else process.env['DSH_BRICKS_PROMPT_DIR'] = prev;
    }
  });
});

describe('g-035: tool descriptions express the delivery semantics', () => {
  it('brick_upsert_brick / brick_integrate / brick_validate descriptions mention the semantics', async () => {
    const { inspectToolCatalogue } = await import('../tools.ts');
    const specs = inspectToolCatalogue();
    const byName = new Map(specs.map((s) => [s.name, s.description]));
    assert.match(byName.get('brick_upsert_brick') ?? '', /frozen/);
    assert.match(byName.get('brick_upsert_brick') ?? '', /recompilable/);
    assert.match(byName.get('brick_upsert_brick') ?? '', /no sibling checkout/);
    assert.match(byName.get('brick_integrate') ?? '', /NEVER run/);
    assert.match(byName.get('brick_integrate') ?? '', /CROSS_BUILD_DEPENDENCY/);
    assert.match(byName.get('brick_integrate') ?? '', /do not work around it/);
    assert.match(byName.get('brick_validate') ?? '', /cross-building build dependencies/);
  });

  it('parseBrick keeps delivery.build through a round trip', async () => {
    const { parseBrick } = await import('../tools.ts');
    const withBuild = parseBrick({
      id: 'b',
      title: 'B',
      layer: 'L0',
      kind: 'local',
      version: '0.1.0',
      status: 'active',
      delivery: { mode: 'dist-extract', build: 'frozen', extract_from: 'dist/**' },
    });
    assert.equal(withBuild.delivery?.build, 'frozen');
    const invalid = parseBrick({
      id: 'b',
      title: 'B',
      layer: 'L0',
      kind: 'local',
      version: '0.1.0',
      status: 'active',
      delivery: { mode: 'dist-extract', build: 'whatever' },
    });
    assert.equal(invalid.delivery?.build, undefined, 'an unknown build policy is dropped (the model validates)');
  });
});
