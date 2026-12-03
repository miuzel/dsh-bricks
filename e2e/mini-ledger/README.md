# `e2e/mini-ledger/` — the automated acceptance suite for the mini-ledger scenario

This suite drives the **real** dsh-bricks stack — the cordis plugin entry (`apply()`), the real
`brick_*` tool definitions, the real HTTP route table, the real orchestrator, and the real `core/`
engine — against **in-memory host services**. Everything on disk is real: real Git sub-repositories,
real `git archive` / `dist` extraction, a real `local-server` Mock child process on an ephemeral
port. There is **zero external network and zero external service** dependency.

```bash
npm run test:e2e          # this suite only
npm run test:everything   # core + host + client + e2e
```

## What this suite does *not* prove

It does not boot a real DSH process. Goal criteria 2–4 (real installation, `/api` + SSE against the
live host, Blueprint View UI) are a **separate, later phase** and are not claimed here. See
"Reported gaps" below for product defects this suite uncovered but deliberately did not patch.

## The scenario

```
L0 foundation : money-core        (git-archive)   — minor units across differing 币种 exponents
L1 core       : ledger-engine     (dist-extract)  — balanced double-entry posting + consolidation
L2 application: ledger-cli        (dist-extract)  — 多币种 CLI, FX via endpoint_env
                                      └──→ fx-gateway (Sibling, HTTP, endpoint_env=FX_GATEWAY_URL,
                                             mocks/fx-gateway local-server Mock)   [optional]
Contracts (frozen): money-core/money, ledger-engine/posting, ledger-cli/report, fx-gateway/quote
```

`scenario: 'internal-only'` drops the Sibling **and** its contract/edge, and `masterFiles()` derives
`mocks/` from the blueprint rather than from a flag — so a structure with no Sibling genuinely has
no `mocks/` directory. That is the "Sibling and Mock are optional" comparison case.

## Coverage map (goal's 8 loops → files)

| # | Closed loop | File | Notes on the negative controls |
|---|---|---|---|
| ① | `brick_init` + `brick_claim_master` | `loop1-init-claim.test.ts` | tool surface is exactly 19; no User-Only tool anywhere |
| ② | Layering / boundary hard interception | `loop2-layering.test.ts` | same-layer, upward, sibling-as-source, self-loop, undeclared endpoint, illegal cross-layer move, stale CAS — each asserted for **zero side effects** (byte-identical blueprint + unchanged event log) |
| ③ | CAS + User-Only approval | `loop3-cas-user-only.test.ts` | tool-path vs HTTP-path concurrency; approval exists only as an HTTP route |
| ④ | Contract-before-dispatch / drift | `loop4-contracts-drift.test.ts` | dispatch refused while draft (no directive, no wake-up); breaking spec change → `drifted` + Mock invalidation |
| ⑤ | Nested provisioning + Master write guard | `loop5-provision-guard.test.ts` | `..` traversal, parent-dir symlink, repo-escaping symlink, `bash` redirect; `contracts/`/`mocks/`/`integration/` allowed |
| ⑥ | Sub-supervisor binding + SSE | `loop6-supervisor-sse.test.ts` | `brick_report_brick` visible in the supervisor scope only; approval/question badges aggregate and clear |
| ⑦ | Sibling Mock self-containment | `loop7-mock-lifecycle.test.ts` | real process asserted dead via `kill(pid,0)`; failing conformance and crashing `start_cmd` both go red |
| ⑧ | Deterministic integration | `loop8-integration.test.ts` | dirty / drifted / hash-mismatch / mock-leak refusals write nothing; determinism compared across two runs; top-level `scripts/` run with plain Node |

Each loop also carries its **positive** half, so a suite that "passes" by refusing everything cannot
be green.

## Mutation evidence (why these assertions are load-bearing)

Negative controls were verified the only way that means anything: break the guard, confirm the suite
turns red, restore. Each mutation below targets **one** rule; where a second rule would mask it, the
test was rewritten so the target rule is the only one that can reject.

| Mutation | Result |
|---|---|
| `SAME_LAYER` rule disabled | red (1) |
| `UPWARD_LAYER` rule disabled | red (2) |
| sibling-as-source rule disabled | red (1) |
| `assertUserActor` neutered | red (8) |
| brick write guard disabled | red (4) |
| contract-before-dispatch gate removed | red (3) |
| `SUBREPO_DIRTY` gate removed | red (1) |
| mock-leak audit neutered | red (1) |
| drift propagation disabled | red (1) |
| CAS — **both** layers removed | red (3) |

The CAS row is deliberate: CAS is enforced twice (once in `submitBlueprintChange`, once under the
lock in `writeBlueprint`). Removing only one layer still refuses the write, which is
defense-in-depth working as intended, not a test gap — the mutation only becomes observable when
both layers go.

## Reported gaps

This suite reports defects it cannot fix within its own scope; they are fixed in follow-up goals.

1. **Supervisor contract context omits the consumer side** (`host/service.ts`, `getSupervisorContext`).
   **Fixed in g-009.** `consumedContracts` and `upstreamBrickIds` were derived from **inbound** edges
   (`e.to === brickId`) although the blueprint draws edges consumer (`from`) → provider (`to`), so
   `consumes` was `[]` for *every* brick and `upstreamBrickIds` was inverted (`money-core` was told
   its consumer was its upstream). The derivation now follows the real edge direction; the
   regression guard is
   `loop6-supervisor-sse.test.ts › derives the supervisor contract context from outgoing edges`,
   and the consumer half is asserted end-to-end in the dispatched directive by
   `loop4-contracts-drift.test.ts › freezes contracts from the spec file on disk …`.
   Negative control (g-009): reverting `getSupervisorContext` to inbound-edge derivation turns both
   of those assertions, plus `host/tests/orchestrator.test.ts › derives consumedContracts/… across
   layers`, red (1 each); restoring it returns the suite to green.
2. **`brick_integrate` never starts the Sibling Mock around `integration.verify_cmd`**
   (`core/integrate.ts`). `sibling_mode: 'mock'` is accepted, recorded in the lock and reported, but
   `startSiblingMock` is only called by `verifyContracts`, so the integration test receives no
   `FX_GATEWAY_URL`. DESIGN §8.3.1 / §717 say it should. The verifier therefore asserts the FX path
   *when* the env is present and always asserts the env-based wiring, instead of pretending.

## Determinism & hermeticity notes

- Git runs with `GIT_CONFIG_GLOBAL=/dev/null`, fixed author identities and fixed commit dates, so
  commit shas are a pure function of content.
- The Mock binds an ephemeral port chosen by the kernel; readiness is decided by its declared
  `healthcheck`, never by assuming a fixed port.
- Temp roots are created under the OS temp dir and removed in `after()`. The standalone-script test
  executes `node scripts/*.mjs` with `NODE_PATH` cleared, so it proves independence from the plugin
  rather than from the cwd.
