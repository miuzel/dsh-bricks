/**
 * Two-layer directory layout, atomic IO, CAS optimistic locking, `edit_mode` routing and the
 * Proposal lifecycle (DESIGN.md §2.1, §2.2.4, §4.1 gates #4/#6, §5.3).
 *
 * Hard invariants enforced here:
 * 1. **CAS**: every blueprint write requires `base_revision === on-disk revision`; mismatch is a
 *    zero-side-effect `REVISION_CONFLICT` carrying a `base -> current` change digest.
 * 2. **Validate before write**: candidates go through `validateBlueprint()`; any diagnostic is a
 *    zero-side-effect `VALIDATION_FAILED`.
 * 3. **Event-first**: the event is appended to `events.jsonl` *before* `blueprint.yaml` is swapped.
 *    A crash in between leaves the log one revision ahead, which the next writer repairs by
 *    computing the next revision from the *file's* revision (`current.revision + 1`), so the next
 *    write simply overwrites the log's unreached claim instead of trusting it.
 *    `revision` and `seq` are **independent counters** and are *not* equal: `revision` counts
 *    blueprint mutations only, while `seq` counts every event (one mutation can append several —
 *    a batch of `brick.transition`/`contract.defined` events — and proposals, mock verifications
 *    and guard records also consume `seq`). Never compare the two; use `base_revision` for CAS.
 * 4. **Atomic file replace**: same-directory temp file + `rename` (POSIX atomic within a filesystem).
 * 5. **Siblings are optional**: `mocks/` is created on demand only. Zero siblings, or siblings
 *    without `mock`, are ordinary first-class cases and never cause an error.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { BricksError } from './errors.ts';
import {
  appendNextEvents,
  projectEvents,
  readEvents,
  summarizeRevisionRange,
  type Actor,
  type BricksEvent,
  type ProjectionState,
  type RevisionSummary,
} from './events.ts';
import { withLock } from './lock.ts';
import { diffBlueprints, type BlueprintDiff } from './diff.ts';
import { validateBlueprint } from './dag.ts';
import { DRIFTABLE_BRICK_STATUSES, assertBrickTransition, assertContractTransition } from './machine.ts';
import type { Blueprint, BrickStatus, ContractStatus, Edge, ValidationDiagnostic } from './model.ts';
import { parseYaml, stringifyYaml, YamlParseError, type YamlValue } from './yaml.ts';
import { writeStandaloneScripts } from './scripts.ts';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export const BRICKS_DIR = '.dsh-brick';

/**
 * Metadata root (g-026): every control-plane file lives under `<project>/.dsh-bricks/`.
 *
 * `rootDir` is the **project root** — the content root that holds `contracts/`, `integration/`,
 * `tests/`, `scripts/` and (through `brick.path`) the brick directories themselves. The metadata
 * root is this single hidden directory, mirroring `.dsh-graph/`: `blueprint.yaml`, `bricks.lock.json`,
 * `.gitignore` and the `.dsh-brick/` control plane (events, runtime, proposals, …) all live here, so
 * enabling the plugin never scatters `blueprint.yaml` into an arbitrary project root.
 */
export const METADATA_DIR = '.dsh-bricks';

export const BRICKS_PATHS = {
  // Metadata root relative to the project root. Every path below is repo-relative (relative to
  // `rootDir`, the project root); metadata files carry the `.dsh-bricks/` prefix, content paths do not.
  metadata: METADATA_DIR,
  blueprint: `${METADATA_DIR}/blueprint.yaml`,
  lock: `${METADATA_DIR}/bricks.lock.json`,
  gitignore: `${METADATA_DIR}/.gitignore`,
  readme: `${METADATA_DIR}/README.md`,
  // Content root (project root) paths — deliverables that stay visible at the project root.
  contracts: 'contracts',
  mocks: 'mocks',
  integration: 'integration',
  tests: 'tests',
  scripts: 'scripts',
  // Legacy container of the pre-g-026 layout (`<root>/bricks/<id>`). Kept as the name of the
  // protected container so the write guard can still refuse writes into it, and as the name the
  // migration recognises; new projects never create bricks under it.
  bricks: 'bricks',
  // Control plane (`<project>/.dsh-bricks/.dsh-brick/`): internal state, projects into metadata.
  control: `${METADATA_DIR}/${BRICKS_DIR}`,
  events: `${METADATA_DIR}/${BRICKS_DIR}/events.jsonl`,
  config: `${METADATA_DIR}/${BRICKS_DIR}/config.yaml`,
  layout: `${METADATA_DIR}/${BRICKS_DIR}/layout.json`,
  nextSeq: `${METADATA_DIR}/${BRICKS_DIR}/next-seq.json`,
  versions: `${METADATA_DIR}/${BRICKS_DIR}/versions`,
  directives: `${METADATA_DIR}/${BRICKS_DIR}/directives`,
  proposals: `${METADATA_DIR}/${BRICKS_DIR}/proposals`,
  reports: `${METADATA_DIR}/${BRICKS_DIR}/reports`,
  runtime: `${METADATA_DIR}/${BRICKS_DIR}/runtime`,
  bindings: `${METADATA_DIR}/${BRICKS_DIR}/runtime/bindings.json`,
} as const;

/**
 * Entries the metadata `.gitignore` (`.dsh-bricks/.gitignore`) must ignore: local sub-workspaces
 * (any brick directory the blueprint declares) and runtime state. `[Bb]ricks/` covers the legacy
 * container; runtime/reports paths are metadata-relative.
 */
export const DEFAULT_GITIGNORE_LINES: readonly string[] = [
  '# Managed by dsh-bricks — local sub-workspaces and runtime state are not part of the master repo.',
  'bricks/',
  '.dsh-brick/runtime/',
  '.dsh-brick/reports/',
];

export function pathIn(rootDir: string, relativePath: string): string {
  return join(rootDir, relativePath);
}

// ---------------------------------------------------------------------------
// g-026 layout: content root (project root) vs metadata root (`.dsh-bricks/`)
// ---------------------------------------------------------------------------

/** The metadata root of a project: `<projectRoot>/.dsh-bricks`. */
export function metadataDir(projectRoot: string): string {
  return join(resolve(projectRoot), METADATA_DIR);
}

/** The pre-g-026 metadata root: `<projectRoot>/.dsh-brick-project` (recognised by migration only). */
export function legacyMetadataDir(projectRoot: string): string {
  return join(resolve(projectRoot), LEGACY_METADATA_DIR);
}

/** Where the pre-g-026 metadata root used to live inside its project. */
export const LEGACY_METADATA_DIR = '.dsh-brick-project';

/**
 * Resolve a read path, falling back to the pre-g-026 location when the new one is absent.
 *
 * Reads of an un-migrated project (state inspection, diagnosis, guarded operations before the
 * explicit migration) must not be blinded by the rename: the legacy project kept everything under
 * `<root>/.dsh-brick-project/` with `blueprint.yaml` at its top and `.dsh-brick/` beside it. The
 * mapping is one-to-one: `blueprint.yaml` → `<legacy>/blueprint.yaml`, `bricks.lock.json` →
 * `<legacy>/bricks.lock.json`, `.dsh-brick/<x>` → `<legacy>/.dsh-brick/<x>`. Content paths
 * (`contracts/`, …) also fell under the legacy root. Writes never use this fallback: they are
 * refused outright by {@link assertNotLegacyLayout} until the project has been migrated.
 */
export function legacyFallback(rootDir: string, repoRelPath: string): string {
  const primary = pathIn(rootDir, repoRelPath);
  if (existsSync(primary)) return primary;
  if (!hasLegacyLayout(rootDir)) return primary;
  const legacy = legacyMetadataDir(rootDir);
  const rel = repoRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const mappings: readonly (readonly [string, string])[] = [
    [`${METADATA_DIR}/`, ''],
    [BRICKS_DIR + '/', `${BRICKS_DIR}/`],
  ];
  for (const [prefix, replacement] of mappings) {
    if (rel === prefix.slice(0, -1)) return join(legacy, replacement);
    if (rel.startsWith(prefix)) return join(legacy, replacement + rel.slice(prefix.length));
  }
  return join(legacy, rel);
}

/**
 * Does this project still use the pre-g-026 layout (metadata+content mixed in `.dsh-brick-project`)?
 *
 * Detection is read-only. The legacy root is recognised when it exists *and* carries either the
 * legacy blueprint or the metadata config, so an unrelated empty directory of the same name in a
 * fresh project is not misread as a legacy project.
 */
export function hasLegacyLayout(projectRoot: string): boolean {
  const legacy = legacyMetadataDir(projectRoot);
  if (!existsSync(legacy)) return false;
  return existsSync(join(legacy, 'blueprint.yaml')) || existsSync(join(legacy, BRICKS_DIR, 'config.yaml'));
}

/** Human-readable, actionable refusal for a read or write against an un-migrated legacy project. */
export function legacyLayoutMessage(): string {
  return (
    `This project still uses the pre-g-026 layout (${LEGACY_METADATA_DIR}/). ` +
    `Run migrateLegacyLayout() / the brick_migrate_layout tool before using the project: ` +
    `brick directories move to the project root by blueprint layer, metadata moves to ` +
    `${METADATA_DIR}/, and blueprint brick paths are rewritten.`
  );
}

/**
 * Refuse a write against a project that is still on the legacy layout.
 *
 * Reading the legacy layout is allowed (so a migration can inspect it and old assertions stay
 * diagnosable); mutating it is not, because the new code would write `.dsh-bricks/` beside
 * `.dsh-brick-project/` and split the project's truth in two.
 */
export function assertNotLegacyLayout(projectRoot: string, op: string): void {
  if (hasLegacyLayout(projectRoot)) {
    throw new BricksError('LEGACY_LAYOUT', legacyLayoutMessage(), {
      op,
      rootDir: resolve(projectRoot),
      legacyRoot: legacyMetadataDir(projectRoot),
      metadataRoot: metadataDir(projectRoot),
    });
  }
}

/**
 * The legacy content root: where a pre-g-026 project kept `contracts/`, `scripts/`, … and its
 * `bricks/<id>/` directories. Used by the migration to find source trees and by readers that must
 * stay able to inspect an un-migrated project.
 */
export function legacyContentRoot(projectRoot: string): string {
  return legacyMetadataDir(projectRoot);
}

/**
 * Lock directory serializing every blueprint read-modify-write (CAS, events, bindings, next-seq).
 * It lives in the control plane (`<project>/.dsh-bricks/.dsh-brick/.control.lock`), next to the
 * events log so that `events.ts` can derive the same path from either side.
 */
export function controlLockDir(rootDir: string): string {
  return join(rootDir, BRICKS_PATHS.control, '.control.lock');
}

// ---------------------------------------------------------------------------
// Atomic IO helpers
// ---------------------------------------------------------------------------

const TMP_PREFIX = '.tmp-';

function isNodeErrorWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

/**
 * Atomically replace `targetPath` with `content` (same-directory temp file + rename).
 * Preserves the existing file mode when it can be read, and never leaves a partial file behind.
 */
export function atomicWriteFileSync(targetPath: string, content: string, mode?: number): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `${TMP_PREFIX}${process.pid}-${randomBytes(6).toString('hex')}`);
  let effectiveMode = mode;
  if (effectiveMode === undefined && existsSync(targetPath)) {
    try {
      effectiveMode = statSync(targetPath).mode & 0o777;
    } catch {
      effectiveMode = undefined;
    }
  }
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: effectiveMode ?? 0o644 });
    if (effectiveMode !== undefined) {
      try {
        chmodSync(tmp, effectiveMode);
      } catch {
        // chmod is best-effort (e.g. on filesystems without POSIX modes).
      }
    }
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure; the original file is untouched.
    }
    throw err;
  }
}

/** Remove stale `.tmp-*` siblings left by a crashed writer. */
export function cleanupStaleTempFiles(dir: string): string[] {
  const removed: string[] = [];
  if (!existsSync(dir)) return removed;
  for (const entry of readdirSync(dir)) {
    if (!entry.startsWith(TMP_PREFIX)) continue;
    const full = join(dir, entry);
    try {
      unlinkSync(full);
      removed.push(full);
    } catch {
      // Concurrent writer may have renamed/removed it already.
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Config (DESIGN.md §2.2.4)
// ---------------------------------------------------------------------------

export const EDIT_MODES = ['direct', 'proposal-on-breaking', 'proposal-always'] as const;
export type EditMode = (typeof EDIT_MODES)[number];

export interface WriteGuardConfig {
  readonly enabled: boolean;
  readonly allow_paths: readonly string[];
}

export interface SupervisorConfig {
  readonly default_agent_preset: string | null;
  readonly auto_init_dsh_graph: boolean;
}

export interface RegistryConfig {
  readonly local_dir: string;
}

export interface IntegrationConfigBlock {
  readonly allow_workspace_link_on_release: boolean;
}

export interface BricksConfig {
  readonly schema_version: 1;
  readonly edit_mode: EditMode;
  readonly write_guard: WriteGuardConfig;
  readonly supervisor: SupervisorConfig;
  readonly registry: RegistryConfig;
  readonly integration: IntegrationConfigBlock;
}

export function defaultConfig(editMode: EditMode = 'proposal-on-breaking'): BricksConfig {
  return {
    schema_version: 1,
    edit_mode: editMode,
    // g-032: the write guard is an optional hard gate. By default the Master is steered by the
    // prompt-level soft constraint (skill + `brick_dispatch_directive` guidance); a user opts into
    // the hard gate from the workspace settings UI (`PUT /config`). Existing configs keep their value.
    write_guard: { enabled: false, allow_paths: [] },
    supervisor: { default_agent_preset: null, auto_init_dsh_graph: false },
    registry: { local_dir: '~/.dsh-bricks/registry' },
    integration: { allow_workspace_link_on_release: false },
  };
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BricksError('INVALID_INPUT', `${label} must be a mapping.`, { label });
  }
  return value as Record<string, unknown>;
}

function readStringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BricksError('INVALID_INPUT', `${label} must be a list of strings.`, { label });
  }
  return value.map((v, i) => {
    if (typeof v !== 'string') {
      throw new BricksError('INVALID_INPUT', `${label}[${i}] must be a string.`, { label, index: i });
    }
    return v;
  });
}

/** Parse+validate `.dsh-brick/config.yaml` content into a fully defaulted config object. */
export function parseConfig(text: string, sourceName = 'config.yaml'): BricksConfig {
  let doc: YamlValue;
  try {
    doc = parseYaml(text, sourceName);
  } catch (err) {
    if (err instanceof YamlParseError) {
      throw new BricksError('INVALID_INPUT', err.message, { file: sourceName, line: err.line });
    }
    throw err;
  }
  const root = asRecord(doc, 'config');

  const rawMode = root['edit_mode'];
  const editMode: EditMode =
    rawMode === undefined || rawMode === null
      ? 'proposal-on-breaking'
      : (EDIT_MODES as readonly string[]).includes(String(rawMode))
        ? (String(rawMode) as EditMode)
        : (() => {
            throw new BricksError('INVALID_INPUT', `Unknown edit_mode "${String(rawMode)}".`, {
              edit_mode: rawMode,
              allowed: EDIT_MODES,
            });
          })();

  const guardRaw = root['write_guard'];
  const guard = guardRaw === undefined || guardRaw === null ? {} : asRecord(guardRaw, 'write_guard');
  const enabledRaw = guard['enabled'];
  if (enabledRaw !== undefined && enabledRaw !== null && typeof enabledRaw !== 'boolean') {
    throw new BricksError('INVALID_INPUT', 'write_guard.enabled must be a boolean.', { enabled: enabledRaw });
  }

  const supervisorRaw = root['supervisor'];
  const supervisor = supervisorRaw === undefined || supervisorRaw === null ? {} : asRecord(supervisorRaw, 'supervisor');
  const presetRaw = supervisor['default_agent_preset'];
  if (presetRaw !== undefined && presetRaw !== null && typeof presetRaw !== 'string') {
    throw new BricksError('INVALID_INPUT', 'supervisor.default_agent_preset must be a string or null.');
  }
  const autoGraphRaw = supervisor['auto_init_dsh_graph'];
  if (autoGraphRaw !== undefined && autoGraphRaw !== null && typeof autoGraphRaw !== 'boolean') {
    throw new BricksError('INVALID_INPUT', 'supervisor.auto_init_dsh_graph must be a boolean.');
  }

  const registryRaw = root['registry'];
  const registry = registryRaw === undefined || registryRaw === null ? {} : asRecord(registryRaw, 'registry');
  const localDirRaw = registry['local_dir'];
  if (localDirRaw !== undefined && localDirRaw !== null && typeof localDirRaw !== 'string') {
    throw new BricksError('INVALID_INPUT', 'registry.local_dir must be a string.');
  }

  const integrationRaw = root['integration'];
  const integration =
    integrationRaw === undefined || integrationRaw === null ? {} : asRecord(integrationRaw, 'integration');
  const linkRaw = integration['allow_workspace_link_on_release'];
  if (linkRaw !== undefined && linkRaw !== null && typeof linkRaw !== 'boolean') {
    throw new BricksError('INVALID_INPUT', 'integration.allow_workspace_link_on_release must be a boolean.');
  }

  return {
    schema_version: 1,
    edit_mode: editMode,
    write_guard: {
      // g-032: consistent with `defaultConfig()` — an omitted `write_guard` section means the guard is off.
      enabled: enabledRaw === undefined || enabledRaw === null ? false : enabledRaw,
      allow_paths: readStringArray(guard['allow_paths'], 'write_guard.allow_paths'),
    },
    supervisor: {
      default_agent_preset: typeof presetRaw === 'string' ? presetRaw : null,
      auto_init_dsh_graph: autoGraphRaw === true,
    },
    registry: { local_dir: typeof localDirRaw === 'string' ? localDirRaw : '~/.dsh-bricks/registry' },
    integration: { allow_workspace_link_on_release: linkRaw === true },
  };
}

export function serializeConfig(config: BricksConfig): string {
  const header =
    '# dsh-bricks project configuration (see DESIGN.md §2.2.4)\n' +
    '# Edit through the plugin; `edit_mode` and `write_guard` are user-only gates (DESIGN.md §4.1 #6).\n';
  return header + stringifyYaml(config);
}

export function readConfig(rootDir: string): BricksConfig {
  const file = legacyFallback(rootDir, BRICKS_PATHS.config);
  if (!existsSync(file)) {
    throw new BricksError('INVALID_INPUT', `Missing project config "${BRICKS_PATHS.config}".`, { file });
  }
  return parseConfig(readFileSync(file, 'utf8'), BRICKS_PATHS.config);
}

// ---------------------------------------------------------------------------
// Blueprint read / write
// ---------------------------------------------------------------------------

/**
 * Read + fully validate `blueprint.yaml`.
 * Throws `VALIDATION_FAILED` with the exact diagnostic list on any schema/topology violation.
 */
export function readBlueprintYaml(rootDir: string): Blueprint {
  const file = legacyFallback(rootDir, BRICKS_PATHS.blueprint);
  if (!existsSync(file)) {
    throw new BricksError('INVALID_INPUT', `Missing "${BRICKS_PATHS.blueprint}" in ${rootDir}.`, { file });
  }
  return parseBlueprintYaml(readFileSync(file, 'utf8'));
}

export function parseBlueprintYaml(text: string, sourceName = BRICKS_PATHS.blueprint): Blueprint {
  let doc: YamlValue;
  try {
    doc = parseYaml(text, sourceName);
  } catch (err) {
    if (err instanceof YamlParseError) {
      throw new BricksError('VALIDATION_FAILED', `YAML syntax error: ${err.message}`, {
        diagnostics: [{ code: 'INVALID_INPUT', severity: 'error', path: '$', message: err.message }],
        file: sourceName,
        line: err.line,
      });
    }
    throw err;
  }
  const result = validateBlueprint(doc);
  if (!result.valid || !result.blueprint) {
    throw new BricksError(
      'VALIDATION_FAILED',
      summarizeDiagnostics(result.diagnostics),
      { diagnostics: result.diagnostics, file: sourceName },
    );
  }
  return result.blueprint;
}

/** Re-validate an in-memory blueprint object (used for CAS candidates). */
export function assertValidBlueprint(candidate: unknown, context: Record<string, unknown> = {}): Blueprint {
  const result = validateBlueprint(candidate);
  if (!result.valid || !result.blueprint) {
    throw new BricksError(
      'VALIDATION_FAILED',
      summarizeDiagnostics(result.diagnostics),
      { diagnostics: result.diagnostics, ...context },
    );
  }
  return result.blueprint;
}

/**
 * Turn a diagnostic list into one message that names **every** problem it can.
 *
 * Reporting only "first: ..." made `brick_init` a guessing game: the model fixed one field, called
 * again, was told about the next one, and so on for four round trips (defect F). The caller still
 * gets the structured `diagnostics` array in `details`, but the *message* has to be actionable on
 * its own, because that is the text a model reads first.
 *
 * Missing fields are listed together and up front: they are one decision ("add these keys"), while
 * type/shape problems each deserve their own clause. A long list is capped so the message stays
 * readable; the untruncated data remains in `details.diagnostics`.
 */
export function summarizeDiagnostics(diagnostics: readonly ValidationDiagnostic[], limit = 12): string {
  const total = diagnostics.length;
  if (total === 0) return 'Blueprint failed validation.';

  const shown = diagnostics.slice(0, limit);
  const missingPaths = shown
    .filter((d) => d.code === 'MISSING_REQUIRED_FIELD')
    .map((d) => d.path);
  const others = shown.filter((d) => d.code !== 'MISSING_REQUIRED_FIELD');

  const parts: string[] = [];
  if (missingPaths.length > 0) {
    parts.push(`missing required field(s): ${missingPaths.map((p) => `"${p}"`).join(', ')}`);
  }
  for (const diagnostic of others) {
    parts.push(`${diagnostic.path}: ${stripTrailingPeriod(diagnostic.message)}`);
  }
  const omitted = total - shown.length;
  const suffix = omitted > 0 ? ` (+${omitted} more in details.diagnostics)` : '';
  return `Blueprint failed validation with ${total} diagnostic(s): ${parts.join('; ')}${suffix}.`;
}

function stripTrailingPeriod(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

const BLUEPRINT_KEY_ORDER = [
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

/** Serialize a validated blueprint to canonical YAML with a stable top-level key order. */
export function serializeBlueprint(blueprint: Blueprint): string {
  const ordered: Record<string, unknown> = {};
  for (const key of BLUEPRINT_KEY_ORDER) {
    const value = (blueprint as unknown as Record<string, unknown>)[key];
    if (value !== undefined) ordered[key] = value;
  }
  const header =
    '# dsh-bricks blueprint — pure architecture source of truth (DESIGN.md §2.2.1)\n' +
    '# `revision` counts blueprint mutations only; every write goes through CAS (base_revision).\n';
  return header + stringifyYaml(ordered);
}

// ---------------------------------------------------------------------------
// Layout initialization
// ---------------------------------------------------------------------------

export interface InitStructureOptions {
  readonly rootDir: string;
  readonly blueprint: Blueprint;
  readonly config?: BricksConfig | undefined;
  readonly actor?: Actor | undefined;
  /**
   * Create `mocks/` even when no sibling declares a mock. Defaults to `false`: `mocks/` is an
   * on-demand layer (zero-sibling and mock-less structures are first-class).
   */
  readonly ensureMocksDir?: boolean | undefined;
  /** Throw instead of no-op when the blueprint already exists. */
  readonly failIfExists?: boolean | undefined;
}

export interface InitStructureResult {
  readonly createdDirs: readonly string[];
  readonly createdFiles: readonly string[];
  readonly mocksDirCreated: boolean;
  readonly revision: number;
}

const REQUIRED_TOP_DIRS: readonly string[] = [
  BRICKS_PATHS.contracts,
  BRICKS_PATHS.integration,
  BRICKS_PATHS.tests,
  BRICKS_PATHS.scripts,
];

const CONTROL_DIRS: readonly string[] = [
  BRICKS_PATHS.control,
  BRICKS_PATHS.proposals,
  BRICKS_PATHS.runtime,
  BRICKS_PATHS.versions,
  BRICKS_PATHS.directives,
  BRICKS_PATHS.reports,
];

/**
 * Entries the metadata `.gitignore` must ignore for a given blueprint (g-026): the legacy flat
 * container, the runtime/reports control-plane state, and **every brick directory the blueprint
 * declares** (the sub-workspaces: each is its own git repository and must never land in the
 * parent repo's diff). Built from the blueprint so a layered brick path (`L1-base/L1-…`) is
 * ignored as reliably as the legacy `bricks/<id>`.
 */
export function desiredGitignoreEntries(blueprint: Blueprint): readonly string[] {
  const entries: string[] = ['bricks/', '.dsh-brick/runtime/', '.dsh-brick/reports/'];
  const seen = new Set(entries);
  for (const brick of blueprint.bricks) {
    const path = (brick.path ?? `${BRICKS_PATHS.bricks}/${brick.id}`).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/g, '');
    if (path.length === 0) continue;
    const line = `${path}/`;
    if (seen.has(line)) continue;
    seen.add(line);
    entries.push(line);
  }
  return entries;
}

function ensureGitignore(rootDir: string, created: string[], blueprint: Blueprint): void {
  const file = pathIn(rootDir, BRICKS_PATHS.gitignore);
  const required = desiredGitignoreEntries(blueprint);
  let existing = '';
  if (existsSync(file)) existing = readFileSync(file, 'utf8');
  const present = new Set(
    existing
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#')),
  );
  const missing = required.filter((l) => !present.has(l));
  if (missing.length === 0) return;
  // An empty/missing file gets the header + every line it needs (defaults and the blueprint-derived
  // brick directories); an existing file only receives the lines it lacks.
  const content =
    existing.length === 0
      ? `${DEFAULT_GITIGNORE_LINES.join('\n')}\n${missing.join('\n')}\n`
      : `${existing.replace(/\n*$/, '\n')}${missing.join('\n')}\n`;
  atomicWriteFileSync(file, content);
  created.push(BRICKS_PATHS.gitignore);
}

/**
 * Initialize the two-layer directory layout (DESIGN.md §2.1, g-026).
 *
 * Content root = the project root (`rootDir`): `contracts/`, `integration/`, `tests/`, `scripts/`.
 * Metadata root = `<rootDir>/.dsh-bricks/` (aligned with `.dsh-graph/`): `blueprint.yaml`,
 * `bricks.lock.json`, `.gitignore`, plus the `.dsh-brick/` control plane (`config.yaml`, `layout.json`,
 * `events.jsonl`, `next-seq.json`, `runtime/bindings.json`, `proposals/`, `directives/`, `reports/`,
 * `versions/`).
 *
 * `mocks/` is created **only** when at least one sibling declares `mock` (or `ensureMocksDir`).
 */
export function initStructure(options: InitStructureOptions): InitStructureResult {
  const rootDir = resolve(options.rootDir);
  const blueprint = assertValidBlueprint(options.blueprint, { op: 'initStructure' });
  const config = options.config ?? defaultConfig();
  const blueprintFile = pathIn(rootDir, BRICKS_PATHS.blueprint);

  if (existsSync(blueprintFile) && options.failIfExists === true) {
    throw new BricksError('INVALID_INPUT', `"${BRICKS_PATHS.blueprint}" already exists; refusing to overwrite.`, {
      file: blueprintFile,
    });
  }

  const createdDirs: string[] = [];
  const createdFiles: string[] = [];

  mkdirSync(rootDir, { recursive: true });
  for (const dir of [BRICKS_PATHS.metadata, ...REQUIRED_TOP_DIRS, ...CONTROL_DIRS]) {
    const full = pathIn(rootDir, dir);
    if (!existsSync(full)) {
      mkdirSync(full, { recursive: true });
      createdDirs.push(dir);
    }
  }

  // mocks/ — on demand only.
  const needsMocks = options.ensureMocksDir === true || blueprint.siblings.some((s) => s.mock !== undefined);
  let mocksDirCreated = false;
  if (needsMocks) {
    const full = pathIn(rootDir, BRICKS_PATHS.mocks);
    if (!existsSync(full)) {
      mkdirSync(full, { recursive: true });
      createdDirs.push(BRICKS_PATHS.mocks);
      mocksDirCreated = true;
    }
  }

  // g-026: never initialize the new layout on top of an un-migrated legacy project — that would
  // leave two metadata roots and two copies of every blueprint. The explicit migration is the only
  // way forward (and it never writes on refusal).
  if (!existsSync(blueprintFile) && hasLegacyLayout(rootDir)) {
    throw new BricksError('LEGACY_LAYOUT', legacyLayoutMessage(), {
      rootDir,
      legacyRoot: legacyMetadataDir(rootDir),
      metadataRoot: metadataDir(rootDir),
    });
  }

  ensureGitignore(rootDir, createdFiles, blueprint);

  // Standalone verify/integrate scripts (DESIGN.md §8.1): generated once, then left alone — they are
  // committed project assets a human may edit, not regenerated output.
  createdFiles.push(...writeStandaloneScripts(rootDir));

  const configFile = pathIn(rootDir, BRICKS_PATHS.config);
  if (!existsSync(configFile)) {
    atomicWriteFileSync(configFile, serializeConfig(config));
    createdFiles.push(BRICKS_PATHS.config);
  }

  const layoutFile = pathIn(rootDir, BRICKS_PATHS.layout);
  if (!existsSync(layoutFile)) {
    const layout = { viewport: { x: 0, y: 0, zoom: 1 }, layer_order: {}, sibling_order: [], collapsed_layers: [] };
    atomicWriteFileSync(layoutFile, `${JSON.stringify(layout, null, 2)}\n`);
    createdFiles.push(BRICKS_PATHS.layout);
  }

  const bindingsFile = pathIn(rootDir, BRICKS_PATHS.bindings);
  if (!existsSync(bindingsFile)) {
    atomicWriteFileSync(
      bindingsFile,
      `${JSON.stringify({ master_session_id: null, bricks: {} }, null, 2)}\n`,
    );
    createdFiles.push(BRICKS_PATHS.bindings);
  }

  const eventsFile = pathIn(rootDir, BRICKS_PATHS.events);
  if (!existsSync(eventsFile)) {
    atomicWriteFileSync(eventsFile, '');
    createdFiles.push(BRICKS_PATHS.events);
  }

  if (!existsSync(blueprintFile)) {
    const actor = options.actor ?? { kind: 'system' };
    // Initializing always starts the structure at revision 1; the log slot is simply next.
    const seeded: Blueprint = { ...blueprint, revision: 1 };

    // Event-first: log record then file. `seq` is allocated under the event lock.
    appendNextEvents(eventsFile, [
      {
        actor,
        type: 'structure.init',
        payload: {
          structure_id: blueprint.structure.id,
          revision: 1,
          layers: blueprint.layers.length,
          bricks: blueprint.bricks.length,
          siblings: blueprint.siblings.length,
          contracts: blueprint.contracts.length,
          edges: blueprint.edges.length,
        },
      },
    ]);
    atomicWriteFileSync(blueprintFile, serializeBlueprint(seeded));
    createdFiles.push(BRICKS_PATHS.blueprint);
    return { createdDirs, createdFiles, mocksDirCreated, revision: 1 };
  }

  const current = readBlueprintYaml(rootDir);
  return { createdDirs, createdFiles, mocksDirCreated, revision: current.revision };
}

// ---------------------------------------------------------------------------
// Next-seq (dir / prop / int allocator, DESIGN.md §2.1)
// ---------------------------------------------------------------------------

export interface NextSeqState {
  readonly dir: number;
  readonly prop: number;
  readonly int: number;
}

export function readNextSeq(rootDir: string): NextSeqState {
  const file = pathIn(rootDir, BRICKS_PATHS.nextSeq);
  if (!existsSync(file)) return { dir: 1, prop: 1, int: 1 };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<NextSeqState>;
    return {
      dir: typeof parsed.dir === 'number' ? parsed.dir : 1,
      prop: typeof parsed.prop === 'number' ? parsed.prop : 1,
      int: typeof parsed.int === 'number' ? parsed.int : 1,
    };
  } catch {
    throw new BricksError('INVALID_INPUT', `Corrupt "${BRICKS_PATHS.nextSeq}".`, { file });
  }
}

function formatSeq(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(4, '0')}`;
}

// ---------------------------------------------------------------------------
// CAS + event-first blueprint commit
// ---------------------------------------------------------------------------

export interface BlueprintEventSpec {
  readonly type: BricksEvent['type'];
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * Optional side-channel telling the write funnel *why* a status is changing, for the cases the
 * blueprint alone cannot express:
 * - entering `blocked` needs a non-empty reason (DESIGN.md §3.1 `登记阻塞原因`);
 * - leaving `blocked` needs the recorded `blocked_from` origin to prove the recovery is legal.
 * Both are derived from the event log when omitted; supplying them overrides the log.
 */
export interface BrickTransitionHints {
  /** reason per brick id, used by `brickTransitionReasons` on the write options. */
  readonly reasons?: Readonly<Record<string, string>> | undefined;
  /** explicit origin per brick id, overriding the replay-derived `blocked_from`. */
  readonly blockedFrom?: Readonly<Record<string, string>> | undefined;
}

/** A status change the write path detected and will record as an event. */
export interface DetectedBrickTransition {
  readonly brickId: string;
  readonly from: BrickStatus;
  readonly to: BrickStatus;
  /** Origin recorded for the resulting `blocked` state (`null` unless `to === 'blocked'`). */
  readonly blockedFrom: BrickStatus | null;
  readonly reason: string | null;
  /** Status to resume to when recovering from `blocked`. */
  readonly resumedTo: BrickStatus | null;
}

export interface DetectedContractTransition {
  readonly contractId: string;
  readonly from: ContractStatus;
  readonly to: ContractStatus;
}

function indexById<T extends { readonly id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((i) => [i.id, i] as const));
}

/** One concrete item of a proposal that can no longer be applied onto the current blueprint. */
export interface ProposalConflict {
  readonly kind: 'brick' | 'contract' | 'edge' | 'sibling' | 'layer';
  readonly entityId: string;
  readonly fields: readonly string[];
  /** Machine-readable reason, e.g. `entity_removed` / `entity_replaced`. */
  readonly change: string;
  /** Human sentence naming the change and the aftermath, surfaced verbatim in the error / UI. */
  readonly message: string;
}

/** The verb the message names for one side's `BlueprintChange.kind`. */
function actionVerb(kind: string): 'added' | 'removed' | 'changed' {
  const suffix = kind.slice(kind.lastIndexOf('_') + 1);
  return suffix === 'added' || suffix === 'removed' ? suffix : 'changed';
}

/**
 * One sentence, in plain language, saying *what the other side did to this entity* since the
 * proposal's base revision.
 *
 * The conflict message is the **only** explanation the user ever sees: the engine string is handed
 * through `client/api.ts` → `store` → `BlueprintView` verbatim, so it has to read well on its own.
 * Two regressions have already been paid for here:
 *
 * - **X2 — the empty parenthesis.** An earlier version appended the list of touched fields only
 *   (`also touched by other changes: `) and every add/add and remove/remove rendered `(…: )` — the
 *   two sides have nothing to overwrite field-by-field, they both created or both deleted the
 *   entity. Fixed by branching on the change *kind* and quoting fields only when there are any.
 * - **The verb from the wrong side.** The `kind` this function received was the *proposal's* own
 *   change kind, and only its **fields** survived from the outside world. Same-kind collisions
 *   (modify/modify, add/add, remove/remove) were therefore right by accident, and every cross-kind
 *   collision lied: a proposal editing `title` while the outside world **deleted** the brick read
 *   `brick "audit" was also changed (fields: title)` — "someone changed title" instead of "the
 *   brick is gone", quoting a field the outside world never touched. So `verb` and `fields` must
 *   both describe **the outside change**; `proposalFields` is the proposal's own list, and it is
 *   quoted only to keep it from being read as what actually happened.
 *
 * @param outsideKind the outside world's `BlueprintChange.kind` for the same entity — the verb.
 * @param outsideFields the outside world's changed fields (empty when there are none to name).
 * @param proposalKind the proposal's own `BlueprintChange.kind` for the same entity, or `undefined`
 *   when the proposal did not touch it at all.
 * @param proposalFields the proposal's own changed fields, said out loud only when `proposalFields`
 *   rather than the outside change is the list a reader might otherwise assume.
 */
function describeOutsideChange(
  outsideKind: string,
  outsideFields: readonly string[],
  baseRevision: number,
  proposalKind: string | undefined,
  proposalFields: readonly string[] = [],
): string {
  const verb = actionVerb(outsideKind);
  // Deletion has no fields — the entity is not there any more. Quoting anything next to "removed"
  // reintroduces the "changed (fields: …)" lie this function exists to prevent.
  const fieldsPart =
    verb !== 'removed' && outsideFields.length > 0 ? ` (fields: ${outsideFields.join(', ')})` : '';
  // The proposal's side, in the proposal's own verb. It used to be a single parenthetical —
  // "your proposal would have changed: title" — attached to *any* sentence whose outside verb was
  // not `changed`. Once both sides can delete, that reads backwards: a proposal that wants to
  // delete the entity it is being told was deleted elsewhere would be described as "would have
  // changed" the very thing it removes. So the verb comes from the proposal's kind too, and a
  // deletion/link is said as a clause rather than dangling off a noun.
  const proposalVerb = proposalKind === undefined ? undefined : actionVerb(proposalKind);
  let yoursPart = '';
  if (proposalVerb === 'removed') {
    yoursPart = '; your proposal would have removed it too';
  } else if (proposalVerb === 'added') {
    yoursPart = '; your proposal would have added it as well';
  } else if (proposalVerb === 'changed' && proposalFields.length > 0) {
    yoursPart = `; your proposal would have changed ${proposalFields.join(', ')}`;
  }
  // "also": the message always follows a clause about the *proposal*'s change, so this sentence
  // is the second half of a comparison ("you did X; the other side **also** did Y"). It stays for
  // every kind — add/add and remove/remove read "was also added/removed", modify/modify reads
  // "was also changed (fields: …)".
  return `was also ${verb}${fieldsPart} by other work since revision ${baseRevision}${yoursPart}`;
}

/** The user-facing text for one "both sides moved this entity" conflict. */
function describeOverwriteConflict(
  family: string,
  entityId: string,
  baseRevision: number,
  outsideKind: string,
  outsideFields: readonly string[],
  proposalKind: string | undefined,
  proposalFields: readonly string[] = [],
): string {
  // `structure` / `integration` are singleton sections keyed by the structure id; naming them
  // `structure "acme"` reads as a brick-like entity, so call the block itself what it is.
  const subject =
    family === 'structure' || family === 'integration'
      ? 'the structure block'
      : `${family} "${entityId}"`;
  // The aftermath sentence must agree with what the **proposal** was trying to do, not only with
  // what the outside world did. Branching on the outside verb alone produced a plain falsehood: when
  // both sides deleted `gateway` the message said "the proposal still carries that entity, so
  // approving it would resurrect work that was deliberately deleted" — but the proposal deletes it
  // too. There is nothing to resurrect and nothing to overwrite: the approval is refused because
  // the entity is already gone, not because landing it would undo anything. `BlueprintView` shows
  // the engine string verbatim, so the user was reading exactly those two wrong sentences.
  const proposalVerb = proposalKind === undefined ? undefined : actionVerb(proposalKind);
  const aftermath =
    actionVerb(outsideKind) !== 'removed'
      ? '; approving this proposal would overwrite that newer work.'
      : proposalVerb === 'removed'
        ? '; both sides delete it, so there is nothing left to apply — reject this proposal and drop it from your backlog.'
        : '; the proposal still carries that entity, so approving it would resurrect work that was deliberately deleted.';
  return `${subject} ${describeOutsideChange(outsideKind, outsideFields, baseRevision, proposalKind, proposalFields)}${aftermath}`;
}

/**
 * Detect the conflicts that make a proposal *un-appliable* — as opposed to merely **stale**.
 *
 * A proposal carries a complete candidate blueprint captured at `base_revision`. By the time the
 * user approves it the on-disk blueprint may have moved on. That is not, by itself, a conflict:
 * the user approves the *candidate contents*, and the engine lands them on top of whatever is
 * current. What must not silently happen is a candidate **overwriting someone else's newer work**
 * (interpolated approval = lost update) or **resurrecting an entity that was deleted since**.
 *
 * So the rule is precise, per changed entity, by comparing `base_snapshot` (the on-disk blueprint
 * the proposal was created from) with the on-disk blueprint *now*:
 *
 * - the proposal changes an entity (bricks / contracts / edges / layers / siblings / structure)
 *   **and** that same entity was also changed (or removed) between `base_revision` and now ⇒
 *   conflict, and the message names the entity and the fields both sides touched;
 * - the proposal edits a brick that no longer exists ⇒ conflict (`entity_removed`);
 * - everything else — the proposal deleting a brick, changing an untouched entity, or the outside
 *   world touching entities the proposal leaves alone — is **not** a conflict: drift is reported,
 *   not refused.
 *
 * When `base_snapshot` is unavailable (a proposal file predating this field) nothing can be
 * proven, so no conflict is raised and the honest fallback is drift reporting (`base_snapshot:
 * null`) — never a silent "lands like a fresh proposal".
 *
 * Pure: no IO, no writes; callers reject before touching the tree.
 */
export function detectProposalConflicts(
  baseSnapshot: Blueprint | null,
  current: Blueprint,
  candidate: Blueprint,
): ProposalConflict[] {
  if (baseSnapshot === null) return [];
  const proposalDiff = diffBlueprints(baseSnapshot, candidate);
  const outsideDiff = diffBlueprints(baseSnapshot, current);
  const conflicts: ProposalConflict[] = [];

  // Keep the outside change's **kind** alongside its fields. Storing only `fields` is what let the
  // conflict message describe the proposal's action as if it were the outside world's: the kind is
  // the only thing that says *what* happened, and `brick_removed` from the outside must never be
  // reported as "changed". Last writer wins per entity; a later removal replaces an earlier edit.
  const outsideChanged = new Map<string, { readonly kind: string; readonly fields: readonly string[] }>();
  for (const change of outsideDiff.changes) {
    outsideChanged.set(`${change.kind.split('_')[0]}:${change.entityId}`, {
      kind: change.kind,
      fields: change.fields,
    });
  }
  const projectField = (fields: readonly string[]): readonly string[] =>
    fields.filter((f) => f !== 'revision' && f !== 'updated_at');

  const nowBricks = indexById(current.bricks);
  for (const change of proposalDiff.changes) {
    const family = change.kind.split('_')[0]!;
    const outside = outsideChanged.get(`${family}:${change.entityId}`);
    const fields = projectField(change.fields);
    if (outside !== undefined) {
      const outsideFields = projectField(outside.fields);
      // `fields` is the **union** of both sides' touched fields, and it is a payload, not a label:
      // it is the structured form of "what this conflict involves" for anyone inspecting
      // `PROPOSAL_CONFLICT.details.conflicts`. Do not read it as what the UI renders — the client
      // diff list (`client/proposal-diff.ts`) reads each proposal *diff row*'s own `fields`, and the
      // human sentence reaches the UI through `message`, not through this array. An earlier comment
      // claimed "the UI list needs both sides"; that consumer does not exist. The union is kept
      // because shrinking it to the outside side would silently drop half the collision from the
      // machine-readable record at zero benefit.
      const merged = [...new Set([...fields, ...outsideFields])].sort();
      conflicts.push({
        kind: family as ProposalConflict['kind'],
        entityId: change.entityId,
        fields: merged,
        change: 'entity_replaced',
        message: describeOverwriteConflict(
          family,
          change.entityId,
          baseSnapshot.revision,
          outside.kind,
          outsideFields,
          change.kind,
          fields,
        ),
      });
      continue;
    }
    if (family === 'brick' && change.kind !== 'brick_added' && !nowBricks.has(change.entityId)) {
      conflicts.push({
        kind: 'brick',
        entityId: change.entityId,
        fields,
        change: 'entity_removed',
        message: `brick "${change.entityId}" no longer exists (removed after revision ${baseSnapshot.revision}); the proposal edits a deleted brick`,
      });
    }
  }
  return conflicts;
}

/** A list-valued blueprint section that is merged entity-by-entity (see {@link landProposalCandidate}). */
type EntitySection = 'layers' | 'bricks' | 'siblings' | 'contracts' | 'edges';

const MERGED_SECTIONS: readonly EntitySection[] = ['layers', 'bricks', 'siblings', 'contracts', 'edges'];

/**
 * Turn a *candidate snapshot* into the change that lands **on top of the current blueprint**.
 *
 * A proposal stores a complete blueprint captured at `base_revision`. Once the file has moved on,
 * writing that snapshot verbatim would not "apply the proposal" — it would **revert** every entity
 * the outside world created in the meantime, because the snapshot simply does not know about them.
 * That is silent data loss, and with several proposals captured on the same old base it is the
 * difference between "prop-0001/2/3 all land" and "each one deletes the previous two".
 *
 * So approval is a three-way merge `base → current` plus the proposal's own delta `base → candidate`:
 *
 * - for every entity of every list section the proposal **changed** (added / removed / modified),
 *   its intent is applied to the *current* list (added → appended, removed → dropped, modified →
 *   replaced by the candidate item);
 * - every entity the proposal did **not** change is taken from `current` as-is.
 *
 * `structure` / `integration` are whole objects: they are taken from the current blueprint unless
 * the proposal actually changed them, in which case the candidate's version wins (a concurrent
 * change to the same block has already been reported as a conflict by
 * {@link detectProposalConflicts}, so "both sides touched it" never reaches this function).
 *
 * Entity ids are unique across sections (validated), so "the proposal changed layer X" cannot be
 * confused with a brick that happens to share the id.
 *
 * @param baseSnapshot `null` for a legacy proposal without a snapshot. There is no delta to compute,
 *   so the candidate *is* the whole landing — which is only safe when nothing else has been written
 *   since `base_revision`. With drift, writing it verbatim reverts everyone else's later work (the
 *   exact silent loss this function exists to prevent), so that case is refused by the caller
 *   instead of being "best-effort" merged. See `approveProposalLocked`.
 */
export function landProposalCandidate(
  baseSnapshot: Blueprint | null,
  current: Blueprint,
  candidate: Blueprint,
): Blueprint {
  if (baseSnapshot === null) return candidate;
  const baseDiff = diffBlueprints(baseSnapshot, candidate);
  const landing: Record<string, unknown> = { ...current, revision: candidate.revision };
  const changedIn = (kind: string): Set<string> =>
    new Set(baseDiff.changes.filter((c) => c.kind === kind).map((c) => c.entityId));

  for (const section of MERGED_SECTIONS) {
    const stem = section.slice(0, -1);
    const added = changedIn(`${stem}_added`);
    const removed = changedIn(`${stem}_removed`);
    const modified = changedIn(`${stem}_modified`);
    if (added.size === 0 && removed.size === 0 && modified.size === 0) continue;

    const candidateItems = indexById(candidate[section] as readonly { readonly id: string }[]);
    const next: { readonly id: string }[] = [];
    // Current order first, applying removals and in-place modifications.
    for (const item of current[section] as readonly { readonly id: string }[]) {
      if (removed.has(item.id)) continue;
      const replacement = modified.has(item.id) ? candidateItems.get(item.id) : undefined;
      next.push(replacement ?? item);
    }
    // Then the proposal's additions, in the candidate's own order.
    for (const item of candidate[section] as readonly { readonly id: string }[]) {
      if (added.has(item.id)) next.push(item);
    }
    landing[section] = next;
  }

  if (baseDiff.changes.some((c) => c.kind === 'structure_modified')) landing['structure'] = candidate.structure;
  if (baseDiff.changes.some((c) => c.kind === 'integration_modified')) landing['integration'] = candidate.integration;

  return landing as unknown as Blueprint;
}

function asBrickStatusValue(value: unknown): BrickStatus | null {
  return typeof value === 'string' ? (value as BrickStatus) : null;
}

/**
 * Force every Brick / Contract status change between `current` and `candidate` through the closed
 * state machines (DESIGN.md §3.1 / §3.2).
 *
 * Pure and **side-effect free**: it only reads the two snapshots (plus, when available, the event
 * log) and throws `BricksError('INVALID_TRANSITION')` on the first illegal move. Callers invoke it
 * *before* appending events or swapping files, so a rejection leaves the repo byte-identical.
 *
 * - `blocked -> X` is validated against the recorded `blocked_from`;
 * - `X -> blocked` requires a non-empty reason (hint, `payload.reason`, or the log);
 * - every other move is validated against the closed transition table;
 * - bricks or contracts that are added / removed outright are not transitions.
 */
export function assertBlueprintStatusTransitions(
  current: Blueprint,
  candidate: Blueprint,
  options: {
    readonly events?: readonly BricksEvent[] | undefined;
    readonly hints?: BrickTransitionHints | undefined;
    readonly payloadReason?: string | undefined;
  } = {},
): { readonly bricks: readonly DetectedBrickTransition[]; readonly contracts: readonly DetectedContractTransition[] } {
  const events = options.events ?? [];
  const projection = events.length > 0 ? projectEvents(events) : null;
  const hints = options.hints;

  const brickBefore = indexById(current.bricks);
  const contractBefore = indexById(current.contracts);
  const bricks: DetectedBrickTransition[] = [];
  const contracts: DetectedContractTransition[] = [];

  for (const next of candidate.bricks) {
    const prev = brickBefore.get(next.id);
    if (!prev || prev.status === next.status) continue;

    const blockedFromHint =
      hints?.blockedFrom?.[next.id] !== undefined ? asBrickStatusValue(hints.blockedFrom[next.id]) : null;
    const blockedFrom = blockedFromHint ?? projection?.bricks[next.id]?.blockedFrom ?? null;
    const reason = hints?.reasons?.[next.id] ?? options.payloadReason;

    const result = assertBrickTransition({
      from: prev.status,
      to: next.status,
      ...(reason !== undefined ? { reason } : {}),
      ...(blockedFrom !== null ? { blockedFrom } : {}),
    });
    bricks.push({
      brickId: next.id,
      from: prev.status,
      to: next.status,
      blockedFrom: result.blockedFrom,
      reason: result.reason,
      resumedTo: result.resumedFrom === 'blocked' ? next.status : null,
    });
  }

  for (const next of candidate.contracts) {
    const prev = contractBefore.get(next.id);
    if (!prev || prev.status === next.status) continue;
    assertContractTransition({ from: prev.status, to: next.status });
    contracts.push({ contractId: next.id, from: prev.status, to: next.status });
  }

  return { bricks, contracts };
}

/** Events that must accompany a candidate write so the projection reproduces its statuses. */
function statusTransitionEvents(detected: {
  readonly bricks: readonly DetectedBrickTransition[];
  readonly contracts: readonly DetectedContractTransition[];
}): BlueprintEventSpec[] {
  const specs: BlueprintEventSpec[] = [];
  for (const t of detected.bricks) {
    if (t.to === 'blocked') {
      // `brick.blocked` carries blocked_from + reason; replayed state depends on both.
      specs.push({
        type: 'brick.blocked',
        payload: { brick_id: t.brickId, blocked_from: t.from, reason: t.reason },
      });
    } else if (t.from === 'blocked') {
      specs.push({
        type: 'brick.unblocked',
        payload: { brick_id: t.brickId, resumed_to: t.resumedTo, resumed_from: t.blockedFrom ?? t.from },
      });
    }
    specs.push({
      type: 'brick.transition',
      payload: { brick_id: t.brickId, from: t.from, to: t.to },
    });
  }
  for (const t of detected.contracts) {
    specs.push({
      type: 'contract.defined',
      payload: { contract_id: t.contractId, status: t.to, previous_status: t.from },
    });
  }
  return specs;
}

export interface WriteBlueprintOptions {
  readonly rootDir: string;
  readonly baseRevision: number;
  readonly next: Blueprint;
  readonly actor: Actor;
  /** Primary event type (first event of the batch). */
  readonly type: BricksEvent['type'];
  readonly payload?: Readonly<Record<string, unknown>> | undefined;
  /**
   * Additional events committed atomically with the primary one (e.g. N `brick.drifted`
   * followed by one `blueprint.external_sync`). Every event of the batch carries the same
   * committed `revision`, while each consumes its own `seq`; the two counters are independent
   * (see the module header), so a batch makes `revision !== last seq` by construction.
   */
  readonly extraEvents?: readonly BlueprintEventSpec[] | undefined;
  /**
   * Why bricks enter `blocked`: a `brick_id -> reason` map. Entities whose reason is absent fall
   * back to `payload.reason`, then to the reason recorded in the event log. Entering `blocked`
   * without a non-empty reason is rejected with `INVALID_TRANSITION`.
   */
  readonly brickTransitionReasons?: Readonly<Record<string, string>> | undefined;
  /** Explicit `blocked_from` origin per brick, overriding the replay-derived one on recovery. */
  readonly brickBlockedFrom?: Readonly<Record<string, string>> | undefined;
  readonly expectedRevision?: number | undefined;
  readonly now?: Date | undefined;
}

export interface WriteBlueprintResult {
  readonly blueprint: Blueprint;
  readonly revision: number;
  readonly event: BricksEvent;
  /** All events appended, in order (primary first). */
  readonly events: readonly BricksEvent[];
}

/**
 * The single funnel for every blueprint mutation: CAS -> validate topology -> validate status
 * transitions -> event-first -> atomic swap.
 *
 * Both validation gates run before a single byte is written, so an illegal status move
 * (`published -> active`) or a stale revision leaves `blueprint.yaml` and `events.jsonl` untouched.
 *
 * **Concurrency**: the whole funnel runs under `<root>/.dsh-brick/.control.lock`. Two writers that
 * both read revision N cannot both commit: the second one re-reads inside the lock, sees N+1 and
 * fails CAS with `REVISION_CONFLICT` (zero side effects). `seq` is allocated inside the same lock,
 * so the log stays dense and monotonic. The lock is released in a `finally`, including on every
 * rejection path, and `LOCK_TIMEOUT` (not a corrupt log) is what a hopelessly contended caller gets.
 *
 * Events are appended *before* the file swap. If the process dies between the two, the log is
 * **ahead** of the file. There is no `max(file revision, last seq)` reconciliation: the next
 * writer recomputes `revision = file revision + 1` and lets `appendNextEvents` allocate the
 * following `seq`, so the orphaned events still describe a revision number the file later
 * reaches. The counters stay independent by design (see the module header, invariant 3).
 */
export function writeBlueprint(options: WriteBlueprintOptions): WriteBlueprintResult {
  const rootDir = resolve(options.rootDir);
  // g-026: a write against an un-migrated legacy project is refused (zero side effects) before the
  // lock or any directory is created — otherwise `.dsh-bricks/` would appear beside the legacy root.
  assertNotLegacyLayout(rootDir, 'writeBlueprint');
  return withLock({ dir: controlLockDir(rootDir) }, () => writeBlueprintLocked(rootDir, options));
}

function writeBlueprintLocked(rootDir: string, options: WriteBlueprintOptions): WriteBlueprintResult {
  const blueprintFile = pathIn(rootDir, BRICKS_PATHS.blueprint);
  const eventsFile = pathIn(rootDir, BRICKS_PATHS.events);

  const current = readBlueprintYaml(rootDir);
  const expectedRevision = options.expectedRevision ?? current.revision;

  if (
    !Number.isSafeInteger(options.baseRevision) ||
    options.baseRevision !== current.revision ||
    expectedRevision !== current.revision
  ) {
    const events = readEvents({ file: eventsFile });
    const summary: RevisionSummary = summarizeRevisionRange(events, options.baseRevision, current.revision);
    throw new BricksError(
      'REVISION_CONFLICT',
      `REVISION_CONFLICT: base_revision ${options.baseRevision} does not match current revision ${current.revision}. Re-read the blueprint and re-apply your change.`,
      {
        expected: options.baseRevision,
        actual: current.revision,
        changes: summary,
      },
    );
  }

  const candidate = assertValidBlueprint(
    { ...options.next, revision: options.baseRevision + 1 },
    { op: 'writeBlueprint' },
  );

  const existingEvents = readEvents({ file: eventsFile });

  // Gate #2: every status change must be legal. Throws before anything is written.
  const payloadReason =
    typeof options.payload?.['reason'] === 'string' ? (options.payload['reason'] as string) : undefined;
  const detected = assertBlueprintStatusTransitions(current, candidate, {
    events: existingEvents,
    ...(options.brickTransitionReasons !== undefined || options.brickBlockedFrom !== undefined
      ? {
          hints: {
            ...(options.brickTransitionReasons !== undefined ? { reasons: options.brickTransitionReasons } : {}),
            ...(options.brickBlockedFrom !== undefined ? { blockedFrom: options.brickBlockedFrom } : {}),
          },
        }
      : {}),
    ...(payloadReason !== undefined ? { payloadReason } : {}),
  });

  // `revision` counts blueprint mutations only; `seq` counts every event (proposals, guards,
  // mock verifications all share the log). They are independent counters.
  const nextRevision = current.revision + 1;
  const specs: BlueprintEventSpec[] = [
    { type: options.type, payload: options.payload },
    ...statusTransitionEvents(detected),
    ...(options.extraEvents ?? []),
  ];
  const written: Blueprint = { ...candidate, revision: nextRevision };

  // Event-first. The batch is appended as one locked unit: all events of this revision share the
  // committed `revision`, and `seq` is allocated under the lock so concurrent writers cannot
  // duplicate it. The batch keeps its position in the log because the lock is still held.
  const events = appendNextEvents(
    eventsFile,
    specs.map((spec, i) => ({
      actor: options.actor,
      type: spec.type,
      payload: {
        base_revision: options.baseRevision,
        revision: nextRevision,
        ...(i === 0 ? {} : { batch_primary: options.type }),
        ...(spec.payload ?? {}),
      },
      ...(options.now !== undefined ? { now: options.now } : {}),
    })),
  );
  atomicWriteFileSync(blueprintFile, serializeBlueprint(written));

  return { blueprint: written, revision: nextRevision, event: events[events.length - 1]!, events };
}

// ---------------------------------------------------------------------------
// Proposals (DESIGN.md §5.3)
// ---------------------------------------------------------------------------

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface ProposalPreview {
  readonly diff: BlueprintDiff;
  readonly driftedBrickIds: readonly string[];
  readonly invalidatedSiblingMocks: readonly { readonly siblingId: string; readonly mockPath: string; readonly contractIds: readonly string[] }[];
}

export interface Proposal {
  readonly schema_version: 1;
  readonly id: string;
  readonly status: ProposalStatus;
  readonly edit_mode: EditMode;
  readonly base_revision: number;
  /**
   * The on-disk blueprint as of `base_revision` — the reference the approval check compares the
   * current file against to tell "stale but appliable" apart from "someone else changed the very
   * entities I change" (see {@link detectProposalConflicts}). Absent on proposal files written
   * before this field existed; approval then reports drift with `base_snapshot: null`.
   */
  readonly base_snapshot?: Blueprint;
  readonly created_at: string;
  readonly created_by: Actor;
  readonly updated_at: string;
  readonly title: string;
  readonly note?: string;
  /** Complete candidate blueprint snapshot the proposal would apply. */
  readonly blueprint: Blueprint;
  readonly preview: ProposalPreview;
  readonly decided_at?: string;
  readonly decided_by?: Actor;
  readonly decision_note?: string;
  readonly applied_revision?: number;
}

function proposalFile(rootDir: string, id: string): string {
  if (!/^prop-\d{4,}$/.test(id)) {
    throw new BricksError('PROPOSAL_NOT_FOUND', `Invalid proposal id "${id}".`, { proposalId: id });
  }
  return pathIn(rootDir, join(BRICKS_PATHS.proposals, `${id}.json`));
}

function readProposalFile(file: string): Proposal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new BricksError('INVALID_INPUT', `Corrupt proposal file "${file}".`, { file });
  }
  const p = asRecord(parsed, 'proposal') as unknown as Proposal;
  if (typeof p.id !== 'string' || typeof p.status !== 'string' || typeof p.base_revision !== 'number') {
    throw new BricksError('INVALID_INPUT', `Corrupt proposal file "${file}".`, { file });
  }
  return p;
}

function writeProposalFile(rootDir: string, proposal: Proposal): void {
  const file = proposalFile(rootDir, proposal.id);
  atomicWriteFileSync(file, `${JSON.stringify(proposal, null, 2)}\n`);
}

/** Pure preview: which bricks drift and which sibling mocks go stale if this diff applies. */
export function previewProposal(current: Blueprint, next: Blueprint): ProposalPreview {
  const diff = diffBlueprints(current, next);
  const contractById = new Map(current.contracts.map((c) => [c.id, c] as const));
  const siblingById = new Map(current.siblings.map((s) => [s.id, s] as const));
  const drifted = new Set<string>();
  const invalidated: { siblingId: string; mockPath: string; contractIds: string[] }[] = [];

  const breakingContracts = new Set(diff.breakingContractIds);
  // Contracts whose spec file/provider changed also break consumers.
  for (const change of diff.changes) {
    if (change.kind === 'contract_modified' && !breakingContracts.has(change.entityId)) {
      const before = contractById.get(change.entityId);
      if (before?.status === 'frozen') breakingContracts.add(change.entityId);
    }
  }
  // Removed contracts break every remaining consumer... but remaining edges referencing them
  // would fail validation, so only previously-existing consumers are reported.
  for (const change of diff.changes) {
    if (change.kind === 'contract_removed') breakingContracts.add(change.entityId);
  }

  const nextBrickById = new Map(next.bricks.map((b) => [b.id, b] as const));

  for (const edge of current.edges) {
    for (const contractId of breakingContracts) {
      const belongs = edge.contract_id === contractId;
      // A frozen sibling contract that changes version/breaking also affects edges whose
      // contract id is retained but whose providing sibling changed.
      if (!belongs) continue;
      const consumer = nextBrickById.get(edge.from);
      if (!consumer) continue;
      if (consumer.status === 'active' || consumer.status === 'ready' || consumer.status === 'integrated') {
        drifted.add(edge.from);
      }
    }
  }

  for (const contractId of breakingContracts) {
    const contract = contractById.get(contractId);
    if (!contract) continue;
    const sibling = siblingById.get(contract.provider);
    if (!sibling?.mock) continue; // No sibling or no mock => nothing to invalidate, never an error.
    const nextSibling = siblingById.get(contract.provider); // unchanged; present for clarity
    if (!nextSibling) continue;
    const existing = invalidated.find((i) => i.siblingId === sibling.id);
    if (existing) existing.contractIds.push(contractId);
    else invalidated.push({ siblingId: sibling.id, mockPath: sibling.mock.path, contractIds: [contractId] });
  }

  return { diff, driftedBrickIds: [...drifted].sort(), invalidatedSiblingMocks: invalidated };
}

export interface BlueprintChangeRequest {
  readonly rootDir: string;
  /** Candidate blueprint, prepared by the caller (Host tool layer / tests). */
  readonly next: Blueprint;
  readonly baseRevision: number;
  readonly actor: Actor;
  readonly type: BricksEvent['type'];
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly proposalTitle?: string;
  readonly proposalNote?: string;
  /** Force proposal creation regardless of edit_mode. */
  readonly forceProposal?: boolean;
  /**
   * Per-brick reason for entering `blocked`. Falls back to `payload.reason`, then to the reason
   * already recorded in the event log; a brick blocked without any reason is rejected.
   */
  readonly brickTransitionReasons?: Readonly<Record<string, string>>;
  /** Explicit `blocked_from` origin per brick when recovering from `blocked`. */
  readonly brickBlockedFrom?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

export type BlueprintChangeOutcome =
  | { readonly kind: 'applied'; readonly result: WriteBlueprintResult; readonly destructive: boolean }
  | { readonly kind: 'proposal'; readonly proposal: Proposal; readonly destructive: boolean };

/**
 * Entry point for every blueprint mutation: applies `edit_mode` routing.
 *
 * - compute diff current -> next;
 * - `direct` => always write (CAS + validation still enforced);
 * - `proposal-on-breaking` => write unless the diff is destructive; destructive => Proposal only;
 * - `proposal-always` => every change becomes a Proposal (except no-op diffs).
 */
export function submitBlueprintChange(request: BlueprintChangeRequest): BlueprintChangeOutcome {
  const rootDir = resolve(request.rootDir);
  const current = readBlueprintYaml(rootDir);

  if (request.baseRevision !== current.revision) {
    const events = readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) });
    throw new BricksError(
      'REVISION_CONFLICT',
      `REVISION_CONFLICT: base_revision ${request.baseRevision} does not match current revision ${current.revision}.`,
      {
        expected: request.baseRevision,
        actual: current.revision,
        changes: summarizeRevisionRange(events, request.baseRevision, current.revision),
      },
    );
  }

  const candidate = assertValidBlueprint(
    { ...request.next, revision: current.revision + 1 },
    { op: 'submitBlueprintChange' },
  );

  // Gate before any routing: an illegal status move must not become a Proposal either — that would
  // queue a change that could never be applied, and it must not write a proposal.created event.
  const existingEvents = readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) });
  const payloadReason =
    typeof request.payload?.['reason'] === 'string' ? request.payload['reason'] : undefined;
  assertBlueprintStatusTransitions(current, candidate, {
    events: existingEvents,
    ...(request.brickTransitionReasons !== undefined || request.brickBlockedFrom !== undefined
      ? {
          hints: {
            ...(request.brickTransitionReasons !== undefined ? { reasons: request.brickTransitionReasons } : {}),
            ...(request.brickBlockedFrom !== undefined ? { blockedFrom: request.brickBlockedFrom } : {}),
          },
        }
      : {}),
    ...(payloadReason !== undefined ? { payloadReason } : {}),
  });

  const diff = diffBlueprints(current, candidate);
  const config = readConfig(rootDir);

  if (diff.changes.length === 0) {
    const result = writeBlueprint({
      rootDir,
      baseRevision: request.baseRevision,
      next: current,
      actor: request.actor,
      type: request.type,
      payload: { ...(request.payload ?? {}), noop: true },
      ...(request.brickTransitionReasons !== undefined
        ? { brickTransitionReasons: request.brickTransitionReasons }
        : {}),
      ...(request.brickBlockedFrom !== undefined ? { brickBlockedFrom: request.brickBlockedFrom } : {}),
      ...(request.now !== undefined ? { now: request.now } : {}),
    });
    return { kind: 'applied', result, destructive: false };
  }

  const needProposal =
    request.forceProposal === true ||
    config.edit_mode === 'proposal-always' ||
    (config.edit_mode === 'proposal-on-breaking' && diff.destructive);

  if (needProposal) {
    const proposal = createProposal({
      rootDir,
      next: candidate,
      baseRevision: current.revision,
      actor: request.actor,
      title: request.proposalTitle ?? summarizeDiffTitle(diff),
      ...(request.proposalNote !== undefined ? { note: request.proposalNote } : {}),
      ...(request.now !== undefined ? { now: request.now } : {}),
    });
    return { kind: 'proposal', proposal, destructive: diff.destructive };
  }

  const result = writeBlueprint({
    rootDir,
    baseRevision: request.baseRevision,
    next: candidate,
    actor: request.actor,
    type: request.type,
    payload: { ...(request.payload ?? {}), changes: diff.changes },
    ...(request.brickTransitionReasons !== undefined
      ? { brickTransitionReasons: request.brickTransitionReasons }
      : {}),
    ...(request.brickBlockedFrom !== undefined ? { brickBlockedFrom: request.brickBlockedFrom } : {}),
    ...(request.now !== undefined ? { now: request.now } : {}),
  });
  return { kind: 'applied', result, destructive: diff.destructive };
}

function summarizeDiffTitle(diff: BlueprintDiff): string {
  const d = diff.destructiveChanges;
  if (d.length === 0) return `Blueprint change (${diff.changes.length} change(s))`;
  return `Destructive blueprint change: ${d.map((c) => c.reason ?? `${c.kind} ${c.entityId}`).join('; ')}`;
}

export interface CreateProposalOptions {
  readonly rootDir: string;
  readonly next: Blueprint;
  readonly baseRevision: number;
  readonly actor: Actor;
  readonly title: string;
  readonly note?: string;
  /** See {@link BlueprintChangeRequest.brickTransitionReasons}. */
  readonly brickTransitionReasons?: Readonly<Record<string, string>>;
  /** See {@link BlueprintChangeRequest.brickBlockedFrom}. */
  readonly brickBlockedFrom?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

/**
 * Persist a new pending Proposal (no blueprint mutation).
 *
 * Runs under the control-plane lock: the `base_revision` CAS check, the `prop-NNNN` id allocation
 * and the `proposal.created` append are one atomic unit, so two concurrent creators cannot mint
 * the same proposal id or the same `seq`. Event-first: the log is appended before the proposal
 * file is written.
 */
export function createProposal(options: CreateProposalOptions): Proposal {
  const rootDir = resolve(options.rootDir);
  return withLock({ dir: controlLockDir(rootDir) }, () => createProposalLocked(rootDir, options));
}

function createProposalLocked(rootDir: string, options: CreateProposalOptions): Proposal {
  const current = readBlueprintYaml(rootDir);
  if (options.baseRevision !== current.revision) {
    const events = readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) });
    throw new BricksError(
      'REVISION_CONFLICT',
      `REVISION_CONFLICT: base_revision ${options.baseRevision} does not match current revision ${current.revision}.`,
      { expected: options.baseRevision, actual: current.revision, changes: summarizeRevisionRange(events, options.baseRevision, current.revision) },
    );
  }

  const candidate = assertValidBlueprint(options.next, { op: 'createProposal' });
  // A Proposal that carries an illegal status move could never be approved; refuse it up front so
  // no unusable proposal file (and no proposal.created event) is ever produced.
  assertBlueprintStatusTransitions(current, candidate, {
    events: readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) }),
    ...(options.brickTransitionReasons !== undefined || options.brickBlockedFrom !== undefined
      ? {
          hints: {
            ...(options.brickTransitionReasons !== undefined ? { reasons: options.brickTransitionReasons } : {}),
            ...(options.brickBlockedFrom !== undefined ? { blockedFrom: options.brickBlockedFrom } : {}),
          },
        }
      : {}),
  });
  const preview = previewProposal(current, candidate);
  const config = readConfig(rootDir);

  mkdirSync(pathIn(rootDir, BRICKS_PATHS.proposals), { recursive: true });
  const seqState = readNextSeq(rootDir);
  const id = formatSeq('prop', seqState.prop);

  const nowIso = (options.now ?? new Date()).toISOString();
  const proposal: Proposal = {
    schema_version: 1,
    id,
    status: 'pending',
    edit_mode: config.edit_mode,
    base_revision: options.baseRevision,
    // `current` is the blueprint `baseRevision` names (CAS-checked above): the exact base the
    // approval check later diffs against to tell stale from conflicting.
    base_snapshot: current,
    created_at: nowIso,
    created_by: options.actor,
    updated_at: nowIso,
    title: options.title,
    ...(options.note !== undefined ? { note: options.note } : {}),
    blueprint: candidate,
    preview,
  };

  // Event-first: the `proposal.created` record is durable before the proposal file exists.
  appendNextEvents(pathIn(rootDir, BRICKS_PATHS.events), [
    {
      actor: options.actor,
      type: 'proposal.created',
      payload: {
        proposal_id: id,
        base_revision: options.baseRevision,
        revision: current.revision,
        edit_mode: config.edit_mode,
        destructive: preview.diff.destructive,
        drifted_bricks: preview.driftedBrickIds,
        invalidated_sibling_mocks: preview.invalidatedSiblingMocks.map((m) => m.siblingId),
      },
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  ]);

  writeProposalFile(rootDir, proposal);

  atomicWriteFileSync(
    pathIn(rootDir, BRICKS_PATHS.nextSeq),
    `${JSON.stringify({ ...seqState, prop: seqState.prop + 1 }, null, 2)}\n`,
  );

  return proposal;
}

export function listProposals(rootDir: string): Proposal[] {
  const dir = pathIn(rootDir, BRICKS_PATHS.proposals);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^prop-\d{4,}\.json$/.test(f))
    .sort()
    .map((f) => readProposalFile(join(dir, f)));
}

export function getProposal(rootDir: string, id: string): Proposal {
  const file = proposalFile(rootDir, id);
  if (!existsSync(file)) {
    throw new BricksError('PROPOSAL_NOT_FOUND', `Proposal "${id}" does not exist.`, { proposalId: id });
  }
  return readProposalFile(file);
}

export interface EditProposalOptions {
  readonly rootDir: string;
  readonly id: string;
  readonly actor: Actor;
  readonly title?: string;
  readonly note?: string;
  /** Replacement candidate blueprint (user fine-tunes the proposal on the canvas). */
  readonly blueprint?: Blueprint;
  /** See {@link BlueprintChangeRequest.brickTransitionReasons}. */
  readonly brickTransitionReasons?: Readonly<Record<string, string>>;
  /** See {@link BlueprintChangeRequest.brickBlockedFrom}. */
  readonly brickBlockedFrom?: Readonly<Record<string, string>>;
  readonly now?: Date;
}

/** Edit a *pending* proposal (user-only; DESIGN.md §5.3 canvas fine-tuning). */
export function editProposal(options: EditProposalOptions): Proposal {
  assertUserActor(options.actor, 'editProposal');
  const rootDir = resolve(options.rootDir);
  return withLock({ dir: controlLockDir(rootDir) }, () => editProposalLocked(rootDir, options));
}

function editProposalLocked(rootDir: string, options: EditProposalOptions): Proposal {
  const existing = getProposal(rootDir, options.id);
  if (existing.status !== 'pending') {
    throw new BricksError('PROPOSAL_NOT_PENDING', `Proposal "${options.id}" is ${existing.status}; only pending proposals can be edited.`, {
      proposalId: options.id,
      status: existing.status,
    });
  }

  const current = readBlueprintYaml(rootDir);
  const next = options.blueprint !== undefined ? assertValidBlueprint(options.blueprint, { op: 'editProposal' }) : existing.blueprint;
  // Editing must not smuggle in an illegal status move that approval would later have to reject.
  assertBlueprintStatusTransitions(current, next, {
    events: readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) }),
    ...(options.brickTransitionReasons !== undefined || options.brickBlockedFrom !== undefined
      ? {
          hints: {
            ...(options.brickTransitionReasons !== undefined ? { reasons: options.brickTransitionReasons } : {}),
            ...(options.brickBlockedFrom !== undefined ? { blockedFrom: options.brickBlockedFrom } : {}),
          },
        }
      : {}),
  });
  const preview = previewProposal(current, next);
  const nowIso = (options.now ?? new Date()).toISOString();

  const updated: Proposal = {
    ...existing,
    title: options.title ?? existing.title,
    ...(options.note !== undefined ? { note: options.note } : {}),
    blueprint: next,
    preview,
    updated_at: nowIso,
  };

  // Event-first, `seq` allocated under the lock.
  appendNextEvents(pathIn(rootDir, BRICKS_PATHS.events), [
    {
      actor: options.actor,
      type: 'proposal.edited',
      payload: { proposal_id: updated.id, revision: current.revision, title: updated.title },
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  ]);
  writeProposalFile(rootDir, updated);

  return updated;
}

/** Reject non-`user` actors (DESIGN.md §4.1 gate #6: approval is a user-only gate). */
export function assertUserActor(actor: Actor, op: string): void {
  if (actor.kind !== 'user') {
    throw new BricksError(
      'UNAUTHORIZED_ACTOR',
      `${op} requires a human user actor (actor.kind === "user"); agents cannot approve, reject or unlock on their own.`,
      { op, actor },
    );
  }
}

export interface DecideProposalOptions {
  readonly rootDir: string;
  readonly id: string;
  readonly actor: Actor;
  /** CAS guard: the revision the approver observed. */
  readonly baseRevision?: number;
  readonly note?: string;
  readonly now?: Date;
}

export interface ApproveProposalResult {
  readonly proposal: Proposal;
  readonly revision: number;
  readonly event: BricksEvent;
  readonly applied: Blueprint;
  /**
   * How far the blueprint moved while the proposal waited. `proposal_base_revision` is when the
   * proposal was created, `applied_on_revision` the revision it actually landed from (so the new
   * revision is `applied_on_revision + 1`). `stale` is `proposal_base_revision !==
   * applied_on_revision`; `base_snapshot: false` means the proposal predates the snapshot check,
   * so no conflict could be *proven* (drift is reported, nothing was silently assumed).
   */
  readonly drift: ProposalDrift;
}

export interface ProposalDrift {
  readonly proposal_base_revision: number;
  readonly applied_on_revision: number;
  readonly drift_span: number;
  readonly stale: boolean;
  readonly base_snapshot: boolean;
}

/**
 * Approve a pending proposal: user-only, re-checks CAS + full validation, atomically applies the
 * candidate (bumping revision), writes `proposal.approved`, and finally marks the file approved.
 *
 * Approving a **breaking contract change** must actually land its consequences (DESIGN.md §3.2):
 * every consumer brick still in `active | ready | integrated` is moved to `drifted`, a
 * `brick.drifted` event is committed for each, and mock-bearing sibling providers are invalidated
 * — all inside the *same* single `writeBlueprint` as `proposal.approved`, so the contract never
 * appears changed while its consumers are still building against it. Zero siblings / siblings
 * without a mock simply contribute nothing.
 *
 * **Which revision the CAS is against** (g-019): the *current* on-disk revision, never
 * `proposal.base_revision`. What the user approves is the proposal's *contents*; land them on top of
 * whatever is current. Guarding the stale-write hazard is not "revision must be unchanged" (that
 * made every proposal un-approvable the moment anything else wrote) but
 * {@link detectProposalConflicts}: an entity the proposal changes must not have been changed or
 * deleted elsewhere in the meantime, otherwise the approval is refused with `PROPOSAL_CONFLICT`
 * naming the exact items, and the user is told to reject and resubmit on top of current. The
 * revision gap itself is reported as a `ProposalDrift` and recorded on the `proposal.approved`
 * event — never swallowed.
 */
export function approveProposal(options: DecideProposalOptions): ApproveProposalResult {
  assertUserActor(options.actor, 'approveProposal');
  const rootDir = resolve(options.rootDir);
  // The approval is one atomic unit: re-read + CAS + blueprint swap + proposal file. The inner
  // write uses the *locked* variant because the filesystem lock is not re-entrant.
  return withLock({ dir: controlLockDir(rootDir) }, () => approveProposalLocked(rootDir, options));
}

function approveProposalLocked(rootDir: string, options: DecideProposalOptions): ApproveProposalResult {
  const proposal = getProposal(rootDir, options.id);
  if (proposal.status !== 'pending') {
    throw new BricksError('PROPOSAL_NOT_PENDING', `Proposal "${options.id}" is ${proposal.status}.`, {
      proposalId: options.id,
      status: proposal.status,
    });
  }

  // Recompute against the *current* on-disk blueprint: the preview stored at creation time can be
  // stale, and approval must reflect what is actually about to land.
  const current = readBlueprintYaml(rootDir);
  // A caller that pins a base revision (e.g. "I looked at revision N") must still be honest: the
  // approval lands on `current`, so a base that is neither the proposal's nor the current revision
  // is a caller mistake, not something to paper over.
  //
  // Note this guard only validates the *input*: `options.baseRevision` is never used as the CAS
  // baseline. Accepting either the proposal's base or the current revision (and refusing anything
  // else) is deliberate — a pin of 1 or 2 is accepted, 3 is refused — because a stale pin is still
  // a legitimate statement ("I knew the blueprint at either of these points"), whereas the write
  // itself is always CAS'd against `current.revision` further down.
  if (
    options.baseRevision !== undefined &&
    options.baseRevision !== current.revision &&
    options.baseRevision !== proposal.base_revision
  ) {
    throw new BricksError(
      'REVISION_CONFLICT',
      `REVISION_CONFLICT: base_revision ${options.baseRevision} is neither the current revision ${current.revision} nor the proposal's base revision ${proposal.base_revision}. Reload the blueprint and approve again.`,
      {
        expected: options.baseRevision,
        actual: current.revision,
        proposalBaseRevision: proposal.base_revision,
        changes: summarizeRevisionRange(
          readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) }),
          Math.min(options.baseRevision, current.revision),
          Math.max(options.baseRevision, current.revision),
        ),
      },
    );
  }

  // The precision check that replaces "revision must be unchanged": refuse only when this
  // proposal would overwrite newer work on the very entities it changes.
  const conflicts = detectProposalConflicts(proposal.base_snapshot ?? null, current, proposal.blueprint);
  if (conflicts.length > 0) {
    throw new BricksError(
      'PROPOSAL_CONFLICT',
      `PROPOSAL_CONFLICT: proposal ${proposal.id} cannot be applied — ${conflicts.length} of its change(s) conflict with work done since revision ${proposal.base_revision}: ${conflicts
        .map((c) => c.message)
        .join(' ')} Reject this proposal and resubmit it on top of the current revision ${current.revision}.`,
      {
        proposalId: proposal.id,
        proposalBaseRevision: proposal.base_revision,
        currentRevision: current.revision,
        conflicts,
      },
    );
  }

  /**
   * Fail-closed on the one case the overwrite check cannot cover.
   *
   * A proposal written before `base_snapshot` existed carries only a full snapshot and no base to
   * diff it against. If the blueprint has not moved, that snapshot *is* the landing and nothing can
   * be lost. If it has moved, applying the snapshot verbatim reverts every entity created since —
   * silent data loss. We refuse rather than guess, and say exactly what to do about it.
   *
   * Criterion 3's "name the conflicting item" deliberately does **not** apply here, and the message
   * says so rather than leaving the user to guess. Nothing on disk can attribute a specific overlap:
   * without the base there is no `base → current` delta to intersect with the proposal's. What the
   * event log *can* prove is how much happened in between, so that is reported as a count and
   * labelled as a count — an honest "N events across M revisions", never a fake itemised blame list.
   */
  if (proposal.base_snapshot === undefined && proposal.base_revision !== current.revision) {
    const range = summarizeRevisionRange(
      readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) }),
      proposal.base_revision,
      current.revision,
    );
    const span = current.revision - proposal.base_revision;
    throw new BricksError(
      'PROPOSAL_CONFLICT',
      `PROPOSAL_CONFLICT: proposal ${proposal.id} was created at revision ${proposal.base_revision} without a creation-time blueprint snapshot, and the blueprint is now at revision ${current.revision}. Applying its snapshot verbatim would revert every change made since revision ${proposal.base_revision}. ${span} revision(s) passed in between and the event log recorded ${range.totalChanges} change(s) in that window, but without a base snapshot the engine cannot compare them one by one: this rejection does not single out any particular entity, because none can be proven to be the one in the way. Reject this proposal and resubmit it on top of the current revision ${current.revision}.`,
      {
        proposalId: proposal.id,
        proposalBaseRevision: proposal.base_revision,
        currentRevision: current.revision,
        reason: 'no_base_snapshot',
        conflicts: [],
        changes: range,
      },
    );
  }

  // What actually lands: the proposal's delta on top of the current blueprint (never the raw
  // snapshot, which would revert everything the outside world added since `base_revision`).
  const landing = landProposalCandidate(proposal.base_snapshot ?? null, current, proposal.blueprint);
  const preview = previewProposal(current, landing);

  const currentBrickById = indexById(current.bricks);
  const candidateBrickById = indexById(landing.bricks);
  const driftedIds: string[] = [];
  for (const brickId of preview.driftedBrickIds) {
    const before = currentBrickById.get(brickId);
    const after = candidateBrickById.get(brickId);
    if (!before || !after) continue;
    // Only bricks the proposal itself did not already move, and only while still driftable.
    if (after.status !== before.status) continue;
    if (!DRIFTABLE_BRICK_STATUSES.includes(after.status)) continue;
    assertBrickTransition({ from: before.status, to: 'drifted' });
    driftedIds.push(brickId);
  }

  const nextBlueprint: Blueprint =
    driftedIds.length === 0
      ? landing
      : {
          ...landing,
          bricks: landing.bricks.map((b) =>
            driftedIds.includes(b.id) ? { ...b, status: 'drifted' as BrickStatus } : b,
          ),
        };

  const breakingContractIds = [...preview.diff.breakingContractIds].sort();
  const invalidatedSiblings = preview.invalidatedSiblingMocks.map((m) => m.siblingId);

  const extraEvents: BlueprintEventSpec[] = driftedIds.sort().map((brickId) => ({
    type: 'brick.drifted' as const,
    payload: { brick_id: brickId, contract_ids: breakingContractIds, cause: 'proposal-approved' },
  }));

  // CAS against what is on disk *now*. The write guard compares "what I read" with "what is there";
  // the proposal's own age is expressed as drift (`proposal_base_revision`), not as a stale base.
  const drift: ProposalDrift = {
    proposal_base_revision: proposal.base_revision,
    applied_on_revision: current.revision,
    drift_span: current.revision - proposal.base_revision,
    stale: proposal.base_revision !== current.revision,
    base_snapshot: proposal.base_snapshot !== undefined,
  };
  const written = writeBlueprintLocked(rootDir, {
    rootDir,
    baseRevision: current.revision,
    next: nextBlueprint,
    actor: options.actor,
    type: 'proposal.approved',
    payload: {
      proposal_id: proposal.id,
      title: proposal.title,
      proposal_base_revision: drift.proposal_base_revision,
      applied_on_revision: drift.applied_on_revision,
      drift_span: drift.drift_span,
      drift: drift.stale,
      drifted_bricks: driftedIds.sort(),
      breaking_contracts: breakingContractIds,
      invalidated_sibling_mocks: invalidatedSiblings,
    },
    ...(extraEvents.length > 0 ? { extraEvents } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const nowIso = (options.now ?? new Date()).toISOString();
  const decided: Proposal = {
    ...proposal,
    status: 'approved',
    updated_at: nowIso,
    decided_at: nowIso,
    decided_by: options.actor,
    ...(options.note !== undefined ? { decision_note: options.note } : {}),
    applied_revision: written.revision,
  };
  writeProposalFile(rootDir, decided);

  return { proposal: decided, revision: written.revision, event: written.event, applied: written.blueprint, drift };
}

export function rejectProposal(options: DecideProposalOptions): Proposal {
  assertUserActor(options.actor, 'rejectProposal');
  const rootDir = resolve(options.rootDir);
  return withLock({ dir: controlLockDir(rootDir) }, () => rejectProposalLocked(rootDir, options));
}

function rejectProposalLocked(rootDir: string, options: DecideProposalOptions): Proposal {
  const proposal = getProposal(rootDir, options.id);
  if (proposal.status !== 'pending') {
    throw new BricksError('PROPOSAL_NOT_PENDING', `Proposal "${options.id}" is ${proposal.status}.`, {
      proposalId: options.id,
      status: proposal.status,
    });
  }
  const current = readBlueprintYaml(rootDir);
  const nowIso = (options.now ?? new Date()).toISOString();
  const decided: Proposal = {
    ...proposal,
    status: 'rejected',
    updated_at: nowIso,
    decided_at: nowIso,
    decided_by: options.actor,
    ...(options.note !== undefined ? { decision_note: options.note } : {}),
  };

  // Event-first, `seq` allocated under the lock.
  appendNextEvents(pathIn(rootDir, BRICKS_PATHS.events), [
    {
      actor: options.actor,
      type: 'proposal.rejected',
      payload: {
        proposal_id: proposal.id,
        revision: current.revision,
        ...(options.note !== undefined ? { note: options.note } : {}),
      },
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  ]);
  writeProposalFile(rootDir, decided);
  return decided;
}

// ---------------------------------------------------------------------------
// Misc local state
// ---------------------------------------------------------------------------

export interface BindingRecord {
  readonly workspace_id: string | null;
  readonly supervisor_session_id: string | null;
  readonly write_guard_unlocked_until: string | null;
  readonly write_guard_unlocked_by: string | null;
}

export interface BindingsFile {
  readonly master_session_id: string | null;
  readonly bricks: Record<string, BindingRecord>;
}

export function readBindings(rootDir: string): BindingsFile {
  // Reads tolerate the pre-g-026 location (so the plugin can still find a bound session while a
  // project awaits migration); writes below are refused until the project is migrated.
  const file = legacyFallback(rootDir, BRICKS_PATHS.bindings);
  if (!existsSync(file)) return { master_session_id: null, bricks: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<BindingsFile>;
    return {
      master_session_id: typeof parsed.master_session_id === 'string' ? parsed.master_session_id : null,
      bricks: typeof parsed.bricks === 'object' && parsed.bricks !== null ? parsed.bricks : {},
    };
  } catch {
    throw new BricksError('INVALID_INPUT', `Corrupt "${BRICKS_PATHS.bindings}".`, { file });
  }
}

/**
 * Persist `bindings.json` (read-modify-write → taken under the control-plane lock).
 * Callers already holding the lock must use {@link writeBindingsLocked}.
 */
export function writeBindings(rootDir: string, bindings: BindingsFile): void {
  assertNotLegacyLayout(rootDir, 'writeBindings');
  withLock({ dir: controlLockDir(rootDir) }, () => writeBindingsLocked(rootDir, bindings));
}

/** Lock-free `bindings.json` write; only for callers that already hold the control-plane lock. */
export function writeBindingsLocked(rootDir: string, bindings: BindingsFile): void {
  assertNotLegacyLayout(rootDir, 'writeBindingsLocked');
  atomicWriteFileSync(pathIn(rootDir, BRICKS_PATHS.bindings), `${JSON.stringify(bindings, null, 2)}\n`);
}

/** Atomically bump the `prop-NNNN` allocator; callers must already hold the control-plane lock. */
export function bumpNextSeqLocked(rootDir: string, next: NextSeqState): void {
  assertNotLegacyLayout(rootDir, 'bumpNextSeqLocked');
  atomicWriteFileSync(pathIn(rootDir, BRICKS_PATHS.nextSeq), `${JSON.stringify(next, null, 2)}\n`);
}

/** Deterministic projection of the whole control plane, rebuilt from the event log. */
export function loadProjection(rootDir: string): ProjectionState {
  return projectEvents(readEvents({ file: pathIn(rootDir, BRICKS_PATHS.events) }));
}

/** Ensure `mocks/<siblingId>/` exists for siblings that declare a mock (on demand, idempotent). */
export function ensureSiblingMockDirs(rootDir: string, blueprint: Blueprint): string[] {
  const created: string[] = [];
  for (const sibling of blueprint.siblings) {
    if (!sibling.mock) continue;
    const dir = pathIn(rootDir, sibling.mock.path);
    if (existsSync(dir)) continue;
    mkdirSync(dir, { recursive: true });
    created.push(sibling.mock.path);
  }
  return created;
}

/** Relative POSIX-style path from rootDir, normalizing separators (used in events/tests). */
export function toRepoPath(rootDir: string, absolutePath: string): string {
  const rel = relative(resolve(rootDir), resolve(absolutePath));
  return rel.split(sep).join('/');
}

/** Remove an empty directory helper (used by tests to exercise edge cases). */
export function removeEmptyDir(dir: string): boolean {
  try {
    rmdirSync(dir);
    return true;
  } catch (err) {
    if (isNodeErrorWithCode(err, 'ENOENT') || isNodeErrorWithCode(err, 'ENOTEMPTY')) return false;
    throw err;
  }
}

export type { BrickStatus, Edge };
