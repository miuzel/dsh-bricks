/**
 * `host/workspaces.ts` — per-operation brick-root resolution and the per-root service registry.
 *
 * **The defect this module exists to kill.** The plugin used to compute one `rootDir` in `apply()`
 * from `resolveRoot(ctx, config) ?? resolve(process.cwd(), '.dsh-brick-project')`. At load time the
 * profile has neither an operation workspace nor `sandboxPolicy.workspaceRoot`, so the fallback won:
 * every session on the machine resolved to `<host-process-cwd>/.dsh-brick-project`, which is the
 * install/home directory and belongs to nobody. The module docstring in `host/index.ts` already said
 * `process.cwd()` is *never* a fallback; the code disagreed with it.
 *
 * **The rule now.** A brick root is resolved *per operation*, from that operation's own workspace:
 *
 * | surface | workspace source |
 * | --- | --- |
 * | Agent tool call | the calling session's `cwd` (`exec.agent.session.header().cwd`) |
 * | HTTP route | the request's `?workspace=` (then the `x-dsh-workspace` header) |
 *
 * When neither yields a directory the operation fails with `HOST_WORKSPACE_UNRESOLVED` — loudly, and
 * **without touching the filesystem**. `process.cwd()` does not appear on any resolution path.
 *
 * **Laziness (target §C).** Constructing a `BricksService` writes nothing; this module never calls
 * `mkdir`. Only `brick_init` creates `.dsh-brick-project/`. Reading an uninitialized root yields
 * `initialized: false` rather than an error or a directory (see `BricksService.getState`).
 *
 * **Isolation.** One `BricksService` per canonical root, cached. Two sessions in two workspaces get
 * two independent instances, so their event logs, CAS revisions and runtime bindings cannot mix —
 * that isolation is what makes "two workspaces in one process do not pollute each other" true rather
 * than aspirational.
 *
 * @module host/workspaces
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { BricksService } from './service.ts';
import { parseBlueprintYaml } from '../core/storage.ts';
import { HostError } from './errors.ts';
import type { AgentLike, Context } from './types.ts';

/**
 * The conventional hidden root of a brick master project, under any workspace (g-026).
 *
 * Aligned with `.dsh-graph/`: metadata lives in `<workspace>/.dsh-bricks/`; the project root
 * (the workspace itself) is the content root holding `contracts/`, `integration/`, … and the
 * layered brick directories. `resolveRoot` returns the workspace itself when it already has a
 * metadata root (`.dsh-bricks/` or the legacy `.dsh-brick-project/`), and the configured/default
 * directory otherwise.
 */
export const DEFAULT_ROOT_DIRNAME = '.dsh-bricks';

/** The pre-g-026 hidden root, still recognised while a project awaits migration. */
export const LEGACY_ROOT_DIRNAME = '.dsh-brick-project';

/** Query parameter the client appends to every route (see `client/api.ts#buildUrl`). */
export const WORKSPACE_QUERY_PARAM = 'workspace';

/** Header fallback for non-browser callers that cannot set a query string. */
export const WORKSPACE_HEADER = 'x-dsh-workspace';

/**
 * Where a resolved root came from.
 *
 * Kept as evidence rather than a boolean: the badge / diagnostics surface needs to say *why* a
 * session is bound to a directory, and a test asserting "this call had no workspace" is far more
 * legible when the resolver reports the branch it took.
 */
export type RootSource = 'session-cwd' | 'request-workspace' | 'request-header' | 'configured-absolute' | 'policy-root';

/** One successful resolution. */
export interface ResolvedRoot {
  /** Canonical absolute path of the brick master repo directory (may not exist yet). */
  readonly rootDir: string;
  /** The workspace the root was derived from. */
  readonly workspace: string;
  readonly source: RootSource;
}

export interface RootResolverConfig {
  /** Configured `root`; absolute wins outright, a relative name is joined onto the workspace. */
  readonly root?: string | undefined;
}

/**
 * Canonicalize an absolute directory path without requiring it to exist.
 *
 * `realpathSync` follows symlinks, which matters for the write guard (a workspace reached through a
 * link must compare equal to the same directory reached directly). When the directory does not exist
 * yet — the normal case for `.dsh-brick-project` before `brick_init` — the nearest existing ancestor
 * is realpath'd and the remainder is re-joined, so both sides of a comparison still agree.
 */
export function canonicalize(target: string): string {
  const absolute = resolve(target);
  let existing = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(existing);
      return missing.length === 0 ? real : resolve(real, ...missing.reverse());
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return absolute;
      const entry = existing.slice(parent.length).replace(/^[/\\]+/, '');
      if (entry.length > 0) missing.push(entry);
      existing = parent;
    }
  }
}

/** Whether `candidate` names an existing directory (never creates one). */
export function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read the session `cwd` off an agent without assuming which host shape carries it.
 *
 * Three shapes are accepted because the real host has changed this surface more than once:
 * `session.header()` (a function on `Session`), `session.header` (a plain field in our own mock host)
 * and `session.cwd`. Anything else yields `null` — never `process.cwd()`.
 */
export function sessionCwdOf(agent: AgentLike | undefined): string | null {
  if (agent === undefined || agent === null) return null;
  const session = agent.session as
    | {
        readonly cwd?: unknown;
        readonly header?: unknown;
      }
    | undefined;
  if (session === undefined || session === null) return null;

  const headerField = session.header;
  if (typeof headerField === 'function') {
    try {
      const value = (headerField as () => unknown).call(session);
      const cwd = (value as { readonly cwd?: unknown } | null | undefined)?.cwd;
      if (typeof cwd === 'string' && cwd.length > 0) return cwd;
    } catch {
      // A header read that throws is a missing capability, not a crash of the plugin.
    }
  } else if (typeof headerField === 'object' && headerField !== null) {
    const cwd = (headerField as { readonly cwd?: unknown }).cwd;
    if (typeof cwd === 'string' && cwd.length > 0) return cwd;
  }

  const direct = session.cwd;
  return typeof direct === 'string' && direct.length > 0 ? direct : null;
}

/**
 * Resolve `.dsh-brick-project` (or the configured name) under one workspace directory.
 *
 * Returns `null` — never a guess — when the workspace is not an absolute path, or when an ancestor
 * of it is a *file* (a path that can never become a directory). A **not-yet-existing** workspace is
 * accepted on purpose: the directory is routinely created later in the same session (an agent whose
 * cwd is a fresh project folder runs `brick_init` before anything exists), and refusing it would
 * make the first real operation impossible. A relative workspace is refused outright: resolving it
 * would silently reintroduce the cwd dependency this module exists to remove.
 */
export function rootUnderWorkspace(
  workspace: string | null | undefined,
  config: RootResolverConfig | undefined,
  source: RootSource,
): ResolvedRoot | null {
  if (typeof workspace !== 'string' || workspace.length === 0) return null;
  if (!isAbsolute(workspace)) return null;
  if (!isResolvableDirectory(workspace)) return null;

  const configured =
    typeof config?.root === 'string' && config.root.length > 0 ? config.root : DEFAULT_ROOT_DIRNAME;
  if (isAbsolute(configured)) {
    return { rootDir: canonicalize(configured), workspace: canonicalize(workspace), source: 'configured-absolute' };
  }
  const canonicalWorkspace = canonicalize(workspace);

  // g-026: a project root is the directory that carries the metadata root (`<project>/.dsh-bricks/`,
  // or the legacy `<project>/.dsh-brick-project/` awaiting migration). When the workspace itself
  // is such a project, it *is* the root; when the caller's cwd is nested inside one (a supervisor
  // session in `<project>/<layer>/<brick>`, or a legacy `<project>/.dsh-brick-project/bricks/<id>`
  // cwd), the nearest ancestor project root wins. Neither case creates anything.
  const projectRoot = projectRootOf(workspace);
  if (projectRoot !== null) {
    return { rootDir: projectRoot, workspace: projectRoot, source };
  }

  // Not inside a project yet: `.dsh-bricks` names the **metadata** root, so the project root is the
  // workspace itself (brick_init creates `<workspace>/.dsh-bricks/`). A custom non-default name
  // still behaves as before: `<workspace>/<configured>` is the root.
  if (configured === DEFAULT_ROOT_DIRNAME) {
    return { rootDir: canonicalWorkspace, workspace: canonicalWorkspace, source };
  }
  return { rootDir: canonicalize(resolve(canonicalWorkspace, configured)), workspace: canonicalWorkspace, source };
}

/**
 * The project root for a session cwd (g-026): the cwd itself when it carries a metadata root,
 * otherwise a **brick directory** of an ancestor project (the supervisor's cwd is
 * `<project>/<layer>/<brick>`, so the ancestor that carries a blueprint declaring this cwd as a
 * brick's path is the project root). A plain ancestor directory that merely happens to contain
 * a metadata root does not capture an unrelated workspace beneath it. Read-only; never creates.
 */
export function projectRootOf(workspace: string): string | null {
  if (!isAbsolute(workspace)) return null;
  const cwd = canonicalize(workspace);
  if (hasMetadataRoot(cwd)) return cwd;
  let current = dirname(cwd);
  while (true) {
    if (hasMetadataRoot(current) && isInsideDeclaredBrick(current, cwd)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Is `candidate` inside (or equal to) a brick directory declared by the project's blueprint?
 * The supervisor's cwd is normally the brick directory itself, but a shell/tool cwd may be a
 * further subdirectory of it (e.g. `<brick>/src`). Read-only.
 */
function isInsideDeclaredBrick(projectRoot: string, candidate: string): boolean {
  try {
    const blueprint = parseBlueprintYaml(readFileSync(resolve(projectRoot, '.dsh-bricks', 'blueprint.yaml'), 'utf8'));
    return blueprint.bricks.some((brick) => {
      const dir = canonicalize(resolve(projectRoot, brick.path ?? `bricks/${brick.id}`));
      return candidate === dir || candidate.startsWith(`${dir}/`);
    });
  } catch {
    return false;
  }
}

/**
 * Does this directory carry a dsh-bricks metadata root (g-026 `.dsh-bricks/`, or the legacy
 * `.dsh-brick-project/` awaiting migration)? Read-only; never creates anything.
 */
export function hasMetadataRoot(projectRoot: string): boolean {
  return isDirectory(resolve(projectRoot, DEFAULT_ROOT_DIRNAME)) || isDirectory(resolve(projectRoot, LEGACY_ROOT_DIRNAME));
}

/**
 * Whether `candidate` can be a directory: it either is one, or it does not exist yet and its
 * nearest existing ancestor is a directory.
 *
 * This is what separates "a workspace that will exist" from "a path through a regular file", which
 * is the only distinguishability available without creating anything (and creating is exactly what
 * target §C forbids before `brick_init`).
 */
export function isResolvableDirectory(candidate: string): boolean {
  if (isDirectory(candidate)) return true;
  if (existsAsFile(candidate)) return false;
  let current = dirname(resolve(candidate));
  for (;;) {
    if (isDirectory(current)) return true;
    if (existsAsFile(current)) return false;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function existsAsFile(candidate: string): boolean {
  try {
    return !statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/** The rejection every unresolved operation receives; one message, one code, no filesystem effect. */
export function unresolvedWorkspaceError(operation: string): HostError {
  return new HostError(
    'HOST_WORKSPACE_UNRESOLVED',
    `Cannot resolve a brick master repo root: no workspace context for ${operation}. ` +
      'Pass the session workspace (agent session cwd) or ?workspace=<absolute dir>; ' +
      'dsh-bricks never falls back to the server process cwd.',
    { operation },
  );
}

/**
 * The plugin-wide resolver.
 *
 * Holds the configuration and (optionally) a fixed root for tests / explicit deploys. It is
 * deliberately *stateless* about operations: nothing is cached here, because caching a resolution is
 * exactly how one session's workspace would leak into another's.
 */
export class RootResolver {
  private readonly config: RootResolverConfig;

  constructor(config: RootResolverConfig = {}) {
    this.config = config;
  }

  /** Resolve for one Agent tool call. Throws {@link unresolvedWorkspaceError} when nothing is known. */
  forSession(agent: AgentLike | undefined, operation: string): ResolvedRoot {
    const resolved = rootUnderWorkspace(sessionCwdOf(agent), this.config, 'session-cwd');
    if (resolved !== null) return resolved;
    throw unresolvedWorkspaceError(operation);
  }

  /**
   * Resolve for one HTTP request: `?workspace=` first, then the header, then the deployment-wide
   * `sandboxPolicy.workspaceRoot` (which is a real configured workspace, not a process guess).
   */
  forRequest(
    ctx: Context,
    query: Readonly<Record<string, string>>,
    headers: Readonly<Record<string, string | undefined>> | undefined,
    operation: string,
  ): ResolvedRoot {
    const fromQuery = rootUnderWorkspace(query[WORKSPACE_QUERY_PARAM], this.config, 'request-workspace');
    if (fromQuery !== null) return fromQuery;

    const headerValue = headers?.[WORKSPACE_HEADER];
    const fromHeader = rootUnderWorkspace(headerValue, this.config, 'request-header');
    if (fromHeader !== null) return fromHeader;

    if (this.config.root !== undefined && isAbsolute(this.config.root)) {
      return {
        rootDir: canonicalize(this.config.root),
        workspace: canonicalize(dirname(this.config.root)),
        source: 'configured-absolute',
      };
    }
    const policy = ctx.get('sandboxPolicy') as { readonly workspaceRoot?: unknown } | undefined;
    const policyRoot = policy?.workspaceRoot;
    if (typeof policyRoot === 'string') {
      const fromPolicy = rootUnderWorkspace(policyRoot, this.config, 'policy-root');
      if (fromPolicy !== null) return fromPolicy;
    }
    throw unresolvedWorkspaceError(operation);
  }
}

/**
 * One `BricksService` per canonical root, created on first use.
 *
 * Creation is side-effect free (`BricksService` only stores its root and a clock), so "no directory
 * is created until `brick_init`" holds by construction rather than by convention.
 */
export class ServiceRegistry {
  private readonly services = new Map<string, BricksService>();
  private readonly factory: (rootDir: string) => BricksService;

  constructor(factory: (rootDir: string) => BricksService = (rootDir) => new BricksService({ rootDir })) {
    this.factory = factory;
  }

  get(rootDir: string): BricksService {
    const key = canonicalize(rootDir);
    let service = this.services.get(key);
    if (service === undefined) {
      service = this.factory(key);
      this.services.set(key, service);
    }
    return service;
  }

  /** Roots with a live instance (diagnostics / `GET /state` inventory). */
  roots(): readonly string[] {
    return [...this.services.keys()];
  }

  has(rootDir: string): boolean {
    return this.services.has(canonicalize(rootDir));
  }
}
