/**
 * Shared fixtures for the Phase-1 domain-engine tests.
 *
 * Three Sibling scenarios are first-class per the product constraint:
 * - `no-siblings`  : `siblings: []` — pure internal structure;
 * - `mockless`     : siblings declared but `mock === undefined`;
 * - `with-mock`    : sibling(s) that declare `mock`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SUPPORTED_SCHEMA_VERSION, type Blueprint } from '../index.ts';

export type SiblingScenario = 'no-siblings' | 'mockless' | 'with-mock';

export interface FixtureOptions {
  readonly scenario?: SiblingScenario;
  readonly revision?: number;
  /** Override individual brick statuses by id. */
  readonly brickStatus?: Readonly<Record<string, Blueprint['bricks'][number]['status']>>;
}

/**
 * A 4-layer structure with:
 * audit (L0) <- auth (L1) <- billing (L2) <- gateway (L3)
 * and, depending on scenario, a sibling `payment-gw` providing `payment/checkout`.
 */
export function makeBlueprint(options: FixtureOptions = {}): Blueprint {
  const scenario = options.scenario ?? 'with-mock';
  const status = options.brickStatus ?? {};
  const bricks = [
    {
      id: 'audit',
      title: 'Audit Log',
      layer: 'foundation',
      kind: 'local' as const,
      path: 'bricks/audit',
      version: '1.0.0',
      status: status['audit'] ?? ('ready' as const),
    },
    {
      id: 'auth',
      title: 'Auth Core',
      layer: 'core',
      kind: 'local' as const,
      path: 'bricks/auth',
      version: '1.2.0',
      status: status['auth'] ?? ('ready' as const),
    },
    {
      id: 'billing',
      title: 'Billing Engine',
      layer: 'capability',
      kind: 'local' as const,
      path: 'bricks/billing',
      version: '0.5.0',
      status: status['billing'] ?? ('active' as const),
    },
    {
      id: 'gateway',
      title: 'API Gateway',
      layer: 'application',
      kind: 'local' as const,
      path: 'bricks/gateway',
      version: '1.0.0',
      status: status['gateway'] ?? ('scaffolded' as const),
    },
  ];

  const siblings: Blueprint['siblings'] =
    scenario === 'no-siblings'
      ? []
      : [
          {
            id: 'payment-gw',
            title: 'Payment Gateway',
            kind: 'external-system' as const,
            protocol: 'http' as const,
            endpoint_env: 'PAYMENT_GW_URL',
            ...(scenario === 'with-mock'
              ? {
                  mock: {
                    strategy: 'local-server' as const,
                    path: 'mocks/payment-gw',
                    verify_cmd: 'pnpm test:mock:payment-gw',
                  },
                }
              : {}),
          },
        ];

  const contracts: Blueprint['contracts'] = [
    {
      id: 'audit/log',
      provider: 'audit',
      version: '1.0.0',
      kind: 'ts-api',
      spec_path: 'contracts/audit__log.md',
      status: 'frozen',
      spec_hash: 'sha256:audit',
    },
    {
      id: 'auth/token',
      provider: 'auth',
      version: '1.2.0',
      kind: 'ts-api',
      spec_path: 'contracts/auth__token.md',
      status: 'frozen',
      spec_hash: 'sha256:auth',
    },
    {
      id: 'billing/invoice',
      provider: 'billing',
      version: '0.5.0',
      kind: 'http',
      spec_path: 'contracts/billing__invoice.md',
      status: 'frozen',
      spec_hash: 'sha256:billing',
    },
    ...(scenario === 'no-siblings'
      ? []
      : [
          {
            id: 'payment/checkout',
            provider: 'payment-gw',
            version: '2.1.0',
            kind: 'http' as const,
            spec_path: 'contracts/payment-gw__checkout.md',
            status: 'frozen' as const,
            spec_hash: 'sha256:payment',
          },
        ]),
  ];

  const edges: Blueprint['edges'] = [
    { id: 'e-auth-audit', from: 'auth', to: 'audit', contract_id: 'audit/log', version_range: '^1.0.0' },
    { id: 'e-billing-auth', from: 'billing', to: 'auth', contract_id: 'auth/token', version_range: '^1.2.0' },
    {
      id: 'e-gateway-billing',
      from: 'gateway',
      to: 'billing',
      contract_id: 'billing/invoice',
      version_range: '^0.5.0',
    },
    ...(scenario === 'no-siblings'
      ? []
      : [
          {
            id: 'e-billing-payment',
            from: 'billing',
            to: 'payment-gw',
            contract_id: 'payment/checkout',
            version_range: '^2.1.0',
          },
        ]),
  ];

  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    revision: options.revision ?? 1,
    structure: { id: 'fixture-structure', title: 'Fixture Structure', version: '1.0.0' },
    layers: [
      { id: 'foundation', level: 0, title: 'L0 Foundation' },
      { id: 'core', level: 1, title: 'L1 Core' },
      { id: 'capability', level: 2, title: 'L2 Capability' },
      { id: 'application', level: 3, title: 'L3 Application' },
    ],
    bricks,
    siblings,
    contracts,
    edges,
  };
}

/** Deep-clone via structured JSON (fixtures are plain data). */
export function cloneBlueprint(blueprint: Blueprint): Blueprint {
  return JSON.parse(JSON.stringify(blueprint)) as Blueprint;
}

const cleanupRoots: string[] = [];

/** Create a throwaway directory under the OS temp dir, tracked for cleanup. */
export function makeTempRoot(prefix = 'dsh-bricks-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupRoots.push(dir);
  return dir;
}

export function cleanupTempRoots(): void {
  for (const dir of cleanupRoots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

/** Minimal spec file content for every contract in {@link makeBlueprint}. */
export function specFilesFor(blueprint: Blueprint): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of blueprint.contracts) out[c.spec_path] = `# ${c.id}\nspec body for ${c.id}\n`;
  return out;
}
