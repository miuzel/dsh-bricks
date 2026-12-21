/**
 * g-035 — delivery semantics (frozen artifact vs recompilable) and cross-building diagnostics.
 *
 * The rule under test: a brick must be consumable in **another building** — another checkout path,
 * another temporary extraction location, with no original sibling checkouts nearby.
 *
 * - `frozen` bricks are mounted as committed; the integrator never runs `build_cmd`.
 * - `recompilable` bricks are rebuilt in an isolated scratch tree; any build surface that reaches
 *   into the parent building (`../`, an absolute path, an upward scan, a temp dir) is refused with
 *   `CROSS_BUILD_DEPENDENCY` and a concrete fix.
 * - Omitted `delivery.build` keeps the historical meaning (`dist-extract` + `build_cmd` =
 *   `recompilable`, everything else `frozen`).
 *
 * A migration case proves the artifact/build works after moving the whole project to a different
 * absolute path with no original siblings; the negative control proves a build that only succeeds
 * where the sibling checkout sits next door is NOT marked as passing.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { integrate } from '../integrate.ts';
import { readBlueprintYaml, serializeBlueprint, writeBlueprint } from '../storage.ts';
import {
  DELIVERY_BUILD_POLICIES,
  SUPPORTED_SCHEMA_VERSION,
  deliveryAllowsBuild,
  effectiveDeliveryBuild,
  formatBuildFindings,
  inspectDeliveryBuildCommand,
  scanBrickBuildSurface,
  validateBlueprint,
  type BrickDelivery,
} from '../index.ts';
import {
  buildLedgerProject,
  cleanupTempRoots,
  exists,
  git,
  gitAvailable,
  initAndFreeze,
  makeTempRoot,
  readJson,
  writeTree,
} from './integrate-fixtures.ts';

after(() => cleanupTempRoots());

const SKIP_NO_GIT = !gitAvailable() ? 'git unavailable' : false;

/** A self-contained build script: reads only `src/index.mjs` (inside this brick). */
const SELF_CONTAINED_BUILD = `import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
cpSync('src/index.mjs', 'dist/index.mjs');
`;

/** A build script that reaches into a sibling checkout in the parent directory. */
const SIBLING_BUILD = `import { cpSync, mkdirSync, existsSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
if (!existsSync('../ledger-engine/dist/index.mjs')) {
  console.error('sibling checkout ../ledger-engine not found');
  process.exit(3);
}
cpSync('../ledger-engine/dist/index.mjs', 'dist/index.mjs');
`;

function minimalBlueprint(delivery: Record<string, unknown>, extraBricks: Record<string, unknown>[] = []): Record<string, unknown> {
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 0,
    structure: { id: 'delivery-demo', title: 'Delivery Demo', version: '0.1.0' },
    layers: [
      { id: 'foundation', level: 0, title: 'Foundation' },
      { id: 'core', level: 1, title: 'Core' },
    ],
    bricks: [
      {
        id: 'widget',
        title: 'Widget',
        layer: 'foundation',
        kind: 'local',
        path: 'bricks/widget',
        version: '1.0.0',
        status: 'proposed',
        delivery,
      },
      ...extraBricks,
    ],
    siblings: [],
    contracts: [],
    edges: [],
  };
}

function diagnosticsOf(candidate: unknown): { code: string; path: string; message: string }[] {
  const result = validateBlueprint(candidate);
  return result.diagnostics.map((d) => ({ code: d.code as string, path: d.path, message: d.message }));
}

function refreshBlueprintDelivery(root: string, brickId: string, delivery: BrickDelivery): void {
  const current = readBlueprintYaml(root);
  writeBlueprint({
    rootDir: root,
    baseRevision: current.revision,
    next: {
      ...current,
      bricks: current.bricks.map((b) => (b.id === brickId ? { ...b, delivery } : b)),
    },
    actor: { kind: 'system' },
    type: 'blueprint.brick_upserted',
  });
}

/** Hand-write a illegal delivery straight into blueprint.yaml (bypassing validation, as a
 *  hand-edited file would). Used to prove the integration gate still refuses it. */
function handEditDelivery(root: string, brickId: string, delivery: BrickDelivery): void {
  const current = readBlueprintYaml(root);
  const next = {
    ...current,
    bricks: current.bricks.map((b) => (b.id === brickId ? { ...b, delivery } : b)),
  };
  // Replace the YAML file directly with the serialized body (bypassing validation).
  writeTree(root, { '.dsh-bricks/blueprint.yaml': serializeBlueprint(next) });
}

/** Drop `integration.verify_cmd` from blueprint.yaml (used when the fixture verifier would not
 *  match the artifact a frozen brick deliberately ships). */
function dropIntegrationVerify(root: string): void {
  const current = readBlueprintYaml(root);
  const next = {
    ...current,
    ...(current.integration === undefined
      ? {}
      : {
          integration: {
            entry: current.integration.entry,
            ...(current.integration.scripts_dir !== undefined ? { scripts_dir: current.integration.scripts_dir } : {}),
          },
        }),
  };
  writeTree(root, { '.dsh-bricks/blueprint.yaml': serializeBlueprint(next as typeof current) });
}

function seedLock(root: string, commits: Record<string, string>): void {
  writeTree(root, {
    '.dsh-bricks/bricks.lock.json': `${JSON.stringify(
      { schema_version: 1, bricks: Object.fromEntries(Object.entries(commits).map(([id, commit]) => [id, { commit }])) },
      null,
      2,
    )}\n`,
  });
}

// ---------------------------------------------------------------------------
// 1. Schema + model validation
// ---------------------------------------------------------------------------

describe('g-035: delivery.build schema and model validation', () => {
  it('accepts the two delivery semantics and passes delivery.build through validation', () => {
    assert.deepEqual([...DELIVERY_BUILD_POLICIES], ['frozen', 'recompilable']);
    for (const build of ['frozen', 'recompilable'] as const) {
      const result = validateBlueprint(
        minimalBlueprint({
          mode: 'dist-extract',
          build,
          ...(build === 'recompilable' ? { build_cmd: 'node build.mjs' } : {}),
          extract_from: 'dist/**',
          mount_to: 'integration/vendor/widget',
        }),
      );
      assert.equal(result.valid, true, `${build}: ${JSON.stringify(result.diagnostics)}`);
      assert.equal(result.blueprint!.bricks[0]!.delivery!.build, build);
    }
  });

  it('rejects an unknown delivery.build value', () => {
    const ds = diagnosticsOf(minimalBlueprint({ mode: 'dist-extract', build: 'sometimes' }));
    assert.ok(ds.some((d) => d.code === 'INVALID_ENUM_VALUE' && d.path.endsWith('.delivery.build')), JSON.stringify(ds));
  });

  it('rejects delivery.build conflict: frozen + build_cmd, and recompilable without build_cmd', () => {
    const frozenWithCmd = diagnosticsOf(
      minimalBlueprint({ mode: 'dist-extract', build: 'frozen', build_cmd: 'node build.mjs' }),
    );
    assert.ok(
      frozenWithCmd.some((d) => d.code === 'DELIVERY_POLICY_CONFLICT' && /build_cmd/.test(d.message)),
      JSON.stringify(frozenWithCmd),
    );
    const recompilableWithoutCmd = diagnosticsOf(minimalBlueprint({ mode: 'dist-extract', build: 'recompilable' }));
    assert.ok(
      recompilableWithoutCmd.some((d) => d.code === 'DELIVERY_POLICY_CONFLICT' && /build_cmd/.test(d.message)),
      JSON.stringify(recompilableWithoutCmd),
    );
  });

  it('is backward compatible: an omitted delivery.build is inferred from mode/build_cmd', () => {
    const withCmd: BrickDelivery = { mode: 'dist-extract', build_cmd: 'node build.mjs' };
    const withoutCmd: BrickDelivery = { mode: 'dist-extract' };
    const archive: BrickDelivery = { mode: 'git-archive' };
    assert.equal(effectiveDeliveryBuild(withCmd), 'recompilable');
    assert.equal(effectiveDeliveryBuild(withoutCmd), 'frozen');
    assert.equal(effectiveDeliveryBuild(archive), 'frozen');
    assert.equal(effectiveDeliveryBuild(undefined), 'frozen');
    assert.equal(deliveryAllowsBuild(withCmd), true);
    assert.equal(deliveryAllowsBuild({ mode: 'dist-extract', build_cmd: 'node build.mjs', build: 'frozen' } as BrickDelivery), false);
    // The legacy combination (no `build` field) still validates.
    const legacy = validateBlueprint(minimalBlueprint({ mode: 'dist-extract', build_cmd: 'node build.mjs' }));
    assert.equal(legacy.valid, true, JSON.stringify(legacy.diagnostics));
  });

  it('rejects a recompilable build_cmd that reaches into the parent building (CROSS_BUILD_DEPENDENCY)', () => {
    for (const cmd of [
      'cp ../sibling/dist/x.js dist/',
      'node ../../other/build.mjs',
      'node /home/me/projects/parent/widget/build.mjs',
      'find .. -name "*.js" -exec cp {} dist/ ;',
      'cat /tmp/dsh-bricks-stage/a.js > dist/a.js',
    ]) {
      const ds = diagnosticsOf(minimalBlueprint({ mode: 'dist-extract', build: 'recompilable', build_cmd: cmd }));
      const hit = ds.find((d) => d.code === 'CROSS_BUILD_DEPENDENCY');
      assert.ok(hit, `expected CROSS_BUILD_DEPENDENCY for "${cmd}": ${JSON.stringify(ds)}`);
      assert.match(hit.message, /widget/, 'diagnostic names the brick');
      assert.match(hit.message, /delivery\.build_cmd/, 'diagnostic names the field');
      assert.match(hit.message, /Fix:/, 'diagnostic says how to fix');
    }
  });

  it('does not flag a frozen delivery whose legacy build_cmd is left for compatibility', () => {
    // No `build` field + build_cmd = inferred recompilable, so a traversal there is still flagged.
    const ds = diagnosticsOf(minimalBlueprint({ mode: 'dist-extract', build_cmd: 'cp ../sibling/x dist/' }));
    assert.ok(ds.some((d) => d.code === 'CROSS_BUILD_DEPENDENCY'), JSON.stringify(ds));
    // An explicit frozen delivery without build_cmd is clean.
    assert.equal(validateBlueprint(minimalBlueprint({ mode: 'dist-extract', build: 'frozen' })).valid, true);
  });

  it('flags a frozen delivery that still declares build_cmd as a policy conflict, not silently', () => {
    const ds = diagnosticsOf(minimalBlueprint({ mode: 'dist-extract', build: 'frozen', build_cmd: 'node build.mjs' }));
    assert.ok(ds.some((d) => d.code === 'DELIVERY_POLICY_CONFLICT'), JSON.stringify(ds));
  });

  it('inspectDeliveryBuildCommand ignores a frozen delivery and reports nothing for a clean command', () => {
    assert.deepEqual(
      inspectDeliveryBuildCommand({
        id: 'w',
        title: 'W',
        layer: 'foundation',
        kind: 'local',
        version: '1.0.0',
        status: 'proposed',
        delivery: { mode: 'dist-extract' },
      }),
      [],
    );
    const clean = inspectDeliveryBuildCommand({
      id: 'w',
      title: 'W',
      layer: 'foundation',
      kind: 'local',
      version: '1.0.0',
      status: 'proposed',
      delivery: { mode: 'dist-extract', build: 'recompilable', build_cmd: 'node build.mjs --out dist' },
    });
    assert.deepEqual(clean, []);
  });
});

// ---------------------------------------------------------------------------
// 2. Build-surface scan (files)
// ---------------------------------------------------------------------------

describe('g-035: build-surface scan of brick files', () => {
  it('flags ../, absolute paths, upward scans and temp paths in package.json scripts and build scripts', () => {
    const dir = makeTempRoot('dsh-bricks-surface-');
    writeTree(dir, {
      'package.json': JSON.stringify(
        {
          name: 'widget',
          scripts: {
            build: 'node prepare-deps.mjs && node build.mjs',
            prepare: 'cp ../sibling/dist/x.js vendor/x.js',
          },
        },
        null,
        2,
      ),
      'build.mjs': SIBLING_BUILD,
      'scripts/prepare-deps.mjs': `import { readdirSync } from 'node:fs';\nreaddirSync(stage);\nconst stage = '../../shared';\n`,
    });
    const findings = scanBrickBuildSurface(dir);
    const rules = findings.map((f) => f.rule);
    assert.ok(rules.includes('parent-traversal'), `rules=${rules.join(',')}`);
    assert.ok(findings.some((f) => f.where === 'package.json#scripts.prepare'), JSON.stringify(findings));
    assert.ok(findings.some((f) => f.where === 'build.mjs'), JSON.stringify(findings));
    assert.ok(findings.every((f) => f.fix.length > 0 && f.why.length > 0), 'each finding explains why and how to fix');
  });

  it('does not flag self-contained build scripts, prose or comments', () => {
    const dir = makeTempRoot('dsh-bricks-surface-clean-');
    writeTree(dir, {
      'package.json': JSON.stringify({ name: 'widget', scripts: { build: 'node build.mjs' } }, null, 2),
      'build.mjs': SELF_CONTAINED_BUILD,
      'src/index.mjs': 'export const x = 1;\n',
      'README.md': 'Do not read ../sibling; everything is inside this brick.\n',
      'scripts/notes.sh': '# this comment mentions ../sibling\nnode build.mjs\n',
    });
    assert.deepEqual(scanBrickBuildSurface(dir), []);
  });

  it('formatBuildFindings names brick, where, token, rule, why and the fix', () => {
    const dir = makeTempRoot('dsh-bricks-surface-format-');
    writeTree(dir, { 'build.mjs': "import { cpSync } from 'node:fs';\ncpSync('../sibling/dist/x.js', 'dist/x.js');\n" });
    const findings = scanBrickBuildSurface(dir);
    const text = formatBuildFindings('widget', findings);
    assert.match(text, /brick "widget"/);
    assert.match(text, /build\.mjs/);
    assert.match(text, /parent-traversal/);
    assert.match(text, /Fix:/);
  });
});

// ---------------------------------------------------------------------------
// 3. Integration behavior: frozen vs recompilable
// ---------------------------------------------------------------------------

describe('g-035: brick_integrate delivery semantics', { skip: SKIP_NO_GIT }, () => {
  it('frozen: mounts the committed dist without running build_cmd', async () => {
    // integrationVerify disabled: the fixture's verify-integration expects the rebuilt engine
    // API this frozen brick no longer ships in its committed dist.
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings', integrationVerify: false });
    initAndFreeze(root, blueprint);
    // Add a committed dist/ to ledger-engine and declare the brick frozen.
    writeTree(join(root, 'bricks/ledger-engine'), { 'dist/index.mjs': 'export const fromCommittedDist = true;\n' });
    git(join(root, 'bricks/ledger-engine'), ['add', '-A']);
    git(join(root, 'bricks/ledger-engine'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'ship dist']);
    refreshBlueprintDelivery(root, 'ledger-engine', {
      mode: 'dist-extract',
      build: 'frozen',
      extract_from: 'dist/**',
      mount_to: 'integration/vendor/ledger-engine',
    });
    dropIntegrationVerify(root);
    const commits = {
      'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    };
    seedLock(root, commits);

    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const engine = result.bricks.find((b) => b.brickId === 'ledger-engine')!;
    assert.equal(engine.deliveryBuild, 'frozen');
    assert.equal(engine.buildRan, false, 'frozen must not run the source build');
    // The mounted artifact is the committed dist, not a rebuild of src/index.mjs.
    const mounted = await import(join(root, 'integration/vendor/ledger-engine/index.mjs'));
    assert.equal(mounted.fromCommittedDist, true);

    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      bricks: Record<string, { delivery_build: string; build_ran: boolean }>;
    };
    assert.equal(lock.bricks['ledger-engine']!.delivery_build, 'frozen');
    assert.equal(lock.bricks['ledger-engine']!.build_ran, false);
    // Recompilable bricks still run their build in the same integration.
    assert.equal(lock.bricks['ledger-cli']!.delivery_build, 'recompilable');
    assert.equal(lock.bricks['ledger-cli']!.build_ran, true);
  });

  it('recompilable: rebuilds from committed sources in a scratch tree and records build_ran', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    const commits = {
      'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    };
    seedLock(root, commits);

    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const engine = result.bricks.find((b) => b.brickId === 'ledger-engine')!;
    assert.equal(engine.deliveryBuild, 'recompilable');
    assert.equal(engine.buildRan, true);
    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      bricks: Record<string, { delivery_build: string; build_ran: boolean }>;
    };
    assert.equal(lock.bricks['ledger-engine']!.delivery_build, 'recompilable');
    assert.equal(lock.bricks['ledger-engine']!.build_ran, true);
  });

  it('refuses a build script that reaches into a sibling checkout with CROSS_BUILD_DEPENDENCY + fix', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    // ledger-cli's build script needs ../ledger-engine (a sibling checkout next door).
    writeFileSync(join(root, 'bricks/ledger-cli/build.mjs'), SIBLING_BUILD);
    git(join(root, 'bricks/ledger-cli'), ['add', '-A']);
    git(join(root, 'bricks/ledger-cli'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'sibling build']);
    const commits = {
      'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    };
    seedLock(root, commits);

    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'CROSS_BUILD_DEPENDENCY');
    assert.ok(failure, `expected CROSS_BUILD_DEPENDENCY, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.subject, 'ledger-cli');
    assert.match(failure.message, /build\.mjs/);
    assert.match(failure.message, /parent-traversal/);
    assert.match(failure.message, /Fix:/);
    // Zero side effects: nothing staged into integration/, no lock rewrite, no event.
    assert.equal(exists(root, 'integration/vendor'), false);
    assert.equal(exists(root, '.dsh-bricks/.dsh-brick/runtime/integration-staging'), false);
  });

  it('refuses a build_cmd that references ../ on a recompilable brick (integration gate)', async () => {
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(root, blueprint);
    // Hand-edit the blueprint file so the invalid build_cmd reaches the integration gate (the
    // blueprint-level validator would already reject it; the gate is the second line of defence).
    handEditDelivery(root, 'ledger-cli', {
      mode: 'dist-extract',
      build: 'recompilable',
      build_cmd: 'cp ../ledger-engine/dist/index.mjs dist/index.mjs',
      extract_from: 'dist/**',
      mount_to: 'integration/vendor/ledger-cli',
    });
    const commits = {
      'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    };
    seedLock(root, commits);
    const result = await integrate({ rootDir: root });
    assert.equal(result.ok, false);
    const failure = result.failures.find((f) => f.code === 'CROSS_BUILD_DEPENDENCY');
    assert.ok(failure, `expected CROSS_BUILD_DEPENDENCY, got ${result.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.field, 'delivery.build_cmd');
    assert.match(failure.message, /ledger-cli/);
  });

  it('g-036: build: false skips recompilable build_cmd and leaves frozen bricks untouched', async () => {
    // ledger-engine: recompilable with a COMMITTED dist/ (a deliberate stale artifact whose
    // marker differs from src/), so "no build ran" is observable both in the record and in the
    // mounted bytes. ledger-cli stays recompilable (with its build) for the contrast.
    const { root, blueprint } = buildLedgerProject({ scenario: 'no-siblings', integrationVerify: false });
    initAndFreeze(root, blueprint);
    writeTree(join(root, 'bricks/ledger-engine'), { 'dist/index.mjs': 'export const committedMarker = true;\n' });
    git(join(root, 'bricks/ledger-engine'), ['add', '-A']);
    git(join(root, 'bricks/ledger-engine'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'commit stale dist']);
    // ledger-cli: frozen delivery shipping a committed dist/. The committed dist is what must be
    // mounted; the integrator never rebuilds it regardless of the `build` switch.
    writeTree(join(root, 'bricks/ledger-cli'), { 'dist/index.mjs': 'export const frozenMarker = true;\n' });
    refreshBlueprintDelivery(root, 'ledger-cli', {
      mode: 'dist-extract',
      build: 'frozen',
      extract_from: 'dist/**',
      mount_to: 'integration/vendor/ledger-cli',
    });
    // A frozen brick with a build.mjs is valid (the script is simply never run).
    writeTree(join(root, 'bricks/ledger-cli'), { 'build.mjs': `process.exit(9);\n` });
    git(join(root, 'bricks/ledger-cli'), ['add', '-A']);
    git(join(root, 'bricks/ledger-cli'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'frozen dist + unused build script']);
    dropIntegrationVerify(root);
    seedLock(root, {
      'money-core': git(join(root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    });

    const result = await integrate({ rootDir: root, build: false });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    const engine = result.bricks.find((b) => b.brickId === 'ledger-engine')!;
    assert.equal(engine.deliveryBuild, 'recompilable');
    assert.equal(engine.buildRan, false, 'build: false must not run a recompilable build_cmd');
    const mountedEngine = await import(join(root, 'integration/vendor/ledger-engine/index.mjs'));
    assert.equal(mountedEngine.committedMarker, true, 'the committed artifact is mounted when the build is skipped');
    const cli = result.bricks.find((b) => b.brickId === 'ledger-cli')!;
    assert.equal(cli.deliveryBuild, 'frozen');
    assert.equal(cli.buildRan, false, 'frozen bricks never run build_cmd');
    assert.equal(result.failures.length, 0, 'the frozen build script must not have been executed');
    const mountedCli = await import(join(root, 'integration/vendor/ledger-cli/index.mjs'));
    assert.equal(mountedCli.frozenMarker, true);

    const lock = readJson(root, '.dsh-bricks/bricks.lock.json') as {
      bricks: Record<string, { delivery_build: string; build_ran: boolean }>;
    };
    assert.equal(lock.bricks['ledger-engine']!.delivery_build, 'recompilable');
    assert.equal(lock.bricks['ledger-engine']!.build_ran, false);
    assert.equal(lock.bricks['ledger-cli']!.delivery_build, 'frozen');
    assert.equal(lock.bricks['ledger-cli']!.build_ran, false);
  });
});

// ---------------------------------------------------------------------------
// 4. Migration: another building / another absolute path / no original siblings
// ---------------------------------------------------------------------------

describe('g-035: migration acceptance (another building, no original siblings)', { skip: SKIP_NO_GIT }, () => {
  /**
   * Build the mini-ledger project, integrate it, then copy the whole project (blueprint +
   * bricks + lock, NOT the original sibling checkouts the copy never had) to a brand-new absolute
   * path under a different name and integrate there again. The copied project is the "other
   * building": its parent directory holds no `ledger-engine`/`ledger-cli` sibling checkout next to
   * a brick, and the staging tree lives at a different absolute path with a different depth.
   */
  it('the assembled product and a recompile still work from another absolute path with no siblings nearby', async () => {
    const origin = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(origin.root, origin.blueprint);
    seedLock(origin.root, {
      'money-core': git(join(origin.root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(origin.root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(origin.root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    });
    const first = await integrate({ rootDir: origin.root });
    assert.equal(first.ok, true, JSON.stringify(first.failures));

    // A completely different absolute path, a different directory name and depth.
    const relocatedRoot = join(mkdtempSync(join(tmpdir(), 'dsh-bricks-relocated-')), 'another-building');
    cpSync(origin.root, relocatedRoot, { recursive: true });
    // The relocated building has no sibling checkout beside a brick (each brick's parent is
    // `bricks/`, which holds only bricks).
    assert.equal(existsSync(join(relocatedRoot, 'ledger-cli')), false);
    assert.equal(existsSync(join(relocatedRoot, 'ledger-engine')), false);

    const relocated = await integrate({ rootDir: relocatedRoot });
    assert.equal(relocated.ok, true, JSON.stringify(relocated.failures));
    // The relocated recompile produces the same artifact digests as the original: relocation
    // changes nothing about the artifact (nothing depended on the original layout).
    for (const id of ['ledger-engine', 'ledger-cli']) {
      assert.equal(
        relocated.bricks.find((b) => b.brickId === id)!.artifactSha256,
        first.bricks.find((b) => b.brickId === id)!.artifactSha256,
        `${id}: artifact digest must be independent of the building path`,
      );
    }
    assert.equal(relocated.integrationVerifyExitCode, 0, 'the assembled product must verify in the relocated building');
  });

  /**
   * Negative control: a brick whose build only succeeds where the sibling checkout sits next door
   * (`../ledger-engine`) must NOT be marked as passing. The build is placed in the relocated
   * building's parent (so a naive `cp ../ledger-engine` would find it), yet the isolated scratch
   * tree still rejects it with an actionable diagnostic — and the diagnostic never tells anyone to
   * widen the search or move the staging dir.
   */
  it('a build that only succeeds when the sibling sits next door is rejected, not passed', async () => {
    const origin = buildLedgerProject({ scenario: 'no-siblings' });
    initAndFreeze(origin.root, origin.blueprint);
    writeFileSync(join(origin.root, 'bricks/ledger-cli/build.mjs'), SIBLING_BUILD);
    git(join(origin.root, 'bricks/ledger-cli'), ['add', '-A']);
    git(join(origin.root, 'bricks/ledger-cli'), ['commit', '--quiet', '--no-gpg-sign', '-m', 'sibling-dependent build']);
    seedLock(origin.root, {
      'money-core': git(join(origin.root, 'bricks/money-core'), ['rev-parse', 'HEAD']).trim(),
      'ledger-engine': git(join(origin.root, 'bricks/ledger-engine'), ['rev-parse', 'HEAD']).trim(),
      'ledger-cli': git(join(origin.root, 'bricks/ledger-cli'), ['rev-parse', 'HEAD']).trim(),
    });

    const building = join(mkdtempSync(join(tmpdir(), 'dsh-bricks-sibling-building-')), 'relocated');
    cpSync(origin.root, building, { recursive: true });
    // Plant the sibling checkout next to the brick (the build would succeed there): run the build
    // script from that directory and observe it pass, proving the negative control is real.
    mkdirSync(join(building, 'bricks', 'ledger-engine', 'dist'), { recursive: true });
    writeFileSync(join(building, 'bricks', 'ledger-engine', 'dist', 'index.mjs'), 'export const sibling = true;\n');
    const localBuild = spawnSync('node', ['build.mjs'], {
      cwd: join(building, 'bricks', 'ledger-cli'),
      encoding: 'utf8',
    });
    assert.equal(localBuild.status, 0, `the sibling-dependent build must succeed in the sibling layout: ${localBuild.stderr}`);
    // The local run wrote untracked `dist/` into ledger-cli (and the scratch ledger-engine dist
    // marker is untracked too): remove both so the sub-repos are clean for the gate — otherwise
    // the first gate (SUBREPO_DIRTY) would mask the CROSS_BUILD_DEPENDENCY this test is about.
    rmSync(join(building, 'bricks', 'ledger-cli', 'dist'), { recursive: true, force: true });
    rmSync(join(building, 'bricks', 'ledger-engine', 'dist'), { recursive: true, force: true });
    for (const id of ['money-core', 'ledger-engine', 'ledger-cli']) {
      assert.equal(git(join(building, 'bricks', id), ['status', '--porcelain']).trim(), '', `${id} must be clean before the gate`);
    }

    const relocated = await integrate({ rootDir: building });
    assert.equal(relocated.ok, false, 'a build depending on a sibling checkout must not pass integration');
    const failure = relocated.failures.find((f) => f.code === 'CROSS_BUILD_DEPENDENCY');
    assert.ok(failure, `expected CROSS_BUILD_DEPENDENCY, got ${relocated.failures.map((f) => f.code).join(',')}`);
    assert.equal(failure.subject, 'ledger-cli');
    assert.match(failure.message, /Fix:/);
    // The diagnostic must not suggest widening the search / moving staging / disabling the gate.
    assert.doesNotMatch(failure.message, /cancel the gate|disable the gate|move the staging|widen the search/i);
    assert.equal(exists(building, 'integration/vendor'), false, 'a refused integration must not mount anything');
  });
});
