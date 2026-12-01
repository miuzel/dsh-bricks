import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeLayerTopology,
  SUPPORTED_SCHEMA_VERSION,
  validateBlueprint,
  type Blueprint,
} from '../index.ts';

const testsDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(testsDir, '../..');

function makeLayeredBlueprint(): Record<string, unknown> {
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: 3,
    structure: {
      id: 'layered-demo',
      title: 'Layered Demo',
      version: '1.0.0',
    },
    layers: [
      { id: 'foundation', level: 0, title: 'L0 Foundation' },
      { id: 'core', level: 1, title: 'L1 Core' },
      { id: 'capability', level: 2, title: 'L2 Capability' },
      { id: 'application', level: 3, title: 'L3 Application' },
    ],
    bricks: [
      {
        id: 'audit',
        title: 'Audit',
        layer: 'foundation',
        kind: 'local',
        path: 'bricks/audit',
        version: '1.0.0',
        status: 'ready',
      },
      {
        id: 'auth',
        title: 'Auth',
        layer: 'core',
        kind: 'local',
        path: 'bricks/auth',
        version: '1.2.0',
        status: 'ready',
      },
      {
        id: 'billing',
        title: 'Billing',
        layer: 'capability',
        kind: 'local',
        path: 'bricks/billing',
        version: '0.5.0',
        status: 'active',
      },
      {
        id: 'gateway',
        title: 'Gateway',
        layer: 'application',
        kind: 'local',
        path: 'bricks/gateway',
        version: '1.0.0',
        status: 'scaffolded',
      },
    ],
    siblings: [
      {
        id: 'payment-gw',
        title: 'Payment Gateway',
        kind: 'external-system',
        protocol: 'http',
        endpoint_env: 'PAYMENT_GW_URL',
        mock: {
          strategy: 'local-server',
          path: 'mocks/payment-gw',
        },
      },
      {
        id: 'notify-sys',
        title: 'Notification System',
        kind: 'sibling-structure',
        protocol: 'event',
      },
    ],
    contracts: [
      {
        id: 'audit/log',
        provider: 'audit',
        version: '1.0.0',
        kind: 'ts-api',
        spec_path: 'contracts/audit__log.md',
        status: 'frozen',
      },
      {
        id: 'audit/metrics',
        provider: 'audit',
        version: '1.1.0',
        kind: 'ts-api',
        spec_path: 'contracts/audit__metrics.md',
        status: 'frozen',
      },
      {
        id: 'auth/token',
        provider: 'auth',
        version: '1.2.0',
        kind: 'ts-api',
        spec_path: 'contracts/auth__token.md',
        status: 'frozen',
      },
      {
        id: 'billing/invoice',
        provider: 'billing',
        version: '0.5.0',
        kind: 'http',
        spec_path: 'contracts/billing__invoice.md',
        status: 'draft',
      },
      {
        id: 'payment-gw/checkout',
        provider: 'payment-gw',
        version: '2.1.0',
        kind: 'http',
        spec_path: 'contracts/payment-gw__checkout.md',
        status: 'frozen',
      },
    ],
    edges: [
      {
        id: 'e-auth-audit',
        from: 'auth',
        to: 'audit',
        contract_id: 'audit/log',
        version_range: '^1.0.0',
      },
      {
        id: 'e-billing-auth',
        from: 'billing',
        to: 'auth',
        contract_id: 'auth/token',
        version_range: '^1.2.0',
      },
      {
        id: 'e-billing-audit-log',
        from: 'billing',
        to: 'audit',
        contract_id: 'audit/log',
        version_range: '^1.0.0',
      },
      {
        id: 'e-billing-audit-metrics',
        from: 'billing',
        to: 'audit',
        contract_id: 'audit/metrics',
        version_range: '^1.1.0',
      },
      {
        id: 'e-gateway-billing',
        from: 'gateway',
        to: 'billing',
        contract_id: 'billing/invoice',
        version_range: '~0.5.0',
      },
      {
        id: 'e-billing-payment',
        from: 'billing',
        to: 'payment-gw',
        contract_id: 'payment-gw/checkout',
        version_range: '^2.1.0',
      },
    ],
  };
}

describe('core/dag: bottom-up layering, sibling boundaries, and topology', () => {
  it('validates multi-layer adjacent, cross-layer downward, multiple-contract, and Brick->Sibling edges', () => {
    const res = validateBlueprint(makeLayeredBlueprint());

    assert.equal(res.valid, true);
    assert.deepEqual(res.diagnostics, []);
    assert.ok(res.topology);

    assert.deepEqual(
      res.topology.layers.map((l) => ({ id: l.layerId, level: l.level, bricks: l.brickIds })),
      [
        { id: 'foundation', level: 0, bricks: ['audit'] },
        { id: 'core', level: 1, bricks: ['auth'] },
        { id: 'capability', level: 2, bricks: ['billing'] },
        { id: 'application', level: 3, bricks: ['gateway'] },
      ],
    );

    assert.deepEqual(res.topology.topologicalOrder, ['audit', 'auth', 'billing', 'gateway']);
    assert.deepEqual(res.topology.internalEdges, [
      'e-auth-audit',
      'e-billing-auth',
      'e-billing-audit-log',
      'e-billing-audit-metrics',
      'e-gateway-billing',
    ]);
    assert.deepEqual(res.topology.crossLayerEdges, [
      'e-billing-audit-log',
      'e-billing-audit-metrics',
    ]);
    assert.deepEqual(res.topology.siblingEdges, ['e-billing-payment']);
  });

  it('sorts unsorted and sparse layer levels bottom-up in topology output', () => {
    const bp = makeLayeredBlueprint();
    bp['layers'] = [
      { id: 'application', level: 30, title: 'App' },
      { id: 'core', level: 10, title: 'Core' },
      { id: 'foundation', level: 0, title: 'Foundation' },
      { id: 'capability', level: 20, title: 'Capability' },
    ];

    const res = validateBlueprint(bp);
    assert.equal(res.valid, true);
    assert.ok(res.topology);
    assert.deepEqual(
      res.topology.layers.map((l) => l.layerId),
      ['foundation', 'core', 'capability', 'application'],
    );
    assert.deepEqual(res.topology.topologicalOrder, ['audit', 'auth', 'billing', 'gateway']);
    // Sparse levels (0, 10, 20, 30): adjacent declared layers are not cross-layer;
    // only edges skipping at least one declared intermediate layer are cross-layer.
    assert.deepEqual(res.topology.crossLayerEdges, [
      'e-billing-audit-log',
      'e-billing-audit-metrics',
    ]);
  });

  it('rejects self-loops, same-layer dependencies, and upward dependencies', () => {
    const bp = makeLayeredBlueprint();
    (bp['bricks'] as Record<string, unknown>[]).push({
      id: 'session',
      title: 'Session',
      layer: 'core',
      kind: 'local',
      path: 'bricks/session',
      version: '1.0.0',
      status: 'active',
    });
    (bp['contracts'] as Record<string, unknown>[]).push({
      id: 'session/api',
      provider: 'session',
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: 'contracts/session__api.md',
      status: 'frozen',
    });
    bp['edges'] = [
      {
        id: 'e-self',
        from: 'auth',
        to: 'auth',
        contract_id: 'auth/token',
        version_range: '^1.2.0',
      },
      {
        id: 'e-same-layer',
        from: 'auth',
        to: 'session',
        contract_id: 'session/api',
        version_range: '^1.0.0',
      },
      {
        id: 'e-upward',
        from: 'audit',
        to: 'auth',
        contract_id: 'auth/token',
        version_range: '^1.2.0',
      },
    ];

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    assert.equal(res.blueprint, undefined);
    assert.equal(res.topology, undefined);

    assert.ok(
      res.diagnostics.some((d) => d.code === 'SELF_LOOP_EDGE' && d.path === 'edges[0].to'),
    );
    assert.ok(
      res.diagnostics.some(
        (d) => d.code === 'SAME_LAYER_DEPENDENCY' && d.path === 'edges[1].to',
      ),
    );
    assert.ok(
      res.diagnostics.some(
        (d) => d.code === 'UPWARD_LAYER_DEPENDENCY' && d.path === 'edges[2].to',
      ),
    );
  });

  it('rejects Sibling -> Brick and Sibling -> Sibling reverse/inter-sibling edges', () => {
    const bp = makeLayeredBlueprint();
    (bp['contracts'] as Record<string, unknown>[]).push({
      id: 'notify-sys/send',
      provider: 'notify-sys',
      version: '1.0.0',
      kind: 'event',
      spec_path: 'contracts/notify-sys__send.md',
      status: 'frozen',
    });
    bp['edges'] = [
      {
        id: 'e-sibling-to-brick',
        from: 'payment-gw',
        to: 'auth',
        contract_id: 'auth/token',
        version_range: '^1.2.0',
      },
      {
        id: 'e-sibling-to-sibling',
        from: 'payment-gw',
        to: 'notify-sys',
        contract_id: 'notify-sys/send',
        version_range: '^1.0.0',
      },
      {
        id: 'e-sibling-self-loop',
        from: 'payment-gw',
        to: 'payment-gw',
        contract_id: 'payment-gw/checkout',
        version_range: '^2.1.0',
      },
    ];

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const siblingSourceErrors = res.diagnostics.filter(
      (d) => d.code === 'SIBLING_AS_EDGE_SOURCE',
    );
    assert.equal(siblingSourceErrors.length, 3);
    assert.equal(siblingSourceErrors[0]?.path, 'edges[0].from');
    assert.equal(siblingSourceErrors[1]?.path, 'edges[1].from');
    assert.equal(siblingSourceErrors[2]?.path, 'edges[2].from');
    assert.ok(
      res.diagnostics.some((d) => d.code === 'SELF_LOOP_EDGE' && d.path === 'edges[2].to'),
    );
  });

  it('rejects undeclared edge endpoints, missing contracts, deprecated contracts, provider mismatches, and SemVer mismatches', () => {
    const bp = makeLayeredBlueprint();
    (bp['contracts'] as Record<string, unknown>[]).push({
      id: 'audit/legacy',
      provider: 'audit',
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: 'contracts/audit__legacy.md',
      status: 'deprecated',
    });
    bp['edges'] = [
      {
        id: 'e-missing-nodes',
        from: 'unknown-src',
        to: 'unknown-dst',
        contract_id: 'unknown/contract',
        version_range: '^1.0.0',
      },
      {
        id: 'e-deprecated',
        from: 'auth',
        to: 'audit',
        contract_id: 'audit/legacy',
        version_range: '^1.0.0',
      },
      {
        id: 'e-provider-mismatch',
        from: 'billing',
        to: 'auth',
        contract_id: 'audit/log',
        version_range: '^1.0.0',
      },
      {
        id: 'e-version-mismatch-brick',
        from: 'billing',
        to: 'auth',
        contract_id: 'auth/token',
        version_range: '^2.0.0',
      },
      {
        id: 'e-version-mismatch-sibling',
        from: 'billing',
        to: 'payment-gw',
        contract_id: 'payment-gw/checkout',
        version_range: '~2.0.0',
      },
      {
        id: 'e-sibling-provider-mismatch',
        from: 'billing',
        to: 'payment-gw',
        contract_id: 'auth/token',
        version_range: '^1.2.0',
      },
    ];

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const keySet = new Set(res.diagnostics.map((d) => `${d.code}@${d.path}`));

    assert.ok(keySet.has('MISSING_EDGE_SOURCE@edges[0].from'));
    assert.ok(keySet.has('MISSING_EDGE_TARGET@edges[0].to'));
    assert.ok(keySet.has('MISSING_CONTRACT@edges[0].contract_id'));
    assert.ok(keySet.has('DEPRECATED_CONTRACT_REFERENCE@edges[1].contract_id'));
    assert.ok(keySet.has('CONTRACT_PROVIDER_MISMATCH@edges[2].contract_id'));
    assert.ok(keySet.has('CONTRACT_VERSION_MISMATCH@edges[3].version_range'));
    assert.ok(keySet.has('CONTRACT_VERSION_MISMATCH@edges[4].version_range'));
    assert.ok(keySet.has('CONTRACT_PROVIDER_MISMATCH@edges[5].contract_id'));
  });

  it('detects cycles defensively in computeLayerTopology if invoked on an unvalidated cyclic blueprint', () => {
    const cyclicBlueprint: Blueprint = {
      schema_version: 1,
      revision: 1,
      structure: { id: 'cyc', title: 'Cyclic', version: '0.1.0' },
      layers: [{ id: 'l0', level: 0, title: 'L0' }],
      bricks: [
        {
          id: 'a',
          title: 'A',
          layer: 'l0',
          kind: 'local',
          path: 'bricks/a',
          version: '1.0.0',
          status: 'active',
        },
        {
          id: 'b',
          title: 'B',
          layer: 'l0',
          kind: 'local',
          path: 'bricks/b',
          version: '1.0.0',
          status: 'active',
        },
      ],
      siblings: [],
      contracts: [],
      edges: [
        { id: 'e1', from: 'a', to: 'b', contract_id: 'b/c', version_range: '^1.0.0' },
        { id: 'e2', from: 'b', to: 'a', contract_id: 'a/c', version_range: '^1.0.0' },
      ],
    };

    const { topology, cycleDiagnostic } = computeLayerTopology(cyclicBlueprint);
    assert.equal(topology, undefined);
    assert.equal(cycleDiagnostic?.code, 'DEPENDENCY_CYCLE');
  });

  it('validates the repository example fixtures accurately', () => {
    const validRaw: unknown = JSON.parse(
      readFileSync(resolve(repoRoot, 'examples/valid-acme-platform.json'), 'utf8'),
    );
    const validRes = validateBlueprint(validRaw);
    assert.equal(validRes.valid, true);
    assert.deepEqual(validRes.diagnostics, []);
    assert.deepEqual(validRes.topology?.topologicalOrder, [
      'audit-logger',
      'auth-core',
      'billing-engine',
      'api-gateway',
    ]);
    assert.deepEqual(validRes.topology?.crossLayerEdges, [
      'e-billing-audit',
      'e-gateway-auth',
    ]);
    assert.deepEqual(validRes.topology?.siblingEdges, ['e-billing-payment']);

    const invalidRaw: unknown = JSON.parse(
      readFileSync(resolve(repoRoot, 'examples/invalid-blueprint.json'), 'utf8'),
    );
    const invalidRes = validateBlueprint(invalidRaw);
    assert.equal(invalidRes.valid, false);
    const codes = new Set(invalidRes.diagnostics.map((d) => d.code));
    assert.ok(codes.has('UNKNOWN_LAYER'));
    assert.ok(codes.has('UNKNOWN_CONTRACT_PROVIDER'));
    assert.ok(codes.has('UPWARD_LAYER_DEPENDENCY'));
    assert.ok(codes.has('CONTRACT_VERSION_MISMATCH'));
    assert.ok(codes.has('SIBLING_AS_EDGE_SOURCE'));
  });

  it('suppresses cascading SIBLING_AS_EDGE_SOURCE and layer-direction errors on conflicted entity IDs', () => {
    const bp = makeLayeredBlueprint();
    (bp['siblings'] as Record<string, unknown>[]).push({
      id: 'auth',
      title: 'Conflicting Auth Sibling',
      kind: 'external-system',
      protocol: 'http',
    });

    const res = validateBlueprint(bp);
    assert.equal(res.valid, false);
    const codes = res.diagnostics.map((d) => d.code);
    assert.deepEqual(codes, ['ENTITY_ID_CONFLICT']);
  });
});
