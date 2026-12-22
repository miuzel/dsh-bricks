# g-018 — real-host evidence: a spawned supervisor now composes its Agent preset

**Environment**: the real `@deepseek-ai/dsh` installation (`0.2.3-alpha.2`), booted in-process through
the same `prepareProfile` → `createRuntimeResolution` → `boot` path the `dsh` CLI uses, with the shipped
`headless` bundle plus a real `standard` preset row (`@deepseek-ai/dsh-agent-preset` composing
`dsh-tool-bash`, `dsh-tool-fs`, `dsh-tool-fs-search`, `dsh-tool-jobs`, `dsh-tool-skill`) and
`agent-preset-registry { default: standard }`. No mock host services are involved; only the LLM turn is
absent (no provider credential in the verification sandbox). A preset is mounted inside the Agent's
setup callback — before any model call — so the LLM is irrelevant to what is measured here.

**Script**: `docs/evidence/g018-verify-real.mjs` (run with `DSH_HOME`, `G018_WS`, `G018_PATCH`).
It drives the plugin's real tool definitions (`brick_init` → `brick_provision_workspace` →
`brick_bind_supervisor`) from an activated Master session, then asks the **real** preset registry which
preset each Agent actually composed (`agentPresets.composedPreset(agent.ctx)`), and reads each Agent's
callable tools through `ctx.tools.get(name, agent)`.

**Both runs start from a clean brick project and a fresh session id** (same workspace, same profile,
same overlay except the `dsh-bricks` build under test).

## Raw results (`g018-preset-real-host.txt`)

| | BEFORE — baseline `12dfea6` build | AFTER — this fix |
| :--- | :--- | :--- |
| supervisor `composedPreset` | **`null`** | **`"standard"`** |
| bind result `agentPreset` | *(field absent)* | `standard` |
| callable tools | bash, read, write, edit, glob, grep + brick_report_brick | same |

## What this proves, and what it does not

**Proves** the defect and its fix precisely: on the baseline the supervisor session composed **no**
preset at all, while the same profile's ordinary session composed `standard`; with the fix the
supervisor composes `standard` and still carries `brick_report_brick` (added, not replaced).

**Does not** prove the user-visible symptom via `ctx.tools.get`: a control Agent created with an
**empty** setup also answers "callable" for `bash`/`read`/`write` in this host composition, so that
particular probe is not preset-sensitive and cannot distinguish the two builds. The honest
discriminator is `composedPreset`, which is what the table reports. The end-user symptom (a supervisor
whose first turn has no file/bash tools) follows from the preset being absent — that is the causal link
the fix closes, and it is asserted directly (`host/tests/preset-composition.test.ts`) as well as
observed here.

## Reproduce

```bash
cd tmp/e2e-real
rm -rf ws/.dsh-brick-project ws/bricks
DSH_HOME=$PWD/home G018_WS=$PWD/ws G018_PATCH=$PWD/patch.yml G018_RUN=after$RANDOM node verify-real.mjs
```
