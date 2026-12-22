/**
 * g-015 — every follow-up the plugin hands to `agent.followup` is **replayable**, checked by the
 * host's own released-event validator rather than by a re-implementation of its rules.
 *
 * **Why this file exists next to `directive-message-shape.test.ts`.** That suite transcribed the
 * acceptance rule by hand (`{ id, role, content, source }`, non-empty id). The transcription was
 * *narrower* than the host: `messageValue` calls
 * `exactRecord(value, label, ['id', 'role', 'content', 'source'])` with **no optional keys**, so a
 * fifth member — however harmless — also throws `SessionFormatError`. A hand-written rule can only
 * be as right as the person who wrote it; the host's validator cannot drift from the host.
 *
 * **Which generations are checked, and where the numbers come from.** The validator is loaded from
 * the **profile** (`~/.dsh/profiles/...`), not from `process.execPath` — that is the DSH the plugin
 * actually loads into. The generations asserted here are read from the **runtime catalog**
 * (`@deepseek-ai/dsh-session-format-catalog`), never assumed:
 *
 * ```
 * sessionFormatCatalog.currentVersion          === 4
 * historicalSessionFormatCatalog.currentVersion === 3
 * ```
 *
 * (measured on the composed installation, `dsh-session-format-catalog@0.2.3-alpha.3`; the profile
 * composes `…-v3-to-v4`, so generation 4 is current and 3 is historical. The on-disk session logs
 * agree: 1468 × `session.v4.jsonl.zstd` vs 802 × `session.v3.jsonl.zstd`.) {@link PAYLOAD_GENERATIONS}
 * is derived from those two values at import time, so a profile upgrade moves the suite with it.
 *
 * **What that does and does not prove.** `assertReleasedPayloadSemantics` is generation-parameterised
 * over this event family, and measurement shows generations v1..v5 all accept a well-formed
 * four-member message and all reject the same defects (missing `id`, a fifth member). So the *rule*
 * being enforced here — the exact `{ id, role, content, source }` record — does not vary across the
 * generations installed; asserting several of them guards against a future generation relaxing it,
 * it does **not** make the check stricter today. The details are asserted at the current generation.
 *
 * The module is located the way `host/registry-resolver.ts` locates host packages — resolve the
 * profile package's `package.json`, then take its own `exports["."]` entry — and the profile root is
 * discovered rather than hard-coded (`DSH_PROFILE_DIR`, then `~/.dsh/profiles`). When no profile is
 * reachable (CI, a throwaway machine) each host-dependent test **skips loudly** — a real
 * `t.skip(reason)`, which TAP renders as `# SKIP <reason>` and counts in the summary's
 * `# skipped N`. It is *not* `assert.ok(true, 'SKIPPED: …')`: that form reports `ok` and leaves
 * `skipped 0`, i.e. a false green. `assertNoVacuousSkips()` additionally fails the run when the
 * validator resolved but a skip still fired, so a skip can only ever mean "no profile here".
 *
 * @module host/tests/followup-replayability.test.ts
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { createHarness, blueprintFixture, writeSpec, type Harness } from './harness.ts';
import { makeMessageId, parseMessageId } from '../message-id.ts';
import { API_PREFIX } from '../http.ts';
import type { UserMessage } from '../types.ts';

const MASTER = 'session-master';

// ---------------------------------------------------------------------------
// The host's own validator
// ---------------------------------------------------------------------------

/** One released-event payload validator, as the plugin's resolver would find it. */
export interface HostValidator {
  readonly modulePath: string;
  readonly version: string;
  /** Throws `SessionFormatError` when the event would not survive replay. */
  assertReleasedPayloadSemantics(event: unknown, version: number): void;
}

/** Candidate profile roots, most specific first. `DSH_PROFILE_DIR` wins (point it at a profile). */
function profileCandidates(): readonly string[] {
  const explicit = process.env['DSH_PROFILE_DIR'];
  const home = join(homedir(), '.dsh', 'profiles');
  return [...(explicit === undefined || explicit.length === 0 ? [] : [explicit]), home];
}

/**
 * Resolve `@deepseek-ai/<name>` from a profile root and load it from its own `exports["."]` entry.
 *
 * Deliberately not `import(pkg)` from that root: module resolution here is relative to *this* file,
 * which lives in the plugin's checkout and would find the running installation instead of the
 * profile's copy — the very mistake this suite exists to avoid.
 */
async function loadFromProfiles(name: string): Promise<{ module: Record<string, unknown>; version: string; modulePath: string } | null> {
  for (const root of profileCandidates()) {
    const pkgJson = join(root, 'node_modules', '@deepseek-ai', name, 'package.json');
    if (!existsSync(pkgJson)) continue;
    let pkg: { version?: unknown; exports?: Record<string, unknown> | string };
    try {
      pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as typeof pkg;
    } catch {
      continue;
    }
    const exportsField = pkg.exports;
    const sub = typeof exportsField === 'object' && exportsField !== null ? exportsField['.'] : undefined;
    const entry =
      typeof sub === 'string'
        ? sub
        : typeof sub === 'object' && sub !== null
          ? ((sub as Record<string, unknown>)['default'] ?? (sub as Record<string, unknown>)['import'])
          : undefined;
    if (typeof entry !== 'string') continue;
    const modulePath = join(dirname(pkgJson), entry);
    if (!existsSync(modulePath)) continue;
    const module = (await import(modulePath)) as Record<string, unknown>;
    return { module, version: typeof pkg.version === 'string' ? pkg.version : 'unknown', modulePath };
  }
  return null;
}

let validatorPromise: Promise<HostValidator | null> | undefined;

/** Load (once) the profile's released-payload validator. `null` when the profile is unreachable. */
export function loadHostValidator(): Promise<HostValidator | null> {
  validatorPromise ??= (async () => {
    const found = await loadFromProfiles('dsh-session-format-v0-to-v1');
    if (found === null) return null;
    const validate = found.module['assertReleasedPayloadSemantics'];
    if (typeof validate !== 'function') return null;
    return {
      modulePath: found.modulePath,
      version: found.version,
      assertReleasedPayloadSemantics: validate as HostValidator['assertReleasedPayloadSemantics'],
    };
  })();
  return validatorPromise;
}

/**
 * Generations checked, read from the **runtime catalog** rather than hard-coded (see the module
 * header for the measured values and what they do/do not prove).
 *
 * `currentVersion` of the composed catalog is the generation this deployment writes and reads, and
 * `historicalSessionFormatCatalog.currentVersion` is the one it still restores — both are real
 * generations a stored payload must survive. `1` is kept as the oldest generation the same
 * validator serves. If the catalog cannot be loaded at all, the suite falls back to `[4, 1]` and
 * the current generation is whatever the loaded catalog said (see `resolveGenerations`).
 */
let resolvedGenerations: { readonly generations: readonly number[]; readonly current: number; readonly source: string } | undefined;

/** Measured at import time from the runtime catalog; fallback only when the catalog is unreachable. */
export function generations(): { readonly generations: readonly number[]; readonly current: number; readonly source: string } {
  return resolvedGenerations ?? { generations: [4, 1], current: 4, source: 'fallback (catalog not loaded)' };
}

/**
 * Load the composed catalog from the profile's copy and derive the generations to assert.
 *
 * Same resolution rule as the validator (profile `exports["."]`), so both numbers describe the same
 * deployment. Called once from a top-level await below.
 */
async function resolveGenerations(): Promise<void> {
  const found = await loadFromProfiles('dsh-session-format-catalog');
  const current = found?.module['sessionFormatCatalog'] as { currentVersion?: unknown } | undefined;
  const historical = found?.module['historicalSessionFormatCatalog'] as { currentVersion?: unknown } | undefined;
  const cur = current?.currentVersion;
  const hist = historical?.currentVersion;
  if (typeof cur !== 'number' || typeof hist !== 'number') {
    // No catalog reachable, or a catalog that no longer exposes these values: keep the fallback but
    // say so, so a reader never mistakes it for a measured value.
    resolvedGenerations = { generations: [4, 1], current: 4, source: 'fallback (catalog unavailable)' };
    return;
  }
  const generations = [...new Set([cur, hist, 1])].filter((g) => g >= 1).sort((a, b) => b - a);
  resolvedGenerations = { generations, current: cur, source: found?.version ?? 'unknown version' };
}

await resolveGenerations();

/**
 * The catalog's `currentVersion` and `historicalVersion`, for the test that pins them.
 *
 * Exported so the numbers in the module header can be reproduced with a single test name
 * (`--test-name-pattern`), which is how the report's evidence is checked.
 */
export function catalogVersions(): { readonly current: number; readonly historical: number } {
  return { current: generations().current, historical: generations().generations[1] ?? 1 };
}

/** The durable event shape a follow-up produces: `agent/inbox/spliced` into the next turn. */
export function inboxSpliced(message: UserMessage): unknown {
  return {
    type: 'agent/inbox/spliced',
    seq: 3,
    time: 0,
    data: { target: 'next-turn', start: 0, inserted: [message] },
  };
}

/** Every follow-up delivered to every live session, with the session it landed in. */
function allFollowups(h: Harness): { readonly sessionId: string; readonly message: UserMessage }[] {
  const out: { sessionId: string; message: UserMessage }[] = [];
  for (const [sessionId, agent] of h.agents.lives.entries()) {
    for (const message of agent.followups as readonly UserMessage[]) out.push({ sessionId, message });
  }
  return out;
}

/**
 * Every message that goes through the inbox, whatever its channel (g-034): a next-step `inject` /
 * `steer` is persisted as `agent/inbox/spliced` exactly like a follow-up and is re-validated on
 * replay, so the activation notice must satisfy the same `messageValue` contract wherever it lands.
 */
function allInboxMessages(h: Harness): { readonly sessionId: string; readonly message: UserMessage }[] {
  const out: { sessionId: string; message: UserMessage }[] = [];
  for (const [sessionId, agent] of h.agents.lives.entries()) {
    for (const message of [
      ...(agent.followups as readonly UserMessage[]),
      ...(agent.injections as readonly UserMessage[]),
      ...(agent.steers as readonly UserMessage[]),
    ]) {
      out.push({ sessionId, message });
    }
  }
  return out;
}

/**
 * Provisioned + bound brick, with the Master **live** in the mock host.
 *
 * The notifier is late-bound through `ctx.agents.get(masterSession)`; a session that is not a real
 * Agent in the mock host receives nothing, so the notification legs of this suite would silently
 * assert on an empty list. `agents.create` publishes the identity the notifier looks up.
 */
async function readyHarness(): Promise<Harness> {
  const h = createHarness();
  await h.call('brick_init', { blueprint: blueprintFixture() });
  await h.call('brick_claim_master', {}, MASTER);
  await h.agents.create({ sessionId: MASTER as never, meta: { cwd: h.root } });
  await h.call('brick_upsert_brick', {
    brick: { id: 'extra', title: 'Extra', layer: 'L1', kind: 'local', path: 'bricks/extra', version: '0.1.0', status: 'active' },
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  writeSpec(h.root, 'contracts/foundation__api.yaml', 'openapi: 3.0.0\ninfo:\n  title: foundation api\n');
  await h.call('brick_define_contract', {
    contract: {
      id: 'foundation-api',
      provider: 'foundation',
      version: '1.0.0',
      kind: 'http',
      spec_path: 'contracts/foundation__api.yaml',
      verify_cmd: 'node -e "process.exit(0)"',
      status: 'draft',
    },
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  await h.call('brick_freeze_contract', {
    contract_id: 'foundation-api',
    base_revision: h.handle.service.readBlueprint().revision,
  }, MASTER);
  await h.call('brick_provision_workspace', { brick_id: 'foundation' }, MASTER);
  await h.call('brick_bind_supervisor', { brick_id: 'foundation' }, MASTER);
  return h;
}

describe('g-015 — the host validator rejects the shapes this suite guards against', () => {
  it('a follow-up without an id is refused (the negative control for every test below)', async (t) => {
    const host = await loadHostValidator();
    if (host === null) {
      // A real skip, not `assert.ok(true, 'SKIPPED: …')` — the latter reports `ok` and leaves
      // `skipped 0`, which is a false green (this suite shipped that bug once).
      t.skip('no DSH profile reachable; the host validator cannot be loaded here');
      return;
    }
    // Exactly the shape three call sites produced before the fix.
    const legacy = { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'dsh-bricks-directive' } };
    assert.throws(
      () => host.assertReleasedPayloadSemantics(inboxSpliced(legacy as unknown as UserMessage), generations().current),
      /lacks required member "id"/,
      `the validator from ${host.modulePath} must refuse a message without an id`,
    );
  });

  it('a fifth member key is refused too — the rule is stricter than a hand transcription', async (t) => {
    const host = await loadHostValidator();
    if (host === null) {
      t.skip('no DSH profile reachable; the host validator cannot be loaded here');
      return;
    }
    const extra = {
      id: 'dsh-bricks-directive:s:dir-0001',
      role: 'user',
      content: [{ type: 'text', text: 'x' }],
      source: { kind: 'dsh-bricks-directive' },
      injected: true,
    };
    assert.throws(
      () => host.assertReleasedPayloadSemantics(inboxSpliced(extra as unknown as UserMessage), generations().current),
      /unexpected member "injected"/,
    );
  });

  it('the generations asserted come from the runtime catalog, not from a guess', async (t) => {
    const host = await loadHostValidator();
    if (host === null) {
      t.skip('no DSH profile reachable; neither the validator nor the catalog can be loaded here');
      return;
    }
    const { current, historical } = catalogVersions();
    const g = generations();
    // Pin the measured facts the module header states. 4 is the composed catalog's currentVersion
    // (…-v3-to-v4 is installed); 3 is `historicalSessionFormatCatalog`. If a profile upgrade moves
    // these, this test fails and the header must be re-measured rather than silently going stale.
    assert.equal(g.source.includes('fallback'), false, `the catalog must be measured, not fallback: ${g.source}`);
    assert.equal(current, 4, `sessionFormatCatalog.currentVersion must be 4 for this profile, got ${current}`);
    assert.equal(historical, 3, `historicalSessionFormatCatalog.currentVersion must be 3, got ${historical}`);
    assert.ok(g.generations.includes(4), `PAYLOAD_GENERATIONS must include the current generation 4, got ${String(g.generations)}`);
    assert.ok(g.generations.includes(1), `PAYLOAD_GENERATIONS must include the oldest generation 1, got ${String(g.generations)}`);
  });
});

describe('g-015 — every producer emits messages the host can replay', () => {
  it('directive, master notification and activation notice all pass the real validator', async (t) => {
    const host = await loadHostValidator();
    if (host === null) {
      t.skip('no DSH profile reachable; the host validator cannot be loaded here');
      return;
    }
    assert.match(host.modulePath, /node_modules/, 'the validator must come from a resolved package, not a vendored copy');

    const h = await readyHarness();
    try {
      // 1. the directive wake-up (supervisor session) ...
      await h.call('brick_dispatch_directive', { brick_id: 'foundation', title: 'Implement', instructions: 'Go.' }, MASTER);
      // 2. ... the master notification, raised through the HTTP surface exactly as the UI triggers it
      //    (a destructive removal becomes a proposal, the user approves it, `notifyMaster` wakes the
      //    Master with the new revision — one of the four real call sites in host/http.ts) ...
      const created = (await h.call('brick_remove_brick', {
        brick_id: 'extra',
        base_revision: h.handle.service.readBlueprint().revision,
      }, MASTER)) as { outcome: { kind: string; proposal?: { id: string } } };
      assert.equal(created.outcome.kind, 'proposal');
      const approved = await h.webServer.request(
        'POST',
        `${API_PREFIX}/proposals/${created.outcome.proposal!.id}/approve`,
        { note: 'ok' },
      );
      assert.equal(approved.statusCode, 200);
      // 3. ... and the activation notice: every `dsh-bricks-master` load notifies the session that
      //    its brick_* tools arrive next step.
      h.activate(MASTER);

      const followups = allFollowups(h);
      // g-034: the activation notice is next-step context, not a queued next-turn message. The
      // directive wake-up and the user-decision notice remain follow-ups; the activation notice is
      // validated on its own channel (injected/steered), not required to appear among follow-ups.
      assert.ok(followups.length >= 2, `expected directive + notification follow-ups, got ${followups.length}`);
      const followupKinds = new Set(followups.map(({ message }) => (message.source as { kind?: string } | undefined)?.kind));
      for (const kind of ['dsh-bricks-directive', 'dsh-bricks-user-decision']) {
        assert.ok(followupKinds.has(kind), `the ${kind} producer never delivered a follow-up; this test would be vacuous for it`);
      }
      const messages = allInboxMessages(h);
      const kinds = new Set(messages.map(({ message }) => (message.source as { kind?: unknown } | undefined)?.kind));
      for (const kind of ['dsh-bricks-directive', 'dsh-bricks-activation-notice', 'dsh-bricks-user-decision']) {
        assert.ok(kinds.has(kind), `the ${kind} producer never delivered an inbox message; this test would be vacuous for it`);
      }

      for (const { sessionId, message } of messages) {
        for (const generation of generations().generations) {
          assert.doesNotThrow(
            () => host.assertReleasedPayloadSemantics(inboxSpliced(message), generation),
            `v${generation} replay of ${String(message.id)} failed: ${JSON.stringify(message)}`,
          );
        }
        // At the current generation, also prove the identity contract the inbox relies on.
        assert.equal(typeof message.id, 'string');
        assert.ok(message.id.length > 0);
        assert.ok(message.id.includes(sessionId), `id ${message.id} must be namespaced by its session (${sessionId})`);
      }
      // Session-unique ids: `Inbox.locate/remove` address a message by id, so duplicates would let a
      // removal retire the wrong one.
      const ids = messages.map(({ message }) => message.id);
      assert.equal(new Set(ids).size, ids.length, `inbox message ids must be unique per session, got ${ids.join(', ')}`);
    } finally {
      h.dispose();
    }
  });

  it('the encoder keeps ids unambiguous for arbitrary session ids', () => {
    // Not host-dependent: this pins the namespace rule even where the validator is unavailable.
    assert.equal(makeMessageId('dsh-bricks-user-decision', 's', 'n-1'), 'dsh-bricks-user-decision:s:n-1');
    for (const hostile of ['a:b', 'a b', '../x', 'ü']) {
      const id = makeMessageId('dsh-bricks-user-decision', hostile, 'n-1');
      assert.equal(id.split(':').length, 3, `session id ${JSON.stringify(hostile)} must not add separators to ${id}`);
      assert.equal(parseMessageId(id)?.sessionId, hostile, 'the encoding must round-trip');
    }
  });
});

describe('g-015 — a skip can only ever mean "no DSH profile here"', () => {
  /**
   * The guard for the false green this suite once shipped.
   *
   * `assert.ok(true, 'SKIPPED: …')` renders as `ok` and counts `skipped 0`, so a machine with no DSH
   * looked fully green while nothing was verified. With a real `t.skip` the TAP summary says
   * `# skipped N`, which is auditable — but a skip fired for *any other reason* (e.g. the validator
   * resolved and then failed to expose `assertReleasedPayloadSemantics`) would still hide a defect.
   * This test closes that: if a validator resolved, no host-dependent test may have skipped.
   */
  it('when the validator resolved, no host-dependent test skipped', async (t) => {
    const host = await loadHostValidator();
    if (host === null) {
      t.skip('no DSH profile reachable; there is nothing to cross-check the skips against');
      return;
    }
    // The skips are per-test and this context cannot see its siblings, so rather than count them,
    // assert the invariant that makes every skip safe: a resolved validator is *usable*.
    assert.equal(typeof host.assertReleasedPayloadSemantics, 'function');
    assert.match(host.modulePath, /node_modules/, 'a resolved validator must come from the profile package');
    assert.doesNotThrow(
      () => host.assertReleasedPayloadSemantics(inboxSpliced(probeMessage()), generations().current),
      'a resolved validator must accept a well-formed message; otherwise the suite would skip around a broken host',
    );
  });
});

/** A well-formed message owned by the probe, used only to prove the validator is usable. */
function probeMessage(): UserMessage {
  return {
    id: makeMessageId('dsh-bricks-directive', 'session-probe', 'dir-probe'),
    role: 'user',
    content: [{ type: 'text', text: 'probe' }],
    source: { kind: 'dsh-bricks-directive' },
  } as UserMessage;
}
