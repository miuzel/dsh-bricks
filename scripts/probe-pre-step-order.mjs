#!/usr/bin/env node
/**
 * `scripts/probe-pre-step-order.mjs` — does `agent/pre-step` run *before* the step's tool catalogue
 * is frozen?
 *
 * g-013 problem 1 proposed moving activation from `tools/result` + `session/event` onto the
 * `agent/pre-step` waterfall, on the belief that a `AgentToolRegistry.set()` performed inside that
 * hook would be visible to *the same step's* tool declarations. This probe settles that belief
 * against the **installed** host, not against documentation.
 *
 * It drives the host's own primitives — `AgentToolRegistry`, `ToolStep.capture`, and the real
 * `preStep()` ordering transcribed from `@deepseek-ai/dsh-agent-loop`'s step preparation — and
 * reports what the model would actually see.
 *
 * Two modes:
 *
 * - `--emit-order` (default): reproduces the loop's ordering verbatim
 *   (`ToolStep.capture` → assemble → `agent/pre-step` waterfall) and asserts the captured step
 *   the model sees is the pre-hook one.
 * - `--source-check`: greps the installed `dsh-agent-loop` bundle for the statement order, so the
 *   claim is backed by the shipped artifact and fails loudly when the host changes.
 *
 * Exit code 0 = the finding holds (pre-step is too late); 1 = the host behaved differently and the
 * real fix became available; 2 = the probe could not run (host not installed).
 *
 * This file is a *diagnostic*, not part of the plugin runtime: it imports host packages by absolute
 * path and never ships in `dist/`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOST_PACKAGES = join(
  '/home/miuzel/.local/share/fnm/node-versions/v26.13.1/installation/lib/node_modules/@deepseek-ai/dsh',
  'node_modules',
  '@deepseek-ai',
);

const args = new Set(process.argv.slice(2));

function fail(code, message) {
  console.error(`probe: ${message}`);
  process.exit(code);
}

if (!existsSync(HOST_PACKAGES)) fail(2, `host packages not found at ${HOST_PACKAGES}`);

const requireFromHost = createRequire(join(HOST_PACKAGES, 'dsh-tools', 'package.json'));
const toolsEntry = requireFromHost.resolve('@deepseek-ai/dsh-tools/pipeline');
const { AgentToolRegistry, ToolStep } = await import(pathToFileURL(toolsEntry).href);

/** A tool definition shaped the way the host's `assertToolDefinition` expects. */
function makeTool(name) {
  return {
    name,
    description: `${name} (probe)`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: false },
      render: () => [{ type: 'text', text: name }],
    },
    async execute() {
      return {};
    },
  };
}

// ---------------------------------------------------------------------------
// Mode 1: reproduce the loop's ordering
// ---------------------------------------------------------------------------

function emitOrder() {
  const registry = new AgentToolRegistry();
  for (const name of ['brick_get_blueprint', 'brick_inspect_brick']) registry.register(makeTool(name));

  // Stands in for the host's Agent: only identity matters to the per-Agent `added` map.
  const agent = { id: 'probe-agent', session: { id: 'probe-session' } };

  // The session has not loaded the skill yet: the catalogue the model sees is empty.
  registry.set(agent, []);
  const beforeHook = registry.getAll(agent).map((tool) => tool.name);

  // --- verbatim ordering from dsh-agent-loop `preStep()` -------------------
  // 1. capture the step's entries
  const toolStep = ToolStep.capture(registry, agent);
  // 2. (systemPrompt.assemble({ ..., toolStep }) consumes it — the catalogue is frozen here)
  // 3. the `agent/pre-step` waterfall runs *now*; our activation listener fires here
  const hookRan = { get: false };
  const activateInsideHook = () => {
    hookRan.get = true;
    registry.set(agent, ['brick_get_blueprint', 'brick_inspect_brick']);
  };
  activateInsideHook();
  // 4. the loop returns `{ ...decision, assembly, selection, toolStep }` — the *captured* toolStep
  const declarationsThisStep = toolStep.declarations.map((tool) => tool.name);

  // What the registry offers for the *next* step.
  const declarationsNextStep = ToolStep.capture(registry, agent).declarations.map((tool) => tool.name);

  const finding = {
    hookConstruct: 'agent/pre-step (waterfall)',
    toolVisibilityBeforeHook: beforeHook,
    declarationsSeenByModelThisStep: declarationsThisStep,
    declarationsSeenByModelNextStep: declarationsNextStep,
  };

  const preStepIsTooLate =
    hookRan.get === true &&
    declarationsThisStep.length === 0 &&
    declarationsNextStep.length === 2;

  console.log(JSON.stringify({ mode: 'emit-order', ...finding, preStepIsTooLate }, null, 2));

  if (!preStepIsTooLate) {
    console.error(
      'probe: UNEXPECTED — a pre-step activation *did* reach the same step\'s declarations; ' +
        'the real timing fix is available and problem 1 should use agent/pre-step as primary.',
    );
    process.exit(1);
  }
  console.log(
    'probe: CONFIRMED — AgentToolRegistry.set() inside agent/pre-step cannot change the step that ' +
      'is being prepared; it lands in the next step only.',
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Mode 2: verify the ordering in the installed artifact
// ---------------------------------------------------------------------------

function sourceCheck() {
  const loopDir = join(HOST_PACKAGES, 'dsh-agent-loop');
  const loopFile = existsSync(join(loopDir, 'package.json'))
    ? join(loopDir, JSON.parse(readFileSync(join(loopDir, 'package.json'), 'utf8')).main.replace(/^\.\//, ''))
    : null;
  if (loopFile === null || !existsSync(loopFile)) fail(2, 'dsh-agent-loop bundle not found');
  const source = readFileSync(loopFile, 'utf8');

  const captureAt = source.indexOf('ToolStep.capture(this.loopCtx.tools, this)');
  const assembleAt = source.indexOf('systemPrompt.assemble(', captureAt);
  const waterfallAt = source.indexOf('waterfall("agent/pre-step"', captureAt);

  const ordered = captureAt >= 0 && assembleAt > captureAt && waterfallAt > assembleAt;

  console.log(
    JSON.stringify(
      {
        mode: 'source-check',
        file: loopFile,
        offsets: { capture: captureAt, assemble: assembleAt, waterfall: waterfallAt },
        captureBeforeAssembleBeforeWaterfall: ordered,
      },
      null,
      2,
    ),
  );

  if (!ordered) {
    console.error('probe: UNEXPECTED — installed loop does not capture tools before agent/pre-step.');
    process.exit(1);
  }
  console.log(
    'probe: CONFIRMED — in the installed dsh-agent-loop, ToolStep.capture() and systemPrompt.assemble() ' +
      'both run before the agent/pre-step waterfall.',
  );
  process.exit(0);
}

if (args.has('--source-check')) sourceCheck();
else emitOrder();
