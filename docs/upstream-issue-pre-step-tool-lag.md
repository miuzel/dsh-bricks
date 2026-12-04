# Upstream issue: `agent/pre-step` cannot change the tool catalogue of the step it runs in

**For:** DeepSeek Harness (`@deepseek-ai/dsh-*`) maintainers
**Reported by:** dsh-bricks plugin, target g-013 (problem 1)
**Host version observed:** `0.2.3-alpha.3`
**Severity:** low for the host, high for any plugin that gates its tools on user input
**Status in dsh-bricks:** worked around (model-visible notice; see "How we live with it")

## Summary

A plugin that needs to add tools to an Agent *in reaction to the message that opened the step* has no
way to do so for that step. `agent/pre-step` is the earliest waterfall a plugin can observe, but by
the time it runs the step's tool catalogue has already been captured and rendered into the system
prompt. A `AgentToolRegistry.set()` performed inside the hook takes effect only on the **next** step.

The result is a one-step lag between "the user asked for a capability" and "the model can use it",
which the model cannot distinguish from a deliberate gating policy.

## Evidence (reproducible against the installed host)

`scripts/probe-pre-step-order.mjs` in the dsh-bricks repo:

```console
$ node scripts/probe-pre-step-order.mjs
{
  "mode": "emit-order",
  "declarationsSeenByModelThisStep": [],
  "declarationsSeenByModelNextStep": ["brick_get_blueprint", "brick_inspect_brick"],
  "preStepIsTooLate": true
}

$ node scripts/probe-pre-step-order.mjs --source-check
{
  "offsets": { "capture": 25358, "assemble": 25440, "waterfall": 25618 },
  "captureBeforeAssembleBeforeWaterfall": true
}
```

The probe drives the host's own `AgentToolRegistry` and `ToolStep.capture`, and additionally greps the
shipped bundle for the statement order.

## Root cause (file : line, version `0.2.3-alpha.3`)

`@deepseek-ai/dsh-agent-loop/lib/index.js`, `preStep()`, in this exact order:

| # | statement | effect |
|---|-----------|--------|
| 1 | `const toolStep = ToolStep.capture(this.loopCtx.tools, this);` | the step's tool set is **frozen** here |
| 2 | `await this.loopCtx.systemPrompt.assemble({ ..., toolStep })` | the catalogue is rendered into the prompt from the frozen set |
| 3 | `await this.dispatch.waterfall('agent/pre-step', {...})` | plugins run **after** both |
| 4 | `return { ...decision, assembly, selection, toolStep }` | the frozen `toolStep` is what the loop keeps |

`ToolStep`'s own docstring states the intent:

> Additions and replacements made while the model responds take effect in the next step; a declared
> tool that is removed or withdrawn for the Agent fails the step's unstarted calls as `UNKNOWN_TOOL`.
> — `@deepseek-ai/dsh-tools/lib/types/step.d.ts`

## Why a plugin cannot work around it

- The only earlier hooks are `tools/result` and `session/event`, which fire **even later** (after the
  tool round-trip / after the message is committed).
- `agent/request` is both later and deprecated, and its documentation says it cannot mutate messages.
- There is no hook between "messages claimed" and "`ToolStep.capture`".
- Per the plugin contract, a plugin cannot patch host modules; `installModuleHooks` would be a
  monkey-patch of the host's own step preparation, which no plugin should do.

## What we do instead (and why it is not a substitute for a fix)

dsh-bricks activates inside `agent/pre-step` (so the tools appear on the very next step rather than
after an extra tool round-trip) **and** sends the Agent a model-visible `followup` notice:

> They appear in your tool list starting with your next step — not this one. … A `brick_*` call made
> in this same step fails with `unknown tool`. That is expected … do not look for a way to re-inject,
> re-enable or register the tools, and do not conclude the policy is "tools are gated on demand".

This closes the *user-visible* defect (the model no longer wastes a step or misreads the policy) but
still costs one step and relies on the model reading the notice.

## Suggested host-side options (any one would remove the lag)

1. **Dispatch `agent/pre-step` before `ToolStep.capture`**, and capture afterwards using the (possibly
   replaced) messages. The waterfall already receives `messages`, so a listener that adds a skill body
   would then be reflected in the same step's catalogue.
2. **Re-capture after the waterfall** when a listener reports that the Agent's tool set changed, e.g.
   expose a `payload.invalidateTools()` the loop honours between steps 3 and 4.
3. **A dedicated hook** such as `agent/tools-resolve` that runs between `capture` and `assemble`, with
   the claimed messages as input — narrower than (1) and does not change existing waterfall semantics.

Option 3 is the smallest change and cannot break existing `agent/pre-step` listeners, which currently
rely on running after assembly (e.g. to inspect `toolStep`).

## Repro project

`dsh-bricks` repo, `scripts/probe-pre-step-order.mjs` (dependency-free; imports the host by absolute
path). Its exit code is `0` when the lag is present and `1` if a host ever fixes the ordering, so it
can be used as an upstream regression check.
