import { inspectDeliveryBuildCommandFor } from './delivery.ts';
import { isValidSemver, isValidSemverRange } from './semver.ts';

export const SUPPORTED_SCHEMA_VERSION = 1 as const;

export const BRICK_KINDS = ['local', 'external-published'] as const;
export type BrickKind = (typeof BRICK_KINDS)[number];

export const BRICK_STATUSES = [
  'proposed',
  'scaffolded',
  'active',
  'verifying',
  'ready',
  'integrated',
  'published',
  'drifted',
  'blocked',
  'archived',
] as const;
export type BrickStatus = (typeof BRICK_STATUSES)[number];

export const DELIVERY_MODES = [
  'dist-extract',
  'git-archive',
  'pack-tarball',
  'workspace-link',
] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/**
 * How the integrator is allowed to treat a brick's artifact (g-035, DESIGN.md §8.1).
 *
 * - `frozen`: the integrator ONLY accepts, extracts, checks and mounts the artifact the brick
 *   delivered (entry point, dependency manifest, runtime resources, verifiable provenance). It
 *   never runs the brick's source build — a brick that ships a committed `dist/` is consumed
 *   as-is.
 * - `recompilable`: the integrator may rebuild the brick from its own committed sources in a
 *   closed build tree (lockfile / declared-version packages / explicitly provided upstream
 *   artifacts). The build must not reach outside the brick (no `../`, no absolute path, no
 *   upward scan, no sibling checkout).
 *
 * Back-compat: when `delivery.build` is omitted the effective policy is inferred from the
 * existing fields — a `dist-extract` brick with a `build_cmd` is `recompilable` (the historical
 * behaviour), everything else is `frozen`.
 */
export const DELIVERY_BUILD_POLICIES = ['frozen', 'recompilable'] as const;
export type DeliveryBuildPolicy = (typeof DELIVERY_BUILD_POLICIES)[number];

export const BRICK_SOURCE_REGISTRIES = [
  'local-registry',
  'git-release',
  'npm',
] as const;
export type BrickSourceRegistry = (typeof BRICK_SOURCE_REGISTRIES)[number];

export const SIBLING_KINDS = ['external-system', 'sibling-structure'] as const;
export type SiblingKind = (typeof SIBLING_KINDS)[number];

export const SIBLING_PROTOCOLS = ['http', 'rpc', 'event', 'cli', 'sdk'] as const;
export type SiblingProtocol = (typeof SIBLING_PROTOCOLS)[number];

export const SIBLING_MOCK_STRATEGIES = [
  'local-server',
  'fixture',
  'adapter-stub',
] as const;
export type SiblingMockStrategy = (typeof SIBLING_MOCK_STRATEGIES)[number];

export const CONTRACT_KINDS = [
  'ts-api',
  'http',
  'rpc',
  'cli',
  'event',
  'schema',
  'doc',
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];

export const CONTRACT_STATUSES = [
  'draft',
  'frozen',
  'breaking',
  'deprecated',
] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export const CONTRACT_VERIFY_CWDS = ['master', 'provider'] as const;
export type ContractVerifyCwd = (typeof CONTRACT_VERIFY_CWDS)[number];

export type DiagnosticSeverity = 'error' | 'warning';

export type DiagnosticCode =
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_SCHEMA_VERSION'
  | 'MISSING_REQUIRED_FIELD'
  | 'UNKNOWN_FIELD'
  | 'INVALID_FIELD_TYPE'
  | 'INVALID_IDENTIFIER'
  | 'INVALID_ENUM_VALUE'
  | 'INVALID_SEMVER'
  | 'INVALID_VERSION_RANGE'
  | 'EMPTY_LAYERS'
  | 'INVALID_LAYER_LEVEL'
  | 'DUPLICATE_LAYER_ID'
  | 'DUPLICATE_LAYER_LEVEL'
  | 'DUPLICATE_BRICK_ID'
  | 'DUPLICATE_SIBLING_ID'
  | 'ENTITY_ID_CONFLICT'
  | 'DUPLICATE_CONTRACT_ID'
  | 'DUPLICATE_EDGE_ID'
  | 'UNKNOWN_LAYER'
  | 'UNKNOWN_CONTRACT_PROVIDER'
  | 'MISSING_EDGE_SOURCE'
  | 'MISSING_EDGE_TARGET'
  | 'SIBLING_AS_EDGE_SOURCE'
  | 'SELF_LOOP_EDGE'
  | 'SAME_LAYER_DEPENDENCY'
  | 'UPWARD_LAYER_DEPENDENCY'
  | 'MISSING_CONTRACT'
  | 'DEPRECATED_CONTRACT_REFERENCE'
  | 'CONTRACT_PROVIDER_MISMATCH'
  | 'CONTRACT_VERSION_MISMATCH'
  | 'DEPENDENCY_CYCLE'
  | 'CROSS_BUILD_DEPENDENCY'
  | 'DELIVERY_POLICY_CONFLICT';

export interface ValidationDiagnostic {
  readonly code: DiagnosticCode;
  readonly severity: DiagnosticSeverity;
  readonly path: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface StructureMeta {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly version: string;
}

export interface Layer {
  readonly id: string;
  readonly level: number;
  readonly title: string;
  readonly description?: string;
}

export interface BrickSource {
  readonly registry: BrickSourceRegistry;
  readonly ref: string;
  readonly integrity?: string;
  /**
   * Provenance written by `brick_import_brick` (DESIGN.md §8.2), optional so a hand-written node
   * stays valid: the contract spec paths this import brought in. Packing an imported brick again
   * uses it to leave contracts that pre-existed the import out of the new package.
   */
  readonly imported_contract_specs?: readonly string[];
  /** `payload/` content digest recorded at import time. */
  readonly payload_sha256?: string;
}

/**
 * One suspicious token found in a delivery's build surface (g-035).
 *
 * `rule` names which cross-building rule the token breaks; `where` is the field or the file inside
 * the brick (relative, POSIX) it was found in, so the diagnostic can point at a concrete fix.
 */
export interface CrossBuildFinding {
  /** Rule id: `parent-traversal`, `absolute-path`, `upward-scan`, `home-tmp-path`, `command-substitution`. */
  readonly rule: string;
  /** Field or brick-relative file the token was found in (`delivery.build_cmd`, `build.mjs` …). */
  readonly where: string;
  /** The offending token, trimmed for display. */
  readonly token: string;
  /** One-line explanation of why this makes the build non-portable. */
  readonly why: string;
  /** Actionable fix for the brick author. */
  readonly fix: string;
}

export interface BrickDelivery {
  readonly mode: DeliveryMode;
  readonly build_cmd?: string;
  readonly extract_from?: string;
  readonly mount_to?: string;
  /**
   * 交付语义（g-035）: `frozen` = 组装方只接受/解包/检查/挂载，不执行 Brick 源码构建；
   * `recompilable` = 允许在封闭构建环境里重编译（`build_cmd` 只能读本砖已提交的源码与
   * 声明依赖）。缺省时按 backward-compatible 推断（见 {@link effectiveDeliveryBuild}）。
   */
  readonly build?: DeliveryBuildPolicy;
}

/**
 * Effective delivery semantics of a brick. Backward compatible: a hand-written blueprint that only
 * has `delivery.mode` + `delivery.build_cmd` keeps its historical meaning — `dist-extract` with a
 * `build_cmd` is `recompilable`; everything else is `frozen` (consumer never runs a build).
 */
export function effectiveDeliveryBuild(
  delivery: BrickDelivery | undefined,
): DeliveryBuildPolicy {
  if (delivery === undefined) return 'frozen';
  if (delivery.build !== undefined) return delivery.build;
  return delivery.mode === 'dist-extract' && delivery.build_cmd !== undefined && delivery.build_cmd.length > 0
    ? 'recompilable'
    : 'frozen';
}

/** Whether the integrator is allowed to run this brick's source build during integration. */
export function deliveryAllowsBuild(delivery: BrickDelivery | undefined): boolean {
  return (
    delivery !== undefined &&
    effectiveDeliveryBuild(delivery) === 'recompilable' &&
    delivery.build_cmd !== undefined &&
    delivery.build_cmd.length > 0
  );
}

export interface Brick {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly layer: string;
  readonly kind: BrickKind;
  readonly path?: string;
  readonly repo?: string;
  readonly source?: BrickSource;
  readonly version: string;
  readonly status: BrickStatus;
  readonly delivery?: BrickDelivery;
}

export interface SiblingSource {
  readonly repo?: string;
  readonly contract_ref?: string;
}

export interface SiblingMock {
  readonly strategy: SiblingMockStrategy;
  readonly path: string;
  readonly start_cmd?: string;
  readonly healthcheck?: string;
  readonly verify_cmd?: string;
}

export interface Sibling {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly kind: SiblingKind;
  readonly protocol: SiblingProtocol;
  readonly endpoint_env?: string;
  readonly source?: SiblingSource;
  readonly mock?: SiblingMock;
}

export interface Contract {
  readonly id: string;
  readonly provider: string;
  readonly version: string;
  readonly kind: ContractKind;
  readonly spec_path: string;
  readonly verify_cmd?: string;
  readonly verify_cwd?: ContractVerifyCwd;
  readonly status: ContractStatus;
  readonly spec_hash?: string;
}

export interface Edge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly contract_id: string;
  readonly version_range: string;
  readonly note?: string;
}

export interface IntegrationConfig {
  readonly entry: string;
  readonly verify_cmd?: string;
  readonly scripts_dir?: string;
}

export interface Blueprint {
  readonly schema_version: typeof SUPPORTED_SCHEMA_VERSION;
  readonly revision: number;
  readonly structure: StructureMeta;
  readonly layers: readonly Layer[];
  readonly bricks: readonly Brick[];
  readonly siblings: readonly Sibling[];
  readonly contracts: readonly Contract[];
  readonly edges: readonly Edge[];
  readonly integration?: IntegrationConfig;
}

export interface IndexedEntity<T> {
  readonly index: number;
  readonly path: string;
  readonly value: T;
}

export interface ParsedBlueprintModel {
  readonly blueprint?: Blueprint;
  readonly diagnostics: ValidationDiagnostic[];
  readonly layerById: ReadonlyMap<string, IndexedEntity<Layer>>;
  readonly brickById: ReadonlyMap<string, IndexedEntity<Brick>>;
  readonly siblingById: ReadonlyMap<string, IndexedEntity<Sibling>>;
  readonly contractById: ReadonlyMap<string, IndexedEntity<Contract>>;
  readonly conflictedEntityIds: ReadonlySet<string>;
  readonly indexedEdges: readonly IndexedEntity<Edge>[];
}

const BRICK_KIND_SET: ReadonlySet<string> = new Set(BRICK_KINDS);
const BRICK_STATUS_SET: ReadonlySet<string> = new Set(BRICK_STATUSES);
const DELIVERY_MODE_SET: ReadonlySet<string> = new Set(DELIVERY_MODES);
const DELIVERY_BUILD_POLICY_SET: ReadonlySet<string> = new Set(DELIVERY_BUILD_POLICIES);
const BRICK_SOURCE_REGISTRY_SET: ReadonlySet<string> = new Set(BRICK_SOURCE_REGISTRIES);
const SIBLING_KIND_SET: ReadonlySet<string> = new Set(SIBLING_KINDS);
const SIBLING_PROTOCOL_SET: ReadonlySet<string> = new Set(SIBLING_PROTOCOLS);
const SIBLING_MOCK_STRATEGY_SET: ReadonlySet<string> = new Set(SIBLING_MOCK_STRATEGIES);
const CONTRACT_KIND_SET: ReadonlySet<string> = new Set(CONTRACT_KINDS);
const CONTRACT_STATUS_SET: ReadonlySet<string> = new Set(CONTRACT_STATUSES);
const CONTRACT_VERIFY_CWD_SET: ReadonlySet<string> = new Set(CONTRACT_VERIFY_CWDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function addError(
  diagnostics: ValidationDiagnostic[],
  code: DiagnosticCode,
  path: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): void {
  diagnostics.push({
    code,
    severity: 'error',
    path,
    message,
    ...(details ? { details } : {}),
  });
}

/**
 * Name the keys a shape expects, so a shape error is actionable without leaving the tool result.
 *
 * "Field \"structure\" must be an object." told the reader nothing about *which* keys belong there,
 * and a plausible-looking typo (`name` for `title`) surfaced only as "Missing required field
 * \"title\"" one round trip later (defect F). Listing the accepted keys — and, when the input has
 * unrecognized ones, naming them — turns that into a single fixable message.
 */
function expectedShapeHint(allowed: readonly string[], actual?: Record<string, unknown>): string {
  const hint = `expected an object with keys: ${allowed.map((k) => `"${k}"`).join(', ')}`;
  if (actual === undefined) return hint;
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(actual).filter((key) => !allowedSet.has(key));
  if (unknown.length === 0) return hint;
  return `${hint} (unrecognized key(s): ${unknown.map((k) => `"${k}"`).join(', ')})`;
}

/**
 * Report keys a nested object carries that its schema does not accept.
 *
 * Only done for the small, fixed-shape objects (`structure`) where a typo is both likely and
 * otherwise invisible; entity objects are validated key-by-key and tolerate forward-compatible
 * extras, so they are deliberately left alone.
 */
function reportUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  diagnostics: ValidationDiagnostic[],
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !allowedSet.has(key));
  if (unknown.length === 0) return;
  addError(
    diagnostics,
    'UNKNOWN_FIELD',
    `${path}.${unknown[0]!}`,
    `Unrecognized field(s) under "${path}": ${unknown.map((k) => `"${k}"`).join(', ')}; ` +
      `accepted keys: ${allowed.map((k) => `"${k}"`).join(', ')}.`,
    { unknown, path },
  );
}

/** The accepted top-level keys of a blueprint object. */
const BLUEPRINT_KEYS = [
  'schema_version',
  'revision',
  'structure',
  'layers',
  'bricks',
  'siblings',
  'contracts',
  'edges',
  'integration',
] as const;

const STRUCTURE_KEYS = ['id', 'title', 'description', 'version'] as const;
const LAYER_KEYS = ['id', 'level', 'title', 'description'] as const;
const BRICK_KEYS = [
  'id',
  'title',
  'description',
  'layer',
  'kind',
  'path',
  'repo',
  'version',
  'status',
  'delivery',
  'source',
] as const;
const SIBLING_KEYS = ['id', 'title', 'description', 'kind', 'protocol', 'endpoint_env', 'mock'] as const;
const CONTRACT_KEYS = [
  'id',
  'provider',
  'version',
  'kind',
  'spec_path',
  'verify_cmd',
  'verify_cwd',
  'status',
  'spec_hash',
] as const;
const EDGE_KEYS = ['id', 'from', 'to', 'contract_id', 'version_range', 'note'] as const;

function readRequiredString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: ValidationDiagnostic[],
): string | null {
  const val = obj[key];
  if (val === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', path, `Missing required field "${key}".`);
    return null;
  }
  if (typeof val !== 'string' || val.trim().length === 0) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Field "${key}" must be a non-empty string.`,
    );
    return null;
  }
  return val;
}

function readRequiredIdentifier(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: ValidationDiagnostic[],
): string | null {
  const val = obj[key];
  if (val === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', path, `Missing required identifier "${key}".`);
    return null;
  }
  if (typeof val !== 'string') {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Identifier "${key}" must be a string.`,
    );
    return null;
  }
  if (val.length === 0 || /[\s\u0000-\u001F\u007F]/.test(val)) {
    addError(
      diagnostics,
      'INVALID_IDENTIFIER',
      path,
      `Identifier "${key}" must be non-empty and must not contain whitespace or control characters.`,
      { actual: val },
    );
    return null;
  }
  return val;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: ValidationDiagnostic[],
  allowEmpty = false,
): string | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string' || (!allowEmpty && val.trim().length === 0)) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Optional field "${key}" must be a ${allowEmpty ? 'string' : 'non-empty string'}.`,
    );
    return undefined;
  }
  return val;
}

/** Optional list of non-empty strings; a wrong shape is a diagnostic, not a silent drop. */
function readOptionalStringArray(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: ValidationDiagnostic[],
): string[] | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || val.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
    addError(diagnostics, 'INVALID_FIELD_TYPE', path, `Optional field "${key}" must be an array of non-empty strings.`);
    return undefined;
  }
  return [...(val as string[])];
}

function readRequiredEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: ReadonlySet<string>,
  allowedList: readonly T[],
  diagnostics: ValidationDiagnostic[],
): T | null {
  const val = obj[key];
  if (val === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', path, `Missing required field "${key}".`);
    return null;
  }
  if (typeof val !== 'string') {
    addError(diagnostics, 'INVALID_FIELD_TYPE', path, `Field "${key}" must be a string.`);
    return null;
  }
  if (!allowed.has(val)) {
    addError(
      diagnostics,
      'INVALID_ENUM_VALUE',
      path,
      `Field "${key}" has invalid value "${val}". Expected one of: ${allowedList.join(', ')}.`,
      { actual: val, allowed: allowedList },
    );
    return null;
  }
  return val as T;
}

function readOptionalEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: ReadonlySet<string>,
  allowedList: readonly T[],
  diagnostics: ValidationDiagnostic[],
): T | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string') {
    addError(diagnostics, 'INVALID_FIELD_TYPE', path, `Field "${key}" must be a string.`);
    return undefined;
  }
  if (!allowed.has(val)) {
    addError(
      diagnostics,
      'INVALID_ENUM_VALUE',
      path,
      `Field "${key}" has invalid value "${val}". Expected one of: ${allowedList.join(', ')}.`,
      { actual: val, allowed: allowedList },
    );
    return undefined;
  }
  return val as T;
}

function readRequiredSemver(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  diagnostics: ValidationDiagnostic[],
): string | null {
  const val = obj[key];
  if (val === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', path, `Missing required SemVer field "${key}".`);
    return null;
  }
  if (typeof val !== 'string') {
    addError(diagnostics, 'INVALID_FIELD_TYPE', path, `Field "${key}" must be a SemVer string.`);
    return null;
  }
  if (!isValidSemver(val)) {
    addError(
      diagnostics,
      'INVALID_SEMVER',
      path,
      `Field "${key}" value "${val}" is not a valid SemVer 2.0.0 version.`,
      { actual: val },
    );
    return null;
  }
  return val;
}

function validateRelativePathValue(
  value: string,
  path: string,
  key: string,
  diagnostics: ValidationDiagnostic[],
): boolean {
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Field "${key}" must not contain control characters or null bytes.`,
      { actual: value },
    );
    return false;
  }
  if (value !== value.trim()) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Field "${key}" must not have leading or trailing whitespace, got "${value}".`,
      { actual: value },
    );
    return false;
  }
  if (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    value === '~' ||
    value.startsWith('~/') ||
    value.startsWith('~\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Field "${key}" must be a relative path, got "${value}".`,
      { actual: value },
    );
    return false;
  }
  const segments = value.split(/[\\/]/);
  if (segments.some((seg) => seg === '..')) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      path,
      `Field "${key}" must not contain parent-directory traversal (".."): "${value}".`,
      { actual: value },
    );
    return false;
  }
  return true;
}

/**
 * Parse and validate blueprint structure, field schemas, entity uniqueness,
 * cross-namespace ID mutual exclusion (bricks vs siblings), brick.layer existence,
 * and contract.provider existence.
 *
 * Pure function: never mutates `input`, performs no I/O, executes no commands.
 */
export function parseAndValidateModel(input: unknown): ParsedBlueprintModel {
  const diagnostics: ValidationDiagnostic[] = [];
  const layerById = new Map<string, IndexedEntity<Layer>>();
  const layerByLevel = new Map<number, IndexedEntity<Layer>>();
  const firstLayerPathById = new Map<string, string>();
  const brickById = new Map<string, IndexedEntity<Brick>>();
  const siblingById = new Map<string, IndexedEntity<Sibling>>();
  const contractById = new Map<string, IndexedEntity<Contract>>();
  const edgeIds = new Map<string, string>();
  const conflictedEntityIds = new Set<string>();
  const indexedEdges: IndexedEntity<Edge>[] = [];

  if (!isPlainRecord(input)) {
    addError(
      diagnostics,
      'INVALID_INPUT',
      '$',
      `Blueprint input must be a non-null plain object; ${expectedShapeHint(BLUEPRINT_KEYS)}.`,
    );
    return {
      diagnostics,
      layerById,
      brickById,
      siblingById,
      contractById,
      conflictedEntityIds,
      indexedEdges,
    };
  }

  // Unrecognized top-level keys are reported (not silently ignored): a misspelt section name would
  // otherwise read as "nothing was provided" and the blueprint would validate against a default.
  const unknownTopLevel = Object.keys(input).filter(
    (key) => !(BLUEPRINT_KEYS as readonly string[]).includes(key),
  );
  if (unknownTopLevel.length > 0) {
    addError(
      diagnostics,
      'UNKNOWN_FIELD',
      unknownTopLevel[0]!,
      `Unrecognized top-level field(s): ${unknownTopLevel.map((k) => `"${k}"`).join(', ')}; ` +
        `accepted keys: ${BLUEPRINT_KEYS.map((k) => `"${k}"`).join(', ')}.`,
      { unknown: unknownTopLevel },
    );
  }

  // 1. schema_version
  const rawSchemaVersion = input['schema_version'];
  if (rawSchemaVersion === undefined) {
    addError(
      diagnostics,
      'MISSING_REQUIRED_FIELD',
      'schema_version',
      'Missing required field "schema_version".',
    );
  } else if (rawSchemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    addError(
      diagnostics,
      'UNSUPPORTED_SCHEMA_VERSION',
      'schema_version',
      `Unsupported schema_version: expected ${SUPPORTED_SCHEMA_VERSION}, got ${JSON.stringify(rawSchemaVersion)}.`,
      { expected: SUPPORTED_SCHEMA_VERSION, actual: rawSchemaVersion },
    );
  }

  // 2. revision
  const rawRevision = input['revision'];
  let revision: number | null = null;
  if (rawRevision === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', 'revision', 'Missing required field "revision".');
  } else if (
    typeof rawRevision !== 'number' ||
    !Number.isSafeInteger(rawRevision) ||
    rawRevision < 0
  ) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      'revision',
      'Field "revision" must be a non-negative integer.',
      { actual: rawRevision },
    );
  } else {
    revision = rawRevision;
  }

  // 3. structure
  let structure: StructureMeta | null = null;
  const rawStructure = input['structure'];
  if (rawStructure === undefined) {
    addError(
      diagnostics,
      'MISSING_REQUIRED_FIELD',
      'structure',
      'Missing required field "structure".',
    );
  } else if (!isPlainRecord(rawStructure)) {
    addError(
      diagnostics,
      'INVALID_FIELD_TYPE',
      'structure',
      'Field "structure" must be an object; ' + expectedShapeHint(STRUCTURE_KEYS, rawStructure as Record<string, unknown>) + '.',
    );
  } else {
    // Nested typo detection: `structure.name` instead of `structure.title` used to surface only as
    // "Missing required field \"title\"" — naming the offending key is the actionable half.
    reportUnknownKeys(rawStructure, STRUCTURE_KEYS, 'structure', diagnostics);
    const id = readRequiredIdentifier(rawStructure, 'id', 'structure.id', diagnostics);
    const title = readRequiredString(rawStructure, 'title', 'structure.title', diagnostics);
    const description = readOptionalString(
      rawStructure,
      'description',
      'structure.description',
      diagnostics,
      true,
    );
    const version = readRequiredSemver(rawStructure, 'version', 'structure.version', diagnostics);
    if (id && title && version) {
      structure = {
        id,
        title,
        ...(description !== undefined ? { description } : {}),
        version,
      };
    }
  }

  // 4. layers
  const layers: Layer[] = [];
  const rawLayers = input['layers'];
  if (rawLayers === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', 'layers', 'Missing required field "layers".');
  } else if (!Array.isArray(rawLayers)) {
    addError(diagnostics, 'INVALID_FIELD_TYPE', 'layers', 'Field "layers" must be an array.');
  } else if (rawLayers.length === 0) {
    addError(
      diagnostics,
      'EMPTY_LAYERS',
      'layers',
      'Blueprint must declare at least one layer.',
    );
  } else {
    for (let i = 0; i < rawLayers.length; i++) {
      const itemPath = `layers[${i}]`;
      const rawLayer = rawLayers[i];
      if (!isPlainRecord(rawLayer)) {
        addError(diagnostics, 'INVALID_FIELD_TYPE', itemPath, `Layer at ${itemPath} must be an object; ${expectedShapeHint(LAYER_KEYS)}.`);
        continue;
      }

      const id = readRequiredIdentifier(rawLayer, 'id', `${itemPath}.id`, diagnostics);
      const title = readRequiredString(rawLayer, 'title', `${itemPath}.title`, diagnostics);
      const description = readOptionalString(
        rawLayer,
        'description',
        `${itemPath}.description`,
        diagnostics,
        true,
      );

      let level: number | null = null;
      const rawLevel = rawLayer['level'];
      if (rawLevel === undefined) {
        addError(
          diagnostics,
          'MISSING_REQUIRED_FIELD',
          `${itemPath}.level`,
          'Missing required field "level".',
        );
      } else if (
        typeof rawLevel !== 'number' ||
        !Number.isSafeInteger(rawLevel) ||
        rawLevel < 0
      ) {
        addError(
          diagnostics,
          'INVALID_LAYER_LEVEL',
          `${itemPath}.level`,
          `Layer level must be a non-negative integer, got ${JSON.stringify(rawLevel)}.`,
          { actual: rawLevel },
        );
      } else {
        level = rawLevel;
      }

      if (id !== null) {
        if (firstLayerPathById.has(id)) {
          const firstPath = firstLayerPathById.get(id)!;
          addError(
            diagnostics,
            'DUPLICATE_LAYER_ID',
            `${itemPath}.id`,
            `Duplicate layer id "${id}" (already declared at ${firstPath}).`,
            { id, firstPath },
          );
        } else {
          firstLayerPathById.set(id, `${itemPath}.id`);
        }
      }

      if (level !== null && layerByLevel.has(level)) {
        const existing = layerByLevel.get(level)!;
        addError(
          diagnostics,
          'DUPLICATE_LAYER_LEVEL',
          `${itemPath}.level`,
          `Duplicate layer level ${level} (already declared at ${existing.path}.level).`,
          { level, firstPath: `${existing.path}.level` },
        );
      }

      if (id !== null && level !== null) {
        const layerObj: Layer = {
          id,
          level,
          title: title ?? '',
          ...(description !== undefined ? { description } : {}),
        };
        const indexed: IndexedEntity<Layer> = { index: i, path: itemPath, value: layerObj };
        if (!layerById.has(id)) {
          layerById.set(id, indexed);
        }
        if (!layerByLevel.has(level)) {
          layerByLevel.set(level, indexed);
        }
        layers.push(layerObj);
      }
    }
  }

  // 5. bricks
  const bricks: Brick[] = [];
  const rawBricks = input['bricks'];
  if (rawBricks === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', 'bricks', 'Missing required field "bricks".');
  } else if (!Array.isArray(rawBricks)) {
    addError(diagnostics, 'INVALID_FIELD_TYPE', 'bricks', 'Field "bricks" must be an array.');
  } else {
    for (let i = 0; i < rawBricks.length; i++) {
      const itemPath = `bricks[${i}]`;
      const rawBrick = rawBricks[i];
      if (!isPlainRecord(rawBrick)) {
        addError(diagnostics, 'INVALID_FIELD_TYPE', itemPath, `Brick at ${itemPath} must be an object; ${expectedShapeHint(BRICK_KEYS)}.`);
        continue;
      }

      const id = readRequiredIdentifier(rawBrick, 'id', `${itemPath}.id`, diagnostics);
      const title = readRequiredString(rawBrick, 'title', `${itemPath}.title`, diagnostics);
      const description = readOptionalString(
        rawBrick,
        'description',
        `${itemPath}.description`,
        diagnostics,
        true,
      );
      const layer = readRequiredIdentifier(rawBrick, 'layer', `${itemPath}.layer`, diagnostics);
      const kind = readRequiredEnum(
        rawBrick,
        'kind',
        `${itemPath}.kind`,
        BRICK_KIND_SET,
        BRICK_KINDS,
        diagnostics,
      );
      const version = readRequiredSemver(rawBrick, 'version', `${itemPath}.version`, diagnostics);
      const status = readRequiredEnum(
        rawBrick,
        'status',
        `${itemPath}.status`,
        BRICK_STATUS_SET,
        BRICK_STATUSES,
        diagnostics,
      );
      const repo = readOptionalString(rawBrick, 'repo', `${itemPath}.repo`, diagnostics);

      let brickPath: string | undefined;
      if (kind === 'local') {
        const parsedPath = readRequiredString(rawBrick, 'path', `${itemPath}.path`, diagnostics);
        if (parsedPath !== null && validateRelativePathValue(parsedPath, `${itemPath}.path`, 'path', diagnostics)) {
          brickPath = parsedPath;
        }
      } else {
        const parsedPath = readOptionalString(rawBrick, 'path', `${itemPath}.path`, diagnostics);
        if (parsedPath !== undefined && validateRelativePathValue(parsedPath, `${itemPath}.path`, 'path', diagnostics)) {
          brickPath = parsedPath;
        }
      }

      let source: BrickSource | undefined;
      const rawSource = rawBrick['source'];
      if (rawSource !== undefined) {
        if (!isPlainRecord(rawSource)) {
          addError(
            diagnostics,
            'INVALID_FIELD_TYPE',
            `${itemPath}.source`,
            'Field "source" must be an object.',
          );
        } else {
          const registry = readRequiredEnum(
            rawSource,
            'registry',
            `${itemPath}.source.registry`,
            BRICK_SOURCE_REGISTRY_SET,
            BRICK_SOURCE_REGISTRIES,
            diagnostics,
          );
          const ref = readRequiredString(rawSource, 'ref', `${itemPath}.source.ref`, diagnostics);
          const integrity = readOptionalString(
            rawSource,
            'integrity',
            `${itemPath}.source.integrity`,
            diagnostics,
          );
          const importedSpecs = readOptionalStringArray(
            rawSource,
            'imported_contract_specs',
            `${itemPath}.source.imported_contract_specs`,
            diagnostics,
          );
          const payloadSha = readOptionalString(
            rawSource,
            'payload_sha256',
            `${itemPath}.source.payload_sha256`,
            diagnostics,
          );
          if (registry && ref) {
            source = {
              registry,
              ref,
              ...(integrity !== undefined ? { integrity } : {}),
              ...(importedSpecs !== undefined ? { imported_contract_specs: importedSpecs } : {}),
              ...(payloadSha !== undefined ? { payload_sha256: payloadSha } : {}),
            };
          }
        }
      } else if (kind === 'external-published') {
        addError(
          diagnostics,
          'MISSING_REQUIRED_FIELD',
          `${itemPath}.source`,
          'External published bricks must specify a "source" object.',
        );
      }

      let delivery: BrickDelivery | undefined;
      const rawDelivery = rawBrick['delivery'];
      if (rawDelivery !== undefined) {
        if (!isPlainRecord(rawDelivery)) {
          addError(
            diagnostics,
            'INVALID_FIELD_TYPE',
            `${itemPath}.delivery`,
            'Field "delivery" must be an object.',
          );
        } else {
          const mode = readRequiredEnum(
            rawDelivery,
            'mode',
            `${itemPath}.delivery.mode`,
            DELIVERY_MODE_SET,
            DELIVERY_MODES,
            diagnostics,
          );
          const build_cmd = readOptionalString(
            rawDelivery,
            'build_cmd',
            `${itemPath}.delivery.build_cmd`,
            diagnostics,
          );
          const extract_from = readOptionalString(
            rawDelivery,
            'extract_from',
            `${itemPath}.delivery.extract_from`,
            diagnostics,
          );
          if (extract_from !== undefined) {
            validateRelativePathValue(
              extract_from,
              `${itemPath}.delivery.extract_from`,
              'extract_from',
              diagnostics,
            );
          }
          const mount_to = readOptionalString(
            rawDelivery,
            'mount_to',
            `${itemPath}.delivery.mount_to`,
            diagnostics,
          );
          if (mount_to !== undefined) {
            validateRelativePathValue(
              mount_to,
              `${itemPath}.delivery.mount_to`,
              'mount_to',
              diagnostics,
            );
          }
          // g-035: `delivery.build` names the delivery semantics explicitly. Omitted ⇒ inferred from
          // `mode`/`build_cmd` (backward compatible; see `effectiveDeliveryBuild`).
          let buildPolicy: DeliveryBuildPolicy | undefined;
          const rawBuild = rawDelivery['build'];
          if (rawBuild !== undefined) {
            if (typeof rawBuild !== 'string') {
              addError(
                diagnostics,
                'INVALID_FIELD_TYPE',
                `${itemPath}.delivery.build`,
                'Field "build" must be a string ("frozen" or "recompilable").',
              );
            } else if (!DELIVERY_BUILD_POLICY_SET.has(rawBuild)) {
              addError(
                diagnostics,
                'INVALID_ENUM_VALUE',
                `${itemPath}.delivery.build`,
                `Invalid delivery.build "${rawBuild}"; expected one of: ${DELIVERY_BUILD_POLICIES.join(', ')}.`,
                { actual: rawBuild, allowed: DELIVERY_BUILD_POLICIES },
              );
            } else {
              buildPolicy = rawBuild as DeliveryBuildPolicy;
            }
          }
          if (mode && buildPolicy === 'recompilable' && (build_cmd === undefined || build_cmd.length === 0)) {
            addError(
              diagnostics,
              'DELIVERY_POLICY_CONFLICT',
              `${itemPath}.delivery.build`,
              `delivery.build is "recompilable" but no build_cmd is declared; the integrator has nothing ` +
                'to rebuild with. Declare build_cmd, or switch to "frozen" and commit the built artifact.',
              { brickId: id, build: 'recompilable' },
            );
          }
          if (mode && buildPolicy === 'frozen' && build_cmd !== undefined && build_cmd.length > 0) {
            addError(
              diagnostics,
              'DELIVERY_POLICY_CONFLICT',
              `${itemPath}.delivery.build_cmd`,
              `delivery.build is "frozen" but a build_cmd is declared: the integrator would never run it, ` +
                'so the artifact it points at may not exist. Remove build_cmd (commit the artifact) or ' +
                'switch to delivery.build: "recompilable".',
              { brickId: id, build: 'frozen', build_cmd },
            );
          }
          if (mode) {
            delivery = {
              mode,
              ...(build_cmd !== undefined ? { build_cmd } : {}),
              ...(extract_from !== undefined ? { extract_from } : {}),
              ...(mount_to !== undefined ? { mount_to } : {}),
              ...(buildPolicy !== undefined ? { build: buildPolicy } : {}),
            };
            // g-035: a recompilable delivery must not reach into the parent building. Reported as a
            // WARNING here (pure validation, no filesystem access): the blueprint stays loadable so
            // `brick_integrate` can refuse with a structured CROSS_BUILD_DEPENDENCY (and
            // `brick_validate` surfaces the same finding through its warnings). The build scripts
            // themselves are inspected by the integration gate, where the brick tree exists.
            if (effectiveDeliveryBuild(delivery) === 'recompilable') {
              const findings = inspectDeliveryBuildCommandFor(delivery);
              for (const finding of findings) {
                diagnostics.push({
                  code: 'CROSS_BUILD_DEPENDENCY',
                  severity: 'warning',
                  path: `${itemPath}.delivery.build_cmd`,
                  message:
                    `brick "${id ?? itemPath}": delivery.build_cmd contains "${finding.token}" (${finding.rule}) — ${finding.why} ` +
                    `Fix: ${finding.fix}`,
                  details: { brickId: id, rule: finding.rule, where: finding.where, token: finding.token, fix: finding.fix },
                });
              }
            }
          }
        }
      }

      if (layer !== null && !firstLayerPathById.has(layer)) {
        addError(
          diagnostics,
          'UNKNOWN_LAYER',
          `${itemPath}.layer`,
          `Brick "${id ?? itemPath}" references undeclared layer "${layer}".`,
          { brickId: id, layer },
        );
      }

      if (id !== null) {
        if (brickById.has(id)) {
          const existing = brickById.get(id)!;
          addError(
            diagnostics,
            'DUPLICATE_BRICK_ID',
            `${itemPath}.id`,
            `Duplicate brick id "${id}" (already declared at ${existing.path}.id).`,
            { id, firstPath: `${existing.path}.id` },
          );
        } else {
          const brickObj: Brick = {
            id,
            title: title ?? '',
            ...(description !== undefined ? { description } : {}),
            layer: layer ?? '',
            kind: kind ?? 'local',
            ...(brickPath !== undefined ? { path: brickPath } : {}),
            ...(repo !== undefined ? { repo } : {}),
            ...(source !== undefined ? { source } : {}),
            version: version ?? '',
            status: status ?? 'proposed',
            ...(delivery !== undefined ? { delivery } : {}),
          };
          brickById.set(id, { index: i, path: itemPath, value: brickObj });
          bricks.push(brickObj);
        }
      }
    }
  }

  // 6. siblings (optional; defaults to [])
  const siblings: Sibling[] = [];
  const rawSiblings = input['siblings'];
  if (rawSiblings !== undefined) {
    if (!Array.isArray(rawSiblings)) {
      addError(diagnostics, 'INVALID_FIELD_TYPE', 'siblings', 'Field "siblings" must be an array.');
    } else {
      for (let i = 0; i < rawSiblings.length; i++) {
        const itemPath = `siblings[${i}]`;
        const rawSibling = rawSiblings[i];
        if (!isPlainRecord(rawSibling)) {
          addError(
            diagnostics,
            'INVALID_FIELD_TYPE',
            itemPath,
            `Sibling at ${itemPath} must be an object; ${expectedShapeHint(SIBLING_KEYS)}.`,
          );
          continue;
        }

        const id = readRequiredIdentifier(rawSibling, 'id', `${itemPath}.id`, diagnostics);
        const title = readRequiredString(rawSibling, 'title', `${itemPath}.title`, diagnostics);
        const description = readOptionalString(
          rawSibling,
          'description',
          `${itemPath}.description`,
          diagnostics,
          true,
        );
        const kind = readRequiredEnum(
          rawSibling,
          'kind',
          `${itemPath}.kind`,
          SIBLING_KIND_SET,
          SIBLING_KINDS,
          diagnostics,
        );
        const protocol = readRequiredEnum(
          rawSibling,
          'protocol',
          `${itemPath}.protocol`,
          SIBLING_PROTOCOL_SET,
          SIBLING_PROTOCOLS,
          diagnostics,
        );
        const endpoint_env = readOptionalString(
          rawSibling,
          'endpoint_env',
          `${itemPath}.endpoint_env`,
          diagnostics,
        );

        let source: SiblingSource | undefined;
        const rawSource = rawSibling['source'];
        if (rawSource !== undefined) {
          if (!isPlainRecord(rawSource)) {
            addError(
              diagnostics,
              'INVALID_FIELD_TYPE',
              `${itemPath}.source`,
              'Field "source" must be an object.',
            );
          } else {
            const repo = readOptionalString(rawSource, 'repo', `${itemPath}.source.repo`, diagnostics);
            const contract_ref = readOptionalString(
              rawSource,
              'contract_ref',
              `${itemPath}.source.contract_ref`,
              diagnostics,
            );
            source = {
              ...(repo !== undefined ? { repo } : {}),
              ...(contract_ref !== undefined ? { contract_ref } : {}),
            };
          }
        }

        let mock: SiblingMock | undefined;
        const rawMock = rawSibling['mock'];
        if (rawMock !== undefined) {
          if (!isPlainRecord(rawMock)) {
            addError(
              diagnostics,
              'INVALID_FIELD_TYPE',
              `${itemPath}.mock`,
              'Field "mock" must be an object.',
            );
          } else {
            const strategy = readRequiredEnum(
              rawMock,
              'strategy',
              `${itemPath}.mock.strategy`,
              SIBLING_MOCK_STRATEGY_SET,
              SIBLING_MOCK_STRATEGIES,
              diagnostics,
            );
            const mockPath = readRequiredString(rawMock, 'path', `${itemPath}.mock.path`, diagnostics);
            if (mockPath !== null) {
              validateRelativePathValue(mockPath, `${itemPath}.mock.path`, 'path', diagnostics);
            }
            const start_cmd = readOptionalString(
              rawMock,
              'start_cmd',
              `${itemPath}.mock.start_cmd`,
              diagnostics,
            );
            const healthcheck = readOptionalString(
              rawMock,
              'healthcheck',
              `${itemPath}.mock.healthcheck`,
              diagnostics,
            );
            const verify_cmd = readOptionalString(
              rawMock,
              'verify_cmd',
              `${itemPath}.mock.verify_cmd`,
              diagnostics,
            );
            if (strategy && mockPath) {
              mock = {
                strategy,
                path: mockPath,
                ...(start_cmd !== undefined ? { start_cmd } : {}),
                ...(healthcheck !== undefined ? { healthcheck } : {}),
                ...(verify_cmd !== undefined ? { verify_cmd } : {}),
              };
            }
          }
        }

        if (id !== null) {
          if (siblingById.has(id)) {
            const existing = siblingById.get(id)!;
            addError(
              diagnostics,
              'DUPLICATE_SIBLING_ID',
              `${itemPath}.id`,
              `Duplicate sibling id "${id}" (already declared at ${existing.path}.id).`,
              { id, firstPath: `${existing.path}.id` },
            );
          } else {
            if (brickById.has(id)) {
              const conflictingBrick = brickById.get(id)!;
              conflictedEntityIds.add(id);
              addError(
                diagnostics,
                'ENTITY_ID_CONFLICT',
                `${itemPath}.id`,
                `Sibling id "${id}" conflicts with brick id declared at ${conflictingBrick.path}.id (bricks and siblings share a mutually exclusive global ID namespace).`,
                { id, brickPath: `${conflictingBrick.path}.id` },
              );
            }

            const siblingObj: Sibling = {
              id,
              title: title ?? '',
              ...(description !== undefined ? { description } : {}),
              kind: kind ?? 'external-system',
              protocol: protocol ?? 'http',
              ...(endpoint_env !== undefined ? { endpoint_env } : {}),
              ...(source !== undefined ? { source } : {}),
              ...(mock !== undefined ? { mock } : {}),
            };
            siblingById.set(id, { index: i, path: itemPath, value: siblingObj });
            siblings.push(siblingObj);
          }
        }
      }
    }
  }

  // 7. contracts
  const contracts: Contract[] = [];
  const rawContracts = input['contracts'];
  if (rawContracts === undefined) {
    addError(
      diagnostics,
      'MISSING_REQUIRED_FIELD',
      'contracts',
      'Missing required field "contracts".',
    );
  } else if (!Array.isArray(rawContracts)) {
    addError(diagnostics, 'INVALID_FIELD_TYPE', 'contracts', 'Field "contracts" must be an array.');
  } else {
    for (let i = 0; i < rawContracts.length; i++) {
      const itemPath = `contracts[${i}]`;
      const rawContract = rawContracts[i];
      if (!isPlainRecord(rawContract)) {
        addError(
          diagnostics,
          'INVALID_FIELD_TYPE',
          itemPath,
          `Contract at ${itemPath} must be an object; ${expectedShapeHint(CONTRACT_KEYS)}.`,
        );
        continue;
      }

      const id = readRequiredIdentifier(rawContract, 'id', `${itemPath}.id`, diagnostics);
      const provider = readRequiredIdentifier(
        rawContract,
        'provider',
        `${itemPath}.provider`,
        diagnostics,
      );
      const version = readRequiredSemver(rawContract, 'version', `${itemPath}.version`, diagnostics);
      const kind = readRequiredEnum(
        rawContract,
        'kind',
        `${itemPath}.kind`,
        CONTRACT_KIND_SET,
        CONTRACT_KINDS,
        diagnostics,
      );
      const spec_path = readRequiredString(
        rawContract,
        'spec_path',
        `${itemPath}.spec_path`,
        diagnostics,
      );
      if (spec_path !== null) {
        validateRelativePathValue(spec_path, `${itemPath}.spec_path`, 'spec_path', diagnostics);
      }
      const verify_cmd = readOptionalString(
        rawContract,
        'verify_cmd',
        `${itemPath}.verify_cmd`,
        diagnostics,
      );
      const verify_cwd = readOptionalEnum(
        rawContract,
        'verify_cwd',
        `${itemPath}.verify_cwd`,
        CONTRACT_VERIFY_CWD_SET,
        CONTRACT_VERIFY_CWDS,
        diagnostics,
      );
      const status = readRequiredEnum(
        rawContract,
        'status',
        `${itemPath}.status`,
        CONTRACT_STATUS_SET,
        CONTRACT_STATUSES,
        diagnostics,
      );
      const spec_hash = readOptionalString(
        rawContract,
        'spec_hash',
        `${itemPath}.spec_hash`,
        diagnostics,
      );

      if (provider !== null && !brickById.has(provider) && !siblingById.has(provider)) {
        addError(
          diagnostics,
          'UNKNOWN_CONTRACT_PROVIDER',
          `${itemPath}.provider`,
          `Contract "${id ?? itemPath}" references undeclared provider "${provider}" (must match an existing brick or sibling id).`,
          { contractId: id, provider },
        );
      }

      if (id !== null) {
        if (contractById.has(id)) {
          const existing = contractById.get(id)!;
          addError(
            diagnostics,
            'DUPLICATE_CONTRACT_ID',
            `${itemPath}.id`,
            `Duplicate contract id "${id}" (already declared at ${existing.path}.id).`,
            { id, firstPath: `${existing.path}.id` },
          );
        } else {
          const contractObj: Contract = {
            id,
            provider: provider ?? '',
            version: version ?? '',
            kind: kind ?? 'ts-api',
            spec_path: spec_path ?? '',
            ...(verify_cmd !== undefined ? { verify_cmd } : {}),
            ...(verify_cwd !== undefined ? { verify_cwd } : {}),
            status: status ?? 'draft',
            ...(spec_hash !== undefined ? { spec_hash } : {}),
          };
          contractById.set(id, { index: i, path: itemPath, value: contractObj });
          contracts.push(contractObj);
        }
      }
    }
  }

  // 8. edges
  const edges: Edge[] = [];
  const rawEdges = input['edges'];
  if (rawEdges === undefined) {
    addError(diagnostics, 'MISSING_REQUIRED_FIELD', 'edges', 'Missing required field "edges".');
  } else if (!Array.isArray(rawEdges)) {
    addError(diagnostics, 'INVALID_FIELD_TYPE', 'edges', 'Field "edges" must be an array.');
  } else {
    for (let i = 0; i < rawEdges.length; i++) {
      const itemPath = `edges[${i}]`;
      const rawEdge = rawEdges[i];
      if (!isPlainRecord(rawEdge)) {
        addError(diagnostics, 'INVALID_FIELD_TYPE', itemPath, `Edge at ${itemPath} must be an object; ${expectedShapeHint(EDGE_KEYS)}.`);
        continue;
      }

      const id = readRequiredIdentifier(rawEdge, 'id', `${itemPath}.id`, diagnostics);
      const from = readRequiredIdentifier(rawEdge, 'from', `${itemPath}.from`, diagnostics);
      const to = readRequiredIdentifier(rawEdge, 'to', `${itemPath}.to`, diagnostics);
      const contract_id = readRequiredIdentifier(
        rawEdge,
        'contract_id',
        `${itemPath}.contract_id`,
        diagnostics,
      );
      const version_range = readRequiredString(
        rawEdge,
        'version_range',
        `${itemPath}.version_range`,
        diagnostics,
      );
      const note = readOptionalString(rawEdge, 'note', `${itemPath}.note`, diagnostics, true);

      if (version_range !== null && !isValidSemverRange(version_range)) {
        addError(
          diagnostics,
          'INVALID_VERSION_RANGE',
          `${itemPath}.version_range`,
          `Edge "${id ?? itemPath}" has invalid SemVer version_range "${version_range}".`,
          { edgeId: id, versionRange: version_range },
        );
      }

      if (id !== null) {
        if (edgeIds.has(id)) {
          addError(
            diagnostics,
            'DUPLICATE_EDGE_ID',
            `${itemPath}.id`,
            `Duplicate edge id "${id}" (already declared at ${edgeIds.get(id)!}).`,
            { id, firstPath: edgeIds.get(id)! },
          );
        } else {
          edgeIds.set(id, `${itemPath}.id`);
        }
      }

      const edgeObj: Edge = {
        id: id ?? '',
        from: from ?? '',
        to: to ?? '',
        contract_id: contract_id ?? '',
        version_range: version_range ?? '',
        ...(note !== undefined ? { note } : {}),
      };
      indexedEdges.push({ index: i, path: itemPath, value: edgeObj });
      edges.push(edgeObj);
    }
  }

  // 9. integration (optional)
  let integration: IntegrationConfig | undefined;
  const rawIntegration = input['integration'];
  if (rawIntegration !== undefined) {
    if (!isPlainRecord(rawIntegration)) {
      addError(
        diagnostics,
        'INVALID_FIELD_TYPE',
        'integration',
        'Field "integration" must be an object.',
      );
    } else {
      const entry = readRequiredString(rawIntegration, 'entry', 'integration.entry', diagnostics);
      if (entry !== null) {
        validateRelativePathValue(entry, 'integration.entry', 'entry', diagnostics);
      }
      const verify_cmd = readOptionalString(
        rawIntegration,
        'verify_cmd',
        'integration.verify_cmd',
        diagnostics,
      );
      const scripts_dir = readOptionalString(
        rawIntegration,
        'scripts_dir',
        'integration.scripts_dir',
        diagnostics,
      );
      if (scripts_dir !== undefined) {
        validateRelativePathValue(scripts_dir, 'integration.scripts_dir', 'scripts_dir', diagnostics);
      }
      if (entry) {
        integration = {
          entry,
          ...(verify_cmd !== undefined ? { verify_cmd } : {}),
          ...(scripts_dir !== undefined ? { scripts_dir } : {}),
        };
      }
    }
  }

  // g-035: an advisory warning (e.g. a recompilable build_cmd that reaches into the parent
  // building) must not block the model: the blueprint is still built so `brick_integrate` can
  // refuse with a structured CROSS_BUILD_DEPENDENCY and `brick_validate` can surface warnings.
  const errorCount = diagnostics.reduce((n, d) => n + (d.severity === 'error' ? 1 : 0), 0);
  const blueprint: Blueprint | undefined =
    errorCount === 0 && structure !== null && revision !== null
      ? {
          schema_version: SUPPORTED_SCHEMA_VERSION,
          revision,
          structure,
          layers,
          bricks,
          siblings,
          contracts,
          edges,
          ...(integration !== undefined ? { integration } : {}),
        }
      : undefined;

  return {
    ...(blueprint !== undefined ? { blueprint } : {}),
    diagnostics,
    layerById,
    brickById,
    siblingById,
    contractById,
    conflictedEntityIds,
    indexedEdges,
  };
}
