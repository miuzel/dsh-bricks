/**
 * `core/layout.ts` — where a brick's directory lives, and how to move it.
 *
 * ## The rule (g-013 problem 3)
 *
 * A brick's source tree sits under one deterministic, human-readable path:
 *
 * ```
 * <layer-path>/<layer-slug>-<brick-slug>
 * ```
 *
 * where
 *
 * - **`<layer-path>`** is the layer's own path in the blueprint: `L<level>-<slug>`, so a level-1 layer
 *   titled "Base" is `L1-base`. The model's layers are a flat list keyed by `level`, which is what
 *   makes the layer part of the path stable and collision-free (levels are unique by validation).
 * - **`<layer-slug>`** is the layer's own slug again, so the leaf directory carries both the level and
 *   the name: `L1-base/L1-1-db`.
 * - **`<brick-slug>`** is the brick's slugified title, falling back to its id when the title has no
 *   usable characters.
 *
 * Worked example — layer `L1-base > L1-1-db`, brick "database-service":
 *
 * ```
 * L1-base/L1-1-db/database-service
 * ```
 *
 * **Uniqueness is enforced, not assumed.** Two bricks can legitimately share a title (or a title can
 * slugify to nothing and fall back to an id that another brick's title already produced). When a
 * candidate collides with a sibling in the same leaf, a stable numeric suffix is appended
 * (`-2`, `-3`, …) in blueprint order — so the mapping `brick.id → path` stays a bijection for a given
 * blueprint, and re-running the derivation on the same blueprint yields the same paths.
 *
 * **A brick's own `.dsh-graph`, `.dsh-brick`, `.git`, untracked files and anything else inside its
 * directory are the brick's own content.** This module never inventories, filters, or interprets
 * directory contents; {@link moveBrickDirectory} moves the tree as one unit. The project-root control
 * plane (`.dsh-brick/`) lives outside every brick path and is therefore untouched by construction —
 * there is no special case for it, only geometry.
 *
 * @module core/layout
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { BRICKS_DIR, METADATA_DIR, assertValidBlueprint, parseBlueprintYaml, serializeBlueprint } from './storage.ts';
import { appendNextEvents } from './events.ts';

/**
 * The legacy `bricks/` container: the pre-g-026 flat container that both layouts used as a prefix.
 * New projects never create it; it remains the name of the protected container (write guard) and
 * the prefix the migration rewrites.
 */
export const BRICKS_CONTAINER = 'bricks';

/** Reserved metadata roots: a brick directory may never live inside either of them. */
export const RESERVED_ROOT_DIRS: readonly string[] = ['.dsh-bricks', '.dsh-brick', '.dsh-brick-project'];

/**
 * Slugify one path segment.
 *
 * Deterministic and ASCII-only on purpose: a directory name that varies with the locale, the
 * filesystem's normalisation form, or the platform's case folding would make `brick.path` unstable
 * across machines — and `brick.path` is committed to `blueprint.yaml`, so stability is a contract.
 * Non-ASCII letters are folded where `NFKD` can fold them (`é` → `e`) and dropped otherwise; the id
 * fallback keeps the result non-empty.
 */
export function slugifySegment(raw: string, fallback: string): string {
  const folded = raw
    .normalize('NFKD')
    // Strip combining marks produced by NFKD (é → e + ́  →  e).
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  if (folded.length > 0) return folded;
  const fromFallback = fallback
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Last resort: a fixed token. Never return an empty segment (it would collapse a path level).
  return fromFallback.length > 0 ? fromFallback : 'item';
}

/** The minimal layer shape {@link layerPathSegments} needs. */
export interface LayoutLayer {
  readonly id: string;
  readonly level: number;
  readonly title: string;
}

/** The shape of a brick's own path-bearing fields. */
export interface LayoutBrick {
  readonly id: string;
  readonly title: string;
  readonly layer: string;
  readonly path?: string;
}

/** Render one layer's directory segment: `L<level>-<slug>`. */
export function layerPathSegments(layer: LayoutLayer, layersById: ReadonlyMap<string, LayoutLayer>): readonly string[] {
  // `layersById` is kept in the signature so the caller passes one index through the whole
  // derivation; a layer that indexes itself here would silently accept a different view of the map.
  void layersById;
  return [`L${layer.level}-${slugifySegment(layer.title, layer.id)}`];
}

/**
 * The leaf directory of a brick: `L<index>-<layer-slug>-<brick-slug>`.
 *
 * The `L<index>` prefix repeats the layer marker on purpose: once a leaf is nested under
 * `<layer-path>/`, the leaf name alone no longer says which layer it belongs to, and the whole point
 * of the layout is that a path read out of context is still understandable
 * (`L1-base/L1-1-db/database-service`).
 *
 * @param index - the brick's 1-based position among its siblings in blueprint order.
 */
export function brickLeafSegment(layer: LayoutLayer, brick: LayoutBrick, index: number): string {
  return `L${layer.level}-${index}-${slugifySegment(layer.title, layer.id)}-${slugifySegment(brick.title, brick.id)}`;
}

/**
 * Derive the layout path of every brick in one blueprint.
 *
 * Values are keyed by brick id and returned in blueprint order. Collisions inside one leaf are
 * resolved with a `-2`/`-3` suffix in blueprint order, so the result is a stable bijection.
 */
export function deriveBrickPaths(
  bricks: readonly LayoutBrick[],
  layers: readonly LayoutLayer[],
): ReadonlyMap<string, string> {
  const layersById = new Map(layers.map((layer) => [layer.id, layer] as const));
  const used = new Set<string>();
  const out = new Map<string, string>();
  // Per-layer sibling counter: the `L<level>-<n>` prefix is the brick's 1-based position among the
  // bricks of the same layer, in blueprint order.
  const positionInLayer = new Map<string, number>();
  for (const brick of bricks) {
    const layer = layersById.get(brick.layer);
    // A brick pointing at a missing layer is a validation error elsewhere; degrade to its id so the
    // layout never invents a layer that the blueprint does not declare.
    const prefix = layer === undefined ? [] : [...layerPathSegments(layer, layersById)];
    const position = (positionInLayer.get(brick.layer) ?? 0) + 1;
    positionInLayer.set(brick.layer, position);
    const leaf =
      layer === undefined
        ? slugifySegment(brick.id, brick.id)
        : brickLeafSegment(layer, brick, position);
    const base = [...prefix, leaf].join('/');
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    out.set(brick.id, candidate);
  }
  return out;
}

/** Reject a relative path that is not a plain, in-root, single-container layout path. */
function assertLayoutPath(relPath: string, label: string): void {
  if (relPath.trim().length === 0) throw new Error(`${label}: path is empty.`);
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/.test(relPath)) {
    throw new Error(`${label}: path must be relative, got "${relPath}".`);
  }
  const segments = relPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label}: path must not contain empty, "." or ".." segments, got "${relPath}".`);
  }
  // g-026: the brick directory lives at the project root's content namespace; it can never be
  // (or be inside) the metadata root, the control plane or the legacy root awaiting migration.
  const first = segments[0] ?? '';
  if (RESERVED_ROOT_DIRS.includes(first)) {
    throw new Error(`${label}: path must not be inside the dsh-bricks metadata root (${first}/), got "${relPath}".`);
  }
}

/** Compare two repo-relative paths; both are normalised to forward slashes first. */
function normalizeRelative(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/\/+$/g, '');
}

/**
 * Resolve `brick.path` to an absolute directory, refusing anything outside the repo.
 *
 * This is the **single** place every reader (guard, inspector, integrate, pack, provision) should call,
 * so "where is this brick?" cannot drift between subsystems. It does not touch the filesystem.
 */
export function brickDirectoryOf(rootDir: string, brick: LayoutBrick): string {
  const rel = normalizeRelative(brick.path ?? defaultBrickPath(brick.id));
  assertLayoutPath(rel, `brick "${brick.id}".path`);
  const root = resolve(rootDir);
  const absolute = resolve(root, rel);
  if (absolute === root || !absolute.startsWith(root + '/')) {
    throw new Error(`brick "${brick.id}".path escapes the repo: "${rel}".`);
  }
  return absolute;
}

/**
 * The fallback path for a brick whose blueprint entry declares no `path`: `bricks/<id>`.
 *
 * A brick directory always belongs to the **content root** (the project root), so this relative
 * path is joined onto the project root, never onto the metadata root. New projects get a layered
 * path derived from the blueprint ({@link deriveBrickPaths}); the flat fallback exists for bricks
 * that were written before the derivation existed.
 */
export function defaultBrickPath(brickId: string): string {
  return `${BRICKS_CONTAINER}/${brickId}`;
}

/**
 * g-026: does this repo-relative brick path still live in the pre-g-026 flat container?
 *
 * A legacy path is `bricks/<id>` or anything nested under `bricks/`. Such a brick is a candidate
 * for {@link planLegacyMigration} (its directory is moved to the layered layout it derives to).
 */
export function isLegacyBrickPath(relPath: string | undefined): boolean {
  if (relPath === undefined) return true;
  const normalized = normalizeRelative(relPath).replace(/^\/+/, '');
  return normalized === BRICKS_CONTAINER || normalized.startsWith(`${BRICKS_CONTAINER}/`);
}

/** Does `path` lie inside the directory described by repo-relative `relPath`? */
export function isInsideDirectory(path: string, relPath: string): boolean {
  const normalized = normalizeRelative(relPath);
  const candidate = normalizeRelative(path);
  return candidate === normalized || candidate.startsWith(`${normalized}/`);
}

/** The outcome of a successful {@link moveBrickDirectory}. */
export interface DirectoryMoveResult {
  readonly from: string;
  readonly to: string;
}

/**
 * Move a brick's directory from one repo-relative path to another.
 *
 * **All or nothing, and no side effects on refusal.** Every precondition is checked before a single
 * filesystem call, and the move itself is one `rename(2)` (same filesystem), so a refusal — or a
 * platform error — leaves both trees exactly as they were.
 *
 * The directory is moved **as one unit**. Nothing inside it is enumerated, filtered, or rewritten:
 * a `.git`, a nested `.dsh-graph`, untracked files, and symlinks all travel with it untouched. There
 * is deliberately no special case for any of them.
 *
 * @param rootDir - the brick master repo root.
 * @param fromRel - current repo-relative directory of the brick.
 * @param toRel - desired repo-relative directory.
 * @throws when the source is missing, the target exists, either path escapes the repo, or the config
 *   control plane would be entered.
 */
export function moveBrickDirectory(rootDir: string, fromRel: string, toRel: string): DirectoryMoveResult {
  const from = normalizeRelative(fromRel);
  const to = normalizeRelative(toRel);
  assertLayoutPath(from, 'move source');
  assertLayoutPath(to, 'move target');
  if (from === to) throw new Error(`move source and target are the same path "${from}".`);

  // The control plane is the tool's own house: a brick may never be moved into or out of it.
  for (const reserved of RESERVED_ROOT_DIRS) {
    if (to === reserved || to.startsWith(`${reserved}/`)) {
      throw new Error(`move target "${to}" is inside the dsh-bricks control plane (${reserved}/).`);
    }
    if (from === reserved || from.startsWith(`${reserved}/`)) {
      throw new Error(`move source "${from}" is inside the dsh-bricks control plane (${reserved}/).`);
    }
  }

  const root = resolve(rootDir);
  const source = brickDirectoryOf(root, { id: from, title: from, layer: '', path: from });
  const target = brickDirectoryOf(root, { id: to, title: to, layer: '', path: to });

  if (!existsSync(source)) throw new Error(`move source "${from}" does not exist.`);
  if (existsSync(target)) throw new Error(`move target "${to}" already exists.`);
  // A move into a subdirectory of itself would detach the tree from its own root.
  if (target.startsWith(`${source}/`)) throw new Error(`cannot move "${from}" inside itself ("${to}").`);
  // The target's nearest existing ancestor must be a directory: `mkdirSync(recursive)` would throw
  // halfway through otherwise, after the source had already moved. Checked before any mutation.
  const targetParent = dirname(target);
  for (let probe = targetParent; probe !== dirname(probe); probe = dirname(probe)) {
    if (!existsSync(probe)) continue;
    if (!statSync(probe).isDirectory()) {
      throw new Error(`move target parent "${probe}" is not a directory.`);
    }
    break;
  }

  mkdirSync(targetParent, { recursive: true });
  renameSync(source, target);

  // Remove parents that the move emptied, up to (but excluding) the repo root and the `bricks/`
  // container: an empty scaffolded layer directory left behind reads as "something is still here".
  pruneEmptyParents(root, dirname(source));
  return { from, to };
}

/** Remove empty ancestor directories of `dir`, stopping at the repo root. */
function pruneEmptyParents(root: string, dir: string): void {
  let current = dir;
  while (current !== root && current.startsWith(`${root}/`)) {
    try {
      // `rmSync` with `recursive: false` on a directory fails unless it is empty: that is exactly the
      // "only prune when empty" test, without an extra `readdir`.
      rmSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

// ---------------------------------------------------------------------------
// g-026: legacy layout detection and migration
// ---------------------------------------------------------------------------

/** Where the pre-g-026 layout kept its metadata (and its content) inside the project root. */
export const LEGACY_METADATA_DIRNAME = '.dsh-brick-project';

/** One brick whose repo-relative directory changes (or whose blueprint path is rewritten). */
export interface BrickMigrationMove {
  readonly brickId: string;
  readonly from: string;
  readonly to: string;
}

/** What the migration would do (or did) to a project, by top-level item of the legacy root. */
export interface LegacyMigrationPlan {
  readonly rootDir: string;
  readonly legacyRoot: string;
  readonly metadataRoot: string;
  /** Top-level entries of the legacy root that are metadata (moved into `.dsh-bricks/`). */
  readonly metadataEntries: readonly string[];
  /** Top-level entries of the legacy root that are content (moved to the project root). */
  readonly contentEntries: readonly string[];
  /** Top-level entries the migration does not recognise (left in place, reported). */
  readonly unknownEntries: readonly string[];
  /** Brick directories that move from `bricks/<id>` to their layered path. */
  readonly brickMoves: readonly BrickMigrationMove[];
  /** Bricks whose blueprint `path` is rewritten to the derived layout path (no directory move). */
  readonly rewrittenPaths: readonly BrickMigrationMove[];
  /** True when the project is already in the new layout and nothing remains to do. */
  readonly upToDate: boolean;
}

export interface LegacyMigrationOptions {
  readonly rootDir: string;
  readonly actor?: { readonly kind?: string; readonly session_id?: string } | undefined;
  readonly now?: Date | undefined;
  /** Record the migration in the event log (default true). */
  readonly recordEvent?: boolean | undefined;
}

export interface LegacyMigrationResult {
  readonly plan: LegacyMigrationPlan;
  /** `true` when this call performed the migration; `false` when the project was already migrated. */
  readonly migrated: boolean;
  /** `true` when the completed migration left the legacy directory removed. */
  readonly legacyRemoved: boolean;
  /** Non-fatal notes (e.g. a legacy directory that still holds unrecognised files). */
  readonly warnings: readonly string[];
  /** Backup of the legacy root (inside the project), or `null` when nothing was migrated. */
  readonly backupDir: string | null;
}

/**
 * Top-level metadata entries of a pre-g-026 project. Everything under `.dsh-bricks/` in the new
 * layout corresponds one-to-one to these (they lived directly under `.dsh-brick-project/`).
 */
const LEGACY_METADATA_ENTRIES: readonly string[] = [
  'blueprint.yaml',
  'bricks.lock.json',
  '.gitignore',
  'README.md',
  '.dsh-brick',
];

function listEntries(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function pathPresent(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Normalise a repo-relative path the way blueprint paths are stored (forward slashes, no trailing slash). */
function repoRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Work out what the pre-g-026 → g-026 migration does to one project, without touching disk.
 *
 * The legacy layout kept **everything** under `<project>/.dsh-brick-project/`: metadata
 * (`blueprint.yaml`, `bricks.lock.json`, `.dsh-brick/`) mixed with content (`contracts/`, `docs/`,
 * `deploy/`, `integration/`, `scripts/`, `Cargo.toml`, …) and the flat `bricks/<id>` directories.
 * The new layout splits them: metadata moves to `<project>/.dsh-bricks/`, content moves to the
 * project root, and every brick directory moves to the layered path derived from the blueprint.
 *
 * Recognised content is any top-level entry of the legacy root that is not a metadata entry; the
 * legacy root of a hand-maintained project therefore migrates `docs/`, `deploy/`, `Cargo.toml` and
 * friends to the project root without needing a whitelist. A project already in the new layout
 * yields `upToDate: true`.
 */
export function planLegacyMigration(rootDir: string): LegacyMigrationPlan {
  const root = resolve(rootDir);
  const legacyRoot = join(root, LEGACY_METADATA_DIRNAME);
  const metadataRoot = join(root, METADATA_DIR);

  const legacyEntries = listEntries(legacyRoot);
  const metadataEntries = legacyEntries.filter((entry) => LEGACY_METADATA_ENTRIES.includes(entry));
  const brickEntries = legacyEntries.includes('bricks');
  const contentEntries = legacyEntries.filter(
    (entry) => !LEGACY_METADATA_ENTRIES.includes(entry) && entry !== 'bricks',
  );

  const brickMoves: BrickMigrationMove[] = [];
  const rewrittenPaths: BrickMigrationMove[] = [];
  const blueprintFile = join(legacyRoot, 'blueprint.yaml');
  if (pathPresent(blueprintFile)) {
    const blueprint = parseBlueprintYaml(readFileSync(blueprintFile, 'utf8'));
    const derived = deriveBrickPaths(blueprint.bricks, blueprint.layers);
    for (const brick of blueprint.bricks) {
      const target = derived.get(brick.id);
      if (target === undefined) continue;
      const current = repoRel(brick.path ?? defaultBrickPath(brick.id));
      if (current === target) continue;
      const fromAbs = join(legacyRoot, current);
      if (pathPresent(fromAbs)) brickMoves.push({ brickId: brick.id, from: current, to: target });
      else rewrittenPaths.push({ brickId: brick.id, from: current, to: target });
    }
  }

  const upToDate =
    !pathPresent(legacyRoot) && brickMoves.length === 0 && rewrittenPaths.length === 0;

  return {
    rootDir: root,
    legacyRoot,
    metadataRoot,
    metadataEntries,
    contentEntries: brickEntries ? [...contentEntries, BRICKS_CONTAINER] : contentEntries,
    unknownEntries: [],
    brickMoves,
    rewrittenPaths,
    upToDate,
  };
}

/** Recursively copy a directory tree (the pre-migration backup of the legacy root). */
function copyTree(from: string, to: string): void {
  cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
}

/** Remove a directory tree only when it contains nothing but empty directories. */
function removeEmptyTree(dir: string): void {
  if (!pathPresent(dir)) return;
  for (const entry of listEntries(dir)) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) {
      throw new Error(`legacy root still contains "${entry}"`);
    }
    removeEmptyTree(full);
    if (pathPresent(full)) throw new Error(`legacy root still contains "${entry}"`);
  }
  rmdirSync(dir);
}

/**
 * Migrate one project from the pre-g-026 layout to the g-026 layout.
 *
 * Steps, in order — every precondition is checked before the first mutation:
 *
 * 1. move each brick directory from `bricks/<id>` to its layered path (derived from the blueprint);
 * 2. move content top-level entries from the legacy root to the project root;
 * 3. move metadata entries into `.dsh-bricks/`;
 * 4. write the migrated blueprint (`brick.path` → derived layered paths) and append a
 *    `layout.migrated` event (the event log lives in the new metadata root);
 * 5. remove the now-empty legacy root.
 *
 * A failure in any step rolls back every move this call performed (moves replayed in reverse, the
 * blueprint restored from the backup), so the project never stays half-migrated. Re-running on a
 * migrated project is a no-op (`migrated: false`). A full copy of the legacy root is kept at
 * `<project>/.dsh-bricks-backup-<timestamp>/` before any move.
 */
export function migrateLegacyLayout(options: LegacyMigrationOptions): LegacyMigrationResult {
  const root = resolve(options.rootDir);
  const plan = planLegacyMigration(root);
  const warnings: string[] = [];

  if (plan.upToDate || !pathPresent(plan.legacyRoot)) {
    return { plan, migrated: false, legacyRemoved: !pathPresent(plan.legacyRoot), warnings, backupDir: null };
  }

  const legacyRoot = plan.legacyRoot;
  const metadataRoot = plan.metadataRoot;
  const blueprintFile = join(legacyRoot, 'blueprint.yaml');
  if (!pathPresent(blueprintFile)) {
    throw new Error(
      `cannot migrate ${root}: the legacy root ${LEGACY_METADATA_DIRNAME}/ has no blueprint.yaml; ` +
        'refusing to move anything (the project is not a pre-g-026 brick project).',
    );
  }

  // Validate the blueprint before any mutation: a broken blueprint must not be moved around.
  const parsed = assertValidBlueprint(parseBlueprintYaml(readFileSync(blueprintFile, 'utf8')), {
    op: 'migrateLegacyLayout',
  });
  const derived = deriveBrickPaths(parsed.bricks, parsed.layers);

  // A legacy project may already carry the new metadata root's `.dsh-brick/` control plane in
  // `.dsh-bricks/.dsh-brick/` if an earlier partial attempt created it. Only a complete metadata
  // root (a blueprint) is a conflict; a bare control-plane directory is adopted.
  if (pathPresent(join(metadataRoot, 'blueprint.yaml'))) {
    throw new Error(
      `cannot migrate ${root}: "${METADATA_DIR}/blueprint.yaml" already exists beside the legacy root; refusing to merge two metadata roots.`,
    );
  }

  // Conflict checks: destinations must be free; the migration never merges into an existing tree.
  // Destinations that a brick move (or a brick-path rewrite) already claims: the move itself creates
  // the layered parent (`L0-l0/`), so the same directory surfacing as a top-level content entry is
  // expected, not a conflict. Everything else at the project root is a genuine conflict.
  const claimedDestinations = new Set(
    [...plan.brickMoves, ...plan.rewrittenPaths].map((move) => move.to.split('/')[0] ?? ''),
  );
  for (const move of plan.brickMoves) {
    if (pathPresent(join(root, move.to))) {
      throw new Error(
        `cannot migrate ${root}: destination "${move.to}" for brick "${move.brickId}" already exists; refusing to overwrite. Resolve the conflict and retry.`,
      );
    }
  }
  for (const entry of plan.contentEntries) {
    if (entry === BRICKS_CONTAINER) continue;
    if (claimedDestinations.has(entry)) {
      // A top-level directory a brick move is about to create (e.g. `L0-l0/`): move its contents
      // instead of renaming the directory over itself.
      continue;
    }
    if (pathPresent(join(root, entry))) {
      throw new Error(
        `cannot migrate ${root}: content entry "${entry}" already exists at the project root; refusing to overwrite. Resolve the conflict and retry.`,
      );
    }
  }

  // Full backup of the legacy root before any move (inside the project, recognisable name).
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  const backupDir = join(root, `.dsh-bricks-backup-${stamp}`);
  copyTree(legacyRoot, backupDir);

  /** Every move performed so far, for reverse replay on failure. */
  const performed: Array<{ readonly from: string; readonly to: string }> = [];
  const move = (from: string, to: string): void => {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    performed.push({ from, to });
  };
  const rollback = (): void => {
    for (const done of [...performed].reverse()) {
      try {
        mkdirSync(dirname(done.from), { recursive: true });
        renameSync(done.to, done.from);
      } catch (error) {
        warnings.push(
          `rollback could not restore ${done.to} -> ${done.from}: ${error instanceof Error ? error.message : String(error)} (backup: ${backupDir})`,
        );
      }
    }
  };

  let migratedBlueprint: typeof parsed;
  try {
    // 1. bricks/<id> → derived layered path.
    for (const item of plan.brickMoves) {
      move(join(legacyRoot, item.from), join(root, item.to));
    }
    // 2. content entries → project root. A directory a brick move created (a layered parent such
    // as `L0-l0/`) is merged entry-by-entry: the directory exists at the destination, so renaming
    // it over itself would fail with ENOTEMPTY.
    for (const entry of plan.contentEntries) {
      if (entry === BRICKS_CONTAINER) continue; // handled brick-by-brick above
      const from = join(legacyRoot, entry);
      const to = join(root, entry);
      if (claimedDestinations.has(entry) && pathPresent(to)) {
        for (const child of listEntries(from)) move(join(from, child), join(to, child));
        continue;
      }
      move(from, to);
    }
    // 3. metadata entries → .dsh-bricks/. A metadata entry that already sits at the destination
    //    (only possible for the control plane, checked above) is left untouched.
    mkdirSync(metadataRoot, { recursive: true });
    for (const entry of plan.metadataEntries) {
      const target = join(metadataRoot, entry);
      if (pathPresent(target)) continue;
      move(join(legacyRoot, entry), target);
    }

    // 4. rewrite the blueprint: every brick.path becomes the derived layered path.
    migratedBlueprint = {
      ...parsed,
      bricks: parsed.bricks.map((brick) => {
        const target = derived.get(brick.id);
        return target === undefined ? brick : { ...brick, path: target };
      }),
    };
    writeFileSync(join(metadataRoot, 'blueprint.yaml'), serializeBlueprint(migratedBlueprint), 'utf8');
  } catch (error) {
    rollback();
    throw error;
  }

  // 5. record the migration in the event log (now under `.dsh-bricks/.dsh-brick/events.jsonl`).
  if (options.recordEvent !== false) {
    try {
      appendMigratedEvent(metadataRoot, parsed.revision, {
        actor: options.actor ?? { kind: 'system' },
        from: LEGACY_METADATA_DIRNAME,
        to: METADATA_DIR,
        moved: plan.brickMoves.map((m) => ({ brick_id: m.brickId, from: m.from, to: m.to })),
        rewritten: plan.rewrittenPaths.map((m) => ({ brick_id: m.brickId, from: m.from, to: m.to })),
        content: plan.contentEntries,
        now: (options.now ?? new Date()).toISOString(),
      });
    } catch (error) {
      warnings.push(`migration event could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 6. remove the legacy root when nothing is left in it.
  let legacyRemoved = false;
  try {
    removeEmptyTree(legacyRoot);
    legacyRemoved = !pathPresent(legacyRoot);
    if (!legacyRemoved) {
      const left = listEntries(legacyRoot);
      warnings.push(`legacy root not removed; entries remain: ${left.join(', ')}`);
    }
  } catch (error) {
    warnings.push(
      `legacy root not removed (${error instanceof Error ? error.message : String(error)}); its content was moved, inspect and remove it manually.`,
    );
  }

  return { plan, migrated: true, legacyRemoved, warnings, backupDir };
}

/**
 * Append the `layout.migrated` record through the ordinary event log (same `appendNextEvents` the
 * rest of the engine uses: locked, dense `seq`, revision carried from the current blueprint).
 */
function appendMigratedEvent(metadataRoot: string, revision: number, payload: Record<string, unknown>): void {
  const eventsFile = join(metadataRoot, BRICKS_DIR, 'events.jsonl');
  mkdirSync(dirname(eventsFile), { recursive: true });
  appendNextEvents(eventsFile, [
    {
      actor: { kind: 'system' },
      type: 'layout.migrated',
      payload: { revision, ...payload },
      ...(typeof payload['now'] === 'string' ? { now: new Date(payload['now'] as string) } : {}),
    },
  ]);
}
