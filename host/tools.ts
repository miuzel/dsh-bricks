/**
 * `host/tools.ts` — the Agent tool surface (DESIGN.md §5.1) and the User-Only Gate boundary.
 *
 * **What is registered here, and what deliberately is not.**
 *
 * The 22 `brick_*` Master tools are registered on the plugin context; `brick_report_brick` is
 * created by {@link makeReportTool} and registered **only** on a bound supervisor's agent-scoped
 * context (see `host/orchestrator.ts`). Nothing else is exposed to the model.
 *
 * Hard constraint #6 (User-Only Gate) is enforced by **absence**, not by a runtime check: approving
 * or rejecting a proposal, toggling a brick's write-guard unlock, approving a **publish request**,
 * and changing `config` / `edit_mode` exist only as HTTP routes in `host/http.ts`. There is no tool
 * definition for them anywhere in this file, so an Agent cannot call them even by guessing the name.
 * The Mock Host test asserts this negatively against the live registry (see `host/tests/guard.test.ts`).
 *
 * `brick_publish` is therefore deliberately *not* a publishing tool: it registers a pending
 * request. Publishing happens only when a human approves that request over HTTP.
 *
 * Every tool body is a thin adapter: validate arguments → call `BricksService` / `Orchestrator` →
 * shape the result. Business rules stay in the service so the HTTP routes share them.
 *
 * @module host/tools
 */

import type { Actor } from '../core/events.ts';
import type { Blueprint, Brick, Contract, Edge, Layer, Sibling } from '../core/model.ts';
import { BricksError } from '../core/errors.ts';
import type { BricksService } from './service.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { Context, ContentBlock, ToolDefinition, ToolRunContext } from './types.ts';
import { toHostErrorBody } from './errors.ts';

/** The 22 Master tool names, in registration order. Exported so tests can reconcile exactly. */
export const MASTER_TOOL_NAMES = [
  'brick_init',
  'brick_claim_master',
  'brick_get_blueprint',
  'brick_validate',
  'brick_set_layers',
  'brick_upsert_brick',
  'brick_remove_brick',
  'brick_upsert_sibling',
  'brick_remove_sibling',
  'brick_define_contract',
  'brick_freeze_contract',
  'brick_set_edge',
  'brick_propose_changes',
  'brick_provision_workspace',
  'brick_bind_supervisor',
  'brick_dispatch_directive',
  'brick_inspect_brick',
  'brick_verify_contracts',
  'brick_integrate',
  'brick_pack',
  'brick_publish',
  'brick_import_brick',
] as const;

export type MasterToolName = (typeof MASTER_TOOL_NAMES)[number];

/** The supervisor-exclusive report tool (never part of {@link MASTER_TOOL_NAMES}). */
export const REPORT_TOOL_NAME = 'brick_report_brick';

/**
 * Capabilities that must **never** appear as Agent tools (hard constraint #6).
 *
 * Kept as a named constant so the negative assertion in the test suite reads as an executable
 * statement of the constraint rather than a hardcoded list of strings.
 */
export const USER_ONLY_CAPABILITIES = [
  'approve_proposal',
  'reject_proposal',
  'toggle_write_guard',
  'approve_publish',
  'reject_publish',
  'update_config',
  'set_edit_mode',
] as const;

// ---------------------------------------------------------------------------
// Small schema helpers
// ---------------------------------------------------------------------------

const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const num = { type: 'number' } as const;
const strArr = { type: 'array', items: str } as const;

/** Canonical JSON-object output; matches every tool in this module. */
const objOut = {
  schema: { type: 'object' },
  render: (_args: unknown, value: unknown): readonly ContentBlock[] => [
    { type: 'text', text: JSON.stringify(value, null, 2) },
  ],
};

// ---------------------------------------------------------------------------
// Argument access (defensive: the model supplies JSON, so every read is checked)
// ---------------------------------------------------------------------------

class Args {
  private readonly raw: Record<string, unknown>;

  constructor(raw: unknown) {
    this.raw = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  }

  has(key: string): boolean {
    return this.raw[key] !== undefined && this.raw[key] !== null;
  }

  string(key: string, required = false): string | undefined {
    const value = this.raw[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (required) throw new BricksError('INVALID_INPUT', `Missing required string argument "${key}".`, { argument: key });
    return undefined;
  }

  number(key: string, required = false): number | undefined {
    const value = this.raw[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (required) throw new BricksError('INVALID_INPUT', `Missing required number argument "${key}".`, { argument: key });
    return undefined;
  }

  bool(key: string): boolean | undefined {
    const value = this.raw[key];
    return typeof value === 'boolean' ? value : undefined;
  }

  record(key: string): Record<string, unknown> | undefined {
    const value = this.raw[key];
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  }

  array(key: string): readonly unknown[] | undefined {
    const value = this.raw[key];
    return Array.isArray(value) ? value : undefined;
  }

  baseRevision(required = true): number | undefined {
    return this.number('base_revision', required);
  }
}

/** Read the calling session id from the execution context (the agent identity DSH provides). */
function callerSessionId(exec: ToolRunContext | undefined): string | null {
  const agent = exec?.agent as { id?: unknown; session?: { id?: unknown } } | undefined;
  const candidate = agent?.session?.id ?? agent?.id;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export interface ToolContextDeps {
  readonly ctx: Context;
  readonly service: BricksService;
  readonly orchestrator: Orchestrator;
  readonly newSessionId: () => string;
}

type ToolBody = (args: Args, exec: ToolRunContext | undefined, deps: ToolContextDeps) => unknown | Promise<unknown>;

interface ToolSpec {
  readonly name: MasterToolName;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly run: ToolBody;
}

/**
 * Every tool body runs inside this wrapper.
 *
 * Why not let the engine's throw escape? A raw exception reaches the model as an unstructured
 * string and loses the stable `code` that the whole system relies on (`REVISION_CONFLICT`,
 * `CONTRACT_NOT_FROZEN`, ...). Converting to a plain object keeps the code, the message and the
 * details visible to the agent, which is exactly what it needs to recover.
 */
async function guarded(fn: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    return await fn();
  } catch (error) {
    return toHostErrorBody(error);
  }
}

function actorFor(exec: ToolRunContext | undefined): Actor {
  const sessionId = callerSessionId(exec);
  return sessionId !== null ? { kind: 'master', session_id: sessionId } : { kind: 'master' };
}

// ---------------------------------------------------------------------------
// Blueprint entry parsers (model-supplied JSON -> typed blueprint entities)
// ---------------------------------------------------------------------------

/**
 * These parsers are intentionally *structural only*. Semantic validation (level monotonicity,
 * bottom-up edges, id uniqueness, contract status rules) belongs to the engine's
 * `assertValidBlueprint`, which runs on every write — duplicating it here would create a second,
 * divergent truth. Parsers therefore coerce shapes and let the engine reject invalid content with
 * its precise messages.
 */
export function parseLayer(raw: unknown): Layer {
  const r = asRecord(raw, 'layer');
  return {
    id: strOf(r, 'id', 'layer'),
    level: intOf(r, 'level', 'layer'),
    title: strOf(r, 'title', 'layer'),
    ...(typeof r['description'] === 'string' ? { description: r['description'] } : {}),
  };
}

export function parseBrick(raw: unknown): Brick {
  const r = asRecord(raw, 'brick');
  const delivery = r['delivery'] === undefined ? undefined : asRecord(r['delivery'], 'brick.delivery');
  // `source` identifies an imported `external-published` node and is what makes its contracts
  // verifiable. Dropping it (the previous behaviour) silently turned every round-trip through
  // `brick_upsert_brick` into "unpin the dependency", so it is parsed explicitly here.
  const source = r['source'] === undefined ? undefined : asRecord(r['source'], 'brick.source');
  return {
    id: strOf(r, 'id', 'brick'),
    title: strOf(r, 'title', 'brick'),
    ...(typeof r['description'] === 'string' ? { description: r['description'] } : {}),
    layer: strOf(r, 'layer', 'brick'),
    kind: (typeof r['kind'] === 'string' ? r['kind'] : 'local') as Brick['kind'],
    // Local bricks require a `path`; default it to the conventional sub-workspace location so the
    // model cannot omit it and the engine's own validation stays the single source of truth.
    ...(typeof r['path'] === 'string'
      ? { path: r['path'] }
      : typeof r['id'] === 'string'
        ? { path: `bricks/${r['id']}` }
        : {}),
    ...(typeof r['repo'] === 'string' ? { repo: r['repo'] } : {}),
    ...(source !== undefined
      ? {
          source: {
            registry: (typeof source['registry'] === 'string' ? source['registry'] : 'local-registry') as NonNullable<Brick['source']>['registry'],
            ref: typeof source['ref'] === 'string' ? source['ref'] : '',
            ...(typeof source['integrity'] === 'string' ? { integrity: source['integrity'] } : {}),
            ...(Array.isArray(source['imported_contract_specs'])
              ? { imported_contract_specs: source['imported_contract_specs'].filter((v): v is string => typeof v === 'string') }
              : {}),
            ...(typeof source['payload_sha256'] === 'string' ? { payload_sha256: source['payload_sha256'] } : {}),
          },
        }
      : {}),
    version: typeof r['version'] === 'string' ? r['version'] : '0.1.0',
    status: (typeof r['status'] === 'string' ? r['status'] : 'proposed') as Brick['status'],
    ...(delivery !== undefined
      ? {
          delivery: {
            mode: (typeof delivery['mode'] === 'string' ? delivery['mode'] : 'dist-extract') as NonNullable<Brick['delivery']>['mode'],
            ...(typeof delivery['build_cmd'] === 'string' ? { build_cmd: delivery['build_cmd'] } : {}),
            ...(typeof delivery['extract_from'] === 'string' ? { extract_from: delivery['extract_from'] } : {}),
            ...(typeof delivery['mount_to'] === 'string' ? { mount_to: delivery['mount_to'] } : {}),
          },
        }
      : {}),
  };
}

export function parseSibling(raw: unknown): Sibling {
  const r = asRecord(raw, 'sibling');
  const mock = r['mock'] === undefined ? undefined : asRecord(r['mock'], 'sibling.mock');
  return {
    id: strOf(r, 'id', 'sibling'),
    title: strOf(r, 'title', 'sibling'),
    ...(typeof r['description'] === 'string' ? { description: r['description'] } : {}),
    kind: (typeof r['kind'] === 'string' ? r['kind'] : 'external-system') as Sibling['kind'],
    protocol: (typeof r['protocol'] === 'string' ? r['protocol'] : 'http') as Sibling['protocol'],
    ...(typeof r['endpoint_env'] === 'string' ? { endpoint_env: r['endpoint_env'] } : {}),
    ...(mock !== undefined
      ? {
          mock: {
            strategy: (typeof mock['strategy'] === 'string' ? mock['strategy'] : 'fixture') as NonNullable<Sibling['mock']>['strategy'],
            path: typeof mock['path'] === 'string' ? mock['path'] : `mocks/${r['id']}`,
            ...(typeof mock['start_cmd'] === 'string' ? { start_cmd: mock['start_cmd'] } : {}),
            ...(typeof mock['healthcheck'] === 'string' ? { healthcheck: mock['healthcheck'] } : {}),
            ...(typeof mock['verify_cmd'] === 'string' ? { verify_cmd: mock['verify_cmd'] } : {}),
          },
        }
      : {}),
  };
}

export function parseContract(raw: unknown): Contract {
  const r = asRecord(raw, 'contract');
  return {
    id: strOf(r, 'id', 'contract'),
    provider: strOf(r, 'provider', 'contract'),
    version: strOf(r, 'version', 'contract'),
    kind: (typeof r['kind'] === 'string' ? r['kind'] : 'http') as Contract['kind'],
    spec_path: strOf(r, 'spec_path', 'contract'),
    ...(typeof r['verify_cmd'] === 'string' ? { verify_cmd: r['verify_cmd'] } : {}),
    ...(typeof r['verify_cwd'] === 'string' ? { verify_cwd: r['verify_cwd'] as NonNullable<Contract['verify_cwd']> } : {}),
    status: (typeof r['status'] === 'string' ? r['status'] : 'draft') as Contract['status'],
    ...(typeof r['spec_hash'] === 'string' ? { spec_hash: r['spec_hash'] } : {}),
  };
}

export function parseEdge(raw: unknown): Edge {
  const r = asRecord(raw, 'edge');
  return {
    id: strOf(r, 'id', 'edge'),
    from: strOf(r, 'from', 'edge'),
    to: strOf(r, 'to', 'edge'),
    contract_id: strOf(r, 'contract_id', 'edge'),
    version_range: typeof r['version_range'] === 'string' ? r['version_range'] : '*',
    ...(typeof r['note'] === 'string' ? { note: r['note'] } : {}),
  };
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BricksError('INVALID_INPUT', `Expected an object for "${label}".`, { label });
  }
  return raw as Record<string, unknown>;
}

function strOf(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BricksError('INVALID_INPUT', `Missing required string "${label}.${key}".`, { label, key });
  }
  return value;
}

function intOf(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new BricksError('INVALID_INPUT', `Missing required integer "${label}.${key}".`, { label, key });
  }
  return value;
}

// ---------------------------------------------------------------------------
// The 19 tool specifications
// ---------------------------------------------------------------------------

function toolSpecs(): readonly ToolSpec[] {
  return [
    {
      name: 'brick_init',
      description:
        'Initialize the brick master repo: blueprint.yaml, contracts/, integration/, tests/, scripts/, ' +
        '.gitignore and .dsh-brick/. `mocks/` is created only when a sibling declares a mock (siblings are optional).',
      parameters: {
        type: 'object',
        properties: {
          blueprint: { type: 'object', description: 'Initial blueprint (schema_version, structure, layers, bricks, siblings, contracts, edges).' },
          ensure_mocks_dir: { type: 'boolean', description: 'Create mocks/ even without a mock-bearing sibling. Default false.' },
          fail_if_exists: { type: 'boolean', description: 'Fail instead of no-op when blueprint.yaml already exists.' },
        },
        required: ['blueprint'],
      },
      run: (args, exec, deps) => {
        const blueprint = asRecord(args.record('blueprint'), 'blueprint') as unknown as Blueprint;
        return deps.service.init({
          blueprint,
          actor: actorFor(exec),
          ensureMocksDir: args.bool('ensure_mocks_dir') === true,
          failIfExists: args.bool('fail_if_exists') === true,
        });
      },
    },
    {
      name: 'brick_claim_master',
      description:
        'Bind the current session as this repo\'s Brick Master (.dsh-brick/runtime/bindings.json). ' +
        'The out-of-bounds write guard and the situational prompt activate for this session only.',
      parameters: { type: 'object', properties: {} },
      run: (_args, exec, deps) => {
        const sessionId = callerSessionId(exec);
        if (sessionId === null) {
          throw new BricksError('INVALID_INPUT', 'brick_claim_master must be called from a session.', {});
        }
        deps.service.bindMaster(sessionId);
        return { ok: true, master_session_id: sessionId };
      },
    },
    {
      name: 'brick_get_blueprint',
      description:
        'Read blueprint.yaml (layers/bricks/siblings/contracts/edges) plus revision, edit_mode, runtime bindings, ' +
        'pending proposals and observed supervisor activity.',
      parameters: { type: 'object', properties: {} },
      run: (_args, _exec, deps) => deps.service.getState(),
    },
    {
      name: 'brick_validate',
      description:
        'Validate bottom-up layering, external boundary rules, contract hashes and mocks, local git/workspace binding ' +
        'state, and detect external drift (diagnosis only; no mutation).',
      parameters: {
        type: 'object',
        properties: { apply: { type: 'boolean', description: 'Apply drift propagation instead of reporting only. Default false.' } },
      },
      run: (args, _exec, deps) => deps.service.syncExternal(args.bool('apply') === true),
    },
    {
      name: 'brick_set_layers',
      description:
        'Define, rename or reorder the bottom-up building layers (base_revision required; every existing brick and edge ' +
        'must still satisfy strict downward dependency).',
      parameters: {
        type: 'object',
        properties: { layers: { type: 'array', items: { type: 'object' } }, base_revision: num },
        required: ['layers', 'base_revision'],
      },
      run: (args, exec, deps) => {
        const layers = (args.array('layers') ?? []).map(parseLayer);
        return deps.service.setLayers(layers, { baseRevision: args.baseRevision(true)!, actor: actorFor(exec) });
      },
    },
    {
      name: 'brick_upsert_brick',
      description:
        'Create or update a brick (metadata + owning layer). base_revision required; cross-layer moves are validated ' +
        'against every touching edge. Edit-mode decides direct write vs. proposal.',
      parameters: {
        type: 'object',
        properties: { brick: { type: 'object' }, base_revision: num },
        required: ['brick', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.upsertBrick(parseBrick(args.record('brick')), {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_remove_brick',
      description:
        'Remove a brick and every edge touching it. base_revision required; under proposal-on-breaking this becomes a proposal.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, base_revision: num },
        required: ['brick_id', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.removeBrick(args.string('brick_id', true)!, {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_upsert_sibling',
      description:
        'Create or update a neighbouring building (Sibling): kind, protocol, endpoint_env and optional mocks/<id>/ config. ' +
        'Siblings are optional; a sibling without a mock is fully supported.',
      parameters: {
        type: 'object',
        properties: { sibling: { type: 'object' }, base_revision: num },
        required: ['sibling', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.upsertSibling(parseSibling(args.record('sibling')), {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_remove_sibling',
      description: 'Remove a sibling declaration (and its outbound call edges). base_revision required.',
      parameters: {
        type: 'object',
        properties: { sibling_id: str, base_revision: num },
        required: ['sibling_id', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.removeSibling(args.string('sibling_id', true)!, {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_define_contract',
      description:
        'Create or update a contract (provider may be an internal brick or a sibling), including spec_path and verify_cmd.',
      parameters: {
        type: 'object',
        properties: { contract: { type: 'object' }, base_revision: num },
        required: ['contract', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.defineContract(parseContract(args.record('contract')), {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_freeze_contract',
      description:
        'Freeze a contract, computing its spec_hash from the spec file on disk. Dispatch is refused until every related ' +
        'contract is frozen and its hash matches.',
      parameters: {
        type: 'object',
        properties: { contract_id: str, base_revision: num },
        required: ['contract_id', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.freezeContract(args.string('contract_id', true)!, {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_set_edge',
      description:
        'Add or update a dependency/call edge bound to a contract and version range. Internal edges must go strictly ' +
        'downward (layer(from).level > layer(to).level); cross-building edges allow Brick -> Sibling only.',
      parameters: {
        type: 'object',
        properties: { edge: { type: 'object' }, base_revision: num },
        required: ['edge', 'base_revision'],
      },
      run: (args, exec, deps) =>
        deps.service.setEdge(parseEdge(args.record('edge')), {
          baseRevision: args.baseRevision(true)!,
          actor: actorFor(exec),
        }),
    },
    {
      name: 'brick_propose_changes',
      description:
        'Submit one atomic architecture change proposal (layers/bricks/siblings/contracts/edges) for user review in the ' +
        'canvas Diff Overlay. Always becomes a proposal, regardless of edit_mode.',
      parameters: {
        type: 'object',
        properties: {
          title: str,
          note: str,
          layers: { type: 'array', items: { type: 'object' } },
          bricks: { type: 'array', items: { type: 'object' } },
          remove_bricks: strArr,
          siblings: { type: 'array', items: { type: 'object' } },
          remove_siblings: strArr,
          contracts: { type: 'array', items: { type: 'object' } },
          edges: { type: 'array', items: { type: 'object' } },
          remove_edges: strArr,
          base_revision: num,
        },
        required: ['title', 'base_revision'],
      },
      run: (args, exec, deps) => {
        const layers = (args.array('layers') ?? []).map(parseLayer);
        const bricks = (args.array('bricks') ?? []).map(parseBrick);
        const removeBricks = new Set((args.array('remove_bricks') ?? []).filter(isString));
        const siblings = (args.array('siblings') ?? []).map(parseSibling);
        const removeSiblings = new Set((args.array('remove_siblings') ?? []).filter(isString));
        const contracts = (args.array('contracts') ?? []).map(parseContract);
        const edges = (args.array('edges') ?? []).map(parseEdge);
        const removeEdges = new Set((args.array('remove_edges') ?? []).filter(isString));

        return deps.service.proposeChanges(
          (current) => {
            const nextBricks = current.bricks.filter((b) => !removeBricks.has(b.id));
            for (const brick of bricks) {
              const index = nextBricks.findIndex((b) => b.id === brick.id);
              if (index >= 0) nextBricks[index] = brick;
              else nextBricks.push(brick);
            }
            const nextSiblings = current.siblings.filter((s) => !removeSiblings.has(s.id));
            for (const sibling of siblings) {
              const index = nextSiblings.findIndex((s) => s.id === sibling.id);
              if (index >= 0) nextSiblings[index] = sibling;
              else nextSiblings.push(sibling);
            }
            const nextContracts = [...current.contracts];
            for (const contract of contracts) {
              const index = nextContracts.findIndex((c) => c.id === contract.id);
              if (index >= 0) nextContracts[index] = contract;
              else nextContracts.push(contract);
            }
            const removedIds = new Set(nextSiblings.map((s) => s.id));
            const nextEdges = current.edges
              .filter((e) => !removeEdges.has(e.id))
              .filter((e) => !removeSiblings.has(e.to) && !removeBricks.has(e.from) && !removeBricks.has(e.to))
              .filter((e) => !(removedIds.has(e.to) && !current.siblings.some((s) => s.id === e.to)));
            for (const edge of edges) {
              const index = nextEdges.findIndex((e) => e.id === edge.id);
              if (index >= 0) nextEdges[index] = edge;
              else nextEdges.push(edge);
            }
            return {
              ...current,
              layers: layers.length > 0 ? layers : current.layers,
              bricks: nextBricks,
              siblings: nextSiblings,
              contracts: nextContracts,
              edges: nextEdges,
            };
          },
          {
            baseRevision: args.baseRevision(true)!,
            actor: actorFor(exec),
            proposalTitle: args.string('title') ?? 'Batch architecture change',
            ...(args.string('note') !== undefined ? { proposalNote: args.string('note') } : {}),
          },
        );
      },
    },
    {
      name: 'brick_provision_workspace',
      description:
        'Create bricks/<id>/ as a real independent git repository, write brick.yaml, and register it with DSH ' +
        'workspaceRegistry as a nested workspace.',
      parameters: {
        type: 'object',
        properties: { brick_id: str },
        required: ['brick_id'],
      },
      run: (args, exec, deps) =>
        deps.orchestrator.provision(args.string('brick_id', true)!, actorFor(exec)),
    },
    {
      name: 'brick_bind_supervisor',
      description:
        'Create or resume the brick\'s supervisor session, attach it to the nested workspace, and inject the read-only ' +
        'contract context plus the session-exclusive brick_report_brick tool.',
      parameters: {
        type: 'object',
        properties: { brick_id: str },
        required: ['brick_id'],
      },
      run: (args, exec, deps) =>
        deps.orchestrator.bindSupervisor(args.string('brick_id', true)!, actorFor(exec)),
    },
    {
      name: 'brick_dispatch_directive',
      description:
        'Write .dsh-brick/directives/dir-XXXX.md (contract snapshot, sibling mock wiring, acceptance checklist) and wake ' +
        'the supervisor once via agent followup. Refused while any related contract is not frozen.',
      parameters: {
        type: 'object',
        properties: {
          brick_id: str,
          title: str,
          instructions: str,
        },
        required: ['brick_id', 'title', 'instructions'],
      },
      run: (args, exec, deps) =>
        deps.orchestrator.dispatch(
          args.string('brick_id', true)!,
          { title: args.string('title', true)!, instructions: args.string('instructions', true)! },
          actorFor(exec),
        ),
    },
    {
      name: 'brick_inspect_brick',
      description:
        'Read-only inspection of one brick: git HEAD/status, contract verification state, directive history, supervisor ' +
        'session and its activity.',
      parameters: {
        type: 'object',
        properties: { brick_id: str },
        required: ['brick_id'],
      },
      run: (args, _exec, deps) => deps.service.inspectBrick(args.string('brick_id', true)!),
    },
    {
      name: 'brick_verify_contracts',
      description:
        'Run contract and sibling-mock verification commands (mode "mock" is self-contained and the default; "live" probes ' +
        'real endpoints). Reports land in .dsh-brick/reports/.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['mock', 'live'] },
          contract_ids: strArr,
          write_report: bool,
        },
      },
      run: (args, _exec, deps) => {
        const mode = args.string('mode') === 'live' ? 'live' : 'mock';
        const ids = (args.array('contract_ids') ?? []).filter(isString);
        return deps.service.verify(mode, ids.length > 0 ? ids : undefined, args.bool('write_report') !== false);
      },
    },
    {
      name: 'brick_integrate',
      description:
        'Run the deterministic integration pipeline (zero-dirty-tree / zero-drift / self-contained gates), extract each ' +
        'brick per delivery.mode into integration/, run integration tests and update bricks.lock.json.',
      parameters: {
        type: 'object',
        properties: {
          sibling_mode: { type: 'string', enum: ['mock', 'live'] },
          release: bool,
        },
      },
      run: (args, _exec, deps) =>
        deps.service.integrate({
          siblingMode: args.string('sibling_mode') === 'live' ? 'live' : 'mock',
          release: args.bool('release') === true,
        }),
    },
    {
      name: 'brick_pack',
      description:
        'Package one brick into a deterministic .brick.tgz (brick.yaml + contracts/ + payload/ + BRICK_GUIDE.md + ' +
        'SHA256SUMS) under .dsh-brick/packages/. Local artifact only: nothing is published and the blueprint is unchanged.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, build: bool },
        required: ['brick_id'],
      },
      run: (args, _exec, deps) =>
        deps.service.packBrick(args.string('brick_id', true)!, { build: args.bool('build') !== false }),
    },
    {
      name: 'brick_publish',
      description:
        'Request publication of one brick to the local-registry. This only REGISTERS a pending request: a human must ' +
        'approve it (User-Only route) before anything is pushed, because an Agent may not publish on its own.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, registry: { type: 'string', enum: ['local-registry'] }, build: bool },
        required: ['brick_id'],
      },
      run: (args, _exec, deps) => {
        const request = deps.service.requestPublish(args.string('brick_id', true)!, {
          registry: 'local-registry',
          build: args.bool('build') !== false,
        });
        return {
          request,
          approval_route: `POST /api/dsh-bricks/bricks/${request.brick_id}/publish/approve`,
          note: 'Pending. No bytes reached the registry; a human must approve the request.',
        };
      },
    },
    {
      name: 'brick_import_brick',
      description:
        'Import a published brick from the local-registry as a read-only kind=external-published node: verifies ' +
        'SHA256SUMS, imports the frozen contracts and materializes the payload at delivery.mount_to.',
      parameters: {
        type: 'object',
        properties: {
          brick_id: str,
          layer: str,
          version: str,
          integrity: str,
          initial_status: { type: 'string', enum: ['proposed', 'active', 'published'] },
        },
        required: ['brick_id', 'layer'],
      },
      run: (args, exec, deps) => {
        const status = args.string('initial_status');
        return deps.service.importBrick({
          brickId: args.string('brick_id', true)!,
          layer: args.string('layer', true)!,
          actor: actorFor(exec),
          ...(args.string('version') !== undefined ? { version: args.string('version')! } : {}),
          ...(args.string('integrity') !== undefined ? { integrity: args.string('integrity')! } : {}),
          ...(status === 'proposed' || status === 'active' || status === 'published' ? { initialStatus: status } : {}),
        });
      },
    },
  ];
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Build the 19 Master tool definitions.
 *
 * Registration order is {@link MASTER_TOOL_NAMES}; the factory is pure so a test can construct the
 * definitions and reconcile names without booting a host.
 */
export function createMasterTools(deps: ToolContextDeps): readonly ToolDefinition[] {
  const specs = toolSpecs();
  const declared = specs.map((s) => s.name);
  // Fail loudly at construction time if the catalogue and the specs drift apart: a silently
  // missing tool is far harder to notice than a startup error.
  if (declared.length !== MASTER_TOOL_NAMES.length || MASTER_TOOL_NAMES.some((name) => !declared.includes(name))) {
    const missing = MASTER_TOOL_NAMES.filter((name) => !declared.includes(name));
    throw new BricksError('INVALID_INPUT', `Tool catalogue mismatch; missing: ${missing.join(', ')}`, { missing });
  }

  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: objOut,
    execute: (args: unknown, exec: ToolRunContext) => guarded(() => spec.run(new Args(args), exec, deps)),
  }));
}

/**
 * `brick_report_brick` — the supervisor-exclusive receipt tool.
 *
 * Returned by this factory and registered **only** on a bound supervisor's agent-scoped context.
 * Using it from an unrelated session is impossible rather than merely discouraged: the definition
 * does not exist there.
 */
export function makeReportTool(brickId: string, sessionId: string): ToolDefinition {
  return {
    name: REPORT_TOOL_NAME,
    description:
      'Report back to the Brick Master: kind=progress|contract-question|blocked|ready with a short message. ' +
      'Use contract-question instead of changing an interface locally. ready requires the commit sha and a self-check summary.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['progress', 'contract-question', 'blocked', 'ready'] },
        message: str,
        commit: str,
        self_check: str,
      },
      required: ['kind', 'message'],
    },
    output: objOut,
    execute: async (args: unknown) => {
      const a = new Args(args);
      const kind = a.string('kind', true)!;
      if (!['progress', 'contract-question', 'blocked', 'ready'].includes(kind)) {
        return toHostErrorBody(
          new BricksError('INVALID_INPUT', `Unknown report kind "${kind}".`, { kind }),
        );
      }
      const commit = a.string('commit') ?? null;
      if (kind === 'ready' && commit === null) {
        return toHostErrorBody(
          new BricksError('INVALID_INPUT', 'A ready report must include the commit sha.', { brickId }),
        );
      }
      return {
        ok: true,
        brick_id: brickId,
        session_id: sessionId,
        kind,
        message: a.string('message', true)!,
        commit,
        self_check: a.string('self_check') ?? null,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register every tool on the host context.
 *
 * Reads the services lazily via `ctx.get(...)` so a profile that lacks one of them still registers
 * the tools (the affected call then fails with `HOST_CAPABILITY_MISSING` rather than the plugin
 * refusing to load).
 */
export function registerTools(ctx: Context, deps: ToolContextDeps): { readonly names: readonly string[] } {
  const tools = ctx.tools ?? (ctx.get('tools') as Context['tools']);
  if (!tools || typeof tools.register !== 'function') {
    throw new BricksError('INVALID_INPUT', 'This host exposes no tools service; brick_* tools cannot be registered.', {});
  }
  const definitions = createMasterTools(deps);
  for (const definition of definitions) tools.register(definition);
  return { names: definitions.map((d) => d.name) };
}

