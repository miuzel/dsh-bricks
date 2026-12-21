/**
 * `host/tools.ts` — the Agent tool surface (DESIGN.md §5.1) and the User-Only Gate boundary.
 *
 * **What is registered here, and what deliberately is not.**
 *
 * The 22 `brick_*` tools are split by **who may use them** (target §A):
 *
 * | tier | tools | who sees them |
 * | --- | --- | --- |
 * | {@link MASTER_ONLY_TOOL_NAMES} (18) | architecture writes + orchestration | a bricks-master session |
 * | {@link SUPERVISOR_READ_ONLY_TOOL_NAMES} (4) | `brick_get_blueprint`, `brick_validate`, `brick_inspect_brick`, `brick_verify_contracts` | a bricks-master **or** a bound brick supervisor |
 * | `brick_report_brick` | the receipt channel | **only** the bound supervisor session |
 *
 * The read-only four are offered to supervisors deliberately: a supervisor that has to `followup`
 * the Master just to learn the frozen contract or run its own verification burns a whole Master
 * round-trip, and the four are side-effect-free by construction (`host/service.ts` — they mutate
 * nothing; `brick_verify_contracts` writes only into `.dsh-brick/reports/`).
 *
 * **Nothing is registered on the plugin (global) context any more.** A global registration is
 * visible to every session by definition, which is exactly the reported defect "22 tools for
 * everyone". Tools live in an `AgentToolRegistry` that each Agent joins only when it activates.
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
import { deriveBrickPaths } from '../core/layout.ts';
import { BricksError } from '../core/errors.ts';
import type { BricksService } from './service.ts';
import type { Orchestrator } from './orchestrator.ts';
import type { Context, ContentBlock, ToolDefinition, ToolRunContext } from './types.ts';
import { HostError, toHostErrorBody } from './errors.ts';
import { MASTER_SKILL_NAME, type ActivationRegistry } from './activation.ts';
import type { ResolvedRoot, RootResolver } from './workspaces.ts';
import type { ServiceRegistry } from './workspaces.ts';

/**
 * The 22 tool names, in registration order. Exported so tests can reconcile exactly.
 *
 * Retained under its historical name because it is the full catalogue; use the tier lists below to
 * decide *who* gets what.
 */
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
  'brick_relocate_workspace',
  'brick_bind_supervisor',
  'brick_dispatch_directive',
  'brick_inspect_brick',
  'brick_verify_contracts',
  'brick_integrate',
  'brick_pack',
  'brick_publish',
  'brick_import_brick',
  'brick_migrate_layout',
] as const;

export type MasterToolName = (typeof MASTER_TOOL_NAMES)[number];

/**
 * Read-only / self-check tools a **brick supervisor** may also use.
 *
 * Every entry is side-effect-free: they read the blueprint, diagnose drift without applying it, run
 * a verification command (writing only a report under `.dsh-brick/reports/`), or read one brick's
 * git/contract/directive state. None of them mutates the blueprint or touches another brick's
 * workspace.
 */
export const SUPERVISOR_READ_ONLY_TOOL_NAMES = [
  'brick_get_blueprint',
  'brick_validate',
  'brick_inspect_brick',
  'brick_verify_contracts',
] as const;

export type SupervisorReadOnlyToolName = (typeof SUPERVISOR_READ_ONLY_TOOL_NAMES)[number];

/** Architecture writes and orchestration: a bricks-master session only. */
export const MASTER_ONLY_TOOL_NAMES: readonly MasterToolName[] = MASTER_TOOL_NAMES.filter(
  (name) => !(SUPERVISOR_READ_ONLY_TOOL_NAMES as readonly string[]).includes(name),
);

/** The supervisor-exclusive report tool (never part of {@link MASTER_TOOL_NAMES}). */
export const REPORT_TOOL_NAME = 'brick_report_brick';

/** What a bricks-master session sees. */
export const MASTER_TOOL_SURFACE: readonly string[] = [...MASTER_TOOL_NAMES];

/** What a bound brick supervisor sees: the read-only four plus its report channel. */
export const SUPERVISOR_TOOL_SURFACE: readonly string[] = [...SUPERVISOR_READ_ONLY_TOOL_NAMES, REPORT_TOOL_NAME];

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
  /**
   * Per-root service instances. A tool body resolves the calling session's workspace and asks for
   * that root's service — there is no single "the" repo any more (defect D).
   */
  readonly services: ServiceRegistry;
  readonly roots: RootResolver;
  /** The orchestrator, bound to whichever root the calling session resolved to. */
  readonly orchestratorFor: (service: BricksService) => Orchestrator;
  /** Per-Agent activation ledger (target §A): no activation, no brick tool. */
  readonly activation: ActivationRegistry;
  readonly newSessionId: () => string;
  /**
   * Live state of the HTTP surface (g-014).
   *
   * `brick_publish` used to hand out `POST .../publish/approve` unconditionally — a URL that answered
   * 404 whenever the routes had not been registered, i.e. false guidance for the human who is the
   * only actor allowed to approve. The tool now asks this before promising a route.
   */
  readonly httpRoutes?: (() => 'registered' | 'pending' | 'failed') | undefined;
}

/**
 * One resolved call context: the tools a body needs, already bound to the caller's workspace.
 *
 * Passing this (rather than reading `deps.service`) is what makes "two workspaces in one process do
 * not share state" structural: a body physically cannot reach another root's service.
 */
export interface BoundCall {
  readonly service: BricksService;
  readonly orchestrator: Orchestrator;
  readonly root: ResolvedRoot;
}

type ToolBody = (args: Args, exec: ToolRunContext | undefined, deps: ToolContextDeps, call: BoundCall) => unknown | Promise<unknown>;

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

/**
 * Apply the layout rule to a whole incoming blueprint (g-013 problem 3).
 *
 * `brick_init` takes a blueprint exactly as written, and the model *must not* have to spell out
 * `L1-base/L1-1-db/database-service` by hand — nor may the rule depend on which entry point created
 * the brick. Every brick still sitting on its conventional `bricks/<id>` default (or declaring nothing
 * on a non-local kind) is given the derived path here; an explicit path is left exactly as written.
 *
 * Nested objects are shallow-copied only where they change, so the caller's record is never mutated.
 */
export function withLayoutPaths(blueprint: Blueprint): Blueprint {
  const bricks = blueprint.bricks;
  if (!Array.isArray(bricks) || !Array.isArray(blueprint.layers)) return blueprint;
  const derived = deriveBrickPaths(bricks, blueprint.layers);
  let changed = false;
  const next = bricks.map((brick) => {
    // An explicit path is honoured verbatim — including one the user wrote as `bricks/<id>`. The
    // layout rule fills a **gap**; it never relocates a tree the caller asked for.
    if (brick.path !== undefined) return brick;
    const candidate = derived.get(brick.id);
    if (candidate === undefined) return brick;
    changed = true;
    return { ...brick, path: candidate };
  });
  return changed ? { ...blueprint, bricks: next } : blueprint;
}

/**
 * How `brick_upsert_brick` reaches `parseBrick`'s `bricks/<id>` default (g-013 problem 3).
 *
 * `parseBrick` cannot distinguish "the caller omitted `path`" from "the caller wrote `bricks/<id>`",
 * because it defaults the field. This helper runs **before** parsing so the distinction is preserved:
 * a record with no `path` gets the derived layout path *in place of* the default; a record that names
 * any path — including `bricks/<id>` — is passed through untouched.
 *
 * Refuses nothing: without a readable blueprint or layer set the record is returned as-is and the
 * engine's own validation decides.
 */
function withDerivedLayoutPath(
  call: { readonly service: { readBlueprint(): { readonly bricks: readonly Brick[]; readonly layers: readonly { readonly id: string; readonly level: number; readonly title: string }[] } } },
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof raw['path'] === 'string') return raw;
  const id = raw['id'];
  if (typeof id !== 'string' || id.length === 0) return raw;
  try {
    const blueprint = call.service.readBlueprint();
    const layerId = raw['layer'];
    if (typeof layerId !== 'string') return raw;
    // Derive over the post-upsert set, so the position-in-layer prefix matches the blueprint the
    // write will produce.
    const others = blueprint.bricks.filter((existing) => existing.id !== id);
    const candidate = deriveBrickPaths(
      [...others, { id, title: typeof raw['title'] === 'string' ? raw['title'] : id, layer: layerId }],
      blueprint.layers,
    ).get(id);
    return candidate === undefined ? raw : { ...raw, path: candidate };
  } catch {
    return raw;
  }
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
    // g-026: a brick whose `path` is omitted gets the layered path derived from the blueprint
    // (`L1-base/L1-1-db/database-service`, see `withDerivedLayoutPath`), never the legacy flat
    // `bricks/<id>`. An explicit path is always honoured verbatim.
    ...(typeof r['path'] === 'string' ? { path: r['path'] } : {}),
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
            // g-035: delivery semantics (`frozen` | `recompilable`). Omitted ⇒ inferred by the model.
            ...(delivery['build'] === 'frozen' || delivery['build'] === 'recompilable' ? { build: delivery['build'] } : {}),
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
        'Initialize the brick project: contracts/, integration/, tests/, scripts/ at the project root and the metadata ' +
        'root .dsh-bricks/ (blueprint.yaml, bricks.lock.json, .gitignore, .dsh-brick/). `mocks/` is created only when ' +
        'a sibling declares a mock (siblings are optional). Refused on an un-migrated .dsh-brick-project/ project ' +
        '(use brick_migrate_layout).',
      parameters: {
        type: 'object',
        properties: {
          blueprint: { type: 'object', description: 'Initial blueprint (schema_version, structure, layers, bricks, siblings, contracts, edges).' },
          ensure_mocks_dir: { type: 'boolean', description: 'Create mocks/ even without a mock-bearing sibling. Default false.' },
          fail_if_exists: { type: 'boolean', description: 'Fail instead of no-op when blueprint.yaml already exists.' },
        },
        required: ['blueprint'],
      },
      run: (args, exec, _deps, call) => {
        const blueprint = withLayoutPaths(asRecord(args.record('blueprint'), 'blueprint') as unknown as Blueprint);
        return call.service.init({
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
        'Bind the current session as this repo\'s Brick Master (.dsh-bricks/.dsh-brick/runtime/bindings.json). ' +
        'The out-of-bounds write guard and the situational prompt activate for this session only. ' +
        'Only the first claim is takeable; a repo that already has a (still bound) Master refuses ' +
        'a claim from any other session — a superseded Master must not be silently replaced.',
      parameters: { type: 'object', properties: {} },
      run: (_args, exec, _deps, call) => {
        const sessionId = callerSessionId(exec);
        if (sessionId === null) {
          throw new BricksError('INVALID_INPUT', 'brick_claim_master must be called from a session.', {});
        }
        // g-024: claim ownership is exclusive, so a second session cannot silently steal the
        // binding (and thereby wake/keep the "wrong" session's tools). Only two claims are allowed:
        // the first one (no Master bound yet), or the current Master re-claiming itself. A takeover
        // is an explicit out-of-band action (rewrite/clear `bindings.json`), never an implicit
        // side effect of a tool call; the roster listener then revokes the old Master's surface.
        const current = call.service.readBindings().master_session_id;
        if (current !== null && current !== sessionId) {
          throw new HostError(
            'MASTER_ALREADY_CLAIMED',
            `This repo is already bound to another Brick Master session (${current}); ` +
              `"${sessionId}" cannot take it over. Ask the current Master to stop, or clear the ` +
              'binding in .dsh-brick/runtime/bindings.json, before claiming again.',
            { master_session_id: current, caller_session_id: sessionId },
          );
        }
        call.service.bindMaster(sessionId);
        return { ok: true, master_session_id: sessionId };
      },
    },
    {
      name: 'brick_get_blueprint',
      description:
        'Read blueprint.yaml (layers/bricks/siblings/contracts/edges) plus revision, edit_mode, runtime bindings, ' +
        'pending proposals and observed supervisor activity.',
      parameters: { type: 'object', properties: {} },
      run: (_args, _exec, _deps, call) => call.service.getState(),
    },
    {
      name: 'brick_validate',
      description:
        'Validate bottom-up layering, external boundary rules, contract hashes and mocks, local git/workspace binding ' +
        'state, delivery semantics and cross-building build dependencies (build_cmd, package.json scripts and ' +
        'build scripts that reach ../, an absolute path, a parent scan or a temporary directory), and detect external ' +
        'drift (diagnosis only; no mutation).',
      parameters: {
        type: 'object',
        properties: { apply: { type: 'boolean', description: 'Apply drift propagation instead of reporting only. Default false.' } },
      },
      run: (args, _exec, _deps, call) => call.service.syncExternal(args.bool('apply') === true),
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
      run: (args, exec, _deps, call) => {
        const layers = (args.array('layers') ?? []).map(parseLayer);
        return call.service.setLayers(layers, { baseRevision: args.baseRevision(true)!, actor: actorFor(exec) });
      },
    },
    {
      name: 'brick_upsert_brick',
      description:
        'Create or update a brick (metadata + owning layer). base_revision required; cross-layer moves are validated ' +
        'against every touching edge. Edit-mode decides direct write vs. proposal. ' +
        'delivery.build chooses the delivery semantics: "frozen" (the integrator only accepts/extracts/checks/mounts ' +
        'the committed artifact — never runs build_cmd) or "recompilable" (the integrator may rebuild in a closed ' +
        'scratch tree; build_cmd and build scripts must read only the brick\'s own committed sources — no ../, no ' +
        'absolute path, no parent scan, no sibling checkout). Omitted ⇒ inferred: dist-extract + build_cmd = ' +
        'recompilable, everything else = frozen.',
      parameters: {
        type: 'object',
        properties: { brick: { type: 'object' }, base_revision: num },
        required: ['brick', 'base_revision'],
      },
      run: (args, exec, _deps, call) =>
        call.service.upsertBrick(parseBrick(withDerivedLayoutPath(call, asRecord(args.record('brick'), 'brick'))), {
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
      run: (args, exec, _deps, call) =>
        call.service.removeBrick(args.string('brick_id', true)!, {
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
      run: (args, exec, _deps, call) =>
        call.service.upsertSibling(parseSibling(args.record('sibling')), {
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
      run: (args, exec, _deps, call) =>
        call.service.removeSibling(args.string('sibling_id', true)!, {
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
      run: (args, exec, _deps, call) =>
        call.service.defineContract(parseContract(args.record('contract')), {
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
      run: (args, exec, _deps, call) =>
        call.service.freezeContract(args.string('contract_id', true)!, {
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
      run: (args, exec, _deps, call) =>
        call.service.setEdge(parseEdge(args.record('edge')), {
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
      run: (args, exec, _deps, call) => {
        const layers = (args.array('layers') ?? []).map(parseLayer);
        const bricks = (args.array('bricks') ?? []).map(parseBrick);
        const removeBricks = new Set((args.array('remove_bricks') ?? []).filter(isString));
        const siblings = (args.array('siblings') ?? []).map(parseSibling);
        const removeSiblings = new Set((args.array('remove_siblings') ?? []).filter(isString));
        const contracts = (args.array('contracts') ?? []).map(parseContract);
        const edges = (args.array('edges') ?? []).map(parseEdge);
        const removeEdges = new Set((args.array('remove_edges') ?? []).filter(isString));

        return call.service.proposeChanges(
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
        'Create the brick\'s directory (its blueprint path, derived by layer when omitted) as a real independent ' +
        'git repository at the project root, write brick.yaml, and register it with DSH workspaceRegistry as a nested workspace.',
      parameters: {
        type: 'object',
        properties: { brick_id: str },
        required: ['brick_id'],
      },
      run: (args, exec, _deps, call) =>
        call.orchestrator.provision(args.string('brick_id', true)!, actorFor(exec)),
    },
    {
      name: 'brick_relocate_workspace',
      description:
        'Move a brick\'s directory and record the new brick.path in blueprint.yaml. The directory is moved as one ' +
        'unit (its git repository, untracked files and anything else inside it travel unchanged); the metadata root ' +
        '.dsh-bricks/ (and its .dsh-brick/ control plane) is never touched. Omit target_path to (re)derive the default ' +
        'layered layout path (L1-base/L1-1-db/database-service). Refused with no side effects when the target exists, ' +
        'either path is outside the repo or inside the metadata root, or the target is inside the source.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, target_path: str },
        required: ['brick_id'],
      },
      run: (args, exec, _deps, call) =>
        call.orchestrator.relocateBrick(
          args.string('brick_id', true)!,
          args.string('target_path'),
          actorFor(exec),
        ),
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
      run: (args, exec, _deps, call) =>
        call.orchestrator.bindSupervisor(args.string('brick_id', true)!, actorFor(exec)),
    },
    {
      name: 'brick_dispatch_directive',
      description:
        'Write .dsh-bricks/.dsh-brick/directives/dir-XXXX.md (contract snapshot, sibling mock wiring, acceptance checklist) and wake ' +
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
      run: (args, exec, _deps, call) =>
        call.orchestrator.dispatch(
          args.string('brick_id', true)!,
          { title: args.string('title', true)!, instructions: args.string('instructions', true)! },
          actorFor(exec),
        ),
    },
    {
      name: 'brick_inspect_brick',
      description:
        'Read-only inspection of one brick: git HEAD/status, contract verification state, directive history, supervisor ' +
        'session and its activity, and the supervisor reports (`reports`, `unconsumed_reports`). When the bound Master ' +
        'calls it, the brick\'s unconsumed reports are marked consumed (`directive.report_consumed` audit record); pass ' +
        'consume_reports=false to read without consuming.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, consume_reports: bool },
        required: ['brick_id'],
      },
      run: (args, exec, _deps, call) => {
        const brickId = args.string('brick_id', true)!;
        const wantConsume = args.bool('consume_reports');
        // Only the bound Master consumes reports: a supervisor reading the brick, or the HTTP route
        // (which calls `service.inspectBrick` with no options), never marks anything consumed.
        const sessionId = callerSessionId(exec);
        let masterSession: string | null = null;
        try {
          masterSession = call.service.readBindings().master_session_id;
        } catch {
          masterSession = null;
        }
        const isMaster = sessionId !== null && masterSession !== null && sessionId === masterSession;
        const consumeReports = isMaster && wantConsume !== false;
        return call.service.inspectBrick(brickId, {
          consumeReports,
          ...(sessionId !== null ? { consumedBy: sessionId } : {}),
          via: 'brick_inspect_brick',
          actor: actorFor(exec),
        });
      },
    },
    {
      name: 'brick_verify_contracts',
      description:
        'Run contract and sibling-mock verification commands (mode "mock" is self-contained and the default; "live" probes ' +
        'real endpoints). Reports land in .dsh-bricks/.dsh-brick/reports/.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['mock', 'live'] },
          contract_ids: strArr,
          write_report: bool,
        },
      },
      run: (args, _exec, _deps, call) => {
        const mode = args.string('mode') === 'live' ? 'live' : 'mock';
        const ids = (args.array('contract_ids') ?? []).filter(isString);
        return call.service.verify(mode, ids.length > 0 ? ids : undefined, args.bool('write_report') !== false);
      },
    },
    {
      name: 'brick_integrate',
      description:
        'Run the deterministic integration pipeline (zero-dirty-tree / zero-drift / self-contained gates), extract each ' +
        'brick per delivery.mode into integration/, run integration tests and update bricks.lock.json. ' +
        'delivery.build: "frozen" bricks are extracted as committed and their build_cmd is NEVER run (the integrator ' +
        'accepts, extracts, checks and mounts); "recompilable" bricks are rebuilt in an isolated scratch tree of ' +
        'clean HEAD. Any build surface (build_cmd / package.json scripts / build scripts) that references ../, an ' +
        'absolute path, a parent scan or a temp dir is refused with CROSS_BUILD_DEPENDENCY and a concrete fix — do ' +
        'not work around it by widening the build search or moving staging; fix the brick or ship a frozen artifact. ' +
        'Lock upgrade: when a member brick delivered a NEW commit, its sub-repo HEAD no longer matches the commit in ' +
        'bricks.lock.json and integration is refused with SUBREPO_HEAD_MISMATCH by default. Re-run with ' +
        'accept_head: true to rebase the lock to the current HEAD — every other gate (zero-dirty-tree, frozen contracts, ' +
        'verify, cross-build, mock leak, integration verify) still applies, and the result/event report lockRebased ' +
        '({brickId, from, to}). NEVER hand-edit bricks.lock.json to get past the gate: the lock is a gate input. ' +
        'build: false skips the build_cmd of recompilable bricks (mount their committed artifacts instead); frozen ' +
        'bricks are never built regardless.',
      parameters: {
        type: 'object',
        properties: {
          sibling_mode: { type: 'string', enum: ['mock', 'live'] },
          release: bool,
          accept_head: bool,
          build: bool,
        },
      },
      run: (args, _exec, _deps, call) =>
        call.service.integrate({
          siblingMode: args.string('sibling_mode') === 'live' ? 'live' : 'mock',
          release: args.bool('release') === true,
          ...(args.bool('accept_head') === true ? { acceptHead: true } : {}),
          ...(args.bool('build') !== undefined ? { build: args.bool('build') } : {}),
        }),
    },
    {
      name: 'brick_pack',
      description:
        'Package one brick into a deterministic .brick.tgz (brick.yaml + contracts/ + payload/ + BRICK_GUIDE.md + ' +
        'SHA256SUMS) under .dsh-bricks/.dsh-brick/packages/. Local artifact only: nothing is published and the blueprint is unchanged.',
      parameters: {
        type: 'object',
        properties: { brick_id: str, build: bool },
        required: ['brick_id'],
      },
      run: (args, _exec, _deps, call) =>
        call.service.packBrick(args.string('brick_id', true)!, { build: args.bool('build') !== false }),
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
      run: (args, _exec, deps, call) => {
        const request = call.service.requestPublish(args.string('brick_id', true)!, {
          registry: 'local-registry',
          build: args.bool('build') !== false,
        });
        // g-014: the route is only offered when it really is registered (see describePublishApproval).
        return {
          request,
          ...describePublishApproval(request.brick_id, deps.httpRoutes?.() ?? 'unknown'),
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
      run: (args, exec, _deps, call) => {
        const status = args.string('initial_status');
        return call.service.importBrick({
          brickId: args.string('brick_id', true)!,
          layer: args.string('layer', true)!,
          actor: actorFor(exec),
          ...(args.string('version') !== undefined ? { version: args.string('version')! } : {}),
          ...(args.string('integrity') !== undefined ? { integrity: args.string('integrity')! } : {}),
          ...(status === 'proposed' || status === 'active' || status === 'published' ? { initialStatus: status } : {}),
        });
      },
    },
    {
      name: 'brick_migrate_layout',
      description:
        'Migrate a pre-g-026 project from .dsh-brick-project/ (flat bricks/<id>) to the split layout: brick ' +
        'directories at the project root by blueprint layer, metadata in .dsh-bricks/, blueprint brick.path ' +
        'rewritten. Idempotent; backs up the legacy root first; refuses without side effects on conflict.',
      parameters: { type: 'object', properties: {}, required: [] },
      run: (_args, exec, _deps, call) => {
        const result = call.service.migrateLegacyLayout(actorFor(exec));
        return {
          migrated: result.migrated,
          legacyRemoved: result.legacyRemoved,
          backupDir: result.backupDir,
          warnings: result.warnings,
          plan: {
            metadataEntries: result.plan.metadataEntries,
            contentEntries: result.plan.contentEntries,
            brickMoves: result.plan.brickMoves,
            rewrittenPaths: result.plan.rewrittenPaths,
          },
        };
      },
    },
  ];
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Build the 22 `brick_*` tool definitions.
 *
 * Registration order is {@link MASTER_TOOL_NAMES}; the factory is pure so a test can construct the
 * definitions and reconcile names without booting a host.
 *
 * Every definition is wrapped in two gates that both run **before** any body code:
 *
 * 1. **Activation** (target §A) — the calling Agent must be a bricks-master or a bound supervisor.
 *    Without it the call returns `TOOL_NOT_ACTIVATED`, so a stale catalogue cannot authorize work.
 * 2. **Workspace resolution** (defect D) — the calling session's cwd decides *which* repo this call
 *    touches. No workspace means `HOST_WORKSPACE_UNRESOLVED`, never `process.cwd()`.
 */
/**
 * The master tool catalogue as pure data (name + description + parameters), without any host
 * dependency. Exported so tests and docs can assert what the model is actually told — e.g. the
 * g-035 delivery-semantics wording must stay in sync with `core/delivery.ts`.
 */
export function inspectToolCatalogue(): readonly {
  readonly name: MasterToolName;
  readonly description: string;
}[] {
  return toolSpecs().map((s) => ({ name: s.name, description: s.description }));
}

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
    execute: (args: unknown, exec: ToolRunContext) =>
      guarded(() => {
        const agent = exec?.agent;
        // Two gates, both before any body code (g-024):
        // 1. the session must have loaded dsh-bricks-master at some point (the activation ledger);
        // 2. it must be **entitled right now** — the repo's current Master, or a bound supervisor
        //    of some brick. Activation alone is no longer sufficient: a session that loaded the
        //    skill without a binding (or whose Master binding was superseded) must be refused even
        //    if a stale catalogue still offers the tool.
        if (!deps.activation.isActivated(agent)) {
          throw new HostError(
            'TOOL_NOT_ACTIVATED',
            `"${spec.name}" is only available in a session that loaded the "${MASTER_SKILL_NAME}" skill.`,
            { tool: spec.name },
          );
        }
        const root = deps.roots.forSession(agent, spec.name);
        if (!isEntitled(deps, agent, root.rootDir, spec.name)) {
          throw new HostError(
            'TOOL_NOT_ACTIVATED',
            `"${spec.name}" is only available to the bound Brick Master or a bound brick supervisor.`,
            { tool: spec.name },
          );
        }
        const service = deps.services.get(root.rootDir);
        const call: BoundCall = { service, orchestrator: deps.orchestratorFor(service), root };
        return spec.run(new Args(args), exec, deps, call);
      }),
  }));
}

/**
 * Is this calling session entitled to execute `toolName` right now (g-024)?
 *
 * Decided from the durable bindings rather than from an in-memory grant. The rule is per tool:
 *
 * - the **current** `master_session_id` of the repo the workspace resolves to — or, while no
 *   Master is bound yet (`master_session_id === null`), any activated session (the first-Master
 *   bootstrap that lets `brick_init` run before `brick_claim_master`) — may run any Master tool;
 * - a bound **brick supervisor** of that repo may run only the read-only four that make up the
 *   rest of its surface, never a Master-only write even if a stale catalogue offers it;
 * - a superseded Master, an unrelated session, or an unreadable repo: nothing.
 *
 * A session with no resolvable workspace never reaches here (`forSession` answers
 * `HOST_WORKSPACE_UNRESOLVED` first, which is the honest code for "no repo").
 */
function isEntitled(deps: ToolContextDeps, agent: ToolRunContext['agent'], rootDir: string, toolName: string): boolean {
  const candidate = agent?.session?.id ?? agent?.id ?? null;
  const sessionId = typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
  if (sessionId === null) return false;
  // `brick_claim_master` is decided inside its body: unbound → first-Master claim, same session →
  // idempotent re-claim, another session → MASTER_ALREADY_CLAIMED. Giving that decision a specific
  // code matters when a stale catalogue still offers the tool to a superseded session; it does
  // NOT make the tool visible (that is the grant ledger's job) and it cannot steal the binding.
  if (toolName === 'brick_claim_master') return true;
  try {
    const service = deps.services.get(rootDir);
    if (service.brickForSupervisorSession(sessionId) !== null) {
      return (SUPERVISOR_READ_ONLY_TOOL_NAMES as readonly string[]).includes(toolName);
    }
    const bindings = service.readBindings();
    if (bindings.master_session_id === null) return true;
    return bindings.master_session_id === sessionId;
  } catch {
    // An unreadable/uninitialized repo is "not entitled", never a broken dispatch.
    return false;
  }
}

/** The path of the User-Only publish-approval route, relative to {@link API_PREFIX}. */
export function publishApprovalPath(brickId: string): string {
  return `/api/dsh-bricks/bricks/${brickId}/publish/approve`;
}

/**
 * The honest answer to "where can a human approve this publication?" (g-014).
 *
 * Three cases, each stated rather than papered over:
 * - `registered` — the routes really exist; give the URL.
 * - `pending` / `failed` — the surface is not reachable yet (or ever, in this profile). Naming the
 *   URL here would be the false guidance this plugin existed to avoid: a human clicking it gets 404
 *   and has no idea whether their decision failed or the deployment is wrong.
 */
export function describePublishApproval(
  brickId: string,
  http: 'registered' | 'pending' | 'failed' | 'unknown' | undefined,
): { approval_route: string | null; http: string; note: string } {
  if (http === 'registered') {
    return {
      approval_route: `POST ${publishApprovalPath(brickId)}`,
      http: 'registered',
      note: 'Pending. No bytes reached the registry; a human must approve the request at this route.',
    };
  }
  const why =
    http === 'failed'
      ? 'the dsh-bricks HTTP surface is not registered in this profile (no webServer, or registration failed)'
      : 'the dsh-bricks HTTP surface is not registered yet (the web-app row is still activating; retrying)';
  return {
    approval_route: null,
    http: http ?? 'unknown',
    note:
      `Pending. No bytes reached the registry, but THE APPROVAL ROUTE IS CURRENTLY UNAVAILABLE: ${why}. ` +
      'No address is offered because it would answer 404. Observe the surface state (plugin handle ' +
      'http.status) and retry once it reads "registered".',
  };
}

/**
 * `brick_report_brick` — the supervisor-exclusive receipt tool.
 *
 * Returned by this factory and registered **only** on a bound supervisor's agent-scoped context.
 * Using it from an unrelated session is impossible rather than merely discouraged: the definition
 * does not exist there.
 */
export function makeReportTool(
  brickId: string,
  sessionId: string,
  service: Pick<BricksService, 'recordReport'> | null = null,
): ToolDefinition {
  return {
    name: REPORT_TOOL_NAME,
    description:
      'Report back to the Brick Master: kind=progress|contract-question|blocked|ready with a short message. ' +
      'Use contract-question instead of changing an interface locally. ready requires the commit sha and a self-check summary. ' +
      'Every call is recorded as one durable directive.reported event (in the project event log) so an idle Master is woken ' +
      'and can read it with brick_inspect_brick.',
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
      const message = a.string('message', true)!;
      const selfCheck = a.string('self_check') ?? null;
      const receipt = {
        ok: true,
        brick_id: brickId,
        session_id: sessionId,
        kind,
        message,
        commit,
        self_check: selfCheck,
        // g-029: the durable record of this report. `report_seq` is the event's seq in
        // `events.jsonl` — the identity the Master consumes and the scanner notifies about.
        report_seq: null as number | null,
        // g-033: a Brick `ready` receipt is NOT dsh-graph acceptance/delivery. The handoff state is
        // attached so a reader cannot mistake the two when Graph supervision is required.
        graph_active: false as boolean,
        graph_warning: null as string | null,
        handoff_note: null as string | null,
      };
      if (service !== null) {
        // One call, one `directive.reported` event. A finished project (no blueprint) cannot hold
        // the audit line: the receipt is still returned, the report is simply not durable.
        try {
          const recorded = service.recordReport({ brickId, kind, message, commit, selfCheck, sessionId });
          receipt.report_seq = recorded.seq;
          // `recordReport` fills in the dsh-graph handoff projection when the brick's project
          // requires Graph; absent (or an older stubbed service) leaves the neutral defaults.
          const graph = recorded.graph;
          if (graph !== undefined) {
            receipt.graph_active = graph.state === 'claimed';
            receipt.graph_warning = graph.warning;
          }
        } catch (error) {
          if (error instanceof HostError && error.code === 'NOT_INITIALIZED') return receipt;
          // A corrupt log must not make the report look delivered: surface the diagnosable refusal.
          return toHostErrorBody(error);
        }
      }
      if (kind === 'ready') {
        // A ready report never claims dsh-graph delivery — whatever the handoff state. The original
        // message is left untouched; the note is a separate fact on the receipt.
        receipt.handoff_note = 'Brick ready 只表示砖块范围自检通过，不代表 dsh-graph 验收/交付完成。';
      }
      return receipt;
    },
  };
}

// ---------------------------------------------------------------------------
// The per-Agent tool registry
// ---------------------------------------------------------------------------

/**
 * The visibility half of target §A.
 *
 * A plain object registry (rather than the host's `AgentToolRegistry`) so this module stays free of
 * DSH runtime imports — the plugin must load in a profile that has no `@deepseek-ai/dsh-tools` on
 * its resolution path. `host/index.ts` mirrors every change here onto the host's real
 * `AgentToolRegistry` when that service is present; when it is absent, the in-body activation gate
 * still refuses unauthorized calls, so the security property never depends on the UI half.
 */
export class ToolSurface {
  private readonly granted = new Map<object, readonly string[]>();

  /**
   * Replace the set one Agent sees.
   *
   * Keyed by the Agent object: two Agents sharing a session id (a resume) are distinct members and
   * must not inherit each other's grants.
   */
  grant(agent: object, names: readonly string[]): void {
    this.granted.set(agent, [...names]);
  }

  revoke(agent: object): void {
    this.granted.delete(agent);
  }

  namesOf(agent: object | undefined): readonly string[] {
    if (agent === undefined || agent === null) return [];
    return this.granted.get(agent) ?? [];
  }

  isGranted(agent: object | undefined, name: string): boolean {
    return this.namesOf(agent).includes(name);
  }

  get size(): number {
    return this.granted.size;
  }
}

/** Alias kept for readability at the call sites in `host/index.ts` and `host/orchestrator.ts`. */
export type AgentToolSurface = ToolSurface;

/**
 * Build the 22 tool definitions for the registry.
 *
 * The definitions are registered **into the plugin-owned registry** by `host/index.ts`, which is
 * `include`d into `ctx.tools`; each Agent only resolves the names it was granted. Nothing is
 * registered on the plugin's own (global) tool layer, which is what used to make every `brick_*`
 * tool visible to every session.
 */
export function createToolRegistry(deps: ToolContextDeps): readonly ToolDefinition[] {
  return createMasterTools(deps);
}
