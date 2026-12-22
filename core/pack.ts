/**
 * `.brick.tgz` packaging, the `local-registry` publish adapter and cross-project import
 * (DESIGN.md §8.2, Phase-4 acceptance #3). Pure Node built-ins only; zero third-party imports.
 *
 * **The package** — `brick.yaml`, `contracts/`, `payload/`, `BRICK_GUIDE.md`, `SHA256SUMS`:
 *
 * ```
 * money-core-1.0.0.brick.tgz
 * ├── brick.yaml        # id/version/layer/kind/delivery + exported contracts (frozen spec_hash)
 * ├── contracts/        # the brick's own frozen contract specs, byte-identical to the source
 * ├── payload/          # deterministic build output (`dist-extract`) or a clean `git archive`
 * ├── BRICK_GUIDE.md    # consumer-facing integration guide (kept short: it costs tokens)
 * └── SHA256SUMS        # `<sha256>  <path>` for EVERY member except itself (written last)
 * ```
 *
 * **Three invariants drive the shape of this module:**
 *
 * 1. **Determinism.** Two packs of identical inputs must be byte-identical, or a published
 *    `integrity` would change on every re-pack for no reason. So payload members carry no
 *    timestamps, everything is walked in sorted POSIX-path order, and the archive codec
 *    (`core/archive.ts`) zeroes mtime/uid/gid.
 * 2. **Hash normalization == `computeSpecHash`.** `SHA256SUMS` entries go through the *same*
 *    normalization the trust chain uses (strip one UTF-8 BOM, fold CRLF→LF, hash UTF-8). Packing
 *    and verifying therefore agree bit-for-bit with `spec_hash` in `blueprint.yaml`; a contract's
 *    packaged digest is literally its `spec_hash` body.
 * 3. **Read side is hostile-input territory.** Import re-verifies `SHA256SUMS` against the members,
 *    then cross-checks each imported frozen contract against
 *    `<sha256(SHA256SUMS line)>` inside the `.brick.tgz`, so a registry tree where somebody
 *    replaced *both* the tarball and the sums file (they would agree with each other) is still
 *    refused. `integrity: sha256:<tarball>` is checked the same way.
 *
 * **Publish is split in two on purpose.** {@link publishBrick} pushes; {@link approvePublish} is
 * gated by the engine's `assertUserActor` (hard constraint #6). `BricksService` only ever *stages*
 * a pending request; an Agent has no route to the push. Publishing must never be able to become an
 * agent-driven action merely because the tool and the HTTP route share an implementation.
 *
 * @module core/pack
 */

import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { BricksError } from './errors.ts';
import { defaultBrickPath } from './layout.ts';
import type { Actor } from './events.ts';
import {
  assertUserActor,
  assertValidBlueprint,
  BRICKS_PATHS,
  atomicWriteFileSync,
  pathIn,
  readBlueprintYaml,
  readConfig,
  writeBlueprint,
} from './storage.ts';
import { computeSpecHash, normalizeHash, resolveSpecPath } from './sync.ts';
import { matchExtractGlob } from './integrate.ts';
import { compareSemver, parseSemver } from './semver.ts';
import type { Blueprint, Brick, BrickSourceRegistry, Contract, DeliveryMode } from './model.ts';
import { BRICK_SOURCE_REGISTRIES, DELIVERY_MODES } from './model.ts';
import { encodeTarGz, normalizeMemberPath, readTarGz, type ArchiveMember } from './archive.ts';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The artifact extension every packaged brick carries. */
export const BRICK_PACKAGE_EXTENSION = '.brick.tgz';

/** Members of a package, in the order they are written (and documented in §8.2). */
export const PACKAGE_ENTRIES = {
  manifest: 'brick.yaml',
  contracts: 'contracts',
  payload: 'payload',
  guide: 'BRICK_GUIDE.md',
  sums: 'SHA256SUMS',
} as const;

/** The default `local-registry` root, matching `registry.local_dir` in §4. */
export const DEFAULT_REGISTRY_LOCAL_DIR = '~/.dsh-bricks/registry';

/** Schema version of the `index.json` a `local-registry` root carries. */
export const REGISTRY_INDEX_SCHEMA_VERSION = 1;

/**
 * Publish adapters. Only `local-registry` is implemented in Phase 4; the other two are **declared**
 * extension points so `brick_publish` fails with a precise, stable error instead of "unknown".
 */
export const PUBLISH_ADAPTERS = ['local-registry', 'git-release', 'npm'] as const;
export type PublishAdapter = (typeof PUBLISH_ADAPTERS)[number];

export const IMPLEMENTED_PUBLISH_ADAPTERS: readonly PublishAdapter[] = ['local-registry'];

/**
 * Payload size ceiling. A packaged brick that exceeds this is almost certainly a build accident
 * (a `dist/**` glob that swept in `node_modules`), and publishing it would bloat every consumer.
 */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const MAX_PAYLOAD_FILES = 5000;

// ---------------------------------------------------------------------------
// Path / id safety
// ---------------------------------------------------------------------------

/**
 * A brick id becomes two path segments (`registry/<id>/<version>`), so it must be a plain slug.
 *
 * Applied on both the publish and the import side: an id of `../..` would otherwise let a crafted
 * `brick.yaml` decide where this machine writes.
 */
export function assertPackableBrickId(id: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || id.includes('..')) {
    throw new BricksError('INVALID_INPUT', `Refusing brick id "${id}": expected a lower-case slug [a-z0-9._-].`, { id });
  }
  return id;
}

/** Semantic versions are single path segments too; refuse separators outright. */
export function assertPackableVersion(version: string): string {
  if (version.trim().length === 0 || version.includes('/') || version.includes('\\') || version.includes('..')) {
    throw new BricksError('INVALID_INPUT', `Refusing version "${version}".`, { version });
  }
  return version;
}

/** `~`-aware expansion of the configured `registry.local_dir`. */
export function expandLocalDir(localDir: string, home: string = homedir()): string {
  if (localDir === '~') return home;
  if (localDir.startsWith('~/') || localDir.startsWith(`~${sep}`)) return join(home, localDir.slice(2));
  return resolve(localDir);
}

/** The registry root this project publishes to / imports from. */
export function resolveRegistryRoot(rootDir: string, localDir?: string): string {
  const configured = localDir ?? readConfig(rootDir).registry.local_dir;
  return expandLocalDir(configured);
}

/** `registry/<brick-id>/<version>` — where one published version lives. */
export function registryVersionDir(registryRoot: string, brickId: string, version: string): string {
  return join(registryRoot, assertPackableBrickId(brickId), assertPackableVersion(version));
}

/** The artifact file name for one `<id>@<version>` (also used by the payload size audit). */
export function brickPackageFileName(brickId: string, version: string): string {
  return `${assertPackableBrickId(brickId)}-${assertPackableVersion(version)}${BRICK_PACKAGE_EXTENSION}`;
}

function assertInside(root: string, target: string, label: string): string {
  const rel = relative(resolve(root), resolve(target));
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new BricksError('INVALID_INPUT', `${label} escapes its root.`, { root, target, label });
  }
  return target;
}

// ---------------------------------------------------------------------------
// Hash helpers (mirroring `computeSpecHash` / `hashFile` semantics)
// ---------------------------------------------------------------------------

/** Hash bytes exactly the way `computeSpecHash` hashes a spec file (BOM strip + CRLF fold). */
export function hashBytes(buf: Buffer): string {
  const text = buf.toString('utf8');
  const isText = !buf.includes(0) && Buffer.from(text, 'utf8').equals(buf);
  if (!isText) return createHash('sha256').update(buf).digest('hex');
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n?/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Hash a file with {@link hashBytes}. */
export function hashFileBytes(absolutePath: string): string {
  return hashBytes(readFileSync(absolutePath));
}

export interface SumEntry {
  readonly sha256: string;
  readonly path: string;
}

/** Render `SHA256SUMS` (`<hex>  <path>`, GNU two-space separator, trailing newline). */
export function renderSums(entries: readonly SumEntry[]): string {
  return entries.map((entry) => `${entry.sha256}  ${entry.path}`).join('\n') + '\n';
}

/**
 * Parse `SHA256SUMS`.
 *
 * Strict format on purpose: a line we cannot read is a line we cannot verify, so it is refused
 * rather than skipped (a "skipped" line would be an unverified member riding along for free).
 */
export function parseSums(text: string): SumEntry[] {
  const out: SumEntry[] = [];
  const seen = new Set<string>();
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) continue;
    const match = /^([0-9a-f]{64})(?: {2}|\s\*)(.+)$/.exec(line);
    if (!match) {
      throw new BricksError('INVALID_INPUT', `SHA256SUMS line ${index + 1} is malformed.`, { line, lineNumber: index + 1 });
    }
    const path = normalizeMemberPath(match[2]!);
    if (path === null) {
      throw new BricksError('INVALID_INPUT', `SHA256SUMS line ${index + 1} has an unsafe path.`, {
        line,
        lineNumber: index + 1,
      });
    }
    if (seen.has(path)) {
      throw new BricksError('INVALID_INPUT', `SHA256SUMS lists "${path}" more than once.`, { path });
    }
    seen.add(path);
    out.push({ sha256: match[1]!, path });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deterministic file walking for payloads
// ---------------------------------------------------------------------------

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    entries.sort();
    for (const name of entries) {
      const abs = join(dir, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue; // never followed: a link may point anywhere
      if (st.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (st.isFile()) out.push(relPath);
    }
  };
  if (existsSync(root)) walk(root, '');
  return out.sort();
}

function stripGlobBase(pattern: string): string | null {
  const wildcard = pattern.search(/[*?[{]/);
  if (wildcard === -1) return null;
  const prefix = pattern.slice(0, wildcard);
  const trimmed = prefix.replace(/\/+$/, '');
  return trimmed.length === 0 ? null : trimmed;
}

// ---------------------------------------------------------------------------
// Manifest (`brick.yaml`) — the closed schema lives here; no YAML codec, JSON only
// ---------------------------------------------------------------------------

export interface PackagedContract {
  readonly id: string;
  readonly version: string;
  readonly kind: string;
  readonly spec_path: string;
  /** Body of `sha256:` from `computeSpecHash` at pack time. */
  readonly spec_hash: string;
  readonly packaged_path: string;
  /**
   * The provider's own `verify_cmd`, carried into the manifest so an import can install a working
   * contract verifier instead of an empty string (an empty `verify_cmd` is invalid per the schema).
   */
  readonly verify_cmd?: string;
}

export type PayloadSource = 'build-output' | 'git-archive' | 'materialized';

export interface BrickManifest {
  readonly schema_version: 1;
  readonly id: string;
  /** SemVer of the brick in the blueprint; `local_version` is the manifest's own revision. */
  readonly version: string;
  readonly title: string;
  readonly layer: string;
  readonly kind: 'local' | 'external-published';
  readonly delivery: {
    readonly mode: string;
    readonly build_cmd?: string;
    readonly extract_from?: string;
    readonly mount_to?: string;
  };
  readonly contracts: readonly PackagedContract[];
  readonly payload: {
    readonly source: PayloadSource;
    readonly files: number;
    readonly bytes: number;
    /** Set for `git-archive` payloads: the clean commit the tree was taken from. */
    readonly commit?: string;
  };
  readonly guide: string;
  readonly sums: string;
  readonly local_version: 1;
}

function parseManifest(raw: string): BrickManifest {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    throw new BricksError('INVALID_INPUT', `brick.yaml is not valid JSON: ${(error as Error).message}`, {});
  }
  if (typeof doc !== 'object' || doc === null) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml must be a JSON object.', {});
  }
  const record = doc as Record<string, unknown>;
  const str = (key: string): string => {
    const value = record[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new BricksError('INVALID_INPUT', `brick.yaml field "${key}" must be a non-empty string.`, { key });
    }
    return value;
  };
  if (record['schema_version'] !== REGISTRY_INDEX_SCHEMA_VERSION) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml schema_version must be 1.', {
      schema_version: record['schema_version'],
    });
  }
  const deliveryRaw = record['delivery'];
  if (typeof deliveryRaw !== 'object' || deliveryRaw === null) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "delivery" must be an object.', {});
  }
  const delivery = deliveryRaw as Record<string, unknown>;
  const optional = (obj: Record<string, unknown>, key: string): string | undefined =>
    typeof obj[key] === 'string' ? (obj[key] as string) : undefined;
  if (typeof delivery['mode'] !== 'string' || delivery['mode'].length === 0) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "delivery.mode" must be a non-empty string.', {});
  }
  const rawContracts = record['contracts'];
  if (!Array.isArray(rawContracts)) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "contracts" must be an array.', {});
  }
  const contracts: PackagedContract[] = rawContracts.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BricksError('INVALID_INPUT', `brick.yaml contracts[${index}] must be an object.`, { index });
    }
    const c = entry as Record<string, unknown>;
    const field = (key: string): string => {
      const value = c[key];
      if (typeof value !== 'string' || value.length === 0) {
        throw new BricksError('INVALID_INPUT', `brick.yaml contracts[${index}].${key} must be a non-empty string.`, {
          index,
          key,
        });
      }
      return value;
    };
    return {
      id: field('id'),
      version: field('version'),
      kind: field('kind'),
      spec_path: field('spec_path'),
      spec_hash: normalizeHash(field('spec_hash')),
      packaged_path: field('packaged_path'),
      ...(optional(c, 'verify_cmd') !== undefined ? { verify_cmd: optional(c, 'verify_cmd')! } : {}),
    };
  });
  const payloadRaw = record['payload'];
  if (typeof payloadRaw !== 'object' || payloadRaw === null) {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "payload" must be an object.', {});
  }
  const payload = payloadRaw as Record<string, unknown>;
  const source = payload['source'];
  if (source !== 'build-output' && source !== 'git-archive' && source !== 'materialized') {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "payload.source" is not a known source.', { source });
  }
  const kind = record['kind'];
  if (kind !== 'local' && kind !== 'external-published') {
    throw new BricksError('INVALID_INPUT', 'brick.yaml field "kind" must be local | external-published.', { kind });
  }
  return {
    schema_version: 1,
    id: assertPackableBrickId(str('id')),
    version: assertPackableVersion(str('version')),
    title: str('title'),
    layer: str('layer'),
    kind,
    delivery: {
      mode: delivery['mode'] as string,
      ...(optional(delivery, 'build_cmd') !== undefined ? { build_cmd: optional(delivery, 'build_cmd')! } : {}),
      ...(optional(delivery, 'extract_from') !== undefined ? { extract_from: optional(delivery, 'extract_from')! } : {}),
      ...(optional(delivery, 'mount_to') !== undefined ? { mount_to: optional(delivery, 'mount_to')! } : {}),
    },
    contracts,
    payload: {
      source,
      files: typeof payload['files'] === 'number' ? payload['files'] : 0,
      bytes: typeof payload['bytes'] === 'number' ? payload['bytes'] : 0,
      ...(optional(payload, 'commit') !== undefined ? { commit: optional(payload, 'commit')! } : {}),
    },
    guide: str('guide'),
    sums: str('sums'),
    local_version: 1,
  };
}

// ---------------------------------------------------------------------------
// Pack
// ---------------------------------------------------------------------------

export interface PackOptions {
  readonly rootDir: string;
  readonly brickId: string;
  /** Build a `dist-extract` payload before packaging (default: true). */
  readonly build?: boolean;
  /** Where the `.brick.tgz` is written. Must stay inside `rootDir` (or be absolute under it). */
  readonly outDir?: string;
  /** Require every contract to be frozen (default: true — an unfrozen contract cannot be consumed). */
  readonly requireFrozen?: boolean;
  readonly now?: Date;
}

export interface PackResult {
  readonly ok: true;
  readonly brickId: string;
  readonly version: string;
  readonly artifactPath: string;
  /** Relative to `rootDir`, POSIX separators (this is what events and reports carry). */
  readonly artifactRelPath: string;
  /** `sha256:<hex>` of the `.brick.tgz` bytes — the blueprint `source.integrity`. */
  readonly artifactSha256: string;
  readonly tarballSha256: string;
  readonly sizeBytes: number;
  readonly members: readonly string[];
  readonly sums: readonly SumEntry[];
  readonly contracts: readonly PackagedContract[];
  readonly payload: BrickManifest['payload'];
  readonly manifest: BrickManifest;
  /** True when the brick left `ready|integrated` for the terminal `published` state. */
  readonly transitionedToPublished: boolean;
}

/** `published` is terminal in §3.1 and is reached *by* publishing, so the pack is that step. */
const PACKABLE_STATUSES: readonly Brick['status'][] = ['ready', 'integrated'];

function findBrick(blueprint: Blueprint, brickId: string): Brick {
  const brick = blueprint.bricks.find((b) => b.id === brickId);
  if (!brick) throw new BricksError('INVALID_INPUT', `Unknown brick "${brickId}".`, { brickId });
  return brick;
}

function gitHead(dir: string): string | null {
  const result = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  if (result.error || (result.status ?? 1) !== 0) return null;
  return result.stdout.trim() || null;
}

function gitIsClean(dir: string): { readonly clean: boolean; readonly dirty: readonly string[] } {
  const result = spawnSync('git', ['-C', dir, 'status', '--porcelain'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
  if (result.error || (result.status ?? 1) !== 0) return { clean: false, dirty: ['<git status failed>'] };
  const dirty = result.stdout.split('\n').filter((line) => line.length > 0);
  return { clean: dirty.length === 0, dirty };
}

interface PayloadPlan {
  readonly members: readonly ArchiveMember[];
  readonly source: PayloadSource;
  readonly commit?: string;
}

/**
 * Build the `payload/` members for one brick.
 *
 * - `git-archive` → `git archive` of the clean `HEAD`, minus `.git` (timestamps dropped: the codec
 *   already ignores them, and taking them out of the tree keeps the payload a pure function of
 *   commit content);
 * - everything else → run `build_cmd` when asked, then copy the `extract_from` match set with the
 *   glob's literal base stripped (the same rule `brick_integrate` uses, so a consumer's mounted
 *   layout is what the publisher tested);
 * - `external-published` → its contracted files, read from where they are already mounted.
 */
function planPayload(rootDir: string, brick: Brick, build: boolean): PayloadPlan {
  const sourceDir =
    brick.kind === 'local'
      ? resolveInsideRoot(rootDir, brick.path ?? defaultBrickPath(brick.id), `brick "${brick.id}".path`)
      : resolveInsideRoot(
          rootDir,
          brick.delivery?.mount_to ?? '',
          `brick "${brick.id}".delivery.mount_to`,
        );

  if (!existsSync(sourceDir)) {
    throw new BricksError('VALIDATION_FAILED', `Brick "${brick.id}" has no source tree at "${sourceDir}".`, {
      brickId: brick.id,
      sourceDir,
    });
  }

  const members: ArchiveMember[] = [];
  let payloadSource: PayloadSource = 'build-output';

  if (brick.kind === 'external-published') {
    payloadSource = 'materialized';
    for (const rel of walkFiles(sourceDir)) {
      if (rel === '.git' || rel.startsWith('.git/')) continue;
      if (rel === 'integration/package-lock.json') continue;
      const abs = join(sourceDir, rel);
      const st = statSync(abs);
      members.push({
        path: `${PACKAGE_ENTRIES.payload}/${rel}`,
        data: readFileSync(abs),
        ...((st.mode & 0o111) !== 0 ? { executable: true } : {}),
      });
    }
  } else if (brick.delivery?.mode === 'git-archive') {
    const status = gitIsClean(sourceDir);
    if (!status.clean) {
      throw new BricksError(
        'VALIDATION_FAILED',
        `Brick "${brick.id}" has ${status.dirty.length} uncommitted change(s); pack from a clean commit so the payload is reproducible.`,
        { brickId: brick.id, dirty: status.dirty.slice(0, 10) },
      );
    }
    const archivePath = `${sourceDir}.brick-pack.tar`;
    rmSync(archivePath, { force: true });
    const written = spawnSync('git', ['-C', sourceDir, 'archive', '--format=tar', `--output=${archivePath}`, 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000,
    });
    if (written.error || (written.status ?? 1) !== 0) {
      rmSync(archivePath, { force: true });
      throw new BricksError('GIT_UNAVAILABLE', `git archive failed for brick "${brick.id}": ${String(written.stderr ?? '').trim()}`, {
        brickId: brick.id,
      });
    }
    try {
      payloadSource = 'git-archive';
      for (const rel of readTarTree(archivePath)) {
        if (rel === '.git' || rel.startsWith('.git/')) continue;
        members.push({
          path: `${PACKAGE_ENTRIES.payload}/${rel}`,
          data: readMemberFromTar(archivePath, rel),
        });
      }
    } finally {
      rmSync(archivePath, { force: true });
    }
    const commit = gitHead(sourceDir);
    if (commit === null) {
      throw new BricksError('GIT_UNAVAILABLE', `Brick "${brick.id}" has no resolvable HEAD.`, { brickId: brick.id });
    }
    return finishPayloadPlan(members, payloadSource, commit);
  } else {
    if (build && typeof brick.delivery?.build_cmd === 'string' && brick.delivery.build_cmd.length > 0) {
      const built = spawnSync('sh', ['-c', brick.delivery.build_cmd], {
        cwd: sourceDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 600_000,
        env: { ...process.env },
      });
      if (built.error || (built.status ?? 1) !== 0) {
        throw new BricksError('VALIDATION_FAILED', `build_cmd failed for brick "${brick.id}" (exit ${built.status}).`, {
          brickId: brick.id,
          build_cmd: brick.delivery.build_cmd,
          exitCode: built.status,
          stderr: String(built.stderr ?? '').slice(-4000),
        });
      }
    }
    const pattern = brick.delivery?.extract_from ?? 'dist/**';
    const base = stripGlobBase(pattern);
    const matched = walkFiles(sourceDir).filter((rel) => matchExtractGlob(pattern, rel));
    if (matched.length === 0) {
      throw new BricksError(
        'VALIDATION_FAILED',
        `extract_from "${pattern}" matched no files in brick "${brick.id}"; there is nothing to package.`,
        { brickId: brick.id, extract_from: pattern },
      );
    }
    for (const rel of matched) {
      const outRel = base !== null && rel.startsWith(`${base}/`) ? rel.slice(base.length + 1) : rel;
      if (normalizeMemberPath(outRel) === null) continue;
      const abs = join(sourceDir, rel);
      const st = statSync(abs);
      members.push({
        path: `${PACKAGE_ENTRIES.payload}/${outRel}`,
        data: readFileSync(abs),
        ...((st.mode & 0o111) !== 0 ? { executable: true } : {}),
      });
    }
  }
  return finishPayloadPlan(members, payloadSource);
}

function finishPayloadPlan(members: ArchiveMember[], source: PayloadSource, commit?: string): PayloadPlan {
  if (members.length === 0) {
    throw new BricksError('VALIDATION_FAILED', 'The payload is empty; a brick with no files must not be published.', {});
  }
  if (members.length > MAX_PAYLOAD_FILES) {
    throw new BricksError('VALIDATION_FAILED', `Payload has ${members.length} files (limit ${MAX_PAYLOAD_FILES}).`, {
      files: members.length,
    });
  }
  const bytes = members.reduce((sum, member) => sum + member.data.length, 0);
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new BricksError('VALIDATION_FAILED', `Payload is ${bytes} bytes (limit ${MAX_PAYLOAD_BYTES}).`, { bytes });
  }
  const sorted = [...members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { members: sorted.map((m) => ({ ...m, path: m.path.slice(PACKAGE_ENTRIES.payload.length + 1) })), source, ...(commit !== undefined ? { commit } : {}) };
}

function resolveInsideRoot(rootDir: string, relPath: string, label: string): string {
  if (relPath.trim().length === 0) {
    throw new BricksError('INVALID_INPUT', `${label} is empty.`, { label });
  }
  return assertInside(rootDir, pathIn(rootDir, relPath), label);
}

/** Read the member list of a plain tar (used for `git archive --format=tar` output). */
function readTarTree(tarPath: string): string[] {
  const buf = readFileSync(tarPath);
  const out: string[] = [];
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const nameLen = header.subarray(0, 100).indexOf(0);
    const name = header.subarray(0, nameLen === -1 ? 100 : nameLen).toString('utf8');
    const prefixLen = header.subarray(345, 500).indexOf(0);
    const prefix = header.subarray(345, 345 + (prefixLen === -1 ? 155 : prefixLen)).toString('utf8');
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    offset += 512;
    if (typeflag === '0' || typeflag === '\0') out.push(prefix.length > 0 ? `${prefix}/${name}` : name);
    offset += size + (size % 512 === 0 ? 0 : 512 - (size % 512));
  }
  return out;
}

/** Pull one member's bytes out of a plain tar (only used for `git archive` output). */
function readMemberFromTar(tarPath: string, want: string): Buffer {
  const buf = readFileSync(tarPath);
  let offset = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const nameLen = header.subarray(0, 100).indexOf(0);
    const name = header.subarray(0, nameLen === -1 ? 100 : nameLen).toString('utf8');
    const prefixLen = header.subarray(345, 500).indexOf(0);
    const prefix = header.subarray(345, 345 + (prefixLen === -1 ? 155 : prefixLen)).toString('utf8');
    const sizeText = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeText.length === 0 ? 0 : Number.parseInt(sizeText, 8);
    const full = prefix.length > 0 ? `${prefix}/${name}` : name;
    offset += 512;
    if (full === want) return Buffer.from(buf.subarray(offset, offset + size));
    offset += size + (size % 512 === 0 ? 0 : 512 - (size % 512));
  }
  throw new BricksError('INVALID_INPUT', `git archive output is missing "${want}".`, { want });
}

/** Render `BRICK_GUIDE.md`: the consumer-facing half of §8.2, kept information-dense. */
export function renderBrickGuide(input: {
  readonly brick: Brick;
  readonly contracts: readonly PackagedContract[];
  readonly manifest: BrickManifest;
}): string {
  const { brick, contracts, manifest } = input;
  const lines: string[] = [
    `# ${brick.title} (${brick.id}@${brick.version})`,
    '',
    `External published brick from the \`local-registry\`. Layer \`${brick.layer}\`, delivery \`${brick.delivery?.mode ?? 'n/a'}\`.`,
    '',
    '## How to consume it',
    '',
    `1. \`brick_import_brick\` with \`{ brick_id: "${brick.id}", version: "${brick.version}" }\` in the consuming Structure.`,
    `2. The engine verifies \`SHA256SUMS\`, imports the frozen contracts below, and creates a read-only`,
    `   \`kind: external-published\` node in layer \`${brick.layer}\`.`,
    `3. Other local bricks connect to that node with an edge whose \`version_range\` satisfies the contract.`,
    '',
    '## Mounted shape',
    '',
    `- \`payload/\` is materialized at \`${brick.delivery?.mount_to ?? `integration/vendor/${brick.id}`}\` by \`brick_integrate\`.`,
    `- mode \`${manifest.delivery.mode}\`${manifest.delivery.extract_from !== undefined ? `, extract_from \`${manifest.delivery.extract_from}\`` : ''}.`,
    '',
    '## Contracts (frozen)',
    '',
  ];
  if (contracts.length === 0) {
    lines.push('- none: this brick exports no contract, so no consumer may depend on it.');
  } else {
    lines.push('| contract | version | kind | spec | spec_hash |', '| --- | --- | --- | --- | --- |');
    for (const contract of contracts) {
      lines.push(`| \`${contract.id}\` | ${contract.version} | ${contract.kind} | \`${contract.packaged_path}\` | \`sha256:${contract.spec_hash}\` |`);
    }
  }
  lines.push(
    '',
    '## Do not',
    '',
    '- Do not edit the imported node or its contracts: the node is read-only by engine policy.',
    '- Do not change `source.integrity`; re-import instead, so verification runs again.',
    '',
  );
  return lines.join('\n');
}

/**
 * Atomic write for **binary** payloads (`.brick.tgz`, spec bytes).
 *
 * `storage.atomicWriteFileSync` is UTF-8-only, and re-encoding a gzip image as text is precisely how
 * an artifact silently stops verifying. Same temp-file + rename discipline, raw bytes.
 */
function atomicWriteBinarySync(targetPath: string, content: Buffer): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.bin`);
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o644 });
    renameSync(tmp, targetPath);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // cleanup is best effort; the caller still sees the original error
    }
    throw error;
  }
}

/**
 * Pack one brick into a deterministic `.brick.tgz`.
 *
 * Side effects: builds a `dist-extract` payload when asked and writes the artifact. It does **not**
 * touch the blueprint — {@link publishBrick}/{@link importBrick} own those transitions, so a pack
 * that is never published leaves the structure exactly as it was.
 */
export function packBrick(options: PackOptions): PackResult {
  const rootDir = resolve(options.rootDir);
  assertPackableBrickId(options.brickId);
  const blueprint = readBlueprintYaml(rootDir);
  const brick = findBrick(blueprint, options.brickId);

  // A **local** brick must be `ready|integrated` to be published for the first time; once it is
  // `published` it may be re-packed to republish the same version (the artifact is deterministic, so
  // a republish is a registry refresh, not a new release). `external-published` bricks are already
  // somebody else's artifact: they are never ours to publish, so they are refused outright.
  const firstPublish = PACKABLE_STATUSES.includes(brick.status);
  const republish = brick.status === 'published';
  if (brick.kind !== 'local') {
    throw new BricksError(
      'INVALID_TRANSITION',
      `brick "${brick.id}" is kind="external-published"; an imported node is published by its producer, not by this Structure.`,
      { brickId: brick.id, kind: brick.kind, status: brick.status },
    );
  }
  if (!firstPublish && !republish) {
    throw new BricksError(
      'INVALID_TRANSITION',
      `brick "${brick.id}" has status "${brick.status}"; publishing requires ${PACKABLE_STATUSES.join(' | ')}.`,
      { brickId: brick.id, status: brick.status, packable: PACKABLE_STATUSES },
    );
  }

  // Only `kind: local` reaches this point, so a brick's contracts are simply the ones it provides.
  const contracts = blueprint.contracts.filter((c) => c.provider === brick.id);
  const requireFrozen = options.requireFrozen !== false;
  const packagedContracts: PackagedContract[] = [];
  const members: ArchiveMember[] = [];

  for (const contract of contracts) {
    if (requireFrozen && contract.status !== 'frozen') {
      throw new BricksError(
        'CONTRACT_NOT_FROZEN',
        `contract "${contract.id}" is ${contract.status}; freeze it before packaging so consumers can verify its hash.`,
        { contractId: contract.id, status: contract.status },
      );
    }
    const specAbs = resolveSpecPath(rootDir, contract.spec_path);
    if (specAbs === null) {
      throw new BricksError('VALIDATION_FAILED', `contract "${contract.id}" spec "${contract.spec_path}" is missing.`, {
        contractId: contract.id,
        spec_path: contract.spec_path,
      });
    }
    const specBytes = readFileSync(specAbs);
    const specHash = computeSpecHash(specAbs);
    const packagedPath = `${PACKAGE_ENTRIES.contracts}/${contract.id.replace(/[^A-Za-z0-9._-]/g, '__')}__spec${specExtension(contract.spec_path)}`;
    members.push({ path: packagedPath, data: specBytes });
    packagedContracts.push({
      id: contract.id,
      version: contract.version,
      kind: contract.kind,
      spec_path: contract.spec_path,
      spec_hash: normalizeHash(specHash),
      packaged_path: packagedPath,
      ...(contract.verify_cmd !== undefined && contract.verify_cmd.length > 0 ? { verify_cmd: contract.verify_cmd } : {}),
    });
  }

  const plan = planPayload(rootDir, brick, options.build !== false);
  const payloadBytes = plan.members.reduce((sum, m) => sum + m.data.length, 0);
  for (const member of plan.members) {
    members.push({ path: `${PACKAGE_ENTRIES.payload}/${member.path}`, data: member.data, ...(member.executable === true ? { executable: true as const } : {}) });
  }

  const delivery = brick.delivery;
  const manifest: BrickManifest = {
    schema_version: 1,
    id: brick.id,
    version: brick.version,
    title: brick.title,
    layer: brick.layer,
    kind: brick.kind,
    delivery: {
      mode: delivery?.mode ?? 'git-archive',
      ...(delivery?.build_cmd !== undefined ? { build_cmd: delivery.build_cmd } : {}),
      ...(delivery?.extract_from !== undefined ? { extract_from: delivery.extract_from } : {}),
      ...(delivery?.mount_to !== undefined ? { mount_to: delivery.mount_to } : {}),
    },
    contracts: packagedContracts,
    payload: {
      source: plan.source,
      files: plan.members.length,
      bytes: payloadBytes,
      ...(plan.commit !== undefined ? { commit: plan.commit } : {}),
    },
    guide: PACKAGE_ENTRIES.guide,
    sums: PACKAGE_ENTRIES.sums,
    local_version: 1,
  };

  members.push({ path: PACKAGE_ENTRIES.manifest, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8') });
  members.push({
    path: PACKAGE_ENTRIES.guide,
    data: Buffer.from(renderBrickGuide({ brick, contracts: packagedContracts, manifest }), 'utf8'),
  });

  // SHA256SUMS covers every member but itself, in sorted path order.
  const sorted = [...members].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sums: SumEntry[] = sorted.map((member) => ({ sha256: hashBytes(member.data), path: member.path }));
  sorted.push({ path: PACKAGE_ENTRIES.sums, data: Buffer.from(renderSums(sums), 'utf8') });

  const tarball = encodeTarGz(sorted);
  const fileName = brickPackageFileName(brick.id, brick.version);
  const outDir = options.outDir ?? join(BRICKS_PATHS.control, 'packages');
  const outAbs = isAbsolute(outDir) ? outDir : pathIn(rootDir, outDir);
  assertInside(rootDir, outAbs, 'pack outDir');
  mkdirSync(outAbs, { recursive: true });
  const artifactPath = join(outAbs, fileName);
  atomicWriteBinarySync(artifactPath, Buffer.from(tarball));

  const artifactSha256 = `sha256:${createHash('sha256').update(tarball).digest('hex')}`;
  return {
    ok: true,
    brickId: brick.id,
    version: brick.version,
    artifactPath,
    artifactRelPath: toPosix(relative(rootDir, artifactPath)),
    artifactSha256,
    tarballSha256: artifactSha256.slice('sha256:'.length),
    sizeBytes: tarball.length,
    members: sorted.map((m) => m.path),
    sums,
    contracts: packagedContracts,
    payload: manifest.payload,
    manifest,
    transitionedToPublished: firstPublish,
  };
}

function specExtension(specPath: string): string {
  const match = /\.[A-Za-z0-9]+$/.exec(specPath);
  return match ? match[0] : '.md';
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

// ---------------------------------------------------------------------------
// Registry read side
// ---------------------------------------------------------------------------

export interface RegistryEntry {
  /** `payload/` content digest, computed by unpacking and hashing members. */
  readonly artifact_sha256: string;
  readonly tarball_sha256: string;
  readonly size_bytes: number;
  readonly contracts: readonly { readonly id: string; readonly version: string; readonly spec_path: string; readonly spec_hash: string; readonly packaged_path: string }[];
  readonly published_at: string;
}

export interface RegistryIndex {
  readonly schema_version: 1;
  readonly registry: 'local-registry';
  readonly brick_id: string;
  readonly versions: Readonly<Record<string, RegistryEntry>>;
}

export interface VerifiedPackage {
  readonly tarball: Buffer;
  readonly tarballSha256: string;
  readonly manifest: BrickManifest;
  readonly sums: readonly SumEntry[];
  /** Member path → bytes. */
  readonly members: ReadonlyMap<string, Buffer>;
  /** Members whose stored mode has any execute bit (preserved on import). */
  readonly executableMembers: ReadonlySet<string>;
  readonly payloadSha256: string;
}

/**
 * Verify a `.brick.tgz`: decode it, require the mandated members, and re-hash every member against
 * `SHA256SUMS`.
 *
 * Every failure is `CONTRACT_HASH_MISMATCH` (tampered / incomplete / inconsistent) or
 * `INVALID_INPUT` (not a package at all), never a silent partial success.
 */
export function verifyBrickPackage(tarball: Buffer): VerifiedPackage {
  const { files } = readTarGz(tarball);
  const members = new Map<string, Buffer>();
  const executableMembers = new Set<string>();
  for (const file of files) {
    members.set(file.path, file.data);
    if (file.executable === true) executableMembers.add(file.path);
  }

  const sumsRaw = members.get(PACKAGE_ENTRIES.sums);
  if (sumsRaw === undefined) {
    throw new BricksError('CONTRACT_HASH_MISMATCH', 'Package has no SHA256SUMS; refusing an unverifiable artifact.', {});
  }
  const manifestRaw = members.get(PACKAGE_ENTRIES.manifest);
  if (manifestRaw === undefined) {
    throw new BricksError('INVALID_INPUT', 'Package has no brick.yaml.', {});
  }
  for (const required of [PACKAGE_ENTRIES.guide]) {
    if (!members.has(required)) {
      throw new BricksError('INVALID_INPUT', `Package has no ${required}.`, { missing: required });
    }
  }

  const sums = parseSums(sumsRaw.toString('utf8'));
  const listed = new Set(sums.map((entry) => entry.path));
  if (listed.has(PACKAGE_ENTRIES.sums)) {
    throw new BricksError('CONTRACT_HASH_MISMATCH', 'SHA256SUMS must not list itself.', {});
  }
  for (const memberPath of members.keys()) {
    if (memberPath === PACKAGE_ENTRIES.sums) continue;
    if (!listed.has(memberPath)) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `Package member "${memberPath}" is not covered by SHA256SUMS.`, {
        member: memberPath,
      });
    }
  }
  for (const entry of sums) {
    const data = members.get(entry.path);
    if (data === undefined) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `SHA256SUMS lists "${entry.path}" but the package does not contain it.`, {
        member: entry.path,
      });
    }
    const actual = hashBytes(data);
    if (actual !== entry.sha256) {
      throw new BricksError(
        'CONTRACT_HASH_MISMATCH',
        `SHA256SUMS mismatch for "${entry.path}": expected ${entry.sha256}, got ${actual}.`,
        { member: entry.path, expected: entry.sha256, actual },
      );
    }
  }

  const manifest = parseManifest(manifestRaw.toString('utf8'));
  const payloadFiles = [...members.keys()].filter((p) => p.startsWith(`${PACKAGE_ENTRIES.payload}/`));
  if (payloadFiles.length === 0) {
    throw new BricksError('INVALID_INPUT', 'Package has an empty payload/.', {});
  }
  // The manifest is metadata; the packaged contracts must be exactly what it declares.
  const declared = new Set(manifest.contracts.map((c) => c.packaged_path));
  for (const memberPath of members.keys()) {
    if (!memberPath.startsWith(`${PACKAGE_ENTRIES.contracts}/`)) continue;
    if (!declared.has(memberPath)) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `Undeclared contract member "${memberPath}".`, { member: memberPath });
    }
  }
  for (const contract of manifest.contracts) {
    const data = members.get(contract.packaged_path);
    if (data === undefined) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `manifest declares "${contract.packaged_path}" but it is absent.`, {
        member: contract.packaged_path,
      });
    }
    const actual = normalizeHash(`sha256:${hashBytes(data)}`);
    if (actual !== contract.spec_hash) {
      throw new BricksError(
        'CONTRACT_HASH_MISMATCH',
        `contract "${contract.id}" spec_hash does not match its packaged spec.`,
        { contractId: contract.id, expected: contract.spec_hash, actual },
      );
    }
  }

  const payloadSha256 = `sha256:${createHash('sha256')
    .update(
      payloadFiles
        .sort()
        .map((p) => `${p}\0${hashBytes(members.get(p)!)}`)
        .join('\n'),
    )
    .digest('hex')}`;

  return {
    tarball,
    tarballSha256: createHash('sha256').update(tarball).digest('hex'),
    manifest,
    sums,
    members,
    executableMembers,
    payloadSha256,
  };
}

export function readRegistryIndex(registryRoot: string, brickId: string): RegistryIndex | null {
  const file = join(registryRoot, assertPackableBrickId(brickId), 'index.json');
  if (!existsSync(file)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new BricksError('INVALID_INPUT', `registry index for "${brickId}" is not valid JSON.`, {
      file,
      error: (error as Error).message,
    });
  }
  const record = doc as Record<string, unknown>;
  if (typeof record !== 'object' || record === null || typeof record['versions'] !== 'object' || record['versions'] === null) {
    throw new BricksError('INVALID_INPUT', `registry index for "${brickId}" is malformed.`, { file });
  }
  return {
    schema_version: REGISTRY_INDEX_SCHEMA_VERSION,
    registry: 'local-registry',
    brick_id: brickId,
    versions: record['versions'] as Record<string, RegistryEntry>,
  };
}

export interface RegistryListResult {
  readonly registryRoot: string;
  readonly bricks: readonly {
    readonly brickId: string;
    readonly versions: readonly string[];
  }[];
}

/** List every `<brick-id>@<version>` the registry root currently holds. */
export function listRegistry(registryRoot: string): RegistryListResult {
  if (!existsSync(registryRoot)) return { registryRoot, bricks: [] };
  const bricks: { brickId: string; versions: string[] }[] = [];
  for (const name of readdirSync(registryRoot).sort()) {
    const dir = join(registryRoot, name);
    let st;
    try {
      st = statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const versions = readdirSync(dir)
      .filter((entry) => {
        try {
          return statSync(join(dir, entry)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
    if (versions.length > 0) bricks.push({ brickId: name, versions });
  }
  return { registryRoot, bricks };
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

/**
 * Publish adapters as a table. `local-registry` is implemented; the other two entries exist so the
 * extension points are visible in one place (DESIGN.md §8.2) and fail with a stable error.
 */
export interface PublishPushInput {
  readonly kind: 'local-registry';
  readonly registryRoot: string;
  readonly package: VerifiedPackage;
  readonly tarball: Buffer;
  readonly publishedAt: string;
}

export function assertImplementedAdapter(adapter: string): asserts adapter is PublishAdapter {
  if (!(PUBLISH_ADAPTERS as readonly string[]).includes(adapter)) {
    throw new BricksError('INVALID_INPUT', `Unknown publish adapter "${adapter}".`, {
      adapter,
      supported: PUBLISH_ADAPTERS,
    });
  }
  if (!(IMPLEMENTED_PUBLISH_ADAPTERS as readonly string[]).includes(adapter)) {
    throw new BricksError(
      'INVALID_INPUT',
      `publish adapter "${adapter}" is a reserved extension point and is not implemented yet; use local-registry.`,
      { adapter, implemented: IMPLEMENTED_PUBLISH_ADAPTERS },
    );
  }
}

/** The name a `.brick.tgz` is stored under inside `<registry>/<id>/<version>/`. */
function packageNameInRegistry(packageRef: VerifiedPackage): string {
  return `${packageRef.manifest.id}-${packageRef.manifest.version}${BRICK_PACKAGE_EXTENSION}`;
}

/**
 * Push a verified package into `local-registry` (write side, **no** actor gate).
 *
 * Layout (§8.2): `<root>/<brick-id>/<version>/` holds `.brick.tgz`, the unpacked `brick.yaml`, the
 * unpacked `contracts/`, and the parent `<root>/<brick-id>/index.json` lists every version. A
 * version directory is staged and renamed into place, so a reader never sees a half-written
 * version (and a re-publish of the same `<id>@<version>` replaces it atomically).
 */
export function pushToLocalRegistry(input: PublishPushInput): { readonly versionDir: string; readonly indexFile: string; readonly packageFile: string } {
  const registryRoot = resolve(input.registryRoot);
  const brickId = assertPackableBrickId(input.package.manifest.id);
  const version = assertPackableVersion(input.package.manifest.version);
  const versionDir = registryVersionDir(registryRoot, brickId, version);
  const brickDir = join(registryRoot, brickId);
  mkdirSync(brickDir, { recursive: true });

  const staging = join(brickDir, `.staging-${version}-${process.pid}-${Date.now()}`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    const packageFile = join(staging, packageNameInRegistry(input.package));
    writeFileSync(packageFile, input.tarball);
    const manifestBytes = input.package.members.get(PACKAGE_ENTRIES.manifest)!;
    writeFileSync(join(staging, PACKAGE_ENTRIES.manifest), Buffer.from(manifestBytes));
    for (const contract of input.package.manifest.contracts) {
      const data = input.package.members.get(contract.packaged_path);
      if (data === undefined) continue;
      const target = join(staging, contract.packaged_path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, Buffer.from(data));
    }
    rmSync(versionDir, { recursive: true, force: true });
    mkdirSync(dirname(versionDir), { recursive: true });
    renameSync(staging, versionDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }

  const existing = readRegistryIndex(registryRoot, brickId);
  const entry: RegistryEntry = {
    artifact_sha256: input.package.payloadSha256,
    tarball_sha256: input.package.tarballSha256,
    size_bytes: input.tarball.length,
    contracts: input.package.manifest.contracts.map((c) => ({
      id: c.id,
      version: c.version,
      spec_path: c.spec_path,
      spec_hash: c.spec_hash,
      packaged_path: c.packaged_path,
    })),
    published_at: input.publishedAt,
  };
  const index: RegistryIndex = {
    schema_version: REGISTRY_INDEX_SCHEMA_VERSION,
    registry: 'local-registry',
    brick_id: brickId,
    versions: { ...(existing?.versions ?? {}), [version]: entry },
  };
  const indexFile = join(brickDir, 'index.json');
  atomicWriteFileSync(indexFile, `${JSON.stringify(index, null, 2)}\n`);
  return { versionDir, indexFile, packageFile: join(versionDir, packageNameInRegistry(input.package)) };
}


export interface PublishOptions {
  readonly rootDir: string;
  readonly brickId: string;
  /** Adapter to push with (default `local-registry`). */
  readonly registry?: PublishAdapter;
  /** Registry root override (default: `registry.local_dir` from config, `~`-expanded). */
  readonly localDir?: string;
  readonly actor: Actor;
  readonly build?: boolean;
  readonly now?: Date;
}

export interface PublishResult {
  readonly ok: true;
  readonly brickId: string;
  readonly version: string;
  readonly registry: PublishAdapter;
  readonly ref: string;
  readonly integrity: string;
  readonly registryRoot: string;
  readonly versionDir: string;
  readonly packageFile: string;
  readonly indexFile: string;
  /** `sha256:<hex>` of the pushed tarball — the same shape `source.integrity` uses. */
  readonly artifactSha256: string;
  /** Bare hex digest (what `index.json` stores). */
  readonly tarballSha256: string;
  readonly revision: number;
  readonly publishRequestId: number | null;
}

/**
 * Commit one publication: the `brick.published` event **and** (when the brick is still local) the
 * promotion to the terminal `published` status, in one atomic unit.
 *
 * Goes through `writeBlueprint` rather than hand-rolling "append event, then rewrite the file":
 * that helper appends the event batch and swaps `blueprint.yaml` under the same lock, and stamps
 * every event with the revision that actually lands. A hand-rolled version silently wrote events
 * carrying the *previous* revision, which is precisely the drift `payload.revision` exists to
 * catch.
 *
 * The transition also emits its own `brick.transition` event, so the log records both "this brick
 * published" and "the blueprint moved ready → published" — one fact, two levels of detail.
 */
function recordPublication(
  rootDir: string,
  brickId: string,
  promote: boolean,
  payload: Readonly<Record<string, unknown>>,
  actor: Actor,
  now: Date,
): number {
  const current = readBlueprintYaml(rootDir);
  const next: Blueprint = promote
    ? {
        ...current,
        bricks: current.bricks.map((b) => (b.id === brickId ? { ...b, status: 'published' as const } : b)),
      }
    : current;
  const written = writeBlueprint({
    rootDir,
    baseRevision: current.revision,
    next,
    actor,
    type: 'brick.published',
    payload: { brick_id: brickId, ...payload },
    now,
  });
  return written.revision;
}

/**
 * **Push** a packaged brick to the registry. Callers must have gone through the User-Only gate
 * (hard constraint #6); use {@link approvePublish} for the gated entry point.
 */
export function publishBrick(options: PublishOptions): PublishResult {
  const rootDir = resolve(options.rootDir);
  const adapter = options.registry ?? 'local-registry';
  assertImplementedAdapter(adapter);
  const registryRoot = resolveRegistryRoot(rootDir, options.localDir);
  const now = options.now ?? new Date();

  const packed = packBrick({
    rootDir,
    brickId: options.brickId,
    ...(options.build !== undefined ? { build: options.build } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  const tarball = readFileSync(packed.artifactPath);
  const verified = verifyBrickPackage(tarball);
  const pushed = pushToLocalRegistry({
    kind: 'local-registry',
    registryRoot,
    package: verified,
    tarball,
    publishedAt: now.toISOString(),
  });

  const ref = `${verified.manifest.id}@${verified.manifest.version}`;
  const revision = recordPublication(
    rootDir,
    packed.brickId,
    packed.transitionedToPublished,
    {
      brick_id: packed.brickId,
      version: packed.version,
      registry: adapter,
      ref,
      integrity: packed.artifactSha256,
      version_dir: toPosix(relative(rootDir, pushed.versionDir)),
      size_bytes: packed.sizeBytes,
      ...(packed.transitionedToPublished ? {} : { republished: true }),
    },
    options.actor,
    now,
  );

  return {
    ok: true,
    brickId: packed.brickId,
    version: packed.version,
    registry: adapter,
    ref,
    integrity: packed.artifactSha256,
    registryRoot,
    versionDir: pushed.versionDir,
    packageFile: pushed.packageFile,
    indexFile: pushed.indexFile,
    artifactSha256: packed.artifactSha256,
    tarballSha256: packed.tarballSha256,
    revision,
    publishRequestId: null,
  };
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface ImportOptions {
  readonly rootDir: string;
  readonly brickId: string;
  readonly version?: string;
  /** Expected `sha256:<tarball>`; when given it must match what the registry holds. */
  readonly integrity?: string;
  readonly layer: string;
  /**
   * Lifecycle status of the created node. `active` is the default (it can be dispatched against
   * immediately); `published` says the artifact is an already-released one, which is what
   * `brick_integrate` requires of the node it mounts.
   */
  readonly initialStatus?: 'proposed' | 'active' | 'published';
  /** Registry root override (default: `registry.local_dir`, `~`-expanded). */
  readonly localDir?: string;
  readonly actor: Actor;
  readonly now?: Date;
}

export interface ImportResult {
  readonly ok: true;
  readonly brickId: string;
  readonly version: string;
  readonly registry: 'local-registry';
  readonly ref: string;
  readonly integrity: string;
  readonly layer: string;
  readonly status: string;
  readonly revision: number;
  readonly contracts: readonly {
    readonly id: string;
    readonly version: string;
    readonly spec_path: string;
    readonly spec_hash: string;
  }[];
  readonly payload: { readonly source: PayloadSource; readonly files: number; readonly bytes: number; readonly bytesSha256: string };
  readonly mountTo: string;
  readonly readOnly: true;
}

/**
 * Resolve `<brick-id>@<version>` from the registry and verify it end to end.
 *
 * When `version` is omitted the index's highest SemVer is chosen by `compareSemver` from
 * `core/semver.ts`, so "latest" means exactly what SemVer 2.0.0 §11 says — including that a release
 * (`1.0.0`) outranks its own prereleases (`1.0.0-rc.1`). See {@link highestVersion}.
 */
function resolveRegistryPackage(
  registryRoot: string,
  brickId: string,
  version: string | undefined,
  integrity: string | undefined,
): { readonly pkg: VerifiedPackage; readonly version: string; readonly entry: RegistryEntry } {
  const index = readRegistryIndex(registryRoot, brickId);
  if (index === null) {
    throw new BricksError('INVALID_INPUT', `local-registry has no brick "${brickId}" under ${registryRoot}.`, {
      brickId,
      registryRoot,
    });
  }
  const versions = Object.keys(index.versions);
  if (versions.length === 0) {
    throw new BricksError('INVALID_INPUT', `local-registry holds no version of "${brickId}".`, { brickId });
  }
  const chosen = version ?? highestVersion(versions);
  const entry = index.versions[chosen];
  if (entry === undefined) {
    throw new BricksError('INVALID_INPUT', `local-registry has no "${brickId}@${chosen}".`, {
      brickId,
      version: chosen,
      available: versions,
    });
  }
  const versionDir = registryVersionDir(registryRoot, brickId, chosen);
  const packageFile = join(versionDir, `${brickId}-${chosen}${BRICK_PACKAGE_EXTENSION}`);
  if (!existsSync(packageFile)) {
    throw new BricksError('INVALID_INPUT', `registry entry "${brickId}@${chosen}" is missing its .brick.tgz.`, {
      brickId,
      version: chosen,
      packageFile,
    });
  }
  const tarball = readFileSync(packageFile);
  // Everything about a registry artifact is untrusted. A decode failure is *also* a verification
  // failure (a damaged or hand-edited package), so it is reported as CONTRACT_HASH_MISMATCH rather
  // than leaking an INVALID_INPUT that a caller could mistake for "I passed bad arguments".
  let pkg: VerifiedPackage;
  try {
    pkg = verifyBrickPackage(tarball);
  } catch (error) {
    if (error instanceof BricksError && error.code === 'CONTRACT_HASH_MISMATCH') throw error;
    throw new BricksError(
      'CONTRACT_HASH_MISMATCH',
      `registry artifact for "${brickId}@${version}" could not be verified: ${(error as Error).message}`,
      { brickId, version, packageFile, cause: (error as Error).message },
    );
  }

  // The index is a claim; the tarball is the evidence. Both must be about the same identity.
  if (pkg.manifest.id !== brickId || pkg.manifest.version !== chosen) {
    throw new BricksError('CONTRACT_HASH_MISMATCH', `registry entry "${brickId}@${chosen}" contains "${pkg.manifest.id}@${pkg.manifest.version}".`, {
      brickId,
      version: chosen,
      manifest: `${pkg.manifest.id}@${pkg.manifest.version}`,
    });
  }
  if (pkg.tarballSha256 !== entry.tarball_sha256) {
    throw new BricksError('CONTRACT_HASH_MISMATCH', `registry index tarball_sha256 disagrees with the packaged bytes for "${brickId}@${chosen}".`, {
      expected: entry.tarball_sha256,
      actual: pkg.tarballSha256,
    });
  }
  if (integrity !== undefined && normalizeHash(integrity) !== pkg.tarballSha256) {
    throw new BricksError('CONTRACT_HASH_MISMATCH', `source.integrity for "${brickId}@${chosen}" does not match the registry artifact.`, {
      expected: normalizeHash(integrity),
      actual: pkg.tarballSha256,
    });
  }
  // Cross-check the unpacked contract copies in the registry tree against the packaged members:
  // a registry where both the tarball and the sums file were replaced still fails here.
  for (const contract of pkg.manifest.contracts) {
    const unpackedPath = join(versionDir, contract.packaged_path);
    if (!existsSync(unpackedPath)) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `registry copy of "${contract.packaged_path}" is missing.`, {
        contractId: contract.id,
        unpackedPath,
      });
    }
    const actual = normalizeHash(`sha256:${hashFileBytes(unpackedPath)}`);
    if (actual !== contract.spec_hash) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `registry copy of "${contract.id}" does not match the packaged spec_hash.`, {
        contractId: contract.id,
        expected: contract.spec_hash,
        actual,
      });
    }
  }
  return { pkg, version: chosen, entry };
}

/**
 * Highest version among a registry index's keys, by SemVer 2.0.0 §11 precedence.
 *
 * `compareSemver` (not a homegrown numeric-segment walk) is the authority: it is the one comparison
 * the rest of the engine uses, and it is what makes `1.0.0` outrank `1.0.0-rc.1` and
 * `1.0.0-rc.2` outrank `1.0.0-rc.10`-style numeric prerelease identifiers correctly. A legacy
 * index may still hold keys that are not valid SemVer; those sort **below** every valid version and
 * among themselves by plain string order, so the choice stays total and deterministic instead of
 * throwing on data the engine cannot re-derive.
 */
function highestVersion(versions: readonly string[]): string {
  let best = versions[0]!;
  for (const candidate of versions.slice(1)) {
    if (compareRegistryVersions(candidate, best) > 0) best = candidate;
  }
  return best;
}

function compareRegistryVersions(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left !== null && right !== null) return compareSemver(left, right);
  if (left !== null) return 1; // a real version always beats a legacy key
  if (right !== null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Import `<brick-id>@<version>` from `local-registry` into this Structure.
 *
 * Verifies the package, copies the frozen contracts into `contracts/`, materializes the payload
 * at `delivery.mount_to`, and creates a **read-only** `kind: external-published` node. The node's
 * `status` is `active` by default so the importing Master can dispatch supervisors against it
 * without a second status dance (`external-published` nodes have no sub-repo, so none of the
 * sub-repo lifecycle steps apply to them).
 */
export function importBrick(options: ImportOptions): ImportResult {
  const rootDir = resolve(options.rootDir);
  assertPackableBrickId(options.brickId);
  const registryRoot = resolveRegistryRoot(rootDir, options.localDir);
  const now = options.now ?? new Date();
  const { pkg, version } = resolveRegistryPackage(registryRoot, options.brickId, options.version, options.integrity);

  const blueprint = readBlueprintYaml(rootDir);
  const existing = blueprint.bricks.find((b) => b.id === options.brickId);
  if (existing !== undefined && existing.kind === 'external-published' && existing.source?.registry === 'local-registry') {
    if (existing.source.ref === `${options.brickId}@${version}` || existing.version === version) {
      throw new BricksError('INVALID_INPUT', `brick "${options.brickId}" is already imported at ${existing.version}.`, {
        brickId: options.brickId,
        version,
        current: existing.version,
      });
    }
    throw new BricksError('INVALID_INPUT', `brick "${options.brickId}" is already imported at ${existing.version}; importing a different version in place is not supported.`, {
      brickId: options.brickId,
      version,
      current: existing.version,
    });
  }
  if (existing !== undefined && existing.kind === 'local') {
    throw new BricksError('INVALID_INPUT', `brick "${options.brickId}" already exists as a local brick; an external import would shadow real code.`, {
      brickId: options.brickId,
    });
  }
  const layer = blueprint.layers.find((l) => l.id === options.layer);
  if (layer === undefined) {
    throw new BricksError('INVALID_INPUT', `unknown layer "${options.layer}".`, {
      layer: options.layer,
      available: blueprint.layers.map((l) => l.id),
    });
  }

  const mountTo = pkg.manifest.delivery.mount_to ?? `${BRICKS_PATHS.integration}/vendor/${pkg.manifest.id}`;
  const mountAbs = assertInside(rootDir, pathIn(rootDir, mountTo), `imported brick "${pkg.manifest.id}" mount_to`);

  // ---- 1. contracts: byte-identical copy at the packaged path --------------------------------
  const importedContracts: Contract[] = [];
  const importedSpecs: string[] = [];
  const contractWrites: { readonly abs: string; readonly data: Buffer }[] = [];
  for (const packaged of pkg.manifest.contracts) {
    const data = pkg.members.get(packaged.packaged_path)!;
    const targetRel = packaged.spec_path;
    const targetAbs = assertInside(rootDir, pathIn(rootDir, targetRel), `contract "${packaged.id}" spec_path`);
    // Compare *normalized* digests (the trust chain is prefix-insensitive) but store the prefixed
    // form, which is what `freezeContract`/`computeSpecHash` write. Writing the bare digest here
    // would make an imported contract subtly different from a locally frozen one.
    const hash = normalizeHash(`sha256:${hashBytes(data)}`);
    if (hash !== packaged.spec_hash) {
      throw new BricksError('CONTRACT_HASH_MISMATCH', `contract "${packaged.id}" fails its spec_hash before import.`, {
        contractId: packaged.id,
        expected: packaged.spec_hash,
        actual: hash,
      });
    }
    const clash = blueprint.contracts.find((c) => c.id === packaged.id);
    if (clash !== undefined) {
      throw new BricksError('INVALID_INPUT', `contract "${packaged.id}" already exists in this Structure.`, {
        contractId: packaged.id,
        provider: clash.provider,
      });
    }
    const pathClash = blueprint.contracts.find((c) => c.spec_path === targetRel);
    if (pathClash !== undefined) {
      throw new BricksError('INVALID_INPUT', `contract spec_path "${targetRel}" is already used by "${pathClash.id}".`, {
        contractId: packaged.id,
        spec_path: targetRel,
      });
    }
    contractWrites.push({ abs: targetAbs, data });
    importedSpecs.push(targetRel);
    importedContracts.push({
      id: packaged.id,
      provider: pkg.manifest.id,
      version: packaged.version,
      kind: packaged.kind as Contract['kind'],
      spec_path: targetRel,
      ...(packaged.verify_cmd !== undefined ? { verify_cmd: packaged.verify_cmd } : {}),
      status: 'frozen',
      spec_hash: `sha256:${hash}`,
    });
  }

  // ---- 2. payload: materialized where `brick_integrate` expects it ---------------------------
  const payloadWrites: { readonly abs: string; readonly data: Buffer; readonly executable: boolean }[] = [];
  let payloadBytes = 0;
  for (const [memberPath, data] of pkg.members) {
    if (!memberPath.startsWith(`${PACKAGE_ENTRIES.payload}/`)) continue;
    const rel = memberPath.slice(PACKAGE_ENTRIES.payload.length + 1);
    if (normalizeMemberPath(rel) === null) {
      throw new BricksError('INVALID_INPUT', `payload member "${rel}" is not a safe path.`, { member: memberPath });
    }
    const abs = assertInside(mountAbs, join(mountAbs, rel), 'payload member');
    payloadWrites.push({ abs, data: Buffer.from(data), executable: pkg.executableMembers.has(memberPath) });
    payloadBytes += data.length;
  }
  if (payloadWrites.length === 0) {
    throw new BricksError('INVALID_INPUT', `package "${options.brickId}@${version}" has an empty payload.`, {});
  }

  const ref = `${pkg.manifest.id}@${version}`;
  const next: Blueprint = {
    ...blueprint,
    // `writeBlueprint` stamps the committed revision; this value is never used.
    revision: blueprint.revision + 1,
    bricks: [
      ...blueprint.bricks,
      {
        id: pkg.manifest.id,
        title: pkg.manifest.title,
        description: `Imported from local-registry as ${ref}; read-only external-published node.`,
        layer: options.layer,
        kind: 'external-published',
        source: {
          registry: 'local-registry',
          ref,
          integrity: `sha256:${pkg.tarballSha256}`,
          imported_contract_specs: importedSpecs,
          payload_sha256: pkg.payloadSha256,
        },
        version,
        status: options.initialStatus ?? 'active',
        delivery: {
          mode: toDeliveryMode(pkg.manifest.delivery.mode),
          ...(pkg.manifest.delivery.extract_from !== undefined
            ? { extract_from: pkg.manifest.delivery.extract_from }
            : {}),
          mount_to: mountTo,
        },
      },
    ],
    contracts: [...blueprint.contracts, ...importedContracts],
  };

  // ---- 3. validate BEFORE anything is written ------------------------------------------------
  assertValidBlueprint(next, { op: 'importBrick', brickId: pkg.manifest.id });

  // ---- 4. commit: contracts + payload first, so the blueprint never references a missing mount --
  for (const write of contractWrites) {
    mkdirSync(dirname(write.abs), { recursive: true });
    atomicWriteBinarySync(write.abs, write.data);
  }
  materializePayloadTree(mountAbs, payloadWrites);

  // The blueprint swap and its `brick.imported` event are **one** commit (extraEvents ride inside
  // `writeBlueprint`), so a reader can never see the node without the event that explains it.
  const written = writeBlueprint({
    rootDir,
    baseRevision: blueprint.revision,
    next,
    actor: options.actor,
    type: 'contract.defined',
    payload: { brick_id: pkg.manifest.id, ref, op: 'import_brick' },
    extraEvents: [
      {
        type: 'brick.imported',
        payload: {
          brick_id: pkg.manifest.id,
          version,
          registry: 'local-registry',
          ref,
          integrity: `sha256:${pkg.tarballSha256}`,
          layer: options.layer,
          mount_to: mountTo,
          contracts: importedContracts.map((c) => ({ id: c.id, spec_hash: c.spec_hash })),
          payload_sha256: pkg.payloadSha256,
        },
      },
    ],
    now,
  });
  const revision = written.revision;

  return {
    ok: true,
    brickId: pkg.manifest.id,
    version,
    registry: 'local-registry',
    ref,
    integrity: `sha256:${pkg.tarballSha256}`,
    layer: options.layer,
    status: options.initialStatus ?? 'active',
    revision,
    contracts: importedContracts.map((c) => ({
      id: c.id,
      version: c.version,
      spec_path: c.spec_path,
      spec_hash: c.spec_hash ?? '',
    })),
    payload: {
      source: pkg.manifest.payload.source,
      files: payloadWrites.length,
      bytes: payloadBytes,
      bytesSha256: pkg.payloadSha256,
    },
    mountTo,
    readOnly: true,
  };
}

/** Validate the manifest's delivery mode against the closed set rather than casting blindly. */
function toDeliveryMode(mode: string): DeliveryMode {
  if ((DELIVERY_MODES as readonly string[]).includes(mode)) return mode as DeliveryMode;
  throw new BricksError('INVALID_INPUT', `packaged delivery.mode "${mode}" is not a supported delivery mode.`, {
    mode,
    supported: DELIVERY_MODES,
  });
}

// ---------------------------------------------------------------------------
// Read-only protection for `external-published` nodes
// ---------------------------------------------------------------------------

/**
 * Replace the payload tree at `mountAbs` with exactly `writes`, without ever exposing a half-written
 * mount.
 *
 * The previous shape — `rmSync(mountAbs)` followed by a stream of `writeFileSync` — was **not**
 * atomic: a crash (or a full disk) between the two left the consumer with a mount that the freshly
 * committed blueprint already references, and a concurrent reader could observe a partially
 * materialized payload. It is now materialized into a sibling temp directory and swapped in by
 * rename:
 *
 * 1. stage every file under `<parent>/.<mount>.import-<pid>-<rand>/` (same filesystem as the mount,
 *    so `rename` is atomic and never crosses a device);
 * 2. if the mount does not exist yet — the normal first-import case — `rename(tmp, mountAbs)` puts
 *    it in place in one step;
 * 3. if a mount already exists (re-import after a manual cleanup, which the blueprint does not
 *    forbid), move the old one aside, move the new one in, then delete the old one. The window is
 *    two renames rather than a full delete-then-rewrite, and a failure moves the old tree back.
 *
 * **Known limit**: a nested `mount_to` (one brick's mount inside another's) would be carried along
 * when its parent is moved aside. `mount_to` validation forbids absolute paths and `..` but does not
 * forbid nesting, so this is not an invariant the code may rely on. The risk is bounded — an
 * `external-published` mount is a read-only payload copy, `brick_integrate` re-materializes every
 * `delivery` brick anyway, and nesting such mounts is not a supported layout — and it is strictly
 * narrower than the previous unconditional `rmSync`, which destroyed nested content outright.
 */
function materializePayloadTree(
  mountAbs: string,
  writes: readonly { readonly abs: string; readonly data: Buffer; readonly executable: boolean }[],
): void {
  const parent = dirname(mountAbs);
  mkdirSync(parent, { recursive: true });
  const tmp = join(parent, `.${basename(mountAbs)}.import-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    for (const write of writes) {
      // `write.abs` was built with `join(mountAbs, rel)`; rebasing keeps the same relative layout.
      const rel = relative(mountAbs, write.abs);
      const staged = join(tmp, rel);
      mkdirSync(dirname(staged), { recursive: true });
      writeFileSync(staged, write.data, { mode: write.executable ? 0o755 : 0o644 });
    }
    if (!existsSync(mountAbs)) {
      renameSync(tmp, mountAbs);
      return;
    }
    const previous = join(parent, `.${basename(mountAbs)}.previous-${process.pid}-${randomBytes(6).toString('hex')}`);
    renameSync(mountAbs, previous);
    try {
      renameSync(tmp, mountAbs);
    } catch (error) {
      renameSync(previous, mountAbs); // put the old mount back: the blueprint still points at it
      throw error;
    }
    rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Which fields of an imported node are frozen.
 *
 * The node is a *reference* to a published artifact: `source`, `kind`, `version` and the imported
 * contracts are the published identity and must not be rewritten locally, because doing so would
 * silently repoint a dependency without re-running verification. Everything a consumer legitimately
 * chooses (`title`, `description`, `layer`, `delivery`, `status`) stays editable — that is what
 * makes the node usable rather than inert.
 */
export const EXTERNAL_PUBLISHED_FROZEN_FIELDS: readonly (keyof Brick)[] = [
  'id',
  'kind',
  'source',
  'version',
] as const;

export interface ReadOnlyViolation {
  readonly brickId: string;
  readonly field: string;
  readonly message: string;
}

/**
 * Diff two bricks and report the frozen fields that changed.
 *
 * Returns an empty list for local bricks: the read-only rule is about imported nodes only.
 */
export function findReadOnlyViolations(before: Brick, after: Brick): readonly ReadOnlyViolation[] {
  if (before.kind !== 'external-published') return [];
  const violations: ReadOnlyViolation[] = [];
  for (const field of EXTERNAL_PUBLISHED_FROZEN_FIELDS) {
    const left = JSON.stringify(before[field] ?? null);
    const right = JSON.stringify(after[field] ?? null);
    if (left === right) continue;
    violations.push({
      brickId: before.id,
      field: String(field),
      message: `"${String(field)}" of the imported external-published brick "${before.id}" is read-only (was ${left}, attempted ${right}).`,
    });
  }
  return violations;
}

/**
 * Throw `WRITE_GUARD_DENIED` when a blueprint candidate rewrites an imported node's identity.
 *
 * Called from `BricksService` on **both** callers (agent tool and HTTP route), so an agent cannot
 * edit an imported node out of its pinned source any more than a UI click can.
 */
export function assertImportReadOnly(current: Blueprint, candidate: Blueprint): void {
  const after = new Map(candidate.bricks.map((b) => [b.id, b]));
  for (const before of current.bricks) {
    if (before.kind !== 'external-published') continue;
    const next = after.get(before.id);
    if (next === undefined) {
      throw new BricksError(
        'WRITE_GUARD_DENIED',
        `brick "${before.id}" is an imported external-published node and cannot be removed; it can only be re-imported from the registry.`,
        { brickId: before.id },
      );
    }
    const violations = findReadOnlyViolations(before, next);
    if (violations.length > 0) {
      throw new BricksError('WRITE_GUARD_DENIED', violations[0]!.message, {
        brickId: before.id,
        violations,
        frozen_fields: EXTERNAL_PUBLISHED_FROZEN_FIELDS,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// User-Only publish approval
// ---------------------------------------------------------------------------

/**
 * **User-Only** engine entry point for a publish: re-checks `assertUserActor` and then pushes.
 *
 * The double check is intentional. `BricksService` already refuses a non-user actor, but "发布审批
 * 走 assertUserActor" is an *engine* rule (hard constraint #6), so the engine enforces it rather
 * than trusting whichever caller happens to reach this function first.
 */
export function approvePublish(options: PublishOptions): PublishResult {
  assertUserActor(options.actor, 'publish_brick');
  return publishBrick(options);
}

/** Registry adapters this build can actually push with (surfaced in tool descriptions/errors). */
export function implementedAdapters(): readonly BrickSourceRegistry[] {
  return BRICK_SOURCE_REGISTRIES.filter((registry) => IMPLEMENTED_PUBLISH_ADAPTERS.includes(registry as PublishAdapter));
}
