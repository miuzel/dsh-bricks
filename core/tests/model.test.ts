import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  SUPPORTED_SCHEMA_VERSION,
  validateBlueprint,
  type DiagnosticCode,
} from '../index.ts';

function makeMinimalBlueprint(): Record<string, unknown> {
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 0,
    structure: {
      id: 'demo-app',
      title: 'Demo App',
      version: '0.1.0',
    },
    layers: [
      { id: 'foundation', level: 0, title: 'Foundation' },
      { id: 'core', level: 1, title: 'Core' },
    ],
    bricks: [
      {
        id: 'logger',
        title: 'Logger',
        layer: 'foundation',
        kind: 'local',
        path: 'bricks/logger',
        version: '1.0.0',
        status: 'proposed',
      },
      {
        id: 'auth',
        title: 'Auth',
        layer: 'core',
        kind: 'local',
        path: 'bricks/auth',
        version: '1.0.0',
        status: 'active',
      },
    ],
    contracts: [
      {
        id: 'logger/api',
        provider: 'logger',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: 'contracts/logger__api.md',
        status: 'frozen',
      },
    ],
    edges: [
      {
        id: 'e-auth-logger',
        from: 'auth',
        to: 'logger',
        contract_id: 'logger/api',
        version_range: '^1.0.0',
      },
    ],
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function codesOf(input: unknown): DiagnosticCode[] {
  return validateBlueprint(input).diagnostics.map((d) => d.code);
}

describe('core/model: schema, identifiers, enums, and paths', () => {
  it('accepts a minimal valid blueprint and defaults omitted siblings to []', () => {
    const input = makeMinimalBlueprint();
    const result = validateBlueprint(input);

    assert.equal(result.valid, true);
    assert.deepEqual(result.diagnostics, []);
    assert.ok(result.blueprint);
    assert.deepEqual(result.blueprint.siblings, []);
    assert.equal(result.blueprint.schema_version, 1);
    assert.equal(result.blueprint.revision, 0);
  });

  it('rejects non-object and non-plain-object top-level inputs', () => {
    for (const invalid of [null, undefined, 'yaml', 42, true, [], new Date(), new Map(), new Set(), /re/]) {
      const result = validateBlueprint(invalid);
      assert.equal(result.valid, false);
      assert.equal(result.diagnostics.length, 1);
      assert.equal(result.diagnostics[0]?.code, 'INVALID_INPUT');
      assert.equal(result.diagnostics[0]?.path, '$');
    }
  });

  it('validates schema_version, revision, and structure metadata', () => {
    const badSchema = makeMinimalBlueprint();
    badSchema['schema_version'] = 2;
    assert.ok(codesOf(badSchema).includes('UNSUPPORTED_SCHEMA_VERSION'));

    const badRevision = makeMinimalBlueprint();
    badRevision['revision'] = -1;
    const revRes = validateBlueprint(badRevision);
    assert.equal(revRes.valid, false);
    assert.ok(
      revRes.diagnostics.some(
        (d) => d.code === 'INVALID_FIELD_TYPE' && d.path === 'revision',
      ),
    );

    const badStructure = makeMinimalBlueprint();
    badStructure['structure'] = {
      id: 'bad id with spaces',
      title: '   ',
      version: 'v1.0',
    };
    const structRes = validateBlueprint(badStructure);
    assert.equal(structRes.valid, false);
    assert.ok(
      structRes.diagnostics.some(
        (d) => d.code === 'INVALID_IDENTIFIER' && d.path === 'structure.id',
      ),
    );
    assert.ok(
      structRes.diagnostics.some(
        (d) => d.code === 'INVALID_FIELD_TYPE' && d.path === 'structure.title',
      ),
    );
    assert.ok(
      structRes.diagnostics.some(
        (d) => d.code === 'INVALID_SEMVER' && d.path === 'structure.version',
      ),
    );
  });

  it('rejects empty layers, negative/float levels, duplicate layer IDs, and duplicate layer levels', () => {
    const emptyLayers = makeMinimalBlueprint();
    emptyLayers['layers'] = [];
    assert.ok(codesOf(emptyLayers).includes('EMPTY_LAYERS'));

    const invalidLevels = makeMinimalBlueprint();
    invalidLevels['layers'] = [
      { id: 'foundation', level: -1, title: 'Negative' },
      { id: 'core', level: 1.5, title: 'Float' },
    ];
    const invalidLevelRes = validateBlueprint(invalidLevels);
    assert.equal(invalidLevelRes.valid, false);
    assert.equal(
      invalidLevelRes.diagnostics.filter((d) => d.code === 'INVALID_LAYER_LEVEL').length,
      2,
    );
    // Declared layers with invalid levels must not trigger misleading cascading UNKNOWN_LAYER diagnostics.
    assert.equal(
      invalidLevelRes.diagnostics.filter((d) => d.code === 'UNKNOWN_LAYER').length,
      0,
    );

    const dupAfterInvalidLevel = makeMinimalBlueprint();
    dupAfterInvalidLevel['layers'] = [
      { id: 'foundation', level: -1, title: 'Invalid First L0' },
      { id: 'foundation', level: 0, title: 'Duplicate L0' },
      { id: 'core', level: 1, title: 'L1' },
    ];
    const dupAfterInvalidRes = validateBlueprint(dupAfterInvalidLevel);
    assert.equal(dupAfterInvalidRes.valid, false);
    assert.ok(
      dupAfterInvalidRes.diagnostics.some(
        (d) => d.code === 'INVALID_LAYER_LEVEL' && d.path === 'layers[0].level',
      ),
    );
    assert.ok(
      dupAfterInvalidRes.diagnostics.some(
        (d) => d.code === 'DUPLICATE_LAYER_ID' && d.path === 'layers[1].id',
      ),
    );

    const dupLayers = makeMinimalBlueprint();
    dupLayers['layers'] = [
      { id: 'foundation', level: 0, title: 'L0' },
      { id: 'foundation', level: 0, title: 'Duplicate L0' },
      { id: 'core', level: 1, title: 'L1' },
    ];
    const dupRes = validateBlueprint(dupLayers);
    assert.equal(dupRes.valid, false);
    assert.ok(
      dupRes.diagnostics.some(
        (d) => d.code === 'DUPLICATE_LAYER_ID' && d.path === 'layers[1].id',
      ),
    );
    assert.ok(
      dupRes.diagnostics.some(
        (d) => d.code === 'DUPLICATE_LAYER_LEVEL' && d.path === 'layers[1].level',
      ),
    );
  });

  it('enforces brick kind requirements, valid enums, unknown layer detection, and safe relative paths', () => {
    const bp = makeMinimalBlueprint();
    bp['bricks'] = [
      {
        id: 'local-no-path',
        title: 'Local Missing Path',
        layer: 'missing-layer',
        kind: 'local',
        version: '1.0.0',
        status: 'not-a-status',
        delivery: {
          mode: 'invalid-mode',
          mount_to: '../escape',
        },
      },
      {
        id: 'ext-no-source',
        title: 'External Missing Source',
        layer: 'foundation',
        kind: 'external-published',
        path: '/abs/path',
        version: '1.0.0',
        status: 'published',
      },
      {
        id: 'win-drive-path',
        title: 'Windows Drive Path',
        layer: 'core',
        kind: 'local',
        path: 'C:\\bricks\\win',
        version: '1.0.0',
        status: 'proposed',
      },
    ];
    bp['contracts'] = [];
    bp['edges'] = [];

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const byPath = new Map(res.diagnostics.map((d) => [`${d.code}@${d.path}`, d]));

    assert.ok(byPath.has('MISSING_REQUIRED_FIELD@bricks[0].path'));
    assert.ok(byPath.has('UNKNOWN_LAYER@bricks[0].layer'));
    assert.ok(byPath.has('INVALID_ENUM_VALUE@bricks[0].status'));
    assert.ok(byPath.has('INVALID_ENUM_VALUE@bricks[0].delivery.mode'));
    assert.ok(byPath.has('INVALID_FIELD_TYPE@bricks[0].delivery.mount_to'));
    assert.ok(byPath.has('MISSING_REQUIRED_FIELD@bricks[1].source'));
    assert.ok(byPath.has('INVALID_FIELD_TYPE@bricks[1].path'));
    assert.ok(byPath.has('INVALID_FIELD_TYPE@bricks[2].path'));
  });

  it('enforces global ID uniqueness across bricks, siblings, contracts, and edges', () => {
    const bp = makeMinimalBlueprint();
    (bp['bricks'] as Record<string, unknown>[]).push({
      id: 'logger',
      title: 'Duplicate Logger',
      layer: 'foundation',
      kind: 'local',
      path: 'bricks/logger-dup',
      version: '1.0.0',
      status: 'proposed',
    });
    bp['siblings'] = [
      {
        id: 'auth',
        title: 'Conflicting Sibling',
        kind: 'external-system',
        protocol: 'http',
      },
      {
        id: 'pay',
        title: 'Pay 1',
        kind: 'external-system',
        protocol: 'http',
      },
      {
        id: 'pay',
        title: 'Pay 2',
        kind: 'sibling-structure',
        protocol: 'rpc',
      },
    ];
    (bp['contracts'] as Record<string, unknown>[]).push({
      id: 'logger/api',
      provider: 'ghost-provider',
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: '../outside.md',
      status: 'frozen',
    });
    (bp['edges'] as Record<string, unknown>[]).push({
      id: 'e-auth-logger',
      from: 'auth',
      to: 'logger',
      contract_id: 'logger/api',
      version_range: 'not-a-range',
    });

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const codes = new Set(res.diagnostics.map((d) => d.code));
    assert.ok(codes.has('DUPLICATE_BRICK_ID'));
    assert.ok(codes.has('ENTITY_ID_CONFLICT'));
    assert.ok(codes.has('DUPLICATE_SIBLING_ID'));
    assert.ok(codes.has('DUPLICATE_CONTRACT_ID'));
    assert.ok(codes.has('UNKNOWN_CONTRACT_PROVIDER'));
    assert.ok(codes.has('DUPLICATE_EDGE_ID'));
    assert.ok(codes.has('INVALID_VERSION_RANGE'));
    assert.ok(
      res.diagnostics.some(
        (d) => d.code === 'INVALID_FIELD_TYPE' && d.path === 'contracts[1].spec_path',
      ),
    );
  });

  it('never mutates input and never executes shell commands declared in blueprint fields', () => {
    const sentinelFile = join(tmpdir(), `dsh-bricks-never-run-${process.pid}-${Date.now()}`);
    const bp = makeMinimalBlueprint();
    bp['siblings'] = [
      {
        id: 'pay',
        title: 'Pay',
        kind: 'external-system',
        protocol: 'http',
        endpoint_env: 'PAY_URL',
        mock: {
          strategy: 'local-server',
          path: 'mocks/pay',
          start_cmd: `touch "${sentinelFile}"`,
          verify_cmd: `touch "${sentinelFile}"`,
        },
      },
    ];
    bp['integration'] = {
      entry: 'integration/',
      verify_cmd: `touch "${sentinelFile}"`,
    };
    (bp['contracts'] as Record<string, unknown>[])[0]!['verify_cmd'] = `touch "${sentinelFile}"`;

    const snapshot = JSON.stringify(bp);
    deepFreeze(bp);

    const res = validateBlueprint(bp);
    assert.equal(res.valid, true);
    assert.equal(JSON.stringify(bp), snapshot);
    assert.equal(existsSync(sentinelFile), false);
  });

  it('blocks relative-path bypasses (whitespace, null bytes, home expansion, extract_from, mock.path, integration)', () => {
    const bp = makeMinimalBlueprint();
    bp['bricks'] = [
      {
        id: 'ws-abs',
        title: 'Leading Whitespace Abs',
        layer: 'foundation',
        kind: 'local',
        path: ' /etc/passwd',
        version: '1.0.0',
        status: 'proposed',
        delivery: {
          mode: 'dist-extract',
          extract_from: '../../etc/**',
          mount_to: 'integration/vendor/ws-abs ',
        },
      },
      {
        id: 'ws-traversal',
        title: 'Whitespace Traversal',
        layer: 'core',
        kind: 'local',
        path: ' ../escape',
        version: '1.0.0',
        status: 'proposed',
        delivery: {
          mode: 'dist-extract',
          extract_from: '/etc/shadow',
        },
      },
      {
        id: 'null-and-home',
        title: 'Null Byte & Home',
        layer: 'core',
        kind: 'local',
        path: 'bricks/auth\u0000/bad',
        version: '1.0.0',
        status: 'proposed',
        delivery: {
          mode: 'dist-extract',
          mount_to: '~/escape',
        },
      },
    ];
    bp['siblings'] = [
      {
        id: 'pay',
        title: 'Pay',
        kind: 'external-system',
        protocol: 'http',
        mock: {
          strategy: 'fixture',
          path: 'mocks\\..\\outside',
        },
      },
    ];
    bp['contracts'] = [
      {
        id: 'ws-abs/api',
        provider: 'ws-abs',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: '~/.ssh/id_rsa',
        status: 'frozen',
      },
    ];
    bp['edges'] = [];
    bp['integration'] = {
      entry: ' integration/',
      scripts_dir: '../scripts',
    };

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const keySet = new Set(res.diagnostics.map((d) => `${d.code}@${d.path}`));

    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[0].path'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[0].delivery.extract_from'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[0].delivery.mount_to'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[1].path'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[1].delivery.extract_from'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[2].path'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[2].delivery.mount_to'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@siblings[0].mock.path'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@contracts[0].spec_path'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@integration.entry'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@integration.scripts_dir'));
  });

  it('handles deeply malformed nested arrays and control characters without crashing', () => {
    const bp = {
      schema_version: 1,
      revision: 0,
      structure: { id: 'bad\u0000id', title: 'Malformed', version: '1.0.0' },
      layers: [null, 123],
      bricks: ['not-an-object'],
      siblings: [false],
      contracts: [42],
      edges: [null],
      integration: 'not-an-object',
    };

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const keySet = new Set(res.diagnostics.map((d) => `${d.code}@${d.path}`));
    assert.ok(keySet.has('INVALID_IDENTIFIER@structure.id'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@layers[0]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@layers[1]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@bricks[0]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@siblings[0]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@contracts[0]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@edges[0]'));
    assert.ok(keySet.has('INVALID_FIELD_TYPE@integration'));
  });
});
