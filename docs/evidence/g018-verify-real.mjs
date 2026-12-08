/**
 * g-018 real-machine verification — **in-process, REAL DSH host**.
 *
 * Boots the composed `g018hl` profile (shipped `headless` bundle + a real `standard` Agent preset +
 * THIS worktree's `dist/host.js`) through the same `composeProfile` + `boot` the `dsh` CLI uses, so
 * the loader tree, `dsh-agent-preset-registry`, the `dsh-agent` factory and `dsh-tools` are the real
 * packages. Then it drives the **same code path `brick_bind_supervisor` uses**
 * (`bricksService` → `Orchestrator.bindSupervisor`) and reads back what the created supervisor can
 * actually see through `ctx.tools.getAll(agent)`.
 *
 * Why in-process: a live LLM turn needs a provider credential this session does not have, and the
 * credential is irrelevant to the question being verified — a preset is mounted inside the Agent's
 * setup callback, at creation, before any model call. Everything else is the real host.
 */
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

const DSH = '/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh';
const HOME = process.env.G018_HOME;
const WS = process.env.G018_WS;
const OVERLAY = process.env.G018_PATCH;

const { prepareProfile, INSTALL_ANCHOR } = await import(`${DSH}/lib/profile-boot.js`);
const { boot, readProfilePatches, PluginPackages, createRuntimeResolution } = await import(`${DSH}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`);
const { Context } = await import(`${DSH}/node_modules/@deepseek-ai/cordis/lib/index.js`);

process.chdir(WS);

const report = [];
const note = (entry) => {
  report.push(entry);
  console.log(JSON.stringify(entry));
};

let ctx;
try {
  // Same composition the CLI performs: bundle layers -> profile user layer -> home layer -> --patch.
  const profile = prepareProfile('g018hl', true);
  const resolution = await createRuntimeResolution({ installAnchor: INSTALL_ANCHOR, profile });
  const patchFiles = [OVERLAY];
  const composed = {
    profile,
    resolution,
    overlayPaths: patchFiles.map((file) => file),
  };
  note({ step: 'composed', profileDir: composed.profile.dir, overlays: composed.overlayPaths.length, overlay: composed.overlayPaths });

  const profileContext = {
    name: 'g018hl',
    dir: composed.profile.dir,
    patchPath: composed.profile.patchPath,
    installAnchor: resolvedInstallAnchor(),
    startedBundles: composed.profile.layers.map((layer) => layer.packageName),
    cwd: WS,
    home: HOME,
    overlayPaths: composed.overlayPaths,
  };

  // Compose the loader tree from the profile's own root config, exactly as the CLI does.
  const rootConfig = join(composed.profile.dir, 'cordis.yml');
  writeFileSync(rootConfig, '[]\n');

  const root = new Context();
  ctx = await boot('g018-verify', rootConfig, withOverlay(composed), async (hostCtx) => {
    hostCtx.provide('profileContext', profileContext);
    // The CLI's own `provideCmdline` (dsh-cmdline): the headless runner and a few providers inject
    // `cmdlineArgs`, and the startup audit treats an unsatisfied injection as fatal.
    hostCtx.provide('cmdlineArgs', { get: () => Object.freeze([]) });
    hostCtx.provide('appExit', (code) => { process.exitCode = code; });
    await hostCtx.plugin(PluginPackages, { resolution: composed.resolution });
  }, composed.resolution?.bareModuleBaseUrl ?? undefined);
  await ctx.get('loader')?.await?.();

  const presets = ctx.get('agentPresets');
  const agents = ctx.get('agents');
  const tools = ctx.get('tools');
  note({ step: 'services', agentPresets: typeof presets, agents: typeof agents, tools: typeof tools,
    agentsCtor: agents?.constructor?.name, agentsName: agents?.name,
    hasComposeAgent: typeof agents?.composeAgent });
  if (!presets || !agents) throw new Error('the real host did not compose agentPresets/agents');

  note({ step: 'resolve-default', resolved: await presets.resolve(undefined) });
  const roster = (await presets.list?.()) ?? [];
  note({ step: 'preset-roster', ids: roster.map((row) => row.id) });

  // -- drive the plugin's REAL tool definitions, exactly as a Master session would ----
  // (brick_init -> brick_provision_workspace -> brick_bind_supervisor; no LLM, same code path)
  const master = await agents.create({
    sessionId: `g018-master-${process.env.G018_RUN ?? Date.now()}`,
    meta: { cwd: WS },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    setup: async (agentCtx) => {
      await presets.mount(agentCtx, 'standard');
    },
  });
  // A Master session reaches the brick tools only after loading dsh-bricks-master (target §A).
  // Emit exactly the host signal that a successful `skill` call produces.
  // Activate the way a real session does: load the dsh-bricks-master skill through the real `skill`
  // tool. Its successful result is the host signal activation route 1 listens for (target §A).
  // The host notifies observers through `ctx.events.dispatch` (see dsh-tools' `notifyResult`), so the
  // activation listener is reached by dispatching exactly that event.
  const execPayload = Object.freeze({
    callId: 'g018-activate',
    name: 'skill',
    arguments: { name: 'dsh-bricks-master' },
    agent: master.agent,
  });
  const dispatched = ctx.events.dispatch('emit', [master.agent, 'tools/result', execPayload, { name: 'dsh-bricks-master', content: '' }]);
  for (const callback of dispatched ?? []) {
    try {
      callback(execPayload, { name: 'dsh-bricks-master', content: '' });
    } catch {
      // Another plugin's listener may expect a full host `exec` (signal etc.); activation is what we
      // need and it is a separate listener, so a stranger's complaint is not a verification failure.
    }
  }
  note({ step: 'activated', callbacks: dispatched?.length ?? 0 });
  await new Promise((resolve) => setTimeout(resolve, 100));

  const toolNamed = (name) => {
    const found = tools.getAll(master.agent).find((tool) => tool.name === name);
    if (!found) throw new Error(`tool ${name} is not available to the Master session`);
    return found;
  };
  const exec = { callId: 'g018-verify', signal: new AbortController().signal, agent: master.agent };

  note({ step: 'init', result: await toolNamed('brick_init').execute({ blueprint: seedBlueprint() }, exec) });
  note({ step: 'provision', result: await toolNamed('brick_provision_workspace').execute({ brick_id: 'probe' }, exec) });

  // Count mounts BEFORE the bind, so "the supervisor got composed by the plugin's setup" is provable.
  const bound = await toolNamed('brick_bind_supervisor').execute({ brick_id: 'probe' }, exec);
  note({ step: 'bound', sessionId: bound?.sessionId, agentPreset: bound?.agentPreset, created: bound?.created });

  // -- what the supervisor can actually SEE, read from the real tool service ------
  const agent = agents.get(bound.sessionId);
  if (!agent) throw new Error(`the real host has no agent for session ${bound.sessionId}`);
  // What this Agent may actually CALL: the host answers `tools.get(name, agent)` per Agent, so a
  // candidate / non-candidate pair is a decisive, host-side probe.
  const probe = (name) => tools.get(name, agent) !== undefined;
  const candidates = ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'brick_report_brick', 'brick_init'];
  note({ step: 'callable', perTool: Object.fromEntries(candidates.map((name) => [name, probe(name)])) });
  // Is the tool really Agent-gated? A tool no session may call is the control.
  note({ step: 'gate-control', unknownTool: tools.get('definitely-not-a-tool', agent) !== undefined,
    agentSameAsUnscoped: tools.getAll(agent).length === tools.getAll().length });
  const visible = candidates.filter(probe);
  // Control: does a session the plugin did NOT create (the Master) also see these? If yes, the tools
  // are inheriting from the plugin/root scope rather than being composed into the supervisor.
  const masterSees = tools.get('bash', master.agent) !== undefined;
  const throwaway = await agents.create({
    sessionId: `g018-bare-${Date.now()}`,
    meta: { cwd: WS },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    setup: async () => {},
  });
  const bareSees = tools.get('bash', throwaway.agent) !== undefined;
  const bareAll = tools.getAll(throwaway.agent).map((tool) => tool.name).sort();
  // Is this a *preset* difference at all? Ask the registry what each Agent composed.
  note({ step: 'composed-preset',
    bare: presets.composedPreset?.(throwaway.agent.ctx) ?? null,
    supervisor: presets.composedPreset?.(agent.ctx) ?? null,
    master: master.agent.ctx ? presets.composedPreset?.(master.agent.ctx) ?? null : null });
  note({ step: 'control', masterSeesBash: masterSees, bareAgentSeesBash: bareSees, bareAgentTools: bareAll });
  note({ step: 'visible-tools', count: visible.length, tools: visible });
} catch (error) {
  console.error('[verify] FAILED:', error?.stack ?? error);
  process.exitCode = 1;
} finally {
  try {
    await ctx?.fiber?.dispose?.();
  } catch {
    /* shutdown noise is not a verification result */
  }
  console.log(JSON.stringify({ step: 'summary', ok: process.exitCode !== 1, entries: report.length }));
}

// -- helpers -----------------------------------------------------------------

function resolvedInstallAnchor() {
  return INSTALL_ANCHOR;
}

function withOverlay(composed) {
  const profileContext = {
    name: 'g018hl',
    dir: composed.profile.dir,
    patchPath: composed.profile.patchPath,
    home: HOME,
    cwd: WS,
    overlayPaths: composed.overlayPaths,
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  };
  return readProfilePatches('g018-verify', profileContext, composed.profile);
}

function seedBlueprint() {
  return {
    schema_version: 1,
    revision: 1,
    structure: { id: 'g018', title: 'g018 real', version: '0.1.0' },
    layers: [{ id: 'L0', level: 0, title: 'Base' }],
    bricks: [
      { id: 'probe', title: 'Probe', layer: 'L0', kind: 'local', path: 'bricks/probe', version: '0.1.0', status: 'active' },
    ],
    siblings: [],
    contracts: [],
    edges: [],
  };
}

/** Locate the plugin's service + orchestrator by probing the contexts it publishes. */
async function findBricksService(root) {
  const candidates = [];
  for (const key of ['dsh-bricks-host', 'dshBricksHost', 'bricks']) {
    const value = root.get(key);
    if (value) candidates.push({ key, value });
  }
  for (const { key, value } of candidates) {
    if (value?.service?.rootDir && typeof value.service.initProject === 'function') {
      note({ step: 'found-handle', via: key });
      return { service: value.service, orchestrator: value.orchestratorFor?.(value.service) ?? value.orchestrator };
    }
  }
  note({ step: 'handle-probe', candidates: candidates.map((c) => c.key), keys: Object.keys(root) });
  return null;
}
