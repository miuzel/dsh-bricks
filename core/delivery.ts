/**
 * Delivery/build-boundary rules (g-035, `DESIGN.md` §8.1).
 *
 * A brick must be consumable in *another* building: after a different checkout path, a different
 * temporary extraction directory, without the sibling checkouts it happened to live next to. The
 * two delivery semantics are:
 *
 * - **frozen** — the integrator accepts, extracts, checks and mounts the artifact the brick
 *   delivered. It never runs the brick's source build.
 * - **recompilable** — the integrator may rebuild from the brick's own committed sources in a
 *   closed build tree (lockfile / declared-version packages / explicitly provided upstream
 *   artifacts). The build script must not reach into the parent building.
 *
 * This module is the shared detector for the "build reaches into another building" pattern. It is
 * used in two places with deliberately different severity:
 *
 * 1. **Blueprint validation** (`model.ts`) — inspects the declared `delivery.build_cmd` only (pure
 *    validation owns no filesystem reads).
 * 2. **Integration gate** (`integrate.ts`) — inspects `delivery.build_cmd` *and* the brick's
 *    committed build surface (package manifests / build scripts) before extraction, so a script
 *    that quietly scans upward is refused with an actionable diagnostic instead of a confusing
 *    "build_cmd failed" inside a scratch tree.
 *
 * The rules are deliberately conservative: a false positive costs one refactor of a build script
 * (a portable build is one that reads only its own tree), while a false negative ships a brick
 * that only builds next to its siblings.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { Brick, BrickDelivery, CrossBuildFinding } from './model.ts';
import { effectiveDeliveryBuild } from './model.ts';

/**
 * `package.json#scripts` and other build scripts are scanned line by line. Comments (`#` in shell,
 * `//` in JS, `<!--` in XML) are stripped first so an explanatory note does not trip the detector.
 */
function stripCommentsForScan(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('<!--') || trimmed.startsWith('*')) {
    return '';
  }
  return line;
}

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

interface ScriptRule {
  readonly rule: string;
  readonly re: RegExp;
  readonly why: string;
  readonly fix: string;
  /**
   * Whether the token really means "leave this brick's tree". `../` after a quoted string or a
   * URL scheme (`https://`) is not traversal; keeping these out avoids noise on legitimate files.
   */
  readonly allowInComment?: boolean;
}

/** A path traversal out of the brick / package / script location (`../`, `a/../../x`). */
const PARENT_TRAVERSAL: ScriptRule = {
  rule: 'parent-traversal',
  re: /(?:^|[\s"'`(=,:\[{;|&<>])\.\.[\\/]/,
  why: 'references the parent directory — another brick or the parent building occupies that path, so the build only works where the original layout exists.',
  fix: 'read only files inside this brick (or resolve declared packages from the lockfile); move shared input into this brick as a committed source or a declared dependency.',
};

/** Scan upward for a file or directory (`find ..`, `ls ../`, `glob('../**')`). */
const UPWARD_SCAN: ScriptRule = {
  rule: 'upward-scan',
  re: /\b(?:find|ls|dir|glob|scandir|readdir)\s*(?:\(|-L\s+)?['"`]?\.\.(?:[\\/]|['"`\s)])/i,
  why: 'scans a parent directory for inputs; what it finds depends on which building the brick sits in.',
  fix: 'declare the input as a committed file or an explicit dependency (lockfile / declared package version / provided upstream artifact) — do not search the parent directory.',
};

/**
 * Absolute path into another building on this machine (`/home/…`, `/Users/…`, `/workspace/…`,
 * `/srv/…`, `/opt/…`, `/mnt/…`). `/tmp/…` is covered by TEMP_PATH, `/var/…` is left to TEMP_PATH
 * only for `/var/tmp` — a package cache like `/var/folders` is not a parent-building reference.
 */
const ABSOLUTE_PATH: ScriptRule = {
  rule: 'absolute-path',
  re: /(?:^|[\s"'`(=,:\[{;|&<>])\/(?:home|Users|workspace|root|mnt|opt|srv)\/[A-Za-z0-9._\-/]+/,
  why: 'depends on an absolute path that only exists on the machine where the original building lives.',
  fix: 'make the input relative to this brick (committed or declared as a dependency); an absolute path is not portable to another building.',
};

/** A path into a temporary/harness location (`/tmp/…`, `$TMPDIR/…`, `/tmp/dsh-bricks-…`). */
const TEMP_PATH: ScriptRule = {
  rule: 'temp-path',
  re: /(?:^|[\s"'`(=,:\[{;|&<>])(?:\$TMPDIR|\/tmp\/)[A-Za-z0-9._\-/]*/,
  why: 'reads or writes a temporary/scratch location — the integration scratch tree (and its depth) is not part of the artifact contract.',
  fix: 'do not depend on temporary paths; resolve inputs from the committed brick tree or declared dependencies, and write outputs relative to the build directory.',
};

/** A sibling checkout name in the parent directory (`../sibling`, `../*.brick`, `~/…/sibling/`). */
const SIBLING_GLOB: ScriptRule = {
  rule: 'upward-scan',
  re: /(?:^|[\s"'`(=,:\[{;|&<>])\.\.[\\/]+\*(?:\.[A-Za-z0-9_\-]+)?/,
  why: 'globs the parent directory for sibling checkouts; the build silently depends on whatever happens to be next door.',
  fix: 'declare the input as a committed file or an explicit dependency; a sibling checkout is not a product dependency.',
};

const SCRIPT_RULES: readonly ScriptRule[] = [
  PARENT_TRAVERSAL,
  UPWARD_SCAN,
  ABSOLUTE_PATH,
  TEMP_PATH,
  SIBLING_GLOB,
];

// ---------------------------------------------------------------------------
// Finding builder
// ---------------------------------------------------------------------------

function findingFromToken(rule: ScriptRule, where: string, token: string): CrossBuildFinding {
  return {
    rule: rule.rule,
    where,
    token: token.trim().slice(0, 160),
    why: rule.why,
    fix: rule.fix,
  };
}

/**
 * Scan one line of text for a cross-building token. Returns the first match for each rule, so a
 * line that says `../x ../y` does not flood the diagnostic list with the same rule twice.
 */
function scanText(text: string, where: string, out: CrossBuildFinding[]): void {
  const seen = new Set<string>();
  for (const rule of SCRIPT_RULES) {
    const global = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = global.exec(text)) !== null) {
      const token = (match[0] ?? text).trim();
      if (token.length === 0) continue;
      const key = `${rule.rule}|${where}|${token}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(findingFromToken(rule, where, token));
      if (out.length > 200) return;
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Inspect the declared delivery of one brick **without any filesystem access** (blueprint
 * validation path). Only a `recompilable` delivery can run a build at all; a `frozen` delivery
 * keeps its `build_cmd` field for backward compatibility but the integrator never runs it, so a
 * frozen delivery's command is not judged here.
 */
export function inspectDeliveryBuildCommand(brick: Brick): readonly CrossBuildFinding[] {
  const delivery: BrickDelivery | undefined = brick.delivery;
  if (delivery === undefined) return [];
  if (effectiveDeliveryBuild(delivery) !== 'recompilable') return [];
  const cmd = delivery.build_cmd;
  if (cmd === undefined || cmd.trim().length === 0) return [];
  const findings: CrossBuildFinding[] = [];
  scanText(cmd, 'delivery.build_cmd', findings);
  return findings;
}

/** Convenience: scan a bare delivery object (what `model.ts` has while validating). */
export function inspectDeliveryBuildCommandFor(delivery: BrickDelivery | undefined): readonly CrossBuildFinding[] {
  if (delivery === undefined) return [];
  return inspectDeliveryBuildCommand({ id: '', title: '', layer: '', kind: 'local', version: '', status: 'proposed', delivery });
}

/** Render one finding as an actionable, single-paragraph diagnostic message. */
export function formatBuildFinding(brickId: string, finding: CrossBuildFinding): string {
  return (
    `brick "${brickId}" ${finding.where} contains "${finding.token}" (${finding.rule}) — ${finding.why} ` +
    `Fix: ${finding.fix}`
  );
}

/** Render all findings for one brick as a single actionable message block. */
export function formatBuildFindings(brickId: string, findings: readonly CrossBuildFinding[]): string {
  return findings.map((f) => formatBuildFinding(brickId, f)).join(' ');
}

/**
 * Files whose content is part of the *build surface* of a brick: package manifests and scripts
 * that a build (or an installer) actually executes. Scanning the whole tree would flag prose,
 * fixtures and test data; the build surface is where "reaches into the parent building" hides.
 */
const BUILD_SURFACE_NAMES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'tsconfig.build.json',
  'vite.config.js',
  'vite.config.ts',
  'vite.config.mjs',
  'webpack.config.js',
  'rollup.config.js',
  'esbuild.config.js',
  'Makefile',
  'makefile',
  'GNUmakefile',
  'CMakeLists.txt',
  'build.rs',
  'setup.py',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
] as const;

const BUILD_SCRIPT_NAME_RE = /^(?:.*\.)?(?:build|prepare-deps|preinstall|postinstall|setup|install|bootstrap|make)(?:\.(?:m?js|cjs|ts|sh|bash|py|ps1))?$/i;
const BUILD_SCRIPT_SUFFIX_RE = /\.(?:sh|bash|mjs|cjs|js|ts|py)$/i;

/**
 * Is this brick-relative path part of the build surface? Build manifests, build scripts, and any
 * file under `scripts/` / `tools/` (build helpers commonly live there).
 */
export function isBuildSurfacePath(relPath: string): boolean {
  const posix = relPath.replace(/\\/g, '/');
  const base = posix.split('/').pop() ?? posix;
  if ((BUILD_SURFACE_NAMES as readonly string[]).includes(base)) return true;
  if (BUILD_SCRIPT_NAME_RE.test(base)) return true;
  if (BUILD_SCRIPT_SUFFIX_RE.test(base) && /(?:^|\/)(?:scripts?|tools?|bin)\//i.test(posix)) return true;
  return false;
}

/**
 * Collect the brick's build scripts: `package.json` scripts (the JSON `scripts` block) and any
 * file on the build surface. Bounded (skips `node_modules/`, `.git/`, and binary/large files).
 */
function collectBuildSurfaceFiles(brickDir: string, maxFiles = 200, maxBytes = 256 * 1024): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (out.length >= maxFiles || depth > 6) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name === 'node_modules' || name === '.git' || name === 'dist' || name === '.dsh-bricks' || name === '.dsh-brick') continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!st.isFile() || st.size > maxBytes) continue;
      const rel = relative(brickDir, full).split('\\').join('/');
      if (!isBuildSurfacePath(rel)) continue;
      out.push(rel);
      if (out.length >= maxFiles) return;
    }
  };
  walk(brickDir, 0);
  return out;
}

/**
 * Scan a brick's **committed build surface** in `brickDir` for cross-building references.
 *
 * Runs against the brick's real working tree (the committed content the integration will
 * extract). The integration gate calls this before extraction; a `frozen` delivery is still
 * scanned because a build script that reaches into a sibling is a defect of the delivered brick
 * even when the integrator does not run it (the next building's build would inherit it).
 */
export function scanBrickBuildSurface(brickDir: string): readonly CrossBuildFinding[] {
  const findings: CrossBuildFinding[] = [];
  const seen = new Set<string>();

  for (const rel of collectBuildSurfaceFiles(brickDir)) {
    const abs = join(brickDir, rel);
    let text: string;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (rel.endsWith('package.json') || rel.endsWith('composer.json')) {
      // Scan the JSON's `scripts` block as text: a quoted command `"build": "cp ../sibling/x dist/"`.
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const scripts = parsed?.['scripts'];
      if (typeof scripts === 'object' && scripts !== null && !Array.isArray(scripts)) {
        for (const [name, command] of Object.entries(scripts as Record<string, unknown>)) {
          if (typeof command !== 'string') continue;
          const found: CrossBuildFinding[] = [];
          scanText(command, `${rel}#scripts.${name}`, found);
          for (const f of found) {
            const key = `${f.rule}|${f.where}|${f.token}`;
            if (seen.has(key)) continue;
            seen.add(key);
            findings.push(f);
          }
        }
        continue;
      }
      // A manifest with no scripts block: still scan the raw text for relative paths (e.g.
      // `"main": "../sibling/..."` is a build-time reach too).
    }
    for (const line of text.split(/\r?\n/)) {
      const stripped = stripCommentsForScan(line);
      if (stripped.trim().length === 0) continue;
      const found: CrossBuildFinding[] = [];
      scanText(stripped, rel, found);
      for (const f of found) {
        const key = `${f.rule}|${f.where}|${f.token}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(f);
      }
    }
  }
  return findings;
}
