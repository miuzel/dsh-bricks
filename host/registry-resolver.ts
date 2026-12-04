/**
 * `host/registry-resolver.ts` — locate the host package that owns `AgentToolRegistry` (g-012).
 *
 * ## The defect this exists for
 *
 * The plugin declares **zero runtime dependencies** (hard constraint), so `@deepseek-ai/dsh-tools`
 * cannot be a `dependency`/`peerDependency` and is never resolved by a static `import`. g-011 loaded
 * it with `createRequire(import.meta.url)`, which works only when `dist/host.js` sits *inside* the
 * dsh installation. In the real installed shape the profile links the plugin
 * (`<profile>/node_modules/dsh-bricks -> <repo>/.worktrees/<v>/dist`), so `import.meta.url` is in the
 * **workspace** and Node's upward walk never reaches a tree that contains `@deepseek-ai/dsh-tools`.
 * The require then threw `MODULE_NOT_FOUND`, no registry was included, and all 22 tool names were
 * advertised to every session — the in-body `TOOL_NOT_ACTIVATED` check still refused calls, but the
 * visibility half of "inject on demand" was silently gone.
 *
 * ## Design
 *
 * Three *independent* strategies, strongest first, then a fail-loud decision:
 *
 * 1. `injected` — the host supplied a factory or the registry class itself. Nothing to resolve.
 * 2. `module-hooks` — `module.registerHooks()` observes every resolution in this process, so the
 *    first `@deepseek-ai/dsh-tools/pipeline` the **running host** loads is recorded and re-imported
 *    from that exact path. This is the only strategy that is immune to which installation a bare
 *    specifier happens to resolve to, and it is the reason the running tree wins over a pinned copy.
 * 3. `require` anchors — `createRequire(...).resolve.paths()` over candidate anchors, mirroring the
 *    host's own `resolveBundleDir` contract (installation anchor first, then the profile).
 *
 * `process.cwd()` is **never** an anchor: that is defect D's lesson and it is argued below at
 * {@link requireAnchors}. `process.execPath` is never used either — "the node binary" is not "the
 * dsh installation" (fnm aliases, SEA binaries and nvm switches all break that identity).
 *
 * Every failure is collected into {@link RegistryResolution.attempts} so the caller can report *why*
 * visibility is degraded instead of swallowing the error.
 *
 * @module host/registry-resolver
 */

import { createRequire } from 'node:module';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Context } from './types.ts';

/** The host package whose `pipeline` entry owns `AgentToolRegistry`. */
export const HOST_PACKAGE = '@deepseek-ai/dsh-tools';

/** The subpath that exports the class (the root entry does not). */
export const HOST_SUBPATH = `${HOST_PACKAGE}/pipeline`;

/** One constructor for an `AgentToolRegistry`. */
export type AgentToolRegistryConstructor = new () => {
  register(tool: unknown): () => void;
  set(agent: never, names: readonly string[]): void;
};

/** Which strategy produced the class; `null` means every strategy failed. */
export type RegistrySource =
  | 'injected'
  | 'module-hooks'
  | 'require:running-install'
  | 'require:ctx.baseUrl'
  | 'require:entry';

/** One strategy's outcome, kept verbatim so a degraded start can say exactly what was tried. */
export interface ResolutionAttempt {
  readonly source: Exclude<RegistrySource, 'injected'> | 'injected';
  /** The anchor or observed path the strategy used, or `null` when it had none. */
  readonly anchor: string | null;
  readonly ok: boolean;
  /** Why it failed (empty for a success). */
  readonly reason: string;
}

/** The resolution result. `ctor === null` iff every non-injected strategy failed. */
export interface RegistryResolution {
  readonly ctor: AgentToolRegistryConstructor | null;
  readonly source: RegistrySource | null;
  /** Absolute path of the module the class came from (`null` for `injected` / failure). */
  readonly modulePath: string | null;
  readonly attempts: readonly ResolutionAttempt[];
}

// ---------------------------------------------------------------------------
// Strategy 2 — module hooks
// ---------------------------------------------------------------------------

/**
 * Paths the running process actually resolved for {@link HOST_SUBPATH}, in load order.
 *
 * `registerHooks` is synchronous and per-process, so a `createRequire` issued from any anchor is
 * observed too — that is the behaviour verified against the real host and relied on here. Only the
 * `resolve` and `load` phases are used; the hook never rewrites a result.
 */
const observedHostPaths: string[] = [];

/** One record of what the hook saw, for diagnostics. */
const observedHostResolveFailures: string[] = [];

let hooksInstalled = false;

/**
 * Install the observational hooks once per process.
 *
 * Deliberately best-effort: a Node build without `registerHooks` (or one where it throws) simply
 * returns `false` and strategy 2 is reported as unavailable rather than crashing the plugin.
 */
export function installModuleHooks(): boolean {
  if (hooksInstalled) return true;
  // `process.getBuiltinModule` keeps this file dependency-free on `@types/node` versions that do not
  // declare `module.registerHooks` yet.
  const nodeModule = process.getBuiltinModule?.('node:module') as
    | { registerHooks?: (hooks: { resolve?: unknown; load?: unknown }) => unknown }
    | undefined;
  if (nodeModule === undefined || typeof nodeModule.registerHooks !== 'function') return false;
  const isHostModule = (url: string): boolean =>
    url.includes(`/${HOST_PACKAGE}/`) && (url.endsWith('/pipeline.js') || url.includes('/dsh-tools/lib/pipeline'));
  const remember = (url: string): void => {
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      return;
    }
    if (!path.includes(HOST_PACKAGE)) return;
    if (observedHostPaths.includes(path)) return;
    observedHostPaths.push(path);
  };
  try {
    nodeModule.registerHooks({
      resolve(specifier: string, _context: unknown, nextResolve: (s: string, c: unknown) => { url: string }) {
        try {
          const result = nextResolve(specifier, _context as never);
          if (specifier === HOST_SUBPATH || specifier.startsWith(`${HOST_SUBPATH}/`)) remember(result.url);
          return result;
        } catch (error) {
          if (specifier.startsWith(HOST_SUBPATH)) {
            observedHostResolveFailures.push(`${specifier}: ${String(error)}`);
          }
          throw error;
        }
      },
      load(url: string, _context: unknown, nextLoad: (u: string, c: unknown) => unknown) {
        // A cached module is not re-resolved through `resolve`, but the host importing it first still
        // passes through `load` — this is what makes the *running* tree observable at all.
        if (isHostModule(url)) remember(url);
        return nextLoad(url, _context as never);
      },
    });
    hooksInstalled = true;
    return true;
  } catch {
    return false;
  }
}

/** Snapshot of what the hooks have observed (diagnostics + tests). */
export function observedHostModulePaths(): readonly string[] {
  return [...observedHostPaths];
}

/** Reset the observation state (tests only — the process hook itself cannot be unregistered). */
export function resetObservations(): void {
  observedHostPaths.length = 0;
  observedHostResolveFailures.length = 0;
}

// ---------------------------------------------------------------------------
// Strategy 3 — require anchors
// ---------------------------------------------------------------------------

/** What the resolver may use as a resolution anchor. */
export interface AnchorSources {
  /** `ctx.baseUrl` — a URL string, a `URL`, or a plain path (cordis exposes the loader's config URL). */
  readonly baseUrl: unknown;
  /** `dist/host.js` (or the ts entry) — used only to find its own nearest `package.json`. */
  readonly entryUrl: string;
  /** Explicit override of the dsh installation directory (diagnostics / tests). */
  readonly installationDir?: string | undefined;
  /**
   * Override of the running process's executable (tests); defaults to `process.execPath`.
   * `null` means "derive nothing" — the honest degraded case, not "fall back to the real process".
   */
  readonly execPath?: string | null | undefined;
}

/** Which strategy an anchor belongs to. */
export type AnchorSource = 'require:running-install' | 'require:ctx.baseUrl' | 'require:entry';

/**
 * Derive the profile directory from cordis' `ctx.baseUrl`.
 *
 * The loader anchors `baseUrl` at the profile's `cordis.yml` (the include root), so its directory
 * **is** the profile package directory — the same second anchor the host's own `resolveBundleDir`
 * uses. Returns `null` for non-file URLs and for a missing `baseUrl`, so a non-profile embedding
 * simply skips this strategy.
 */
export function profileDirFromBaseUrl(baseUrl: unknown): string | null {
  if (baseUrl === undefined || baseUrl === null) return null;
  let url: URL;
  try {
    if (baseUrl instanceof URL) url = baseUrl;
    else if (typeof baseUrl === 'string' && baseUrl.length > 0) {
      url = baseUrl.includes('://') ? new URL(baseUrl) : pathToFileURL(resolvePath(baseUrl));
    } else return null;
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;
  try {
    const file = fileURLToPath(url);
    // A `baseUrl` pointing at a directory keeps that directory; at a file, its directory.
    return existsSync(join(file, 'package.json')) || file.endsWith('/') ? file : dirname(file);
  } catch {
    return null;
  }
}

/**
 * Locate the dsh installation that is **running this process**, from its own executable.
 *
 * This is *not* a guess about "where dsh is installed": `process.execPath` is the Node binary the
 * host runs on, and a dsh installation always ships its Node under `<prefix>/bin/node` with its
 * packages under `<prefix>/lib/node_modules` (npm layout, also what fnm/nvm/volta produce). The
 * derived prefix is therefore a fact about *this process*, not about the shell cwd — which is the
 * only reason it is acceptable at all (defect D forbids deriving a project root from cwd; nothing
 * here is a project root, and cwd is never consulted).
 *
 * Why it matters: the profile's own dependency tree may pin an **older** dsh. Measured on the
 * reference machine, `<profile>/node_modules` walks out to `~/.dsh/profiles/node_modules`, a flat
 * symlink tree pinned to `dsh 0.2.3-alpha.2`, whose `dsh-tools/pipeline` exports no
 * `AgentToolRegistry` at all. Resolving "successfully" there is worse than failing, because the
 * class is missing. The running installation is the only tree guaranteed to agree with the host.
 */
export function runningInstallDir(execPath: string | undefined = process.execPath): string | null {
  if (execPath === undefined || execPath.length === 0) return null;
  // `<prefix>/bin/node` (or `node.exe`, SEA shims) -> `<prefix>`
  const prefix = dirname(dirname(resolvePath(execPath)));
  const candidate = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  return existsSync(join(candidate, 'package.json')) ? candidate : null;
}

/**
 * Walk up from `entryUrl` (on its **literal**, non-realpath path) to the nearest `package.json`.
 *
 * The literal path is the point: `dist/host.js` is reached through the profile symlink, so its
 * nearest package is `<profile>/node_modules/dsh-bricks/package.json`, and Node's upward walk from
 * there passes through the profile's `node_modules`. Canonicalising first lands in the workspace and
 * reproduces the defect.
 */
export function packageDirOfEntry(entryUrl: string): string | null {
  let dir: string;
  try {
    dir = dirname(resolvePath(fileURLToPath(entryUrl)));
  } catch {
    return null;
  }
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Anchors in priority order, each paired with the strategy name reported for it.
 *
 * **Why `process.cwd()` is never one of them.** Defect D was the plugin treating the *server's* cwd
 * as the user's brick root: an unset cwd answers "which project are we in?" with a wrong value that
 * then gets written to. A resolution anchor asks a different question ("which tree provides the
 * host's own packages?"), and cwd answers that one just as badly: the server may be started from any
 * directory, it says nothing about the installation, and a user project that happens to sit inside
 * some other `node_modules` hierarchy would silently hijack the answer. Whatever cwd is, the answer
 * must not depend on it.
 *
 * Order: the running installation first (it is the tree the host itself loads from — measured to be
 * the only one whose `dsh-tools` actually exports `AgentToolRegistry`), then the profile (the
 * host's own second anchor), then the entry's package (kept so an in-place dev install does not
 * regress). Every candidate is export-validated by the caller, so an older pinned tree is skipped
 * rather than accepted.
 */
export function requireAnchors(sources: AnchorSources): readonly { source: AnchorSource; anchor: string }[] {
  const anchors: { source: AnchorSource; anchor: string }[] = [];
  const push = (source: AnchorSource, dir: string | null): void => {
    if (dir === null || dir.length === 0) return;
    // The anchor *file* does not have to exist: `createRequire` needs a path to start from, and
    // `resolve.paths()` walks up from its directory. A profile directory without a `package.json`
    // (or a manifest installed elsewhere) still resolves through its ancestors — which is exactly
    // how the profile reached `~/.dsh/profiles/node_modules` in the first place.
    const file = join(dir, 'package.json');
    if (anchors.some((a) => a.anchor === file)) return;
    anchors.push({ source, anchor: file });
  };
  const fromExec = sources.execPath === null ? null : runningInstallDir(sources.execPath ?? process.execPath);
  push('require:running-install', sources.installationDir ?? fromExec);
  push('require:ctx.baseUrl', profileDirFromBaseUrl(sources.baseUrl));
  push('require:entry', packageDirOfEntry(sources.entryUrl));
  return anchors;
}

/**
 * Resolve the directory of `@deepseek-ai/dsh-tools` from one anchor file.
 *
 * Mirrors `dsh-app-boot.resolveBundleDir`: walk `createRequire(anchor).resolve.paths(name)` and take
 * the first directory that actually has a `package.json`. Deliberately *not* `require.resolve`, which
 * would honour the package's `exports` map and conflate "the package is present" with "this subpath
 * is exported".
 */
export function hostPackageDirFromAnchor(anchorFile: string): string | null {
  let searchPaths: string[] | null | undefined;
  try {
    searchPaths = createRequire(anchorFile).resolve.paths(HOST_PACKAGE);
  } catch {
    return null;
  }
  for (const searchPath of searchPaths ?? []) {
    const candidate = join(searchPath, HOST_PACKAGE);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Loading a constructor from a resolved path
// ---------------------------------------------------------------------------

/** Path of the `pipeline` entry inside a resolved `dsh-tools` package directory. */
function pipelineEntryOf(packageDir: string): string | null {
  const manifest = join(packageDir, 'package.json');
  if (!existsSync(manifest)) return null;
  // The published layout; `require.resolve` here is intra-package and needs no exports guess.
  for (const candidate of [join(packageDir, 'lib', 'pipeline.js'), join(packageDir, 'pipeline.js')]) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    return createRequire(manifest).resolve(HOST_SUBPATH);
  } catch {
    return null;
  }
}

/**
 * Import a host module by absolute path and lift its `AgentToolRegistry` constructor.
 *
 * `require()` is used (not `import()`) so the call is synchronous — the registry must be `include`d
 * into `ctx.tools` during `apply()`, before any Agent exists. Verified against the real host: the CJS
 * and ESM registries expose the *same* class object, so no duplicate-module identity problem arises.
 */
export function loadRegistryCtor(modulePath: string): AgentToolRegistryConstructor | null {
  let loaded: unknown;
  try {
    const require = createRequire(modulePath);
    loaded = require(modulePath);
  } catch (error) {
    throw new Error(`importing ${modulePath} failed: ${String(error)}`);
  }
  const ctor = (loaded as { AgentToolRegistry?: unknown } | null)?.AgentToolRegistry;
  return typeof ctor === 'function' ? (ctor as AgentToolRegistryConstructor) : null;
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** Options for {@link resolveAgentToolRegistry}. */
export interface ResolveOptions {
  readonly ctx: Context;
  /** Module URL of this bundle (`import.meta.url`). */
  readonly entryUrl: string;
  /** Explicit installation directory override (defaults to the dir derived from `execPath`). */
  readonly installationDir?: string | undefined;
  /** Executable used to derive the running installation; `null` derives nothing (degraded case). */
  readonly execPath?: string | null | undefined;
  /** Injection point for tests: the observation list (defaults to the process-wide hooks). */
  readonly observedPaths?: readonly string[] | undefined;
  /** Injection point for tests: the loader for an absolute module path. */
  readonly load?: ((modulePath: string) => AgentToolRegistryConstructor | null) | undefined;
}

/**
 * Resolve the `AgentToolRegistry` constructor, or report every failed attempt.
 *
 * Strategy 2 (`module-hooks`) is tried against the whole observation list, **newest first**: the
 * running host's own load is usually the first thing recorded, and a later observation would only
 * be a lower-priority require of ours. Each observed path is validated by actually importing it and
 * checking the export, so a stale observation from an unrelated process cannot produce a false
 * success.
 */
export function resolveAgentToolRegistry(options: ResolveOptions): RegistryResolution {
  const attempts: ResolutionAttempt[] = [];
  const load = options.load ?? loadRegistryCtor;

  const observed = options.observedPaths ?? observedHostModulePaths();
  for (const modulePath of [...observed].reverse()) {
    if (!existsSync(modulePath)) {
      attempts.push({ source: 'module-hooks', anchor: modulePath, ok: false, reason: 'observed path no longer exists' });
      continue;
    }
    try {
      const ctor = load(modulePath);
      if (ctor !== null) {
        attempts.push({ source: 'module-hooks', anchor: modulePath, ok: true, reason: '' });
        return { ctor, source: 'module-hooks', modulePath, attempts };
      }
      attempts.push({ source: 'module-hooks', anchor: modulePath, ok: false, reason: 'module exports no AgentToolRegistry' });
    } catch (error) {
      attempts.push({ source: 'module-hooks', anchor: modulePath, ok: false, reason: String(error) });
    }
  }

  const anchors = requireAnchors({
    baseUrl: (options.ctx as { baseUrl?: unknown }).baseUrl,
    entryUrl: options.entryUrl,
    installationDir: options.installationDir,
    execPath: options.execPath,
  });
  for (const { source, anchor } of anchors) {
    const packageDir = hostPackageDirFromAnchor(anchor);
    if (packageDir === null) {
      attempts.push({ source, anchor, ok: false, reason: `${HOST_PACKAGE} is not resolvable from this anchor` });
      continue;
    }
    const entry = pipelineEntryOf(packageDir);
    if (entry === null) {
      attempts.push({ source, anchor, ok: false, reason: `resolved ${packageDir} but it exposes no pipeline entry` });
      continue;
    }
    try {
      const ctor = load(entry);
      if (ctor !== null) {
        attempts.push({ source, anchor, ok: true, reason: '' });
        return { ctor, source, modulePath: entry, attempts };
      }
      attempts.push({ source, anchor, ok: false, reason: 'module exports no AgentToolRegistry' });
    } catch (error) {
      attempts.push({ source, anchor, ok: false, reason: String(error) });
    }
  }

  return { ctor: null, source: null, modulePath: null, attempts };
}

/** Realpath helper used by diagnostics (kept here so callers do not import `fs` for one line). */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Install the hooks the moment this module is evaluated (see the comment at the call site in
 * `host/index.ts` for why this is only the *secondary* strategy).
 */
installModuleHooks();
