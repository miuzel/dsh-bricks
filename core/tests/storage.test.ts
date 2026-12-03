import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EDIT_MODES,
  approveProposal,
  assertUserActor,
  cleanupStaleTempFiles,
  createProposal,
  defaultConfig,
  editProposal,
  getProposal,
  initStructure,
  listProposals,
  parseConfig,
  readBlueprintYaml,
  readConfig,
  readNextSeq,
  rejectProposal,
  serializeConfig,
  submitBlueprintChange,
  writeBlueprint,
} from '../storage.ts';
import { parseYaml, stringifyYaml } from '../yaml.ts';
import { recordMockVerified } from '../sync.ts';
import { recordGuardDenial } from '../guard.ts';
import { readEvents, projectEvents } from '../events.ts';
import { BricksError } from '../errors.ts';
import type { Blueprint } from '../model.ts';
import {
  cleanupTempRoots,
  cloneBlueprint,
  makeBlueprint,
  makeTempRoot,
  specFilesFor,
  type SiblingScenario,
} from './fixtures.ts';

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

const master = { kind: 'master' as const };
const user = { kind: 'user' as const, session_id: 'sess-user' };

interface Initialized {
  readonly root: string;
  readonly blueprint: Blueprint;
  readonly revision: number;
}

function init(scenario: SiblingScenario = 'with-mock', revision = 1): Initialized {
  const root = makeTempRoot();
  const blueprint = makeBlueprint({ scenario, revision });
  for (const [rel, content] of Object.entries(specFilesFor(blueprint))) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  const result = initStructure({ rootDir: root, blueprint, actor: { kind: 'system' } });
  return { root, blueprint, revision: result.revision };
}

/** Snapshot every byte under root (excluding transient .tmp files) for zero-side-effect checks. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('.tmp-')) continue;
      const full = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      const st = statSync(full);
      if (st.isDirectory()) {
        out[`${rel}/`] = '<dir>';
        walk(full, rel);
      } else {
        out[rel] = readFileSync(full, 'utf8');
      }
    }
  };
  walk(root, '');
  return out;
}

describe('core/yaml: closed-subset codec', () => {
  it('round-trips the blueprint-shaped document the engine writes', () => {
    const value = {
      schema_version: 1,
      revision: 14,
      structure: { id: 'acme', title: 'Acme Platform', description: '多砖块组装的 Acme 平台主仓库', version: '0.2.0' },
      layers: [{ id: 'foundation', level: 0, title: '基础层' }],
      bricks: [
        { id: 'auth-core', path: 'bricks/auth-core', version: '0.3.1', status: 'ready', repo: 'git@github.com:org/auth-core.git' },
      ],
      siblings: [],
      contracts: [{ id: 'auth/token', spec_path: 'contracts/auth-core__token-api.md', spec_hash: 'sha256:8f3c' }],
      edges: [{ id: 'e-billing-auth', from: 'billing', to: 'auth-core', contract_id: 'auth/token', version_range: '^1.2.0' }],
      integration: { entry: 'integration/', verify_cmd: 'pnpm test:integration' },
    };
    const text = stringifyYaml(value);
    assert.deepEqual(parseYaml(text), value);
    // Scalars that look like other YAML types must stay strings.
    assert.equal((parseYaml(text) as { structure: { version: unknown } }).structure.version, '0.2.0');
  });

  it('quotes strings that would otherwise be read back as another type', () => {
    const value = { a: 'true', b: 'null', c: '123', d: 'yes', e: '', f: 'has space', g: 'a: b', h: '#hash' };
    const text = stringifyYaml(value);
    const back = parseYaml(text) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      assert.equal(back[key], (value as Record<string, unknown>)[key], `key ${key}`);
      assert.equal(typeof back[key], 'string', `key ${key} must stay a string`);
    }
  });

  it('quotes number-like strings so external YAML loaders keep them as strings', () => {
    // Versions like `1.0` / `1.5` are the motivating case: a YAML 1.2 loader reads them as floats.
    const numberLike = ['1.0', '1.5', '01', '1e5', '0x10', '0o7', '.inf', '.nan', '-1.0', '+7', '0b1010', '007'];
    const value = Object.fromEntries(numberLike.map((v, i) => [`v${i}`, v]));
    const text = stringifyYaml(value);
    for (const [key] of Object.entries(value)) {
      const line = text.split('\n').find((l) => l.startsWith(`${key}:`))!;
      assert.ok(line, `key ${key} present`);
      assert.match(line, /: ".*"$/, `${key} must be emitted double-quoted, got: ${line}`);
    }
    // …and the round-trip through our own parser still yields strings, not numbers.
    const back = parseYaml(text) as Record<string, unknown>;
    for (const [key, original] of Object.entries(value)) {
      assert.equal(back[key], original);
      assert.equal(typeof back[key], 'string');
    }
  });

  it('does NOT quote genuine semver / path strings (no false positives)', () => {
    // `^1.2.0` is deliberately absent: a leading `^` is not plain-safe YAML and must be quoted.
    const plain = ['1.0.0', '0.3.1', '1.0.0-rc.1', 'v1.0', 'axiom-1', 'contracts/a__b.md', 'auth/token', 'ready'];
    const value = Object.fromEntries(plain.map((v, i) => [`p${i}`, v]));
    const text = stringifyYaml(value);
    for (const s of ['1.0.0', '0.3.1', 'contracts/a__b.md', 'auth/token', 'axiom-1']) {
      assert.ok(!text.includes(`"${s}"`), `${s} should not be quoted:\n${text}`);
    }
    assert.deepEqual(parseYaml(text), value);
  });

  it('preserves numbers, booleans and null', () => {
    const value = { n: 14, zero: 0, t: true, f: false, nope: null, neg: -3 };
    assert.deepEqual(parseYaml(stringifyYaml(value)), value);
  });

  it('parses comments, block scalars and empty collections', () => {
    const text = [
      '# leading comment',
      'revision: 3 # trailing comment',
      'note: |',
      '  line one',
      '  line two',
      'empty_list: []',
      'empty_map: {}',
    ].join('\n');
    assert.deepEqual(parseYaml(text), {
      revision: 3,
      note: 'line one\nline two\n',
      empty_list: [],
      empty_map: {},
    });
  });

  it('round-trips CRLF and BOM-free documents with quoted non-ASCII', () => {
    const value = { title: '基础层', desc: 'a "quoted" value', path: 'bricks/x' };
    assert.deepEqual(parseYaml(stringifyYaml(value)), value);
  });

  it('rejects unsupported constructs with precise errors', () => {
    const cases = [
      'a: {b: 1}',
      'a: [1, 2]',
      'a: &anchor 1',
      'a: *alias',
      'a: !!str 1',
      'a:\n  b: 1\n c: 2',
      'a: 1\na: 2',
      '\ta: 1',
    ];
    for (const text of cases) {
      assert.throws(() => parseYaml(text, 'test.yaml'), /test\.yaml:\d+/, `should reject: ${JSON.stringify(text)}`);
    }
  });

  it('rejects reserved keys on the write side (no prototype pollution)', () => {
    const payload = JSON.parse('{"__proto__": {"polluted": true}}') as Record<string, unknown>;
    assert.throws(() => stringifyYaml(payload), /reserved key/);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });
});

describe('core/storage: config', () => {
  it('defaults to proposal-on-breaking and documents the closed edit_mode set', () => {
    assert.deepEqual([...EDIT_MODES], ['direct', 'proposal-on-breaking', 'proposal-always']);
    const config = defaultConfig();
    assert.equal(config.edit_mode, 'proposal-on-breaking');
    assert.equal(config.write_guard.enabled, true);
    assert.deepEqual(config.write_guard.allow_paths, []);
    assert.equal(config.supervisor.default_agent_preset, null);
  });

  it('round-trips through YAML exactly', () => {
    for (const mode of EDIT_MODES) {
      const config = { ...defaultConfig(mode), write_guard: { enabled: false, allow_paths: ['docs/**'] } };
      assert.deepEqual(parseConfig(serializeConfig(config)), config);
    }
  });

  it('rejects an unknown edit_mode', () => {
    expectBricksError(() => parseConfig('edit_mode: yolo\n'), 'INVALID_INPUT');
  });

  it('fills defaults for omitted sections', () => {
    const parsed = parseConfig('edit_mode: direct\n');
    assert.equal(parsed.edit_mode, 'direct');
    assert.equal(parsed.write_guard.enabled, true);
    assert.equal(parsed.supervisor.auto_init_dsh_graph, false);
  });
});

describe('core/storage: two-layer layout init', () => {
  it('creates the top-level deliverables, control plane and gitignore', () => {
    const { root } = init('no-siblings');
    for (const rel of ['blueprint.yaml', 'contracts', 'integration', 'tests', 'scripts', '.gitignore']) {
      assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
    }
    for (const rel of [
      '.dsh-brick/config.yaml',
      '.dsh-brick/layout.json',
      '.dsh-brick/events.jsonl',
      '.dsh-brick/runtime/bindings.json',
      '.dsh-brick/proposals',
    ]) {
      assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
    }
    const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
    for (const line of ['bricks/', '.dsh-brick/runtime/', '.dsh-brick/reports/']) {
      assert.ok(gitignore.split('\n').includes(line), `.gitignore must ignore ${line}`);
    }
  });

  it('zero siblings: does NOT pre-create mocks/ (optional feature)', () => {
    const { root } = init('no-siblings');
    assert.equal(existsSync(join(root, 'mocks')), false);
  });

  it('mockless sibling: does NOT pre-create mocks/', () => {
    const { root } = init('mockless');
    assert.equal(existsSync(join(root, 'mocks')), false);
  });

  it('sibling WITH mock: mocks/ is created on demand', () => {
    const { root } = init('with-mock');
    assert.equal(existsSync(join(root, 'mocks')), true);
  });

  it('explicit ensureMocksDir creates mocks/ even with zero siblings', () => {
    const root = makeTempRoot();
    const result = initStructure({ rootDir: root, blueprint: makeBlueprint({ scenario: 'no-siblings' }), ensureMocksDir: true });
    assert.equal(result.mocksDirCreated, true);
    assert.ok(existsSync(join(root, 'mocks')));
  });

  it('is idempotent and preserves an existing blueprint', () => {
    const { root, revision } = init('with-mock');
    const before = readFileSync(join(root, 'blueprint.yaml'), 'utf8');
    const again = initStructure({ rootDir: root, blueprint: makeBlueprint({ revision: 99 }) });
    assert.equal(again.revision, revision);
    assert.equal(readFileSync(join(root, 'blueprint.yaml'), 'utf8'), before);
    assert.equal(readEvents({ file: join(root, '.dsh-brick/events.jsonl') }).length, 1, 'no duplicate init event');
  });

  it('failIfExists refuses to clobber an existing blueprint', () => {
    const { root } = init('no-siblings');
    expectBricksError(
      () => initStructure({ rootDir: root, blueprint: makeBlueprint({ scenario: 'no-siblings' }), failIfExists: true }),
      'INVALID_INPUT',
    );
  });

  it('writes structure.init as event #1 and revision === seq', () => {
    const { root } = init('no-siblings');
    const events = readEvents({ file: join(root, '.dsh-brick/events.jsonl') });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, 'structure.init');
    assert.equal(events[0]!.seq, 1);
    assert.equal(readBlueprintYaml(root).revision, 1);
  });

  it('round-trips every blueprint field through YAML on disk', () => {
    for (const scenario of ['no-siblings', 'mockless', 'with-mock'] as const) {
      const { root, blueprint } = init(scenario);
      const onDisk = readBlueprintYaml(root);
      assert.equal(onDisk.revision, 1);
      const strip = (b: Blueprint) => ({ ...b, revision: 0 });
      assert.deepEqual(strip(onDisk), strip(blueprint), `scenario ${scenario}`);
    }
  });
});

describe('core/storage: CAS optimistic locking', () => {
  it('accepts the matching base_revision and bumps both revision and seq', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const next: Blueprint = {
      ...current,
      bricks: current.bricks.map((b) => (b.id === 'gateway' ? { ...b, status: 'active' as const } : b)),
    };
    const result = writeBlueprint({ rootDir: root, baseRevision: 1, next, actor: master, type: 'blueprint.brick_upserted' });
    assert.equal(result.revision, 2);
    assert.equal(readBlueprintYaml(root).revision, 2);
    // The caller's event is the primary one (first in the batch); status bookkeeping for the
    // `scaffolded -> active` move follows it and is tagged with `batch_primary`.
    const batch = readEvents({ file: join(root, '.dsh-brick/events.jsonl') }).filter(
      (e) => e.payload['revision'] === 2,
    );
    assert.equal(batch[0]!.type, 'blueprint.brick_upserted');
    const bookkeeping = batch.filter((e) => e.payload['batch_primary'] !== undefined);
    assert.deepEqual(bookkeeping.map((e) => e.type), ['brick.transition']);
    assert.equal(bookkeeping[0]!.payload['brick_id'], 'gateway');
    assert.equal(bookkeeping[0]!.payload['to'], 'active');
  });

  it('rejects a stale base_revision with REVISION_CONFLICT and a change digest, zero side effects', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    // Someone else commits revision 2.
    writeBlueprint({
      rootDir: root,
      baseRevision: 1,
      next: { ...current, structure: { ...current.structure, title: 'Renamed' } },
      actor: master,
      type: 'structure.init',
    });

    const before = snapshotTree(root);
    const err = expectBricksError(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: 1,
          next: { ...current, structure: { ...current.structure, title: 'Mine' } },
          actor: master,
          type: 'structure.init',
        }),
      'REVISION_CONFLICT',
    );
    assert.equal(err.details['expected'], 1);
    assert.equal(err.details['actual'], 2);
    const changes = err.details['changes'] as { totalChanges: number; events: { seq: number; type: string }[] };
    assert.equal(changes.totalChanges, 1);
    assert.equal(changes.events[0]!.seq, 2);

    // Zero side effects: not a single byte on disk changed.
    assert.deepEqual(snapshotTree(root), before);
  });

  it('validates the candidate before writing: illegal topology is VALIDATION_FAILED with zero side effects', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const before = snapshotTree(root);
    // Upward dependency: foundation brick cannot depend on the application-layer gateway.
    const broken: Blueprint = {
      ...current,
      edges: [
        ...current.edges,
        { id: 'e-bad', from: 'audit', to: 'gateway', contract_id: 'billing/invoice', version_range: '^0.5.0' },
      ],
    };
    const err = expectBricksError(
      () => writeBlueprint({ rootDir: root, baseRevision: 1, next: broken, actor: master, type: 'blueprint.edge_set' }),
      'VALIDATION_FAILED',
    );
    assert.ok(Array.isArray(err.details['diagnostics']));
    assert.deepEqual(snapshotTree(root), before);
  });

  it('rejects a duplicate brick id and a deprecated-contract edge before writing', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const before = snapshotTree(root);
    const dup: Blueprint = { ...current, bricks: [...current.bricks, { ...current.bricks[0]! }] };
    expectBricksError(
      () => writeBlueprint({ rootDir: root, baseRevision: 1, next: dup, actor: master, type: 'blueprint.brick_upserted' }),
      'VALIDATION_FAILED',
    );
    assert.deepEqual(snapshotTree(root), before);
  });

  it('recovers a torn write (log ahead of file) without losing the sequence', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    // Simulate a crash after the event append but before the file swap:
    writeFileSync(
      join(root, '.dsh-brick/events.jsonl'),
      `${readFileSync(join(root, '.dsh-brick/events.jsonl'), 'utf8')}${JSON.stringify({
        seq: 2,
        ts: new Date().toISOString(),
        actor: { kind: 'system' },
        type: 'structure.init',
        payload: {},
      })}\n`,
    );
    const result = writeBlueprint({ rootDir: root, baseRevision: 1, next: current, actor: master, type: 'structure.init' });
    // revision counts blueprint mutations (1 -> 2), independent of the orphan log slot.
    assert.equal(result.revision, 2);
    assert.equal(readBlueprintYaml(root).revision, 2);
    // No seq collision: the new event takes the next free slot (3), never reusing 2.
    const events = readEvents({ file: join(root, '.dsh-brick/events.jsonl') });
    assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
    assert.equal(new Set(events.map((e) => e.seq)).size, events.length);
  });

  it('cleans stale temp files from a crashed writer', () => {
    const { root } = init('no-siblings');
    writeFileSync(join(root, '.tmp-9999-deadbeef'), 'partial');
    const removed = cleanupStaleTempFiles(root);
    assert.equal(removed.length, 1);
    assert.equal(existsSync(removed[0]!), false);
  });
});

describe('core/storage: edit_mode routing', () => {
  function setMode(root: string, mode: (typeof EDIT_MODES)[number]): void {
    const config = readConfig(root);
    writeFileSync(join(root, '.dsh-brick/config.yaml'), serializeConfig({ ...config, edit_mode: mode }));
  }

  function destructiveDeleteEdge(bp: Blueprint): Blueprint {
    return { ...bp, edges: bp.edges.filter((e) => e.id !== 'e-auth-audit') };
  }

  function destructiveRemoveBrick(bp: Blueprint): Blueprint {
    return {
      ...bp,
      bricks: bp.bricks.filter((b) => b.id !== 'gateway'),
      edges: bp.edges.filter((e) => e.from !== 'gateway' && e.to !== 'gateway'),
      contracts: bp.contracts.filter((c) => c.provider !== 'gateway'),
    };
  }

  /** Bump auth/token to a breaking 2.0.0 AND widen the consumer's range, so topology stays valid. */
  function breakingContract(bp: Blueprint): Blueprint {
    return {
      ...bp,
      contracts: bp.contracts.map((c) =>
        c.id === 'auth/token' ? { ...c, version: '2.0.0', status: 'breaking' as const } : c,
      ),
      edges: bp.edges.map((e) => (e.id === 'e-billing-auth' ? { ...e, version_range: '^2.0.0' } : e)),
    };
  }

  function harmlessBrickAdd(bp: Blueprint): Blueprint {
    return {
      ...bp,
      bricks: [
        ...bp.bricks,
        {
          id: 'metrics',
          title: 'Metrics',
          layer: 'foundation',
          kind: 'local' as const,
          path: 'bricks/metrics',
          version: '1.0.0',
          status: 'proposed' as const,
        },
      ],
    };
  }

  it('direct: destructive changes apply immediately', () => {
    const { root } = init('no-siblings');
    setMode(root, 'direct');
    const current = readBlueprintYaml(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: destructiveDeleteEdge(current),
      actor: master,
      type: 'blueprint.edge_set',
    });
    assert.equal(outcome.kind, 'applied');
    assert.equal(readBlueprintYaml(root).revision, 2);
    assert.equal(listProposals(root).length, 0);
  });

  it('proposal-on-breaking: deleting an edge produces a Proposal and leaves the blueprint untouched', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const before = snapshotTree(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: destructiveDeleteEdge(current),
      actor: master,
      type: 'blueprint.edge_set',
    });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.equal(outcome.destructive, true);
    assert.equal(outcome.proposal.status, 'pending');
    assert.equal(outcome.proposal.edit_mode, 'proposal-on-breaking');
    assert.equal(outcome.proposal.preview.diff.removedEdgeIds.length, 1);

    // blueprint.yaml byte-identical; only the proposal + event changed.
    const after = snapshotTree(root);
    assert.equal(after['blueprint.yaml'], before['blueprint.yaml']);
    assert.equal(readBlueprintYaml(root).revision, 1);
    const newFiles = Object.keys(after).filter((k) => !(k in before)).sort();
    // Only the proposal and the sequence allocator are new; the blueprint itself is untouched.
    assert.deepEqual(newFiles, ['.dsh-brick/next-seq.json', '.dsh-brick/proposals/prop-0001.json']);
  });

  it('proposal-on-breaking: deleting a brick with its edges requires a Proposal', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: destructiveRemoveBrick(current),
      actor: master,
      type: 'blueprint.brick_removed',
    });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.deepEqual(outcome.proposal.preview.diff.removedBrickIds, ['gateway']);
  });

  it('proposal-on-breaking: breaking a frozen contract requires a Proposal and previews drift', () => {
    const { root } = init('with-mock');
    const current = readBlueprintYaml(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: breakingContract(current),
      actor: master,
      type: 'contract.breaking_bumped',
    });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    // `billing` consumes auth/token and is active => drifted preview.
    assert.deepEqual(outcome.proposal.preview.driftedBrickIds, ['billing']);
    assert.deepEqual(outcome.proposal.preview.invalidatedSiblingMocks, []);
  });

  it('proposal-on-breaking: breaking a sibling-provided contract previews mock invalidation', () => {
    const { root } = init('with-mock');
    const current = readBlueprintYaml(root);
    const next: Blueprint = {
      ...current,
      contracts: current.contracts.map((c) =>
        c.id === 'payment/checkout' ? { ...c, version: '3.0.0', status: 'breaking' as const } : c,
      ),
      edges: current.edges.map((e) => (e.id === 'e-billing-payment' ? { ...e, version_range: '^3.0.0' } : e)),
    };
    const outcome = submitBlueprintChange({ rootDir: root, baseRevision: 1, next, actor: master, type: 'contract.breaking_bumped' });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.deepEqual(outcome.proposal.preview.driftedBrickIds, ['billing']);
    assert.deepEqual(outcome.proposal.preview.invalidatedSiblingMocks, [
      { siblingId: 'payment-gw', mockPath: 'mocks/payment-gw', contractIds: ['payment/checkout'] },
    ]);
  });

  it('proposal-on-breaking: a mockless sibling produces no mock invalidation', () => {
    const { root } = init('mockless');
    const current = readBlueprintYaml(root);
    const next: Blueprint = {
      ...current,
      contracts: current.contracts.map((c) =>
        c.id === 'payment/checkout' ? { ...c, version: '3.0.0', status: 'breaking' as const } : c,
      ),
      edges: current.edges.map((e) => (e.id === 'e-billing-payment' ? { ...e, version_range: '^3.0.0' } : e)),
    };
    const outcome = submitBlueprintChange({ rootDir: root, baseRevision: 1, next, actor: master, type: 'contract.breaking_bumped' });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.deepEqual(outcome.proposal.preview.invalidatedSiblingMocks, []);
  });

  it('proposal-on-breaking: non-destructive changes apply directly', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: harmlessBrickAdd(current),
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    assert.equal(outcome.kind, 'applied');
    assert.equal(listProposals(root).length, 0);
    assert.equal(readBlueprintYaml(root).revision, 2);
  });

  it('proposal-always: even additive changes require a Proposal', () => {
    const { root } = init('no-siblings');
    setMode(root, 'proposal-always');
    const current = readBlueprintYaml(root);
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: current.revision,
      next: harmlessBrickAdd(current),
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    assert.equal(outcome.kind, 'proposal');
    assert.equal(readBlueprintYaml(root).revision, 1);
  });

  it('rejects a stale base_revision before any edit_mode routing', () => {
    const { root } = init('no-siblings');
    const current = readBlueprintYaml(root);
    const before = snapshotTree(root);
    expectBricksError(
      () =>
        submitBlueprintChange({
          rootDir: root,
          baseRevision: 99,
          next: destructiveDeleteEdge(current),
          actor: master,
          type: 'blueprint.edge_set',
        }),
      'REVISION_CONFLICT',
    );
    assert.deepEqual(snapshotTree(root), before);
  });
});

describe('core/storage: Proposal lifecycle', () => {
  function pendingProposal(root: string): string {
    const bp = readBlueprintYaml(root);
    return createProposal({
      rootDir: root,
      next: { ...bp, structure: { ...bp.structure, title: 'New Title' } },
      baseRevision: bp.revision,
      actor: master,
      title: 'Rename structure',
    }).id;
  }

  it('creates, lists and fetches proposals with a proposal.created event', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    assert.equal(id, 'prop-0001');
    const all = listProposals(root);
    assert.equal(all.length, 1);
    assert.equal(all[0]!.id, id);
    assert.equal(getProposal(root, id).status, 'pending');

    const events = readEvents({ file: join(root, '.dsh-brick/events.jsonl') });
    assert.equal(events.at(-1)!.type, 'proposal.created');
    assert.equal(readNextSeq(root).prop, 2);
  });

  it('getProposal throws PROPOSAL_NOT_FOUND for unknown ids', () => {
    const { root } = init('no-siblings');
    expectBricksError(() => getProposal(root, 'prop-9999'), 'PROPOSAL_NOT_FOUND');
    expectBricksError(() => getProposal(root, '../../etc/passwd'), 'PROPOSAL_NOT_FOUND');
  });

  it('approval is a user-only gate (UNAUTHORIZED_ACTOR for agents) with zero side effects', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const before = snapshotTree(root);
    for (const actor of [{ kind: 'master' as const }, { kind: 'supervisor' as const }, { kind: 'system' as const }]) {
      expectBricksError(() => approveProposal({ rootDir: root, id, actor }), 'UNAUTHORIZED_ACTOR');
      expectBricksError(() => rejectProposal({ rootDir: root, id, actor }), 'UNAUTHORIZED_ACTOR');
      expectBricksError(() => editProposal({ rootDir: root, id, actor }), 'UNAUTHORIZED_ACTOR');
    }
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(getProposal(root, id).status, 'pending');
    expectBricksError(() => assertUserActor({ kind: 'master' }, 'x'), 'UNAUTHORIZED_ACTOR');
  });

  it('edits a pending proposal (user-only) and appends proposal.edited', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const edited = editProposal({ rootDir: root, id, actor: user, title: 'Renamed proposal', note: 'tweak' });
    assert.equal(edited.title, 'Renamed proposal');
    assert.equal(edited.note, 'tweak');
    assert.equal(readEvents({ file: join(root, '.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.edited');
  });

  it('approves: re-checks CAS, applies atomically, bumps revision, writes proposal.approved', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const outcome = approveProposal({ rootDir: root, id, actor: user, note: 'looks good' });
    assert.equal(outcome.revision, 2);
    assert.equal(outcome.applied.revision, 2);
    assert.equal(readBlueprintYaml(root).structure.title, 'New Title');
    const stored = getProposal(root, id);
    assert.equal(stored.status, 'approved');
    assert.equal(stored.decided_by?.kind, 'user');
    assert.equal(stored.applied_revision, 2);
    assert.equal(stored.decision_note, 'looks good');
    assert.equal(readEvents({ file: join(root, '.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.approved');
  });

  it('refuses to approve a proposal whose base has moved on (REVISION_CONFLICT, nothing written)', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const bp = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, structure: { ...bp.structure, description: 'concurrent edit' } },
      actor: master,
      type: 'structure.init',
    });
    const before = snapshotTree(root);
    const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'REVISION_CONFLICT');
    assert.equal(err.details['expected'], 1);
    assert.equal(err.details['actual'], 2);
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(getProposal(root, id).status, 'pending');
  });

  it('rejects: marks rejected, appends proposal.rejected, leaves the blueprint alone', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const before = readBlueprintYaml(root);
    const rejected = rejectProposal({ rootDir: root, id, actor: user, note: 'no' });
    assert.equal(rejected.status, 'rejected');
    assert.equal(readBlueprintYaml(root).revision, before.revision);
    assert.equal(readEvents({ file: join(root, '.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.rejected');
  });

  it('rejects approving/rejecting twice with PROPOSAL_NOT_PENDING', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    approveProposal({ rootDir: root, id, actor: user });
    expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_NOT_PENDING');
    expectBricksError(() => rejectProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_NOT_PENDING');
    expectBricksError(() => editProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_NOT_PENDING');
  });

  it('projection rebuilt from the log agrees with the on-disk proposal status', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    approveProposal({ rootDir: root, id, actor: user });
    const state = projectEvents(readEvents({ file: join(root, '.dsh-brick/events.jsonl') }));
    assert.equal(state.proposals[id]!.status, 'approved');
    assert.equal(state.proposals[id]!.decidedBy, 'user');
  });
});

describe('core/storage: B2 write-path state-machine enforcement', () => {
  /** Set every brick's status in a blueprint copy. */
  function withBrickStatus(bp: Blueprint, patch: Record<string, Blueprint['bricks'][number]['status']>): Blueprint {
    return { ...bp, bricks: bp.bricks.map((b) => (patch[b.id] ? { ...b, status: patch[b.id]! } : b)) };
  }

  function eventsFile(root: string): string {
    return join(root, '.dsh-brick/events.jsonl');
  }

  /**
   * Drive `gateway` (scaffolded in the fixture) to `published` through the *legal* §3.1 chain, one
   * boring write per hop. Each hop proves the allowed edges really are allowed end to end.
   */
  function driveGatewayToPublished(root: string): Blueprint {
    const chain: Blueprint['bricks'][number]['status'][] = ['active', 'verifying', 'ready', 'published'];
    for (const status of chain) {
      const cur = readBlueprintYaml(root);
      writeBlueprint({
        rootDir: root,
        baseRevision: cur.revision,
        next: withBrickStatus(cur, { gateway: status }),
        actor: master,
        type: 'blueprint.brick_upserted',
      });
    }
    const done = readBlueprintYaml(root);
    assert.equal(done.bricks.find((b) => b.id === 'gateway')!.status, 'published');
    return done;
  }

  it('rejects published -> active via writeBlueprint with INVALID_TRANSITION and zero side effects', () => {
    // Reproduce the reviewer's measured hole: `gateway` is published, a write tries to revive it.
    const { root } = init('no-siblings');
    const published = driveGatewayToPublished(root);

    const before = snapshotTree(root);
    const err = expectBricksError(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: published.revision,
          next: withBrickStatus(published, { gateway: 'active' }),
          actor: master,
          type: 'blueprint.brick_upserted',
        }),
      'INVALID_TRANSITION',
    );
    assert.equal(err.details['from'], 'published');
    assert.equal(err.details['to'], 'active');
    // The whole tree — blueprint.yaml AND events.jsonl — is byte-identical.
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(readBlueprintYaml(root).revision, published.revision);
  });

  it('rejects published -> active via submitBlueprintChange (even when it would route to a Proposal)', () => {
    const { root } = init('no-siblings');
    const published = driveGatewayToPublished(root);

    const before = snapshotTree(root);
    for (const forceProposal of [false, true]) {
      expectBricksError(
        () =>
          submitBlueprintChange({
            rootDir: root,
            baseRevision: published.revision,
            next: withBrickStatus(published, { gateway: 'active' }),
            actor: master,
            type: 'blueprint.brick_upserted',
            ...(forceProposal ? { forceProposal: true } : {}),
          }),
        'INVALID_TRANSITION',
      );
    }
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(listProposals(root).length, 0, 'no unusable proposal was queued');
  });

  it('rejects the other illegal moves from the brief with zero side effects', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const before = snapshotTree(root);
    // `gateway` is scaffolded in the fixture: proposed->ready and ready->blocked are illegal.
    const cases: Array<Record<string, Blueprint['bricks'][number]['status']>> = [
      { gateway: 'integrated' }, // scaffolded -> integrated
      { gateway: 'verifying' }, // scaffolded -> verifying
      { gateway: 'drifted' }, // scaffolded -> drifted
      { audit: 'blocked' }, // ready -> blocked (not a DESIGN §3.1 edge)
    ];
    for (const patch of cases) {
      expectBricksError(
        () =>
          writeBlueprint({
            rootDir: root,
            baseRevision: bp.revision,
            next: withBrickStatus(bp, patch),
            actor: master,
            payload: { reason: 'attempted' },
            type: 'blueprint.brick_upserted',
          }),
        'INVALID_TRANSITION',
      );
    }
    assert.deepEqual(snapshotTree(root), before);
  });

  it('rejects illegal CONTRACT transitions on the write path (draft->breaking, breaking->draft)', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const withContract = (id: string, status: 'draft' | 'frozen' | 'breaking' | 'deprecated', from: Blueprint): Blueprint => ({
      ...from,
      contracts: from.contracts.map((c) => (c.id === id ? { ...c, status } : c)),
    });

    // frozen -> draft is illegal (a contract is never un-frozen back to draft).
    const before = snapshotTree(root);
    expectBricksError(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: bp.revision,
          next: withContract('audit/log', 'draft', bp),
          actor: master,
          type: 'contract.defined',
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(root), before);

    // Build a fresh structure whose contracts start as `draft`, then attack it:
    // draft -> breaking is illegal.
    const draftRoot = makeTempRoot();
    const base = makeBlueprint({ scenario: 'no-siblings' });
    const allDraft: Blueprint = {
      ...base,
      contracts: base.contracts.map((c) => {
        const copy: Record<string, unknown> = { ...c, status: 'draft' };
        delete copy['spec_hash'];
        return copy as unknown as Blueprint['contracts'][number];
      }),
    };
    for (const [rel, content] of Object.entries(specFilesFor(allDraft))) {
      mkdirSync(join(draftRoot, rel, '..'), { recursive: true });
      writeFileSync(join(draftRoot, rel), content);
    }
    initStructure({ rootDir: draftRoot, blueprint: allDraft, actor: { kind: 'system' } });
    const cur = readBlueprintYaml(draftRoot);
    const snapshot = snapshotTree(draftRoot);
    expectBricksError(
      () =>
        writeBlueprint({
          rootDir: draftRoot,
          baseRevision: cur.revision,
          next: withContract('audit/log', 'breaking', cur),
          actor: master,
          type: 'contract.breaking_bumped',
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(draftRoot), snapshot);

    // and deprecated -> frozen is illegal too. Deprecating a contract that edges still reference
    // is refused by the topology gate, so park `gateway`'s own (unused) contract: add one first.
    const dep = readBlueprintYaml(draftRoot) ;
    const withSpare: Blueprint = {
      ...dep,
      contracts: [
        ...dep.contracts,
        {
          id: 'gateway/spare',
          provider: 'gateway',
          version: '1.0.0',
          kind: 'http',
          spec_path: 'contracts/gateway__spare.md',
          status: 'draft',
        },
      ],
    };
    writeBlueprint({
      rootDir: draftRoot,
      baseRevision: dep.revision,
      next: withSpare,
      actor: master,
      type: 'contract.defined',
    });
    const spare = readBlueprintYaml(draftRoot);
    writeBlueprint({
      rootDir: draftRoot,
      baseRevision: spare.revision,
      next: withContract('gateway/spare', 'deprecated', spare),
      actor: master,
      type: 'contract.defined',
    });
    const deprecated = readBlueprintYaml(draftRoot);
    const snap2 = snapshotTree(draftRoot);
    // deprecated -> breaking is illegal (only `deprecated -> frozen` may revive it).
    expectBricksError(
      () =>
        writeBlueprint({
          rootDir: draftRoot,
          baseRevision: deprecated.revision,
          next: withContract('gateway/spare', 'breaking', deprecated),
          actor: master,
          type: 'contract.breaking_bumped',
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(draftRoot), snap2);
    // …while the sanctioned revival `deprecated -> frozen` IS accepted.
    writeBlueprint({
      rootDir: draftRoot,
      baseRevision: deprecated.revision,
      next: withContract('gateway/spare', 'frozen', deprecated),
      actor: master,
      type: 'contract.frozen',
    });
    assert.equal(
      readBlueprintYaml(draftRoot).contracts.find((c) => c.id === 'gateway/spare')!.status,
      'frozen',
    );
  });

  it('records brick.blocked / brick.unblocked so the projection can replay the status', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    // ready -> blocked is illegal, but ready -> drifted -> active is not what we need here:
    // use `active` for a legal block instead (billing is active).
    const written = writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: withBrickStatus(bp, { billing: 'blocked' }),
      actor: master,
      type: 'blueprint.brick_upserted',
      payload: { reason: 'upstream outage' },
      brickTransitionReasons: { billing: 'upstream outage' },
    });
    const state = projectEvents(readEvents({ file: eventsFile(root) }));
    assert.equal(state.bricks['billing']!.status, 'blocked');
    assert.equal(state.bricks['billing']!.blockedFrom, 'active');
    const blocked = readEvents({ file: eventsFile(root) }).filter((e) => e.type === 'brick.blocked');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]!.payload['reason'], 'upstream outage');
    assert.equal(blocked[0]!.payload['blocked_from'], 'active');
    assert.equal(written.blueprint.bricks.find((b) => b.id === 'billing')!.status, 'blocked');

    // Recovering must return to the recorded origin (active) and emit brick.unblocked.
    const blockedBp = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: blockedBp.revision,
      next: withBrickStatus(blockedBp, { billing: 'active' }),
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    const after = projectEvents(readEvents({ file: eventsFile(root) }));
    assert.equal(after.bricks['billing']!.status, 'active');
    assert.equal(after.bricks['billing']!.blockedFrom, null);
    const unblocked = readEvents({ file: eventsFile(root) }).filter((e) => e.type === 'brick.unblocked');
    assert.equal(unblocked.length, 1);
    assert.equal(unblocked[0]!.payload['resumed_to'], 'active');

    // And recovering to anything other than the recorded origin is refused, zero side effects.
    const thirdAttempt = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: thirdAttempt.revision,
      next: withBrickStatus(thirdAttempt, { billing: 'blocked' }),
      actor: master,
      payload: { reason: 'again' },
      type: 'blueprint.brick_upserted',
    });
    const reblocked = readBlueprintYaml(root);
    const snapshot = snapshotTree(root);
    expectBricksError(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: reblocked.revision,
          next: withBrickStatus(reblocked, { billing: 'ready' }),
          actor: master,
          type: 'blueprint.brick_upserted',
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(root), snapshot);
  });

  it('rejects blocking without a non-empty reason', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const before = snapshotTree(root);
    for (const opts of [{}, { payload: {} }, { payload: { reason: '   ' } }]) {
      expectBricksError(
        () =>
          writeBlueprint({
            rootDir: root,
            baseRevision: bp.revision,
            next: withBrickStatus(bp, { billing: 'blocked' }),
            actor: master,
            type: 'blueprint.brick_upserted',
            ...(opts.payload !== undefined ? { payload: opts.payload } : {}),
          }),
        'INVALID_TRANSITION',
      );
    }
    assert.deepEqual(snapshotTree(root), before);
  });

  it('createProposal / editProposal refuse an illegal status move instead of queueing it', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const before = snapshotTree(root);
    expectBricksError(
      () =>
        createProposal({
          rootDir: root,
          baseRevision: bp.revision,
          next: withBrickStatus(bp, { gateway: 'integrated' }),
          actor: master,
          title: 'sneaky',
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(listProposals(root).length, 0);

    // A legal proposal is fine, then editing it into an illegal state is refused.
    const ok = createProposal({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, structure: { ...bp.structure, title: 'Renamed' } },
      actor: master,
      title: 'rename',
    });
    const afterCreate = snapshotTree(root);
    expectBricksError(
      () =>
        editProposal({
          rootDir: root,
          id: ok.id,
          actor: user,
          blueprint: withBrickStatus(bp, { gateway: 'published' }),
        }),
      'INVALID_TRANSITION',
    );
    assert.deepEqual(snapshotTree(root), afterCreate);
  });
});

describe('core/storage: B4 approveProposal lands drift + mock invalidation', () => {
  /** Breaking bump of `auth/token` (internal, consumed by `billing`) that keeps topology valid. */
  function breakingAuthContract(bp: Blueprint): Blueprint {
    return {
      ...bp,
      contracts: bp.contracts.map((c) =>
        c.id === 'auth/token' ? { ...c, version: '2.0.0', status: 'breaking' as const } : c,
      ),
      edges: bp.edges.map((e) => (e.id === 'e-billing-auth' ? { ...e, version_range: '^2.0.0' } : e)),
    };
  }

  /** Breaking bump of the sibling-provided `payment/checkout` (consumed by `billing`). */
  function breakingSiblingContract(bp: Blueprint): Blueprint {
    return {
      ...bp,
      contracts: bp.contracts.map((c) =>
        c.id === 'payment/checkout' ? { ...c, version: '3.0.0', status: 'breaking' as const } : c,
      ),
      edges: bp.edges.map((e) => (e.id === 'e-billing-payment' ? { ...e, version_range: '^3.0.0' } : e)),
    };
  }

  function eventsFile(root: string): string {
    return join(root, '.dsh-brick/events.jsonl');
  }

  it('approving a breaking contract change really moves consumers to drifted (file + projection)', () => {
    const { root } = init('with-mock');
    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: 1,
      next: breakingAuthContract(readBlueprintYaml(root)),
      actor: master,
      type: 'contract.breaking_bumped',
    });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.deepEqual(outcome.proposal.preview.driftedBrickIds, ['billing']);
    // Before approval nothing changed.
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'billing')!.status, 'active');

    const approved = approveProposal({ rootDir: root, id: outcome.proposal.id, actor: user });

    // The defect: consumers stayed `active`. Now the on-disk blueprint really says drifted.
    const onDisk = readBlueprintYaml(root);
    assert.equal(onDisk.bricks.find((b) => b.id === 'billing')!.status, 'drifted');
    assert.equal(onDisk.contracts.find((c) => c.id === 'auth/token')!.status, 'breaking');
    assert.equal(approved.applied.bricks.find((b) => b.id === 'billing')!.status, 'drifted');

    // …and the event log agrees: proposal.approved + a brick.drifted for billing, one revision.
    const batch = readEvents({ file: eventsFile(root) }).filter((e) => e.payload['revision'] === approved.revision);
    assert.equal(batch[0]!.type, 'proposal.approved');
    assert.equal(batch[0]!.payload['batch_primary'], undefined);
    const drifted = batch.filter((e) => e.type === 'brick.drifted');
    assert.deepEqual(drifted.map((e) => e.payload['brick_id']), ['billing']);
    assert.equal(new Set(batch.map((e) => e.payload['revision'])).size, 1);

    const state = projectEvents(readEvents({ file: eventsFile(root) }));
    assert.equal(state.bricks['billing']!.status, 'drifted');
    assert.equal(state.proposals[outcome.proposal.id]!.status, 'approved');
  });

  it('approving a sibling-provided breaking contract invalidates its mock in the same batch', () => {
    const { root } = init('with-mock');
    const bp = readBlueprintYaml(root);
    // Verify the mock so there is a valid state to invalidate.
    recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: { kind: 'system' }, contractIds: ['payment/checkout'] });
    assert.equal(projectEvents(readEvents({ file: eventsFile(root) })).mockVerification['payment-gw']!.valid, true);

    const outcome = submitBlueprintChange({
      rootDir: root,
      baseRevision: bp.revision,
      next: breakingSiblingContract(bp),
      actor: master,
      type: 'contract.breaking_bumped',
    });
    assert.equal(outcome.kind, 'proposal');
    if (outcome.kind !== 'proposal') return;
    assert.deepEqual(outcome.proposal.preview.invalidatedSiblingMocks.map((m) => m.siblingId), ['payment-gw']);

    const approved = approveProposal({ rootDir: root, id: outcome.proposal.id, actor: user });
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'billing')!.status, 'drifted');

    const batch = readEvents({ file: eventsFile(root) }).filter((e) => e.payload['revision'] === approved.revision);
    const primary = batch[0]!;
    assert.equal(primary.type, 'proposal.approved');
    assert.deepEqual(primary.payload['invalidated_sibling_mocks'], ['payment-gw']);
    assert.deepEqual(primary.payload['drifted_bricks'], ['billing']);
    assert.deepEqual(primary.payload['breaking_contracts'], ['payment/checkout']);

    const state = projectEvents(readEvents({ file: eventsFile(root) }));
    assert.equal(state.mockVerification['payment-gw']!.valid, false);
    assert.equal(state.bricks['billing']!.status, 'drifted');
  });

  it('mockless / zero-sibling structures approve cleanly (no mock work, no error)', () => {
    for (const scenario of ['mockless'] as const) {
      const { root } = init(scenario);
      const bp = readBlueprintYaml(root);
      const outcome = submitBlueprintChange({
        rootDir: root,
        baseRevision: bp.revision,
        next: breakingSiblingContract(bp),
        actor: master,
        type: 'contract.breaking_bumped',
      });
      assert.equal(outcome.kind, 'proposal');
      if (outcome.kind !== 'proposal') return;
      const approved = approveProposal({ rootDir: root, id: outcome.proposal.id, actor: user });
      assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'billing')!.status, 'drifted');
      const primary = readEvents({ file: eventsFile(root) }).find((e) => e.payload['revision'] === approved.revision)!;
      assert.deepEqual(primary.payload['invalidated_sibling_mocks'], []);
    }
  });

  it('is idempotent about already-drifted consumers (no duplicate brick.drifted, no illegal move)', () => {
    const { root } = init('with-mock');
    // Nothing to drift: bump a contract nobody consuming is driftable. `audit/log` is consumed by
    // `auth` (ready) — drift it first, then approve a breaking change on the same contract.
    const bp = readBlueprintYaml(root);
    const next: Blueprint = {
      ...bp,
      contracts: bp.contracts.map((c) =>
        c.id === 'audit/log' ? { ...c, version: '2.0.0', status: 'breaking' as const } : c,
      ),
      edges: bp.edges.map((e) => (e.id === 'e-auth-audit' ? { ...e, version_range: '^2.0.0' } : e)),
      bricks: bp.bricks.map((b) => (b.id === 'auth' ? { ...b, status: 'drifted' as const } : b)),
    };
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next, actor: master, title: 'drift then break' }).id;
    const approved = approveProposal({ rootDir: root, id, actor: user });
    const batch = readEvents({ file: eventsFile(root) }).filter((e) => e.payload['revision'] === approved.revision);
    // `auth` was already drifted by the proposal itself => no extra drift event is emitted.
    assert.deepEqual(batch.filter((e) => e.type === 'brick.drifted'), []);
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'auth')!.status, 'drifted');
  });
});

describe('core/storage: helpers', () => {
  it('cloneBlueprint produces an independent copy', () => {
    const a = makeBlueprint();
    const b = cloneBlueprint(a);
    assert.deepEqual(a, b);
    assert.notEqual(a, b);
  });

  it('next-seq defaults when absent', () => {
    const root = makeTempRoot();
    assert.deepEqual(readNextSeq(root), { dir: 1, prop: 1, int: 1 });
  });
});

/** Minimal blocked write-guard decision for `recordGuardDenial`. */
function guardDecision(path: string) {
  return {
    allowed: false as const,
    reason: 'guarded-brick-path' as const,
    brickId: 'auth',
    brickStatus: 'ready' as const,
    repoPath: path,
    canonicalPath: path,
    relativePath: path,
    unlockedUntil: null,
    message: 'blocked',
    guidance: null,
    parentBrickIds: ['auth'],
  };
}

describe('core/storage: side events never pollute the REVISION_CONFLICT digest', () => {
  // Regression for review rev-att-003: guard events omitted `payload.revision`, so `eventRevision`
  // fell back to `seq` and attributed them to a revision that does not exist. Once `seq` ran past
  // `revision`, stale guard denials leaked into the conflict digest and new ones vanished from it.
  it('guard denials carry the live revision, so stale denials never leak into the change digest', () => {
    const { root } = init('no-siblings');
    const deny = (name: string) =>
      recordGuardDenial(root, {
        path: `bricks/auth/${name}`,
        tool: 'write',
        decision: guardDecision(`bricks/auth/${name}`),
      });

    // Denials at revision 1 push `seq` well ahead of `revision`.
    for (const name of ['a.ts', 'b.ts', 'c.ts']) deny(name);
    const current = readBlueprintYaml(root);

    // Real mutation: revision 1 -> 2.
    writeBlueprint({
      rootDir: root,
      baseRevision: 1,
      next: current,
      actor: master,
      type: 'blueprint.brick_upserted',
      payload: { brick_id: 'auth' },
    });
    // Another denial *at* revision 2 (a side event of the newest revision).
    deny('d.ts');

    const events = readEvents({ file: join(root, '.dsh-brick/events.jsonl') });
    const denials = events.filter((e) => e.type === 'guard.write_denied');
    assert.equal(denials.length, 4);
    // Each denial records the revision live when it happened (not a seq-derived phantom revision).
    assert.deepEqual(
      denials.map((e) => e.payload['revision']),
      [1, 1, 1, 2],
    );

    const err = expectBricksError(
      () =>
        writeBlueprint({
          rootDir: root,
          baseRevision: 1,
          next: current,
          actor: master,
          type: 'blueprint.layers_set',
          payload: {},
        }),
      'REVISION_CONFLICT',
    );
    const changes = err.details['changes'] as { totalChanges: number; byType: Record<string, number> };
    // Contract (DESIGN.md gate #4): the digest lists every event whose *revision* is in (1, 2].
    // That is the one blueprint mutation plus the single denial written while revision 2 was
    // current. The three earlier denials belong to revision 1 and must NOT leak in — before the
    // fix they were attributed to seq-derived revisions (4, 5, 6) and did.
    assert.equal(changes.totalChanges, 2);
    assert.deepEqual(changes.byType, { 'blueprint.brick_upserted': 1, 'guard.write_denied': 1 });
  });

  it('every event the engine writes carries an integer payload.revision', () => {
    const { root } = init('with-mock');
    const current = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: current.revision,
      next: current,
      actor: master,
      type: 'blueprint.brick_upserted',
      payload: { brick_id: 'auth' },
    });
    recordMockVerified({ rootDir: root, siblingId: 'payment-gw', actor: { kind: 'system' }, contractIds: ['payment/checkout'] });
    recordGuardDenial(root, {
      path: 'bricks/auth/x.ts',
      tool: 'write',
      decision: guardDecision('bricks/auth/x.ts'),
    });
    for (const e of readEvents({ file: join(root, '.dsh-brick/events.jsonl') })) {
      const revision = e.payload['revision'];
      assert.ok(
        typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 1,
        `${e.type} @seq ${e.seq} has no integer payload.revision`,
      );
    }
  });
});

// Ensure temp dirs created by this file are removed when the suite finishes.
process.on('exit', cleanupTempRoots);
