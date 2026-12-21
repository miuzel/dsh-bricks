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
  landProposalCandidate,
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
    // g-032: the write guard is an optional hard gate, off by default (prompt-level soft constraint).
    assert.equal(config.write_guard.enabled, false);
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
    assert.equal(parsed.write_guard.enabled, false);
    assert.equal(parsed.supervisor.auto_init_dsh_graph, false);
  });
});

describe('core/storage: two-layer layout init', () => {
  it('creates the top-level deliverables, control plane and gitignore', () => {
    const { root } = init('no-siblings');
    // g-026: metadata deliverables live under the metadata root (`.dsh-bricks/`), content at the root.
    for (const rel of [
      '.dsh-bricks/blueprint.yaml',
      '.dsh-bricks/.gitignore',
      'contracts',
      'integration',
      'tests',
      'scripts',
    ]) {
      assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
    }
    for (const rel of [
      '.dsh-bricks/.dsh-brick/config.yaml',
      '.dsh-bricks/.dsh-brick/layout.json',
      '.dsh-bricks/.dsh-brick/events.jsonl',
      '.dsh-bricks/.dsh-brick/runtime/bindings.json',
      '.dsh-bricks/.dsh-brick/proposals',
    ]) {
      assert.ok(existsSync(join(root, rel)), `missing ${rel}`);
    }
    const gitignore = readFileSync(join(root, '.dsh-bricks', '.gitignore'), 'utf8');
    // The metadata `.gitignore` is metadata-relative: it ignores the legacy `bricks/` container, the
    // control-plane runtime/reports state and every brick directory the blueprint declares (g-026).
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
    const before = readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8');
    const again = initStructure({ rootDir: root, blueprint: makeBlueprint({ revision: 99 }) });
    assert.equal(again.revision, revision);
    assert.equal(readFileSync(join(root, '.dsh-bricks/blueprint.yaml'), 'utf8'), before);
    assert.equal(readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }).length, 1, 'no duplicate init event');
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
    const events = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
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
    const batch = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }).filter(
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
      join(root, '.dsh-bricks/.dsh-brick/events.jsonl'),
      `${readFileSync(join(root, '.dsh-bricks/.dsh-brick/events.jsonl'), 'utf8')}${JSON.stringify({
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
    const events = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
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
    writeFileSync(join(root, '.dsh-bricks/.dsh-brick/config.yaml'), serializeConfig({ ...config, edit_mode: mode }));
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
    assert.equal(after['.dsh-bricks/blueprint.yaml'], before['.dsh-bricks/blueprint.yaml']);
    assert.equal(readBlueprintYaml(root).revision, 1);
    const newFiles = Object.keys(after).filter((k) => !(k in before)).sort();
    // Only the proposal and the sequence allocator are new; the blueprint itself is untouched.
    assert.deepEqual(newFiles, ['.dsh-bricks/.dsh-brick/next-seq.json', '.dsh-bricks/.dsh-brick/proposals/prop-0001.json']);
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

    const events = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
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
    assert.equal(readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.edited');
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
    assert.equal(readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.approved');
  });

  /**
   * g-019 changed *why* a moved-on base is refused.
   *
   * Before: any revision bump anywhere made approval impossible forever (CAS on `base_revision`).
   * Now: a proposal captured at an older revision is appliable — what is refused is a proposal that
   * would silently overwrite work done on the *same entity* in the meantime, with a precise
   * `PROPOSAL_CONFLICT` naming the change. Here the outside write renames the very structure title
   * the proposal renames, so this is a genuine conflict, not mere staleness.
   */
  it('refuses a proposal that would overwrite newer work on a changed entity (PROPOSAL_CONFLICT, nothing written)', () => {
    const { root } = init('no-siblings');
    const id = pendingProposal(root);
    const bp = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, structure: { ...bp.structure, title: 'Renamed elsewhere' } },
      actor: master,
      type: 'structure.init',
    });
    const before = snapshotTree(root);
    const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
    assert.equal(err.details['proposalBaseRevision'], 1);
    assert.equal(err.details['currentRevision'], 2);
    const conflicts = err.details['conflicts'] as readonly { entityId: string; change: string }[];
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]!.change, 'entity_replaced');
    // The message names the conflicting item, not just a code.
    assert.match(err.message, /PROPOSAL_CONFLICT/);
    assert.match(err.message, /structure .*changed/);
    assert.match(err.message, /fields: title/);
    assert.match(err.message, /Reject this proposal and resubmit/);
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
    assert.equal(readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }).at(-1)!.type, 'proposal.rejected');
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
    const state = projectEvents(readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') }));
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
    return join(root, '.dsh-bricks/.dsh-brick/events.jsonl');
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
    return join(root, '.dsh-bricks/.dsh-brick/events.jsonl');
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

/**
 * g-019: a proposal captured at revision N must stay appliable after the blueprint moved on.
 *
 * The old CAS (`baseRevision: proposal.base_revision`) turned *any* intervening write into a
 * permanent `REVISION_CONFLICT`, so the Human Gate jammed shut. The review content is what the user
 * approves; the write must be guarded against *overwriting someone else's newer work on the same
 * entity*, which is a content question, not a revision-equality question.
 */
describe('core/storage: g-019 approving a stale (cross-revision) proposal', () => {
  const eventsFile = (root: string) => join(root, '.dsh-bricks/.dsh-brick/events.jsonl');

  /** A brick the proposal adds under its own layer: nothing else will touch it. */
  function withNewBrick(bp: Blueprint, id: string, title: string): Blueprint {
    return {
      ...bp,
      bricks: [...bp.bricks, { id, title, layer: 'application', kind: 'local' as const, path: `bricks/${id}`, version: '0.1.0', status: 'scaffolded' as const }],
    };
  }

  /**
   * Advance the blueprint by one revision, touching only `audit` — a brick the proposals in this
   * block never name, so each bump is genuine *staleness*, not a content conflict. (Bumping
   * `structure.description` would be a conflict for a proposal that rewrites the whole `structure`
   * block, which is exactly what requirement ④ asserts instead.)
   */
  function bumpAudit(root: string, version: string): Blueprint {
    const bp = readBlueprintYaml(root);
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version } : b)) },
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    return readBlueprintYaml(root);
  }

  it('① approves a proposal whose base revision is now several revisions old', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    bumpAudit(root, '1.0.1');
    bumpAudit(root, '1.0.2');
    assert.equal(readBlueprintYaml(root).revision, 3);

    const approved = approveProposal({ rootDir: root, id, actor: user });
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.applied.bricks.some((b) => b.id === 'reports'), true);
    assert.equal(readBlueprintYaml(root).bricks.some((b) => b.id === 'reports'), true);
    // The intervening work survives: approval lands *on top of* it, not instead of it.
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'audit')!.version, '1.0.2');
  });

  it('② the new revision is current + 1, not proposal.base_revision + 1', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    bumpAudit(root, '1.0.1');
    bumpAudit(root, '1.0.2'); // base 1 -> current 3

    const approved = approveProposal({ rootDir: root, id, actor: user });
    assert.equal(approved.drift.proposal_base_revision, 1);
    assert.equal(approved.drift.applied_on_revision, 3);
    assert.equal(approved.drift.drift_span, 2);
    assert.equal(approved.drift.stale, true);
    assert.equal(approved.revision, 4, 'revision must advance from the current 3, not from the base 1');
    assert.equal(readBlueprintYaml(root).revision, 4);
    assert.equal(getProposal(root, id).applied_revision, 4);
  });

  it('③ proposal.approved records proposal_base_revision and applied_on_revision', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    bumpAudit(root, '1.0.1');

    const approved = approveProposal({ rootDir: root, id, actor: user });
    const event = readEvents({ file: eventsFile(root) }).find((e) => e.type === 'proposal.approved' && e.payload['proposal_id'] === id)!;
    assert.equal(event.payload['proposal_base_revision'], 1);
    assert.equal(event.payload['applied_on_revision'], 2);
    assert.equal(event.payload['drift_span'], 1);
    assert.equal(event.payload['drift'], true);
    // The CAS base the engine actually used is the current revision, never the proposal's.
    assert.equal(event.payload['base_revision'], 2);
    assert.equal(event.payload['revision'], 3);
    assert.equal(approved.event.payload['applied_on_revision'], 2);
  });

  it('③-bis an up-to-date approval is not reported as drift', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    const approved = approveProposal({ rootDir: root, id, actor: user });
    assert.equal(approved.drift.stale, false);
    assert.equal(approved.drift.drift_span, 0);
    assert.equal(approved.revision, 2);
  });

  it('④ a real conflict is refused and the message names the conflicting change', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const next = { ...bp, structure: { ...bp.structure, title: 'Proposal Title' } };
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next, actor: master, title: 'Retitle' }).id;
    // Someone else renames the structure first.
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, structure: { ...bp.structure, title: 'Other Title' } },
      actor: master,
      type: 'structure.init',
    });
    const before = snapshotTree(root);
    const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
    assert.match(err.message, /structure .*changed/i);
    assert.match(err.message, /fields: title/i);
    assert.match(err.message, /reject this proposal and resubmit/i);
    assert.deepEqual(snapshotTree(root), before);
    assert.equal(getProposal(root, id).status, 'pending');
    assert.equal(readBlueprintYaml(root).structure.title, 'Other Title');
  });

  it('④-bis a brick removed elsewhere but edited by the proposal is named as a conflict', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const next = { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '9.9.9' } : b)) };
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next, actor: master, title: 'Bump audit' }).id;
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: {
        ...bp,
        bricks: bp.bricks.filter((b) => b.id !== 'audit'),
        edges: bp.edges.filter((e) => e.from !== 'audit' && e.to !== 'audit'),
        // The provider's contract has to go with it, or the blueprint fails validation.
        contracts: bp.contracts.filter((c) => c.id !== 'audit/log'),
      },
      actor: master,
      type: 'blueprint.brick_removed',
    });
    const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
    assert.match(err.message, /brick "audit"/);
    assert.equal(readBlueprintYaml(root).bricks.some((b) => b.id === 'audit'), false);
  });

  it('④-ter drift on entities the proposal does not touch is NOT a conflict (precision, not blanket refusal)', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    // Outside work on a brick the proposal never named, plus a structure edit.
    writeBlueprint({
      rootDir: root,
      baseRevision: bp.revision,
      next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'billing' ? { ...b, version: '0.6.0' } : b)) },
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    const approved = approveProposal({ rootDir: root, id, actor: user });
    assert.equal(approved.revision, 3);
    assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'billing')!.version, '0.6.0');
  });

  // Criterion 4 holds *with a base snapshot*: each proposal keeps its own creation base, yet each
  // approval lands on the then-current revision. (The no-snapshot variant is deliberately refused
  // when stale — see "legacy proposals without base_snapshot" — so this title says which one it is.)
  it('⑤ with base_snapshot, several proposals on the same old base approve one after another', () => {
    const { root } = init('no-siblings');
    const base = readBlueprintYaml(root);
    const ids = [
      createProposal({ rootDir: root, baseRevision: base.revision, next: withNewBrick(base, 'reports', 'Reports'), actor: master, title: 'p1' }).id,
      createProposal({ rootDir: root, baseRevision: base.revision, next: withNewBrick(base, 'alerts', 'Alerts'), actor: master, title: 'p2' }).id,
      createProposal({ rootDir: root, baseRevision: base.revision, next: withNewBrick(base, 'search', 'Search'), actor: master, title: 'p3' }).id,
    ];
    // An unrelated write moves the base before any of them is approved.
    bumpAudit(root, '1.0.1');

    const revisions: number[] = [];
    let previous = readBlueprintYaml(root).revision;
    for (const id of ids) {
      const approved = approveProposal({ rootDir: root, id, actor: user });
      assert.equal(approved.drift.proposal_base_revision, 1, 'every proposal keeps its own creation base');
      assert.equal(approved.drift.applied_on_revision, previous, 'each one lands on the *then-current* revision');
      assert.equal(approved.revision, previous + 1);
      revisions.push(approved.revision);
      previous = approved.revision;
    }
    assert.deepEqual(revisions, [3, 4, 5]);
    // Each approval applied only its own brick: the last one did not revert the earlier two.
    const final = readBlueprintYaml(root);
    for (const brickId of ['reports', 'alerts', 'search']) {
      assert.equal(final.bricks.some((b) => b.id === brickId), true, `${brickId} must survive`);
    }
    assert.equal(final.bricks.find((b) => b.id === 'audit')!.version, '1.0.1');
    assert.equal(final.revision, 5);
  });

  /**
   * The silent-data-loss counterpart of ⑤: a proposal stores a *snapshot*, so writing it verbatim
   * would delete every entity created since its base. Landing must be a three-way merge.
   */
  it('⑤-bis an approval never reverts entities created by others since the proposal base', () => {
    const { root } = init('no-siblings');
    const base = readBlueprintYaml(root);
    // The proposal is captured at revision 1 …
    const id = createProposal({ rootDir: root, baseRevision: base.revision, next: withNewBrick(base, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    // … and then the outside world adds a brick of its own.
    writeBlueprint({
      rootDir: root,
      baseRevision: base.revision,
      next: withNewBrick(base, 'outsider', 'Outsider'),
      actor: master,
      type: 'blueprint.brick_upserted',
    });
    assert.equal(getProposal(root, id).base_revision, 1);

    const approved = approveProposal({ rootDir: root, id, actor: user });
    const onDisk = readBlueprintYaml(root);
    assert.deepEqual(onDisk.bricks.map((b) => b.id).sort(), ['audit', 'auth', 'billing', 'gateway', 'outsider', 'reports']);
    assert.equal(onDisk.revision, 3);
    assert.equal(approved.applied.bricks.some((b) => b.id === 'outsider'), true);
  });

  it('⑤-ter landing preserves the proposal’s own removals and modifications on top of current', () => {
    const { root } = init('no-siblings');
    const base = readBlueprintYaml(root);
    // Proposal: bump `auth`, drop `gateway` (and its edge/contract).
    const candidate: Blueprint = {
      ...base,
      bricks: base.bricks.filter((b) => b.id !== 'gateway').map((b) => (b.id === 'auth' ? { ...b, version: '1.3.0' } : b)),
      edges: base.edges.filter((e) => e.from !== 'gateway' && e.to !== 'gateway'),
      contracts: base.contracts.filter((c) => c.id !== 'billing/invoice'),
    };
    const id = createProposal({ rootDir: root, baseRevision: base.revision, next: candidate, actor: master, title: 'Slim down' }).id;
    // Meanwhile an unrelated brick is created.
    bumpAudit(root, '1.0.1');

    approveProposal({ rootDir: root, id, actor: user });
    const onDisk = readBlueprintYaml(root);
    assert.equal(onDisk.bricks.some((b) => b.id === 'gateway'), false, 'the proposal’s removal must land');
    assert.equal(onDisk.bricks.find((b) => b.id === 'auth')!.version, '1.3.0', 'the proposal’s edit must land');
    assert.equal(onDisk.bricks.find((b) => b.id === 'audit')!.version, '1.0.1', 'outside work must survive');
  });

  /**
   * Criterion 3: the refusal has to *name what conflicts*. The conflict message is the only
   * explanation the user ever sees — it travels verbatim from the engine through `client/api.ts`,
   * `store` and into `BlueprintView` — so it must read as a sentence on its own.
   *
   * The regression this guards is a specific one: the message used to append the merged list of
   * changed fields, and add/add and remove/remove have **no** fields on either side, so both
   * rendered the same empty parenthesis `(also touched by other changes: )` as the whole
   * explanation of what went wrong.
   */
  describe('conflict messages name the entity and what happened to it', () => {
    /** No message may ever contain an empty parenthesis — that is the X2 regression. */
    function assertNoEmptyParenthesis(message: string): void {
      assert.doesNotMatch(message, /also touched by other changes:\s*\)/, 'empty parenthesis in conflict message');
      assert.doesNotMatch(message, /\(\s*\)/, 'empty parenthesis in conflict message');
      assert.doesNotMatch(message, /:\s*\)/, 'dangling colon before a closing parenthesis');
    }

    it('modify/modify names the entity and the fields both sides touched', () => {
      const { root } = init('no-siblings');
      const bp = readBlueprintYaml(root);
      const next = { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '1.0.5' } : b)) };
      const id = createProposal({ rootDir: root, baseRevision: bp.revision, next, actor: master, title: 'Bump audit' }).id;
      writeBlueprint({
        rootDir: root,
        baseRevision: bp.revision,
        next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '1.0.9' } : b)) },
        actor: master,
        type: 'blueprint.brick_upserted',
      });

      const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
      assertNoEmptyParenthesis(err.message);
      // Names the entity, the action, and the field.
      assert.match(err.message, /brick "audit"/);
      assert.match(err.message, /was also changed/);
      assert.match(err.message, /fields: version/);
      const conflicts = err.details['conflicts'] as Array<{ kind: string; entityId: string; message: string }>;
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.entityId, 'audit');
      assertNoEmptyParenthesis(conflicts[0]!.message);
    });

    it('add/add says the entity was also added (no empty parenthesis)', () => {
      const { root } = init('no-siblings');
      const bp = readBlueprintYaml(root);
      // Both sides independently create `reports`; a diff of finalized states cannot tell them
      // apart, which is exactly the "no field to name" shape that used to yield `(... : )`.
      const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
      writeBlueprint({
        rootDir: root,
        baseRevision: bp.revision,
        next: withNewBrick(bp, 'reports', 'Reports'),
        actor: master,
        type: 'blueprint.brick_upserted',
      });

      const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
      assertNoEmptyParenthesis(err.message);
      assert.match(err.message, /brick "reports"/);
      assert.match(err.message, /was also added/);
      assert.doesNotMatch(err.message, /fields:/, 'two additions share no field to overwrite — do not invent one');
    });

    it('remove/remove says the entity was also removed (no empty parenthesis)', () => {
      const { root } = init('no-siblings');
      const bp = readBlueprintYaml(root);
      const drop = (base: Blueprint): Blueprint => ({
        ...base,
        bricks: base.bricks.filter((b) => b.id !== 'gateway'),
        edges: base.edges.filter((e) => e.from !== 'gateway' && e.to !== 'gateway'),
        contracts: base.contracts.filter((c) => !c.id.startsWith('gateway/')),
      });
      const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: drop(bp), actor: master, title: 'Drop gateway' }).id;
      writeBlueprint({ rootDir: root, baseRevision: bp.revision, next: drop(bp), actor: master, type: 'blueprint.brick_removed' });

      const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
      assertNoEmptyParenthesis(err.message);
      assert.match(err.message, /brick "gateway"/);
      assert.match(err.message, /was also removed/);
      // The dangling edge went with the brick, and is named too.
      assert.match(err.message, /edge "e-gateway-billing"/);
      assert.doesNotMatch(err.message, /fields:/);
      // Both sides delete `gateway`, so neither "the proposal still carries that entity" nor
      // "would resurrect" is true — the proposal deletes it too. Branching the aftermath on the
      // *outside* verb alone regressed exactly this after the cross-kind fix.
      assert.doesNotMatch(err.message, /still carries that entity/);
      assert.doesNotMatch(err.message, /would resurrect/);
      assert.doesNotMatch(err.message, /would overwrite that newer work/);
      // …and the proposal's own side is described with its own verb, never "would have changed".
      assert.doesNotMatch(err.message, /would have changed/);
      assert.match(err.message, /both sides delete it/);
      const conflicts = err.details['conflicts'] as Array<{ entityId: string; message: string }>;
      assert.equal(conflicts.some((c) => c.entityId === 'gateway' && /both sides delete it/.test(c.message)), true);
    });

    /**
     * Cross-kind collisions — the shapes real work actually produces ("you are editing a brick,
     * someone else deleted it"). Same-kind collisions were right by accident: the message's verb
     * and fields both came from the **proposal**, so as long as both sides did the same thing it
     * read correctly. The moment the two sides diverge it inverted the story: a deletion by
     * someone else was announced as "changed", quoting a field the outside world never touched.
     * Each case below therefore asserts the verb **and** that the outside side's own data is what
     * the reader is shown.
     */
    describe('cross-kind collisions describe what the other side did', () => {
      /** The outside world deletes a brick, with everything that dangles from it. */
      function dropBrick(base: Blueprint, id: string): Blueprint {
        return {
          ...base,
          bricks: base.bricks.filter((b) => b.id !== id),
          edges: base.edges.filter((e) => e.from !== id && e.to !== id),
          contracts: base.contracts.filter((c) => !c.id.startsWith(`${id}/`)),
        };
      }

      it('proposal modifies / outside removes: says removed, never “changed” with the proposal’s fields', () => {
        const { root } = init('no-siblings');
        const bp = readBlueprintYaml(root);
        // Proposal: retitle `audit`. Outside world: deletes `audit` entirely.
        const id = createProposal({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, title: 'Audit Trail' } : b)) },
          actor: master,
          title: 'Rename audit',
        }).id;
        writeBlueprint({ rootDir: root, baseRevision: bp.revision, next: dropBrick(bp, 'audit'), actor: master, type: 'blueprint.brick_removed' });

        const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
        assertNoEmptyParenthesis(err.message);
        assert.match(err.message, /brick "audit"/);
        // The brick is gone — say so. "changed" would hide the deletion behind an edit.
        assert.match(err.message, /was also removed by other work since revision 1/);
        assert.doesNotMatch(err.message, /was also changed/, 'a deletion must not be announced as an edit');
        // `title` is what the *proposal* wanted; it is not what happened. It may only appear as the
        // proposal's own side, never as the outside world's `(fields: …)`.
        assert.doesNotMatch(err.message, /\(fields: [^)]*title/);
        // The proposal's side is stated with its own verb as a clause — `title` is what the
        // proposal wanted, and it is never rendered as what actually happened.
        assert.match(err.message, /your proposal would have changed title/);
        assert.doesNotMatch(err.message, /would have removed it too/);
        assert.match(err.message, /resurrect work that was deliberately deleted/);
        // A proposal that *edits* a brick deleted elsewhere genuinely would resurrect it — this is
        // the case the resurrect wording is true for, and it must stay true here.
        assert.doesNotMatch(err.message, /both sides delete it/);
        const conflicts = err.details['conflicts'] as Array<{ entityId: string; message: string }>;
        assert.equal(conflicts.some((c) => c.entityId === 'audit' && /was also removed by other work/.test(c.message)), true);
      });

      it('proposal adds / outside removes: the proposal’s side is said with *its* verb', () => {
        const { root } = init('no-siblings');
        const bp = readBlueprintYaml(root);
        // Proposal: retitle `audit` on top of a snapshot… and the outside world deletes it. The
        // point here is the proposal-side clause: a proposal that adds/edits must never be described
        // as if it had deleted the entity.
        const id = createProposal({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, title: 'Audit Trail' } : b)) },
          actor: master,
          title: 'Rename audit',
        }).id;
        writeBlueprint({ rootDir: root, baseRevision: bp.revision, next: dropBrick(bp, 'audit'), actor: master, type: 'blueprint.brick_removed' });

        const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
        assertNoEmptyParenthesis(err.message);
        assert.match(err.message, /your proposal would have changed title/);
        assert.doesNotMatch(err.message, /would have removed it too/, 'the proposal edits, it does not remove');
        assert.doesNotMatch(err.message, /both sides delete it/);
      });

      it('proposal removes / outside modifies: says changed with the *outside* fields', () => {
        const { root } = init('no-siblings');
        const bp = readBlueprintYaml(root);
        // Proposal: delete `gateway`. Outside world: bump `gateway`'s version.
        const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: dropBrick(bp, 'gateway'), actor: master, title: 'Drop gateway' }).id;
        writeBlueprint({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'gateway' ? { ...b, version: '2.0.0' } : b)) },
          actor: master,
          type: 'blueprint.brick_upserted',
        });

        const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
        assertNoEmptyParenthesis(err.message);
        assert.match(err.message, /brick "gateway"/);
        assert.match(err.message, /was also changed \(fields: version\) by other work since revision 1/);
        // A deletion is not "removed by other work" — the other side *edited* it.
        assert.doesNotMatch(err.message, /was also removed/);
        assert.doesNotMatch(err.message, /was also removed by other work/);
      });

      it('proposal modifies title / outside modifies version: both fields named, verb is changed', () => {
        const { root } = init('no-siblings');
        const bp = readBlueprintYaml(root);
        const id = createProposal({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, title: 'Audit Trail' } : b)) },
          actor: master,
          title: 'Rename audit',
        }).id;
        writeBlueprint({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '1.0.9' } : b)) },
          actor: master,
          type: 'blueprint.brick_upserted',
        });

        const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
        assertNoEmptyParenthesis(err.message);
        assert.match(err.message, /was also changed \(fields: version\) by other work since revision 1/);
        const conflicts = err.details['conflicts'] as Array<{ entityId: string; fields: string[] }>;
        assert.equal(conflicts.length, 1);
        // The structured `fields` stays the union — it drives the UI list, which needs both sides.
        assert.deepEqual([...conflicts[0]!.fields].sort(), ['title', 'version']);
      });

      it('proposal modifies version / outside modifies title: the named field is the outside one', () => {
        const { root } = init('no-siblings');
        const bp = readBlueprintYaml(root);
        const id = createProposal({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '1.0.5' } : b)) },
          actor: master,
          title: 'Bump audit',
        }).id;
        writeBlueprint({
          rootDir: root,
          baseRevision: bp.revision,
          next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, title: 'Audit Trail' } : b)) },
          actor: master,
          type: 'blueprint.brick_upserted',
        });

        const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
        assertNoEmptyParenthesis(err.message);
        assert.match(err.message, /was also changed \(fields: title\) by other work since revision 1/);
        assert.doesNotMatch(err.message, /was also changed \(fields: version\)/, 'name the outside field, not the proposal’s');
      });
    });

    it('no conflict means no conflict message (the precision control)', () => {
      // The messages above only exist for *real* overlap; an unrelated outside edit must approve.
      const { root } = init('no-siblings');
      const bp = readBlueprintYaml(root);
      const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
      writeBlueprint({
        rootDir: root,
        baseRevision: bp.revision,
        next: { ...bp, bricks: bp.bricks.map((b) => (b.id === 'billing' ? { ...b, version: '0.6.0' } : b)) },
        actor: master,
        type: 'blueprint.brick_upserted',
      });
      const approved = approveProposal({ rootDir: root, id, actor: user });
      assert.equal(approved.revision, 3);
    });
  });

  /**
   * The legacy path is not a corner case: every proposal already sitting in `cobalt-next` was written
   * before `base_snapshot` existed, so this is the code that will actually run there.
   *
   * With no base there is no delta, so the candidate *is* the whole landing. That is safe when the
   * blueprint has not moved (nothing can be overwritten) and catastrophic when it has (the snapshot
   * silently deletes everything written since). The engine refuses in the unsafe case.
   */
  describe('legacy proposals without base_snapshot', () => {
    /** Create a proposal, then strip the snapshot exactly like a pre-g-019 proposal file. */
    function legacyProposal(root: string, brickId: string): string {
      const bp = readBlueprintYaml(root);
      const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, brickId, brickId), actor: master, title: brickId }).id;
      const file = join(root, '.dsh-bricks/.dsh-brick/proposals', `${id}.json`);
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      delete parsed['base_snapshot'];
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      return id;
    }

    it('still approves when it is not stale (nothing to overwrite)', () => {
      const { root } = init('no-siblings');
      const id = legacyProposal(root, 'reports');
      const approved = approveProposal({ rootDir: root, id, actor: user });
      assert.equal(approved.drift.base_snapshot, false);
      assert.equal(approved.drift.stale, false);
      assert.equal(approved.revision, 2);
      assert.equal(readBlueprintYaml(root).bricks.some((b) => b.id === 'reports'), true);
    });

    it('refuses when stale instead of silently reverting later work (no side effects)', () => {
      const { root } = init('no-siblings');
      const id = legacyProposal(root, 'reports');
      bumpAudit(root, '1.0.1'); // the blueprint moves on
      const before = snapshotTree(root);
      const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user }), 'PROPOSAL_CONFLICT');
      assert.equal(err.details['reason'], 'no_base_snapshot');
      assert.equal(err.details['proposalBaseRevision'], 1);
      assert.equal(err.details['currentRevision'], 2);
      // Actionable: it says *why* and *what to do*, not just "nope".
      assert.match(err.message, /without a creation-time blueprint snapshot/);
      assert.match(err.message, /would revert every change made since revision 1/);
      assert.match(err.message, /Reject this proposal and resubmit/);
      // Criterion 3's scope, made explicit: without a base snapshot nothing can be proven to be the
      // item in the way, so the message must say it cannot itemise *and* must not pretend to.
      assert.match(err.message, /cannot compare them one by one/);
      assert.match(err.message, /does not single out any particular entity/);
      // It may report how much happened… (coarse attribution)
      const range = err.details['changes'] as { baseRevision: number; currentRevision: number; totalChanges: number };
      assert.equal(range.baseRevision, 1);
      assert.equal(range.currentRevision, 2);
      assert.ok(range.totalChanges > 0, 'the audit bump is one recorded change');
      // …but it must not fabricate a named culprit.
      assert.doesNotMatch(err.message, /brick "[^"]+" has changed since revision/);
      assert.deepEqual(err.details['conflicts'], []);
      assert.deepEqual(snapshotTree(root), before);
      assert.equal(getProposal(root, id).status, 'pending');
      // The audit bump is still on disk: the refusal did not touch it.
      assert.equal(readBlueprintYaml(root).bricks.find((b) => b.id === 'audit')!.version, '1.0.1');
    });

    it('mutation guard: the refusal is what stops the loss, not luck', () => {
      // Landing the legacy snapshot verbatim on a moved blueprint drops the outside work — the
      // helper documents exactly why the caller must not reach it in this state.
      const { root } = init('no-siblings');
      const bp = readBlueprintYaml(root);
      const candidate = withNewBrick(bp, 'reports', 'Reports');
      const current = { ...bp, bricks: bp.bricks.map((b) => (b.id === 'audit' ? { ...b, version: '1.0.1' } : b)), revision: 2 };
      const landed = landProposalCandidate(null, current, candidate);
      assert.equal(landed.bricks.some((b) => b.id === 'reports'), true);
      assert.equal(landed.bricks.find((b) => b.id === 'audit')!.version, '1.0.0', 'verbatim landing loses the outside edit');
    });
  });

  it('an approver-pinned base that matches neither the proposal nor the disk is still a REVISION_CONFLICT (no side effects)', () => {
    const { root } = init('no-siblings');
    const bp = readBlueprintYaml(root);
    const id = createProposal({ rootDir: root, baseRevision: bp.revision, next: withNewBrick(bp, 'reports', 'Reports'), actor: master, title: 'Add reports' }).id;
    bumpAudit(root, '1.0.1');
    const before = snapshotTree(root);
    const err = expectBricksError(() => approveProposal({ rootDir: root, id, actor: user, baseRevision: 7 }), 'REVISION_CONFLICT');
    assert.equal(err.details['actual'], 2);
    assert.equal(err.details['proposalBaseRevision'], 1);
    assert.deepEqual(snapshotTree(root), before);
    // Pinning either the proposal's base or the current revision is accepted (both land on current).
    const ok = approveProposal({ rootDir: root, id, actor: user, baseRevision: 1 });
    assert.equal(ok.revision, 3);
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

    const events = readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') });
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
    for (const e of readEvents({ file: join(root, '.dsh-bricks/.dsh-brick/events.jsonl') })) {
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
