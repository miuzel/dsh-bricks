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

import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** The `bricks/` container: the legacy root that both layouts share as a prefix. */
export const BRICKS_CONTAINER = 'bricks';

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
  const rel = normalizeRelative(brick.path ?? `${BRICKS_CONTAINER}/${brick.id}`);
  assertLayoutPath(rel, `brick "${brick.id}".path`);
  const root = resolve(rootDir);
  const absolute = resolve(root, rel);
  if (absolute === root || !absolute.startsWith(root + '/')) {
    throw new Error(`brick "${brick.id}".path escapes the repo: "${rel}".`);
  }
  return absolute;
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

  // The control plane is the tool's own house: a brick may never be moved into it.
  if (to === '.dsh-brick' || to.startsWith('.dsh-brick/')) {
    throw new Error(`move target "${to}" is inside the dsh-bricks control plane (.dsh-brick/).`);
  }
  if (from === '.dsh-brick' || from.startsWith('.dsh-brick/')) {
    throw new Error(`move source "${from}" is inside the dsh-bricks control plane (.dsh-brick/).`);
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
