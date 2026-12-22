import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DRIFTABLE_CONSUMER_STATUSES,
  bumpContractBreaking,
  computeSpecHash,
  diagnoseBrickRepo,
  freezeContract,
  normalizeHash,
  propagateContractDrift,
  recordMockVerified,
  resolveSpecPath,
  syncExternalChanges,
} from '../sync.ts';
import { readBlueprintYaml, initStructure, writeBlueprint, readConfig } from '../storage.ts';
import { readEvents, projectEvents } from '../events.ts';
import { BricksError } from '../errors.ts';
import type { Blueprint } from '../model.ts';
import {
  cleanupTempRoots,
  makeBlueprint,
  makeTempRoot,
  specFilesFor,
  type SiblingScenario,
} from './fixtures.ts';

const master = { kind: 'master' as const };
const system = { kind: 'system' as const };

function expectBricksError(fn: () => unknown, code: string): BricksError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof BricksError, `expected BricksError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail('expected a BricksError to be thrown');
}

interface Workspace {
  readonly root: string;
  readonly blueprint: Blueprint;
}

/** Initialize a temp structure with real spec files on disk and every contract frozen. */
function setup(scenario: SiblingScenario = 'with-mock'): Workspace {
  const root = makeTempRoot();
  const blueprint = makeBlueprint({ scenario });
  for (const [rel, content] of Object.entries(specFilesFor(blueprint))) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  initStructure({ rootDir: root, blueprint, actor: system });
  // Layer real hashes onto the on-disk blueprint so "frozen" is truthful from the start.
  const current = readBlueprintYaml(root);
  const contracts = current.contracts.map((c) => ({
    ...c,
    spec_hash: computeSpecHash(join(root, c.spec_path)),
  }));
  writeBlueprint({ rootDir: root, baseRevision: current.revision, next: { ...current, contracts }, actor: system, type: 'contract.frozen' });
  return { root, blueprint: readBlueprintYaml(root) };
}

function eventsOf(root: string) {
  return readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
}

/** Overwrite a contract's fields in a blueprint copy (spec_hash removal included). */
function withContracts(
  bp: Blueprint,
  patch: Record<string, Record<string, unknown>>,
): Blueprint {
  return {
    ...bp,
    contracts: bp.contracts.map((c) => {
      const p = patch[c.id];
      if (!p) return c;
      // `exactOptionalPropertyTypes`: an explicit `undefined` patch value means "drop the field".
      const merged: Record<string, unknown> = { ...c };
      for (const [key, value] of Object.entries(p)) {
        if (value === undefined) delete merged[key];
        else merged[key] = value;
      }
      return merged as unknown as Blueprint['contracts'][number];
    }),
  };
}

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function gitInit(dir: string, commit: boolean): void {
  mkdirSync(dir, { recursive: true });
  const run = (args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    });
  run(['init', '--quiet']);
  writeFileSync(join(dir, 'README.md'), '# brick\n');
  if (commit) {
    run(['add', '.']);
    run(['commit', '--quiet', '--no-gpg-sign', '-m', 'init']);
  }
}

describe('core/sync: spec hashing', () => {
  it('computes a stable sha256: prefixed hash', () => {
    const dir = makeTempRoot();
    const file = join(dir, 'spec.md');
    writeFileSync(file, 'hello');
    const hash = computeSpecHash(file);
    assert.match(hash, /^sha256:[0-9a-f]{64}$/);
    // Known SHA-256 of "hello".
    assert.equal(hash, 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });

  it('normalizes CRLF/CR and strips a BOM so cross-OS checkouts verify', () => {
    const dir = makeTempRoot();
    const lf = join(dir, 'lf.md');
    const crlf = join(dir, 'crlf.md');
    const bom = join(dir, 'bom.md');
    writeFileSync(lf, 'a\nb\n');
    writeFileSync(crlf, 'a\r\nb\r\n');
    writeFileSync(bom, '\ufeffa\nb\n');
    assert.equal(computeSpecHash(crlf), computeSpecHash(lf));
    assert.equal(computeSpecHash(bom), computeSpecHash(lf));
  });

  it('changes when content changes', () => {
    const dir = makeTempRoot();
    const file = join(dir, 'spec.md');
    writeFileSync(file, 'a');
    const before = computeSpecHash(file);
    writeFileSync(file, 'b');
    assert.notEqual(computeSpecHash(file), before);
  });

  it('normalizes the sha256: prefix for comparison', () => {
    assert.equal(normalizeHash('SHA256:ABC'), 'abc');
    assert.equal(normalizeHash('abc'), 'abc');
    assert.equal(normalizeHash(undefined), '');
  });

  it('refuses to resolve a spec path that escapes the root', () => {
    const root = makeTempRoot();
    const outside = join(makeTempRoot(), 'evil.md');
    writeFileSync(outside, 'pwned');
    assert.equal(resolveSpecPath(root, outside), null);
    assert.equal(resolveSpecPath(root, '../evil.md'), null);
    assert.equal(resolveSpecPath(root, 'contracts/missing.md'), null);
  });
});

describe('core/sync: freezeContract', () => {
  it('freezes a draft contract: computes spec_hash, transitions, writes contract.frozen', () => {
    const root = makeTempRoot();
    // Start from a draft contract (built as draft, not mutated into draft: frozen -> draft is
    // itself an illegal transition and would now be rejected by the write path).
    const draft = withContracts(makeBlueprint({ scenario: 'no-siblings' }), {
      'audit/log': { status: 'draft', spec_hash: undefined },
    });
    for (const [rel, content] of Object.entries(specFilesFor(draft))) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    initStructure({ rootDir: root, blueprint: draft, actor: system });
    const before = readBlueprintYaml(root);

    const result = freezeContract({ rootDir: root, contractId: 'audit/log', baseRevision: before.revision, actor: master });
    assert.match(result.specHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(result.contract.status, 'frozen');
    assert.equal(result.contract.spec_hash, result.specHash);
    assert.equal(result.revision, before.revision + 1);

    const onDisk = readBlueprintYaml(root);
    assert.equal(onDisk.contracts.find((c) => c.id === 'audit/log')!.spec_hash, result.specHash);
    // `contract.frozen` is the primary (first) event; status bookkeeping follows it in the batch.
    const batch = eventsOf(root).filter((e) => e.payload['revision'] === result.revision);
    assert.equal(batch[0]!.type, 'contract.frozen');
    assert.equal(batch[0]!.payload['batch_primary'], undefined);
    assert.equal(batch.filter((e) => e.payload['batch_primary'] === 'contract.frozen')[0]?.type, 'contract.defined');
    assert.equal(projectEvents(eventsOf(root)).contracts['audit/log']!.status, 'frozen');
  });

  it('refuses to freeze a missing spec file and writes nothing', () => {
    const root = makeTempRoot();
    // Build the draft states up front (freezing mutates status; drafting a frozen contract is illegal).
    const base = makeBlueprint({ scenario: 'no-siblings' });
    const draft = withContracts(base, { 'audit/log': { status: 'draft', spec_hash: undefined } });
    for (const [rel, content] of Object.entries(specFilesFor(draft))) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    initStructure({ rootDir: root, blueprint: draft, actor: system });

    // Sanity: freezing a present spec file works from the draft state.
    const ok = freezeContract({
      rootDir: root,
      contractId: 'audit/log',
      baseRevision: readBlueprintYaml(root).revision,
      actor: master,
    });
    assert.equal(ok.contract.status, 'frozen');

    // Now point the (still draft) contract at a genuinely missing file: `breaking -> draft` is not
    // allowed either, so start the second scenario from a fresh structure instead.
    const root2 = makeTempRoot();
    const brokenDraft = withContracts(base, {
      'audit/log': { status: 'draft', spec_hash: undefined, spec_path: 'contracts/does-not-exist.md' },
    });
    for (const [rel, content] of Object.entries(specFilesFor(brokenDraft))) {
      if (rel === 'contracts/does-not-exist.md') continue;
      mkdirSync(join(root2, rel, '..'), { recursive: true });
      writeFileSync(join(root2, rel), content);
    }
    initStructure({ rootDir: root2, blueprint: brokenDraft, actor: system });
    const snapshot = readFileSync(join(root2, '.dsh-bricks/blueprint.yaml'), 'utf8');
    expectBricksError(
      () =>
        freezeContract({
          rootDir: root2,
          contractId: 'audit/log',
          baseRevision: readBlueprintYaml(root2).revision,
          actor: master,
        }),
      'VALIDATION_FAILED',
    );
    assert.equal(readFileSync(join(root2, '.dsh-bricks/blueprint.yaml'), 'utf8'), snapshot);
  });

  it('rejects an illegal transition (frozen -> frozen) and a stale CAS', () => {
    const { root } = setup('no-siblings');
    const cur = readBlueprintYaml(root);
    expectBricksError(
      () => freezeContract({ rootDir: root, contractId: 'audit/log', baseRevision: cur.revision, actor: master }),
      'INVALID_TRANSITION',
    );
    expectBricksError(
      () => freezeContract({ rootDir: root, contractId: 'audit/log', baseRevision: 999, actor: master }),
      'REVISION_CONFLICT',
    );
    expectBricksError(
      () => freezeContract({ rootDir: root, contractId: 'ghost/x', baseRevision: cur.revision, actor: master }),
      'INVALID_INPUT',
    );
  });
});

describe('core/sync: drift propagation', () => {
  it('marks active/ready/integrated consumers as drifted and writes brick.drifted', () => {
    const { root } = setup('with-mock');
    const before = readBlueprintYaml(root);
    assert.deepEqual([...DRIFTABLE_CONSUMER_STATUSES], ['active', 'ready', 'integrated']);

    const result = propagateContractDrift({
      rootDir: root,
      baseRevision: before.revision,
      contractIds: ['auth/token'],
      actor: master,
      cause: 'breaking',
    });
    // `billing` (active) consumes auth/token; `gateway` consumes billing/invoice, not auth/token.
    assert.deepEqual(result.driftedBrickIds, ['billing']);

    const after = readBlueprintYaml(root);
    assert.equal(after.bricks.find((b) => b.id === 'billing')!.status, 'drifted');
    assert.equal(after.bricks.find((b) => b.id === 'auth')!.status, 'ready', 'provider untouched');

    const events = eventsOf(root);
    const drifted = events.filter((e) => e.type === 'brick.drifted');
    assert.equal(drifted.length, 1);
    assert.equal(drifted[0]!.payload['brick_id'], 'billing');
    // The commit is ONE batch: the primary `blueprint.external_sync` plus the `brick.drifted`
    // event (and any status bookkeeping) all share a single revision and one CAS check.
    const batch = events.filter((e) => e.payload['revision'] === after.revision);
    const primary = batch.filter((e) => e.payload['batch_primary'] === undefined);
    assert.deepEqual(primary.map((e) => e.type), ['blueprint.external_sync']);
    assert.ok(batch.some((e) => e.type === 'brick.drifted'), 'brick.drifted in the same batch');
    // Every brick.drifted of the batch names the bulk event it belongs to.
    for (const e of batch.filter((ev) => ev.type === 'brick.drifted')) {
      assert.equal(e.payload['batch_primary'], 'blueprint.external_sync');
    }
  });

  it('does not drift consumers outside active/ready/integrated', () => {
    const root = makeTempRoot();
    const blueprint = makeBlueprint({ scenario: 'no-siblings' });
    // `billing` is active; set it to verifying => not driftable.
    const adjusted: Blueprint = {
      ...blueprint,
      bricks: blueprint.bricks.map((b) => (b.id === 'billing' ? { ...b, status: 'verifying' as const } : b)),
    };
    for (const [rel, content] of Object.entries(specFilesFor(adjusted))) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    initStructure({ rootDir: root, blueprint: adjusted, actor: system });
    const cur = readBlueprintYaml(root);
    const result = propagateContractDrift({
      rootDir: root,
      baseRevision: cur.revision,
      contractIds: ['auth/token'],
      actor: master,
      cause: 'breaking',
    });
    assert.deepEqual(result.driftedBrickIds, []);
  });

  it('invalidates the mock of a sibling provider that declares one', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    const result = propagateContractDrift({
      rootDir: root,
      baseRevision: cur.revision,
      contractIds: ['payment/checkout'],
      actor: master,
      cause: 'breaking',
    });
    assert.deepEqual(result.invalidatedMocks, [{ siblingId: 'payment-gw', mockPath: 'mocks/payment-gw' }]);
    const state = projectEvents(eventsOf(root));
    assert.equal(state.mockVerification['payment-gw']!.valid, false);
  });

  it('mockless sibling: drift propagates to bricks but no mock is invalidated (no error)', () => {
    const { root } = setup('mockless');
    const cur = readBlueprintYaml(root);
    const result = propagateContractDrift({
      rootDir: root,
      baseRevision: cur.revision,
      contractIds: ['payment/checkout'],
      actor: master,
      cause: 'breaking',
    });
    assert.deepEqual(result.driftedBrickIds, ['billing']);
    assert.deepEqual(result.invalidatedMocks, []);
  });

  it('zero siblings: propagation is a clean no-op path for sibling-like contract ids', () => {
    const { root } = setup('no-siblings');
    const cur = readBlueprintYaml(root);
    const result = propagateContractDrift({
      rootDir: root,
      baseRevision: cur.revision,
      contractIds: ['nope/contract'],
      actor: master,
      cause: 'breaking',
    });
    assert.deepEqual(result.driftedBrickIds, []);
    assert.deepEqual(result.invalidatedMocks, []);
    assert.equal(result.revision, cur.revision, 'no write happened');
  });

  it('a stale base_revision leaves zero side effects (no orphan brick.drifted events)', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    const eventsBefore = readFileSync(join(root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8');
    const blueprintBefore = readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8');
    expectBricksError(
      () =>
        propagateContractDrift({
          rootDir: root,
          baseRevision: cur.revision + 5,
          contractIds: ['auth/token'],
          actor: master,
          cause: 'breaking',
        }),
      'REVISION_CONFLICT',
    );
    assert.equal(readFileSync(join(root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8'), eventsBefore);
    assert.equal(readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8'), blueprintBefore);
  });
});

describe('core/sync: bumpContractBreaking', () => {
  it('bumps a frozen contract and propagates drift to its consumers', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    const result = bumpContractBreaking({
      rootDir: root,
      contractId: 'auth/token',
      baseRevision: cur.revision,
      actor: master,
    });
    assert.deepEqual(result.driftedBrickIds, ['billing']);
    const after = readBlueprintYaml(root);
    assert.equal(after.contracts.find((c) => c.id === 'auth/token')!.status, 'breaking');
    assert.equal(after.bricks.find((b) => b.id === 'billing')!.status, 'drifted');
    const types = eventsOf(root).map((e) => e.type);
    assert.ok(types.includes('contract.breaking_bumped'));
    assert.ok(types.includes('brick.drifted'));
  });

  it('a breaking bump on a sibling contract invalidates only mock-bearing siblings', () => {
    for (const scenario of ['with-mock', 'mockless', 'no-siblings'] as const) {
      const { root } = setup(scenario);
      const cur = readBlueprintYaml(root);
      const target = scenario === 'no-siblings' ? 'auth/token' : 'payment/checkout';
      const result = bumpContractBreaking({ rootDir: root, contractId: target, baseRevision: cur.revision, actor: master });
      if (scenario === 'with-mock') {
        assert.deepEqual(result.invalidatedMocks, [{ siblingId: 'payment-gw', mockPath: 'mocks/payment-gw' }], scenario);
      } else {
        assert.deepEqual(result.invalidatedMocks, [], scenario);
      }
    }
  });
});

describe('core/sync: syncExternalChanges (contracts)', () => {
  it('detects a mutated frozen spec, marks consumers drifted and writes blueprint.external_sync', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    const spec = cur.contracts.find((c) => c.id === 'auth/token')!.spec_path;
    writeFileSync(join(root, spec), '# auth/token\nspec body CHANGED\n');

    const report = syncExternalChanges({ rootDir: root, actor: master, checkGit: false });
    assert.equal(report.externalChangesDetected, true);
    const finding = report.contracts.find((c) => c.contractId === 'auth/token')!;
    assert.equal(finding.problem, 'hash-mismatch');
    assert.notEqual(finding.actualHash, finding.expectedHash);
    assert.deepEqual(report.driftedBrickIds, ['billing']);
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'billing')!.status, 'drifted');
    assert.ok(eventsOf(root).some((e) => e.type === 'blueprint.external_sync'));
  });

  it('detects a deleted spec file as missing-spec-file', () => {
    const { root } = setup('no-siblings');
    const cur = readBlueprintYaml(root);
    const spec = cur.contracts.find((c) => c.id === 'auth/token')!.spec_path;
    writeFileSync(join(root, spec), ''); // truncate then remove
    execFileSync('rm', [join(root, spec)]);

    const report = syncExternalChanges({ rootDir: root, actor: master, checkGit: false });
    const finding = report.contracts.find((c) => c.contractId === 'auth/token')!;
    assert.equal(finding.problem, 'missing-spec-file');
    assert.deepEqual(report.driftedBrickIds, ['billing']);
  });

  it('reports no external changes when every frozen spec is intact', () => {
    const { root } = setup('with-mock');
    const report = syncExternalChanges({ rootDir: root, actor: master, checkGit: false });
    assert.equal(report.externalChangesDetected, false);
    assert.deepEqual(report.driftedBrickIds, []);
    assert.ok(report.contracts.every((c) => c.problem === null));
    assert.match(report.summary, /no external changes/);
  });

  it('apply=false diagnoses without mutating anything', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    writeFileSync(join(root, cur.contracts[0]!.spec_path), 'changed!\n');
    const before = readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8');
    const report = syncExternalChanges({ rootDir: root, actor: master, apply: false, checkGit: false });
    assert.equal(report.externalChangesDetected, true);
    assert.equal(readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8'), before);
    assert.ok(report.driftedBrickIds.length > 0, 'preview still lists what WOULD drift');
  });

  it('invalidates a sibling mock only when the sibling declares one', () => {
    for (const scenario of ['with-mock', 'mockless', 'no-siblings'] as const) {
      const { root } = setup(scenario);
      const cur = readBlueprintYaml(root);
      // Zero siblings: no sibling contract exists, so prove drift via an internal contract.
      const target = scenario === 'no-siblings' ? 'auth/token' : 'payment/checkout';
      const contract = cur.contracts.find((c) => c.id === target)!;
      writeFileSync(join(root, contract.spec_path), 'diverged\n');
      const report = syncExternalChanges({ rootDir: root, actor: master, checkGit: false });
      if (scenario === 'with-mock') {
        assert.deepEqual(report.invalidatedSiblingMocks, [{ siblingId: 'payment-gw', mockPath: 'mocks/payment-gw' }], scenario);
      } else {
        assert.deepEqual(report.invalidatedSiblingMocks, [], scenario);
      }
      assert.deepEqual(report.driftedBrickIds, ['billing'], scenario);
    }
  });

  it('reports sibling mock directories without requiring mocks/ to exist', () => {
    const { root } = setup('with-mock');
    const report = syncExternalChanges({ rootDir: root, actor: master, checkGit: false });
    assert.equal(report.siblingMocks.length, 1);
    assert.equal(report.siblingMocks[0]!.siblingId, 'payment-gw');
    assert.equal(report.siblingMocks[0]!.mockDirExists, existsSync(join(root, 'mocks/payment-gw')));

    const noSib = setup('no-siblings');
    const report2 = syncExternalChanges({ rootDir: noSib.root, actor: master, checkGit: false });
    assert.deepEqual(report2.siblingMocks, [], 'zero siblings => no mock diagnostics at all');
  });

  it('throws EXTERNAL_SYNC_ERROR for a blueprint that no longer validates', () => {
    const { root } = setup('no-siblings');
    writeFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'schema_version: 1\nrevision: 2\n');
    expectBricksError(() => syncExternalChanges({ rootDir: root, actor: master }), 'EXTERNAL_SYNC_ERROR');
  });
});

describe('core/sync: external git diagnostics', { skip: !gitAvailable() && 'git not installed' }, () => {
  function withRepoBrick(scenario: SiblingScenario = 'no-siblings') {
    const ws = setup(scenario);
    const cur = readBlueprintYaml(ws.root);
    return { root: ws.root, blueprint: cur };
  }

  it('detects a dirty work tree in bricks/<id>/', () => {
    const { root } = withRepoBrick();
    const brickDir = join(root, 'bricks/audit');
    gitInit(brickDir, true);

    const before = syncExternalChanges({ rootDir: root, actor: master });
    const clean = before.bricks.find((b) => b.brickId === 'audit')!;
    assert.equal(clean.isGitRepo, true);
    assert.equal(clean.dirty, false);
    assert.equal(clean.error, null);

    writeFileSync(join(brickDir, 'scratch.txt'), 'uncommitted\n');
    const after = syncExternalChanges({ rootDir: root, actor: master });
    const dirty = after.bricks.find((b) => b.brickId === 'audit')!;
    assert.equal(dirty.dirty, true);
    assert.ok(dirty.dirtyEntries.some((e) => e.includes('scratch.txt')));
    assert.equal(after.externalChangesDetected, true);
    assert.match(after.summary, /dirty sub-repo/);
  });

  it('detects HEAD drift from the declared delivery commit', () => {
    const root = makeTempRoot();
    mkdirSync(join(root, 'contracts'), { recursive: true });
    const brickDir = join(root, 'bricks/audit');
    gitInit(brickDir, true);
    const head = execFileSync('git', ['-C', brickDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const blueprint = makeBlueprint({ scenario: 'no-siblings' });
    for (const [rel, content] of Object.entries(specFilesFor(blueprint))) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    initStructure({ rootDir: root, blueprint, actor: system });

    // The declared commit is recorded in bricks.lock.json (DESIGN.md §2.2.2).
    writeFileSync(
      join(root, '.dsh-bricks/bricks.lock.json'),
      JSON.stringify({
        schema_version: 1,
        blueprint_revision: 1,
        bricks: { audit: { commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' } },
      }),
    );

    const report = syncExternalChanges({ rootDir: root, actor: master });
    const diag = report.bricks.find((b) => b.brickId === 'audit')!;
    assert.equal(diag.head, head);
    assert.equal(diag.declaredCommit, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    assert.equal(diag.headMismatch, true);
    assert.equal(report.externalChangesDetected, true);
    assert.match(report.summary, /HEAD mismatch/);

    // A matching declared commit (prefix form) clears the mismatch.
    writeFileSync(
      join(root, '.dsh-bricks/bricks.lock.json'),
      JSON.stringify({ schema_version: 1, bricks: { audit: { commit: head.slice(0, 12) } } }),
    );
    const clean = syncExternalChanges({ rootDir: root, actor: master });
    assert.equal(clean.bricks.find((b) => b.brickId === 'audit')!.headMismatch, false);
  });

  it('reports a non-git brick directory as a warning without failing the sync', () => {
    const { root } = withRepoBrick();
    mkdirSync(join(root, 'bricks/audit'), { recursive: true });
    const report = syncExternalChanges({ rootDir: root, actor: master });
    const diag = report.bricks.find((b) => b.brickId === 'audit')!;
    assert.equal(diag.isGitRepo, false);
    assert.ok(diag.error !== null);
    assert.equal(report.ok, true);
  });

  it('missing brick directory is reported quietly (unprovisioned brick)', () => {
    const { root } = withRepoBrick();
    const report = syncExternalChanges({ rootDir: root, actor: master });
    assert.equal(report.bricks.length, 4);
    const audit = report.bricks.find((b) => b.brickId === 'audit')!;
    assert.equal(audit.error, 'repository directory missing');
    assert.equal(report.warnings.length, 0, 'a not-yet-provisioned brick is not a warning');
  });

  it('diagnoseBrickRepo is a pure read (no writes to the repo)', () => {
    const { root } = withRepoBrick();
    const brickDir = join(root, 'bricks/auth');
    gitInit(brickDir, true);
    const blueprint = readBlueprintYaml(root);
    const brick = blueprint.bricks.find((b) => b.id === 'auth')!;
    const diag1 = diagnoseBrickRepo(root, brick);
    const diag2 = diagnoseBrickRepo(root, brick);
    assert.deepEqual(diag1, diag2);
    assert.equal(diag1.dirty, false);
  });
});

describe('core/sync: B3 bumpContractBreaking is ONE atomic CAS write', () => {
  it('bumps breaking AND drifts consumers in a single revision, single batch, single event log append', () => {
    const { root } = setup('with-mock');
    const before = readBlueprintYaml(root);
    const eventsBefore = eventsOf(root).length;

    const result = bumpContractBreaking({
      rootDir: root,
      contractId: 'auth/token',
      baseRevision: before.revision,
      actor: master,
    });

    // Exactly ONE revision bump — not two.
    assert.equal(result.revision, before.revision + 1);
    const after = readBlueprintYaml(root);
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.contracts.find((c) => c.id === 'auth/token')!.status, 'breaking');
    assert.equal(after.bricks.find((b) => b.id === 'billing')!.status, 'drifted');

    // Contract and consumers land in the same revision <=> no half-applied state was ever on disk.
    const batch = eventsOf(root).slice(eventsBefore);
    assert.equal(new Set(batch.map((e) => e.payload['revision'])).size, 1);
    assert.equal(batch[0]!.type, 'contract.breaking_bumped');
    assert.equal(batch[0]!.payload['batch_primary'], undefined);
    const drifted = batch.filter((e) => e.type === 'brick.drifted');
    assert.deepEqual(drifted.map((e) => e.payload['brick_id']), ['billing']);
    // Projection agrees with the file.
    const state = projectEvents(eventsOf(root));
    assert.equal(state.bricks['billing']!.status, 'drifted');
    assert.equal(state.contracts['auth/token']!.status, 'breaking');
  });

  it('single CAS: a stale base_revision leaves contract AND consumers untouched (no half state)', () => {
    const { root } = setup('with-mock');
    const before = readBlueprintYaml(root);
    const blueprintBefore = readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8');
    const eventsBefore = readFileSync(join(root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8');

    expectBricksError(
      () =>
        bumpContractBreaking({
          rootDir: root,
          contractId: 'auth/token',
          baseRevision: before.revision + 7,
          actor: master,
        }),
      'REVISION_CONFLICT',
    );

    assert.equal(readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8'), blueprintBefore);
    assert.equal(readFileSync(join(root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8'), eventsBefore);
    // The measured defect was "contract breaking, consumers not drifted". Neither happened.
    const cur = readBlueprintYaml(root);
    assert.equal(cur.contracts.find((c) => c.id === 'auth/token')!.status, 'frozen');
    assert.equal(cur.bricks.find((b) => b.id === 'billing')!.status, 'active');
  });

  it('sibling-provided contract: mock invalidation rides along in the same batch', () => {
    const { root } = setup('with-mock');
    // Verify the mock first so there is a valid state to invalidate.
    recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: system, contractIds: ['payment/checkout'] });
    assert.equal(projectEvents(eventsOf(root)).mockVerification['payment-gw']!.valid, true);

    const before = readBlueprintYaml(root);
    const result = bumpContractBreaking({
      rootDir: root,
      contractId: 'payment/checkout',
      baseRevision: before.revision,
      actor: master,
    });
    assert.equal(result.revision, before.revision + 1);
    assert.deepEqual(result.invalidatedMocks, [{ siblingId: 'payment-gw', mockPath: 'mocks/payment-gw' }]);
    assert.deepEqual(result.driftedBrickIds, ['billing']);

    const state = projectEvents(eventsOf(root));
    assert.equal(state.mockVerification['payment-gw']!.valid, false);
    const batch = eventsOf(root).filter((e) => e.payload['revision'] === result.revision);
    assert.ok(batch.some((e) => e.type === 'sibling.mock_verified' && e.payload['valid'] === false));
    assert.ok(batch.some((e) => e.type === 'brick.drifted' && e.payload['brick_id'] === 'billing'));
  });

  it('mockless sibling / zero siblings: graceful skip, still one revision', () => {
    for (const scenario of ['mockless', 'no-siblings'] as const) {
      const { root } = setup(scenario);
      const before = readBlueprintYaml(root);
      const contractId = scenario === 'mockless' ? 'payment/checkout' : 'auth/token';
      const result = bumpContractBreaking({
        rootDir: root,
        contractId,
        baseRevision: before.revision,
        actor: master,
      });
      assert.equal(result.revision, before.revision + 1, scenario);
      assert.deepEqual(result.invalidatedMocks, [], scenario);
      assert.equal(readBlueprintYaml(root).contracts.find((c) => c.id === contractId)!.status, 'breaking');
    }
  });
});

describe('core/sync: mock verification recording', () => {
  it('records sibling.mock_verified for a mock-bearing sibling', () => {
    const { root } = setup('with-mock');
    const result = recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: system, contractIds: ['payment/checkout'] });
    assert.equal(result.recorded, true);
    assert.equal(eventsOf(root).at(-1)!.type, 'sibling.mock_verified');
    assert.equal(projectEvents(eventsOf(root)).mockVerification['payment-gw']!.valid, true);
  });

  it('mockless sibling: nothing recorded and no error', () => {
    const { root } = setup('mockless');
    const result = recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: system });
    assert.equal(result.recorded, false);
  });

  it('unknown sibling raises INVALID_INPUT (distinct from a known sibling without a mock)', () => {
    const { root } = setup('no-siblings');
    const err = expectBricksError(
      () => recordMockVerified({ rootDir: root, siblingId: 'ghost', actor: system }),
      'INVALID_INPUT',
    );
    assert.equal(err.details['siblingId'], 'ghost');
    // Known-but-mockless stays a graceful no-op, never an error.
    const mocklessRoot = setup('mockless').root;
    const mockless = recordMockVerified({ rootDir: mocklessRoot, siblingId: 'payment-gw', actor: system });
    assert.equal(mockless.recorded, false);
  });

  it('re-verifying after invalidation restores a valid mock', () => {
    const { root } = setup('with-mock');
    const cur = readBlueprintYaml(root);
    propagateContractDrift({ rootDir: root, baseRevision: cur.revision, contractIds: ['payment/checkout'], actor: master, cause: 'breaking' });
    assert.equal(projectEvents(eventsOf(root)).mockVerification['payment-gw']!.valid, false);
    recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: system, contractIds: ['payment/checkout'] });
    assert.equal(projectEvents(eventsOf(root)).mockVerification['payment-gw']!.valid, true);
  });
});

describe('core/sync: config interplay', () => {
  it('reads the configured edit_mode used to gate breaking bumps', () => {
    const { root } = setup('no-siblings');
    assert.equal(readConfig(root).edit_mode, 'proposal-on-breaking');
  });
});

process.on('exit', cleanupTempRoots);
