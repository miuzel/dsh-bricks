# g-014 — why the HTTP surface was missing, and how it is registered now

Baseline `28fb9ec8`. All measurements below were made in this worktree
(`.worktrees/g-014-att-01`) against the **real** host primitives shipped with DSH:

- `@deepseek-ai/cordis` (fiber / `ctx.inject` / `reflect.provide`), and
- `@deepseek-ai/dsh-host-webserver` (`class WebServer extends Service`),

with `node v26.13.1`. Re-run any block below with `node scripts/probe-http-registration.mjs <mode>`
(`fresh`, `inject`, `inject-headless`, `ordering`, `race`, `exit` with `G014_TIMER=unref|ref`). The
outputs are verbatim from that script; the only edit is dropping the fixed-width leading column
where timings shift between runs.

## 1. Defect

`host/http.ts` read `ctx.get('webServer')` **once** inside `apply()` and, when that returned
`undefined`, logged one line and gave up forever. On the real web profile the route was therefore
never registered: `/api/dsh-bricks/state`, `/api/dsh-bricks/tool-visibility` and every User-Only
approval route answered `404 not found`, while `brick_publish` still handed the human a
`POST .../publish/approve` URL. The blueprint view sat in `data-state="loading"` because there was
no data source at all.

## 2. Root cause is an ordering fact of cordis, not a missing profile row

`probe=fresh` — the same order the real loader uses (plugin row applied in the same tick as the row
that provides `webServer`):

```text
   47ms applied plugin row
   48ms after providing WebServer in the SAME tick: get('webServer')=undefined
   48ms apply: get('webServer')=undefined
   98ms after a macrotask: get('webServer')=object
```

`Service`'s constructor calls `ctx.reflect.provide(name, this)`; a provider becomes visible to
`ctx.get()` only once its fiber is **ACTIVE** (`reflect._getImpl(name, strict)` skips
`fiber.state !== 2`), and a provider's ACTIVE transition happens at the end of its plugin row, after
its (async) `[Service.init]`. A plugin applied in the same tick therefore *always* sees `undefined`.
A one-shot read at `apply` is the bug.

`probe=race` — the real `WebServer` with async init, a retry loop from `apply`, then a real HTTP
request:

```text
   51ms apply(): ctx.get('webServer') = undefined (row is present but not yet ACTIVE)
  153ms registered on retry #2
  153ms webServer.listen port: 45126
  169ms GET /probe → 200
```

## 3. Mechanism chosen: `ctx.inject` + a bounded retry loop

Both witnesses were probed before choosing, rather than assumed from documentation.

`probe=inject` (service provided on a child fiber 120 ms after `apply`):

```text
   45ms apply(): ctx.get('webServer') = undefined
  166ms providing a real WebServer on a child fiber (simulates the web-app row activating)
  171ms ctx.inject(['webServer']) CALLBACK FIRED; scope.webServer=object
  445ms exiting
```

`probe=ordering` (cordis `ctx.inject` callback vs. a pre-armed `setTimeout(0)` tick):

```text
order: inject-callback → poll-tick-0ms → server-port=43916
```

So **`ctx.inject(['webServer'], cb)` works on this host** and fires *first*; it is the primary
witness. Its contract ("run once these services are available; re-run when they change") is also
why registration must be idempotent — `registerHttp` guards on state, so a second callback is a no-op.

Why the bounded retry loop stays, even though `inject` is better (measured, `probe=inject-headless`):

```text
   42ms apply(): ctx.get('webServer') = undefined
  442ms exiting      (no CALLBACK FIRED line: nothing told anyone the surface was missing)
```

A fibre that injects a service with no provider is **silently suspended forever**. "Not activated
yet" and "will never activate" are indistinguishable from inside the plugin, so a loop is the only
way to reach the `failed` state the goal requires (fail-loud), and it is the same mechanism the
reference dsh-graph host uses. The loop is bounded (10 × 100 ms, then 20 × 200 ms ≈ 5 s) and ends in
`failed` with an explicit log line naming the consequence: approval routes unavailable.

`probe=exit` (process-exit cost of the loop):

```text
unref: exited after 47ms (ticks=1)
ref: still running after 1049ms (ticks=10) ⇒ holds the loop open
```

Hence every retry timer is `unref()`ed: a CLI/headless process can still exit promptly.

## 4. Observable state (fail-loud)

| surface | `registered` | `pending` | `failed` |
| --- | --- | --- | --- |
| plugin handle `http.status()` | live | armed watch/retry | registered never happened / threw |
| plugin handle `http.via()` | `immediate` \| `service-watch` \| `poll` | — | — |
| log (stderr) | `registered … ; <how>` | `HTTP surface PENDING …` at apply | `ERROR … never registered …` |
| `GET /api/dsh-bricks/tool-visibility` | `http: 'registered'` | unreachable by definition | unreachable |
| `brick_publish` → `approval_route` | the real `POST` URL | `null` + "APPROVAL ROUTE IS CURRENTLY UNAVAILABLE" | same |

`pending`/`failed` cannot be read over HTTP *because the surface is the thing that is missing* —
that is precisely what makes it unreachable. They are reported on the handle and in the log instead,
and the HTTP reachability of `tool-visibility` itself is the proof that the surface is up.

## 5. Hypotheses considered and rejected

- **`ctx.inject` alone.** Elegant, fires first (measured), but a headless or broken profile then sits
  in a silent forever-suspended fibre: no `failed` state, no log, no diagnosis. Rejected as the sole
  witness.
- **`ctx.on('internal/service', …)`.** The same activation signal, taken from cordis' public event,
  is equivalent to the fibre callback; `inject` is the documented API for exactly this, so the event
  was not used directly.
- **A separate `poll.js` timer file in the plugin directory.** Rejected: no third-party dependency is
  allowed and a file-drop would not dispose with the plugin.
- **Unbounded `dsh-graph`-style polling (40 ticks, silent stop).** Rejected: it ends silently, which
  is the class of failure this goal exists to remove.

## 6. Two browser-only defects the Node suites could not see

Registering the routes was necessary but not sufficient: with the routes live, the real browser
still showed `data-state="loading"`. Two independent client defects were found by driving the real
UI (Chrome 158 over the DSH web app) and fixed here, each with a regression test that fails without
the fix:

1. **`fetch` was called detached.** `resolveGlobalFetch()` returned `globalThis.fetch` as a bare
   function; the browser's `fetch` is an IDL operation on `Window`, so calling it with no receiver
   throws `TypeError: Failed to execute 'fetch' on 'Window': Illegal invocation`. Every blueprint
   request became `TRANSPORT_ERROR`. Node's `fetch` is a plain global function and never brand-checks,
   which is exactly why `npm run test:client` was green. Fixed in `client/api.ts` by invoking it with
   its receiver (`candidate.call(globalThis, …)`); regression test models a branded `fetch`.
2. **A load landing before the first subscribe was dropped.** `BricksStore.set()` discarded every
   write once the store was disposed, and the store's lifetime is the plugin's, not the view's. In the
   real app `apply()` can run more than once and a `GET /state` can land while no view is subscribed
   (or after the fibre that made the mount callback was disposed). The answer arrived, was dropped,
   and the view sat on "正在加载蓝图…" with `status: 'idle'` forever. Fixed in `client/store.ts` by
   retaining every resolved patch (a disposed store simply has no listeners to notify); regression
   tests cover "data before any subscriber" and "data landing during dispose".

The two together are what the g-013 evidence could not distinguish: `loading` looked like "no
routes", and it *was* that — but it was also these, underneath.

## 7. Real-browser acceptance (this worktree)

An isolated profile (`DSH_HOME=<worktree>/tmp/dsh-home`, only `dsh-base` + `dsh-web-app` + `dsh-bricks`
+ `dsh-graph`, `node_modules` mirrored so `dsh-bricks` resolves to **this worktree's `dist/`**) was
started with `dsh web --no-open --port 3187` (final build) and, for the intermediate runs, 3181–3186, and the GUI was driven in the user's real Chrome.
`docs/evidence/g014-browser-network.json` holds the captured responses, the rendered DOM text and the
server log; `docs/evidence/g014-blueprint-view-after-fix.png` is the screenshot.

- server log: `PENDING` at apply → `registered … (service watch)` — the mechanism ran on the real host;
- browser network: `GET /api/dsh-bricks/state?workspace=…` → **200** with the full blueprint
  (3 layers, 3 bricks, 2 edges, revision 9); `GET /api/dsh-bricks/events?workspace=…` → **200**
  `text/event-stream`, frames `retry` + `hello {revision: 9}`;
- the view rendered the canvas: `L2 Application → L1 Kernel → L0 Hardware` with bricks `app`, `cpu`,
  `board` and the contract edges `cpu/isa@^1.0.0` and `board/bus@^1.0.0`.
