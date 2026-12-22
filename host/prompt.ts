/**
 * `host/prompt.ts` — the *guidance* layer (DESIGN.md §4.2): what the model is told, and when.
 *
 * The guard (hard constraint #1) and the gate (hard constraint #3) are enforcement; this module is
 * the other half — making the correct behaviour the *obvious* one, so the model rarely needs
 * correcting. Three contributions, all optional-service tolerant:
 *
 * 1. **Master situational injection** (`ctx.systemPrompt.context`): a compact, per-step summary of
 *    revision / edit_mode / brick statuses / siblings+mock state / pending proposals / bound
 *    supervisors and their pending approvals. Without it the Master must re-read files constantly
 *    and still guesses wrong; with it, one screen of text answers "what is the state right now".
 *    It is a *context* (operational, refreshed each assembly) rather than a *section* precisely
 *    because it must change between steps.
 * 2. **The builder's guide hint** (`ctx.systemPrompt.section`, order 10): how to work in a brick
 *    master repo. A section, because its *placement* is fixed ahead of the situation (10 < 40); but
 *    its text is a per-assembly provider, so — like the situation — only the repo's bound
 *    `master_session_id` gets it (g-022). Everything else in the profile, subagents included, gets
 *    an empty string, which the host drops.
 * 3. **`dsh-bricks-master` Skill** (`ctx.skills.register`): the standard work loop and the four
 *    Human Gates, loaded on demand — a long guide that must not sit in every request.
 * 4. **Prompt assets** from `prompts/`: the text lives in markdown so it is editable without
 *    touching code, and a missing asset degrades to a built-in fallback rather than crashing a turn.
 *
 * Sub-supervisor contract context is injected separately on the agent-scoped context by
 * `host/orchestrator.ts` (it must be scope-exclusive, not global).
 *
 * @module host/prompt
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context, PromptContext, SkillRegistration, SystemPromptService } from './types.ts';
import type { BricksService } from './service.ts';

/** Fallback body used when `prompts/master-skill.md` cannot be read. */
const FALLBACK_MASTER_SKILL = `# dsh-bricks Master guide

You (the Brick Master) partition and orchestrate; you do not write brick source code yourself.
You may write top-level deliverables (blueprint.yaml, contracts/, mocks/, integration/, tests/,
scripts/, .dsh-brick/). Work that belongs to a brick (its implementation, fixes, new features,
tests inside it) MUST be dispatched with brick_dispatch_directive to that brick's supervisor —
never edit bricks/<id>/** or the brick.path directory directly and never route around the write guard.

Standard dispatch sequence:
1. Locate the brick from the blueprint (brick_get_blueprint); if unsure which brick owns the work, read
   the contracts/edges first and ask the user — do not guess.
2. brick_bind_supervisor if the brick has no supervisor yet (its workspace must exist first).
3. brick_dispatch_directive with brick_id, title and instructions: state the scope, acceptance
   criteria and what NOT to touch. One directive per brick. The contract snapshot, sibling mock
   wiring and acceptance checklist are added automatically — do not restate them.
4. Wait for brick_report_brick (progress / blocked / contract-question / ready). On ready, verify with
   brick_inspect_brick and brick_verify_contracts before moving on.
Same layer: bricks may be dispatched in parallel. Cross layer: wait for upstream ready + verified.
Any contract change: revise and re-freeze the contract first, then dispatch again — never edit a
brick's interface locally to make something compile.

Delivery semantics (delivery.build): "frozen" means the integrator only accepts, extracts, checks and
mounts the brick's committed artifact — it never runs the brick's build_cmd; "recompilable" means the
brick is rebuilt from its own committed sources in a closed scratch tree (no ../, no absolute path, no
parent scan, no sibling checkout, no temp dir). Omitted = inferred: dist-extract + build_cmd is
recompilable, everything else frozen. You select versions, handle compatibility and accept the
integration; if you would have to arrange sibling directories, hunt paths or patch temp files to make a
build succeed, that is a delivery-constraint/contract gap to dispatch back to the brick — never widen
the build search, move staging, or drop a gate to make integration pass. Migration acceptance: works in
another building, at another absolute path and another temp extraction location with no original
siblings nearby. Brick ready != integratable != integration success != overall acceptance.

Work loop: layers -> contracts (frozen) -> provision workspaces -> bind supervisors -> dispatch by layer
-> verify against mocks -> integrate. Freeze a contract before dispatching the brick that touches it.
Report contract doubts through brick_report_brick, never by editing a brick's source or interface.`;

/** Fallback guide hint injected when the asset is missing. */
const FALLBACK_GUIDE_HINT = `dsh-bricks: this repo is a brick master repo. Use the brick_* tools to read and change
blueprint.yaml. Top-level deliverables (blueprint.yaml, contracts/, mocks/, integration/, tests/,
scripts/, .dsh-brick/) are yours. Never edit a brick's source directly; a brick's work (implementation,
fixes, new features) must be dispatched to that brick's supervisor with brick_dispatch_directive — bind
the supervisor first with brick_bind_supervisor if none exists. Freeze contracts before dispatching, and
revise + re-freeze before re-dispatching when a contract changes. Same layer can run in parallel; cross
layer waits for upstream ready + verified. One directive per brick.`;

/** Section name of the builder-only hint (g-022); exported so tests can assert it is literal-safe. */
export const GUIDE_HINT_SECTION = 'dsh-bricks-guide-hint';
export const SITUATION_CONTEXT = 'dsh-bricks-situation';
export const MASTER_SKILL_NAME = 'dsh-bricks-master';

export interface PromptAssets {
  readonly masterSkill: string;
  readonly supervisorContext: string;
  readonly guideHint: string;
}

/**
 * Resolve the `prompts/` directory next to the running module.
 *
 * Tries, in order: `$DSH_BRICKS_PROMPT_DIR` (explicit override, used by tests and packaging),
 * `<module dir>/../prompts` (source layout), `<module dir>/prompts` (published dist layout).
 * Returns `null` when none exists — callers fall back to embedded text.
 */
export function resolvePromptDir(moduleUrl: string = import.meta.url): string | null {
  const override = process.env['DSH_BRICKS_PROMPT_DIR'];
  if (typeof override === 'string' && override.length > 0) {
    const candidate = resolve(override);
    return existsSync(candidate) ? candidate : null;
  }
  const here = dirname(fileURLToPath(moduleUrl));
  for (const candidate of [join(here, '..', 'prompts'), join(here, 'prompts')]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function readAsset(dir: string | null, name: string, fallback: string): string {
  if (dir === null) return fallback;
  const file = join(dir, name);
  if (!existsSync(file)) return fallback;
  try {
    const text = readFileSync(file, 'utf8').trim();
    return text.length > 0 ? text : fallback;
  } catch {
    // A permissions/IO problem must not break a model step; the fallback is still correct advice.
    return fallback;
  }
}

export function loadPromptAssets(moduleUrl?: string): PromptAssets {
  const dir = resolvePromptDir(moduleUrl);
  return {
    masterSkill: readAsset(dir, 'master-skill.md', FALLBACK_MASTER_SKILL),
    supervisorContext: readAsset(dir, 'supervisor-context.md', ''),
    guideHint: readAsset(dir, 'guide-hint.md', FALLBACK_GUIDE_HINT),
  };
}

/**
 * Session id of the session a prompt assembly is for, or `null`.
 *
 * `AssembleContext.session` is the whole host `Session` object (`assembleContextFor` passes
 * `agent.session`), and its `id` is the `SessionId` brand — a plain string at runtime, which is
 * exactly what `master_session_id` stores. Shape-read it rather than asserting a class: the prompt
 * layer must keep working against a host that passes nothing (registry-only assemblies pass `{}`).
 */
export function promptSessionId(context: unknown): string | null {
  const session = (context as { readonly session?: { readonly id?: unknown } } | null | undefined)?.session;
  const candidate = session?.id;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

/**
 * Is this prompt assembly for the repo's bound Brick Master?
 *
 * Same rule as the write guard (`host/guard.ts` `isBoundMaster`): **no** binding means no master, so
 * nothing is a builder and no session gets master-only prompt text. Read fresh on every assembly
 * because `brick_claim_master` happens *after* the plugin registers its providers.
 *
 * `null` (no workspace context) is not a builder either: there are no bindings to match, and a
 * workspace that does not resolve is a missing capability, not a promotion.
 */
export function isMasterSession(service: BricksService | null, context: unknown): boolean {
  const sid = promptSessionId(context);
  if (sid === null || service === null) return false;
  try {
    const master = service.readBindings().master_session_id;
    return master !== null && master === sid;
  } catch {
    // An unreadable bindings file is "not the master", never a broken turn.
    return false;
  }
}

/**
 * Render the Master's situational block.
 *
 * Deliberately terse and stable-ordered: this text is rebuilt on every assembly, so it must be
 * cheap to produce and diff-free when nothing changed (identical output means the prompt cache
 * still hits). It never throws — a repo mid-initialization renders "not initialized" instead of
 * failing the turn.
 */
/**
 * Render the situational context for **the session this assembly is for** (defect D).
 *
 * A function (or `null`) is accepted instead of only a service because the situation must describe
 * the session's own workspace: the provider is registered once on the plugin context but
 * re-evaluated per assembly. A resolver returning `null` means "this profile has no workspace yet",
 * which renders an honest prompt rather than a cwd-derived guess.
 *
 * **It also decides whether to render at all (g-020).** `systemPrompt.context()` is a *global*
 * registration: the host calls every provider for every session. Without a session check the
 * "call `brick_init`" text reached every session in the profile — including ones whose workspace is
 * not a brick master repo at all. So the block is returned only when the assembly's session is that
 * repo's bound `master_session_id`; every other session gets the empty string, which the host drops
 * (`PromptContext.text` — "Empty text contributes nothing"; `renderContextSections` filters empty
 * text). The alternative — a "you are not the master" notice — is the same pollution in reverse.
 *
 * Cost: `isMasterSession` runs once per `resolveContext` (the host re-resolves contexts in
 * `assemble()` and again in `refreshContext()`, i.e. twice per model step) and reads one small JSON
 * file. Measured ~3.4 µs per call, ~7 µs per step — against the ~58 µs the situation itself already
 * costs, so re-reading on every assembly (rather than caching) is worth the freshness it buys.
 */
export function renderSituation(
  source: BricksService | (() => BricksService | null) | null,
  context?: unknown,
): string {
  const service = typeof source === 'function' ? source() : source;
  if (!isMasterSession(service, context)) return '';
  if (service === null) {
    // Kept verbatim (wording and shape) but no longer reachable: with no service there are no
    // bindings, so the gate above already answered `false`. It stays because it is the *builder's*
    // view of a profile whose workspace does not resolve yet — the moment a resolver can name a
    // builder for such a profile, this is what that builder must see, not generic advice.
    return '## dsh-bricks state\n\nunavailable: no workspace context yet.\n';
  }
  let situation;
  try {
    situation = service.getSituation();
  } catch (error) {
    return `## dsh-bricks state\n\nunavailable: ${error instanceof Error ? error.message : String(error)}\n`;
  }

  if (!situation.initialized) {
    return [
      '## dsh-bricks state',
      '',
      'No blueprint.yaml yet — call `brick_init` to create the structure, then `brick_set_layers` and `brick_upsert_brick` to build it.',
      '',
    ].join('\n');
  }

  const lines: string[] = [
    '## dsh-bricks state',
    '',
    `structure: \`${situation.structureId ?? '?'}\` · revision ${situation.revision} · edit_mode \`${situation.editMode}\` · write_guard ${situation.writeGuardEnabled ? 'on' : 'off'}`,
    '',
    '### Bricks (bottom-up)',
    '',
  ];
  const graphWarnings: { brickId: string; warning: string }[] = [];

  const layers = [...situation.layers].sort((a, b) => a.level - b.level);
  for (const layer of layers) {
    const bricks = situation.bricks.filter((b) => b.layer === layer.id);
    if (bricks.length === 0) continue;
    lines.push(`- **${layer.id}** (level ${layer.level})`);
    for (const brick of bricks) {
      const tags: string[] = [];
      if (brick.status === 'drifted') tags.push('**drifted**');
      if (brick.status === 'blocked') tags.push('**blocked**');
      if (brick.supervisorSessionId === null) tags.push('no supervisor');
      else tags.push(brick.activity === 'working' ? 'supervisor working' : 'supervisor idle');
      if (brick.graph.state === 'claimed') tags.push('graph supervisor claimed');
      else if (brick.graph.state === 'unclaimed') tags.push('**graph NOT claimed**');
      else if (brick.graph.state === 'binding-inconsistent') tags.push('**graph supervisor.session mismatch**');
      if (brick.graph.ready_without_claim) tags.push('ready ≠ graph delivery');
      if (brick.graph.warning !== null) graphWarnings.push({ brickId: brick.id, warning: brick.graph.warning });
      lines.push(`  - \`${brick.id}\` — ${brick.title} [${brick.status}]${tags.length > 0 ? ` (${tags.join(', ')})` : ''}`);
    }
  }
  if (situation.bricks.length === 0) lines.push('- (no bricks yet)');

  if (situation.graphRequired) {
    lines.push('', '### dsh-graph supervision (Master claimed Graph supervision)', '');
    lines.push(
      `Master session \`${situation.masterGraph.master_session ?? '?'}\` is \`supervisor.session\` of the main workspace's ` +
        '.dsh-graph/project.yaml' +
        (situation.masterGraph.supervisor_claimed_event ? ' (`supervisor.claimed` recorded).' : '.') +
        ' Children follow the parent: each brick supervisor must ' +
        'complete the formal handoff in its own brick workspace — load skill `dsh-graph-supervisor` → call ' +
        '`graph_claim_supervisor` → verify `.dsh-graph/project.yaml` `supervisor.session` equals the bound session → ' +
        'then create goals and criteria with `graph_*` tools. If the brick workspace has no `.dsh-graph/` yet, initialise ' +
        'its graph project first (per dsh-graph). Never substitute direct imports of `dsh-graph/core/ops.js`, ' +
        'hand-written `project.yaml`, or fabricated events. A Brick `ready` receipt is NOT Graph acceptance/delivery.',
    );
  } else if (situation.masterGraph.graph_project_present) {
    lines.push('', '### dsh-graph supervision (master has not claimed)', '');
    lines.push(
      'A dsh-graph project exists at the main workspace but the Brick Master has not claimed Graph supervision ' +
        '(`supervisor.session` is not the master session). Claiming is optional; children are not required to claim.',
    );
  }
  if (graphWarnings.length > 0) {
    lines.push('', '### ⚠ dsh-graph handoff warnings', '');
    for (const item of graphWarnings) lines.push(`- \`${item.brickId}\`: ${item.warning}`);
  }

  lines.push('', '### Siblings', '');
  if (situation.siblings.length === 0) lines.push('- (none — this structure has no neighbouring buildings)');
  for (const sibling of situation.siblings) {
    lines.push(`- \`${sibling.id}\` — ${sibling.title}${sibling.mock !== null ? ` (mock: \`${sibling.mock}\`)` : ' (no mock configured)'}`);
  }

  const drifted = situation.contracts.filter((c) => c.drift || c.status !== 'frozen');
  lines.push('', '### Contracts', '');
  if (situation.contracts.length === 0) lines.push('- (none)');
  for (const contract of situation.contracts) {
    const flag = contract.drift ? ' **spec drifted**' : contract.status !== 'frozen' ? ' (not frozen — blocks dispatch)' : '';
    lines.push(`- \`${contract.id}\` [${contract.status}] provider \`${contract.provider}\`${flag}`);
  }
  if (drifted.length > 0) {
    lines.push('', `⚠ ${drifted.length} contract(s) not dispatch-ready; freeze them before dispatching dependent bricks.`);
  }

  if (situation.pendingProposalIds.length > 0) {
    lines.push('', '### Pending proposals (user must decide)', '');
    lines.push(situation.pendingProposalIds.map((id) => `\`${id}\``).join(', '));
    lines.push('You cannot approve these yourself — they are User-Only routes.');
  }

  if (situation.pendingApprovals.length > 0) {
    lines.push('', '### Sub-supervisor approvals waiting for the user', '');
    for (const approval of situation.pendingApprovals) {
      lines.push(`- \`${approval.brickId}\` awaits approval${approval.toolName !== null ? ` for \`${approval.toolName}\`` : ''}`);
    }
  }

  if (situation.pendingQuestions.length > 0) {
    lines.push('', '### Sub-supervisor questions waiting for the user', '');
    for (const question of situation.pendingQuestions) {
      lines.push(`- \`${question.brickId}\`: ${question.prompt ?? '(question pending)'}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/** Build the `dsh-bricks-master` skill registration from the markdown asset. */
export function makeMasterSkill(assets: PromptAssets): SkillRegistration {
  return {
    name: MASTER_SKILL_NAME,
    description:
      'dsh-bricks Brick Master work guide: bottom-up layering, contract-first dispatch, sub-workspace ' +
      'provisioning, mock-based verification and the Human Gates.',
    content: assets.masterSkill,
    source: 'dsh-bricks-host',
  };
}

/**
 * Render the guide hint **for the session this assembly is for** (g-022).
 *
 * The hint is registered as a global *section*, and a section's text is fixed at registration: the
 * plugin cannot ask the host to re-evaluate a constant per assembly. So the session decision has to
 * happen where the constant is chosen — here, at registration time, via a provider whose answer the
 * host asks for on every assembly.
 *
 * Whether that is even possible was the fork in this defect's plan, and the answer is yes: the host
 * resolves `section.text` exactly like `context.text` — `dsh-system-prompt/lib/index.js`
 * `assemble()` does `const text = typeof section.text === "function" ? section.text(context) : section.text`
 * with the same `AssemblyContext` (`{session, scope, …}`) that reaches a context provider. So this is
 * the same rule, the same helper, and the same precedence as `renderSituation` (g-020): an empty
 * string and "not the builder" are the same answer, and a "you are not the master" notice would be
 * the very pollution the fix removes.
 *
 * What a *section* does with the empty string is not the same as a context, and it is worth being
 * precise because the section path has two stages:
 *
 * - **Render** (`renderPrompt`) drops it: sections are trimmed, and `.filter(text => text.length > 0)`
 *   removes empty ones before joining — the joining is exact, so no separator is left behind.
 * - **Commit** (`assembleSystemAdmission`) drops it too *at first admission* — a section the session
 *   has never seen is appended only `if (complete || section.text.length > 0)`. In the other two
 *   cases the empty text is *not* dropped, and both are honest rather than silent:
 *   - the section was already committed with text and now renders empty → the host writes a visible
 *     retirement notice (`The earlier instructions from <name> no longer apply.`) and the old text is
 *     superseded, never left standing;
 *   - a **rebuilt** prompt (`state.needsRebuild`, e.g. after compaction) keeps a name that had a
 *     committed entry, and `appendSection` trims — so it contributes a zero-length text block.
 *
 * The second case is why `''` — rather than, say, a single space — is the right answer: `''.trim()`
 * stays empty, so a rebuilt prompt has no shell heading and no stray blank line either. The three
 * cases are pinned in `host/tests/guide-hint.test.ts` against the **real** host package.
 *
 * Cost: one small JSON read (the bindings) per assembly, which the plugin's other providers already
 * pay — the host never calls section providers twice per step (`refreshContext` refreshes contexts
 * only), so this is the cheapest possible placement for a per-session section.
 */
export function renderGuideHint(
  source: BricksService | (() => BricksService | null) | null,
  assets: PromptAssets,
  context?: unknown,
): string {
  const service = typeof source === 'function' ? source() : source;
  // No workspace ⇒ no builder ⇒ no hint (g-020's rule, verbatim). Blueprint state is irrelevant:
  // the hint explains *how to work here*, so an uninitialised repo's builder needs it most.
  return isMasterSession(service, context) ? assets.guideHint : '';
}

export interface PromptRegistrationResult {
  readonly guideHint: boolean;
  readonly situation: boolean;
  readonly skill: boolean;
}

/**
 * Register every prompt contribution; each is independently optional.
 *
 * `interpolate: false` on both the hint and the situation text is not cosmetic: DSH interpolates
 * `{{name}}` in prompt text by default, so a brick id, spec path or user message containing braces
 * would either throw `unknown prompt variable` (breaking the turn) or be silently substituted.
 * Our text is data, never a template.
 */
export function registerPrompts(
  ctx: Context,
  service: BricksService | (() => BricksService | null) | null,
  assets: PromptAssets,
  log: (message: string) => void = () => {},
): PromptRegistrationResult {
  const result = { guideHint: false, situation: false, skill: false };
  const serviceOrResolver = service;

  const systemPrompt = (ctx.get('systemPrompt') as SystemPromptService | undefined) ?? null;
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      systemPrompt.section({
        name: GUIDE_HINT_SECTION,
        order: 10,
        interpolate: false,
        // A section's `text` is resolved per assembly by the host (g-022), so the hint can be
        // builder-only without giving up the section — and therefore without moving the order.
        text: (assembly) => renderGuideHint(serviceOrResolver, assets, assembly),
      });
      result.guideHint = true;
    } catch (error) {
      log(`dsh-bricks: guide hint registration failed: ${String(error)}`);
    }
  }
  if (systemPrompt && typeof systemPrompt.context === 'function') {
    try {
      const context: PromptContext = {
        name: SITUATION_CONTEXT,
        order: 40,
        interpolate: false,
        // The assembly context carries `session`; dropping it is what made this text global (g-020).
        text: (assembly) => renderSituation(serviceOrResolver, assembly),
      };
      systemPrompt.context(context);
      result.situation = true;
    } catch (error) {
      log(`dsh-bricks: situation context registration failed: ${String(error)}`);
    }
  }

  const skills = (ctx.get('skills') as Context['skills'] | undefined) ?? null;
  if (skills && typeof skills.register === 'function') {
    try {
      skills.register(makeMasterSkill(assets));
      result.skill = true;
    } catch (error) {
      log(`dsh-bricks: master skill registration failed: ${String(error)}`);
    }
  }

  return result;
}
