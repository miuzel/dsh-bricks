/**
 * Hard constraint #1 — the Master's out-of-bounds write guard, as a `ctx.tools.guard()` hook.
 *
 * The *decision logic* already lives in `core/guard.ts` (`evaluateWriteGuard`), which is exhaustively
 * unit-tested against symlink/relative-path escapes. This module is the host-side adapter, and its
 * only job is the part the engine cannot know: **which tool calls are writes, and which paths they
 * target**, in the shapes DSH actually dispatches.
 *
 * Design choices, and why:
 *
 * - **Only the bound Master is guarded.** The guard is registered on the plugin (unscoped) context,
 *   so it sees *every* session's tool calls. Letting it block a supervisor would be catastrophic:
 *   the supervisor's whole job is writing `bricks/<id>/**`. The guard therefore acts only when the
 *   execution's agent is the repo's bound master session (`.dsh-brick/runtime/bindings.json`).
 * - **Read-only tools are never inspected** — the guard's remit is writes (DESIGN.md §4.1). A read
 *   of `bricks/<id>/schema.ts` is exactly how the Master learns the interface.
 * - **`bash` is best-effort and honestly so.** Static target extraction catches redirections,
 *   `sed -i`, `cp/mv/rm/tee`-style commands and `cd` prefixes, but it cannot prove a script innocent.
 *   The engine's `inspectBashCommandForWriteGuard` is reused for that reason; the layered defence is
 *   the Skill discipline plus `brick_integrate`'s clean-tree gate. Unknown flags never turn a denial
 *   into an allow: unparsed-but-suspicious bash writes are reported as guarded when the static
 *   target resolves inside `bricks/<id>/`.
 * - **Fail closed on uncertainty.** If the repo is uninitialized or the bindings are unreadable the
 *   guard allows (there is nothing to protect yet), but any *decided* denial is returned as a reason
 *   string, which the monotonic `ToolGuard` contract cannot turn back into permission.
 *
 * @module host/guard
 */

import type { ToolExecution } from './types.ts';
import {
  READ_ONLY_TOOLS,
  evaluateWriteGuard,
  inspectBashCommandForWriteGuard,
  recordBashGuardDenial,
  recordGuardDenial,
  type WriteGuardDecision,
} from '../core/guard.ts';
import { BRICKS_PATHS, pathIn, readBindings, readBlueprintYaml, readConfig } from '../core/storage.ts';
import { existsSync } from 'node:fs';
import type { BricksService } from './service.ts';

/** Per-brick temporary unlock windows, read fresh on every decision (never cached). */
export interface GuardPolicySource {
  isMasterSession(sessionId: string | null): boolean;
}

/**
 * Tool-name → the argument field(s) that carry a write target.
 *
 * Ordered by preference: the first present string wins. Keeping this as data (instead of an
 * `if/else` chain) makes the supported surface auditable in one screen — a new write tool is a new
 * row, and a missing row is visible as a gap rather than hidden in control flow.
 */
export const WRITE_TOOL_PATHS: Readonly<Record<string, readonly string[]>> = {
  write: ['path', 'file_path', 'filePath', 'target'],
  edit: ['path', 'file_path', 'filePath', 'target'],
  multi_edit: ['path', 'file_path', 'filePath'],
  apply_patch: ['path', 'file_path'],
  'str-replace-editor': ['path', 'file_path', 'filePath'],
  notebook_edit: ['path', 'notebook_path'],
  create: ['path', 'file_path'],
  delete: ['path', 'file_path'],
  move: ['destination', 'to', 'path'],
  copy: ['destination', 'to', 'path'],
};

/** The reason string the model sees; it must name the remedy, not just the refusal. */
export function denialReason(decision: WriteGuardDecision): string {
  const where = decision.brickId !== null ? `bricks/${decision.brickId}/**` : decision.repoPath;
  return (
    `WRITE_GUARD_DENIED: the Brick Master must not write "${where}" (${decision.message}). ` +
    (decision.guidance ??
      'Use brick_dispatch_directive to send the change to that brick\'s sub-workspace supervisor instead.')
  );
}

/** Extract candidate write targets from a tool call's arguments. */
export function writeTargetsFor(toolName: string, rawArgs: unknown): readonly string[] {
  if (typeof rawArgs !== 'object' || rawArgs === null) return [];
  const args = rawArgs as Record<string, unknown>;
  const fields = WRITE_TOOL_PATHS[toolName];
  if (fields === undefined) return [];
  const out: string[] = [];
  for (const field of fields) {
    const value = args[field];
    if (typeof value === 'string' && value.trim().length > 0) out.push(value);
  }
  return out;
}

/**
 * The slice of a repo the guard actually needs for **one** tool execution.
 *
 * Narrowed from `BricksService` on purpose: the guard is registered on the plugin (unscoped) context
 * and sees calls from *every* session, so it must be able to answer "which repo does this call
 * belong to?" per execution instead of closing over one fixed root (defect D). Returning `null`
 * means "this execution has no repo" — an unbound session, or a call with no workspace context —
 * and the guard then has nothing to protect and stays out of the way.
 */
export interface GuardRepo {
  readonly rootDir: string;
  readBindings(): ReturnType<BricksService['readBindings']>;
  readConfig(): ReturnType<BricksService['readConfig']>;
}

/** Options for {@link createMasterWriteGuard}. */
export interface MasterWriteGuardOptions {
  /**
   * Select the repo one execution belongs to.
   *
   * A `BricksService` is accepted directly for the single-root call sites (tests, the HTTP layer);
   * the plugin passes a function that resolves the calling session's workspace.
   */
  readonly service: BricksService | GuardRepo | ((execution: ToolExecution) => GuardRepo | null);
  readonly log?: ((message: string) => void) | undefined;
}

/**
 * Build the `ctx.tools.guard()` callback.
 *
 * The returned function is **total**: it never throws, because a guard that throws would either
 * crash dispatch or (worse) be treated as "no opinion". Any internal error is logged and the call is
 * left allowed only when it concerns nothing under `bricks/`; a throwing inspection for a
 * `bricks/`-targeted write is denied conservatively.
 */
export function createMasterWriteGuard(options: MasterWriteGuardOptions): (execution: ToolExecution) => string | undefined {
  const source = options.service;
  const repoFor = (execution: ToolExecution): GuardRepo | null =>
    typeof source === 'function' ? source(execution) : (source ?? null);
  const log = options.log ?? (() => {});

  return (execution: ToolExecution): string | undefined => {
    try {
      const toolName = execution.name;
      if (READ_ONLY_TOOLS.has(toolName)) return undefined;

      const repo = repoFor(execution);
      if (repo === null) return undefined;

      // Only the bound master is constrained; supervisors must write their own brick.
      if (!isBoundMaster(repo, execution)) return undefined;

      const rootDir = repo.rootDir;
      if (!existsSync(pathIn(rootDir, BRICKS_PATHS.config))) {
        // Uninitialized repo: nothing is guarded yet, and brick_init itself must be able to run.
        return undefined;
      }

      // The policy is re-read per call so a User-Only toggle takes effect immediately.
      const config = readConfig(rootDir);
      const bindings = readBindings(rootDir);
      const policy = { enabled: config.write_guard.enabled, allowPaths: config.write_guard.allow_paths };
      if (!policy.enabled) return undefined;

      const blueprint = safeBlueprint(rootDir);

      if (toolName === 'bash') {
        const command = typeof (execution.arguments as { command?: unknown } | null)?.command === 'string'
          ? ((execution.arguments as { command: string }).command)
          : null;
        if (command === null) return undefined;
        const report = inspectBashCommandForWriteGuard({
          command,
          rootDir,
          cwd: sessionCwd(execution) ?? rootDir,
          policy,
          bindings,
          ...(blueprint !== undefined ? { blueprint } : {}),
        });
        if (report.violations.length === 0) return undefined;
        const first = report.violations[0]!;
        try {
          const sid = sessionId(execution);
          recordBashGuardDenial(rootDir, report, { kind: 'master', ...(sid !== null ? { session_id: sid } : {}) });
        } catch (error) {
          log(`dsh-bricks: failed to record bash guard denial: ${String(error)}`);
        }
        return (
          `WRITE_GUARD_DENIED: this bash command would write "${first.path}" (${first.decision.message}). ` +
          (first.decision.guidance ?? 'Use brick_dispatch_directive instead of editing brick sources.')
        );
      }

      const targets = writeTargetsFor(toolName, execution.arguments);
      if (targets.length === 0) return undefined;

      for (const target of targets) {
        const decision = evaluateWriteGuard({
          rootDir,
          path: target,
          tool: toolName,
          policy,
          bindings,
          ...(blueprint !== undefined ? { blueprint } : {}),
        });
        if (decision.allowed) continue;
        try {
          recordGuardDenial(rootDir, { path: target, tool: toolName, decision, actor: { kind: 'master' }, now: new Date() });
        } catch (error) {
          log(`dsh-bricks: failed to record guard denial: ${String(error)}`);
        }
        return denialReason(decision);
      }
      return undefined;
    } catch (error) {
      log(`dsh-bricks: write guard inspection failed: ${String(error)}`);
      // Fail closed only if the call *looks* like a brick write; otherwise stay out of the way.
      const targets = writeTargetsFor(execution.name, execution.arguments);
      // A structural hint only: a fixed `bricks/` container and the legacy `bricks/<id>/...` prefix.
      // Deliberately narrow, because g-032 removed the outside-root denial — a bare
      // `includes('bricks/')` would fail-close on a non-brick path that merely *contains* it
      // (e.g. `../bricks/notes.md` or `/tmp/bricks/x`), which the guard must leave alone.
      const touchesBricks = targets.some((t) => {
        const normalized = t.replace(/\\/g, '/');
        return normalized.startsWith(`${BRICKS_PATHS.bricks}/`) || normalized.includes(`/${BRICKS_PATHS.bricks}/`);
      });
      return touchesBricks
        ? 'WRITE_GUARD_DENIED: the write guard could not verify this path; treating a bricks/ write as denied (fail-closed).'
        : undefined;
    }
  };
}

function safeBlueprint(rootDir: string) {
  try {
    return readBlueprintYaml(rootDir);
  } catch {
    return undefined;
  }
}

function sessionId(execution: ToolExecution): string | null {
  const agent = execution.agent as { id?: unknown; session?: { id?: unknown } } | undefined;
  const candidate = agent?.session?.id ?? agent?.id;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

function sessionCwd(execution: ToolExecution): string | null {
  const agent = execution.agent as { session?: { header?: { cwd?: unknown } } } | undefined;
  const cwd = agent?.session?.header?.cwd;
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
}

/**
 * Is this call made by the repo's bound Brick Master?
 *
 * A repo with **no** master binding is treated as "no master yet" — the guard stays inert so that
 * `brick_claim_master` (and ordinary work before claiming) is not self-blocked. Once a master is
 * bound, every other session is a supervisor/other agent and is left alone.
 */
function isBoundMaster(service: GuardRepo, execution: ToolExecution): boolean {
  const sid = sessionId(execution);
  if (sid === null) return false;
  try {
    const bindings = service.readBindings();
    if (bindings.master_session_id === null) return false;
    return bindings.master_session_id === sid;
  } catch {
    return false;
  }
}
