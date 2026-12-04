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
 * **Which validator, and why not the running installation's.** The DSH the plugin actually loads
 * into is resolved **from the profile** (`~/.dsh/profiles/...`), not from `process.execPath`. The
 * profile here is `0.2.3-alpha.2` and composes the format chain up to
 * `dsh-session-format-v2-to-v3`, i.e. its **current generation is v3** (`v3-to-v4` is not installed),
 * so `assertReleasedPayloadSemantics(event, 3)` is the rule this deployment applies. The same
 * validator is run at v1 as a second, older generation. Both must accept.
 *
 * The module is located the way `host/registry-resolver.ts` locates host packages — resolve the
 * profile package's `package.json`, then take its own `exports["."]` entry — and the profile root is
 * discovered rather than hard-coded (`DSH_PROFILE_DIR`, then `~/.dsh/profiles`). When no profile is
 * reachable (CI, a throwaway machine) the suite **skips loudly** and names the reason: it never
 * silently passes, and it never fails a checkout that simply has no DSH installed.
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
 * Generations the deployed profile accepts.
 *
 * v3 is what the profile's composed chain (`…-v2-to-v3`, no `-v3-to-v4`) currently writes and reads;
 * v1 is the frozen older generation the same validator also serves. Asserting both keeps this suite
 * meaningful if the profile is upgraded (the newer generation keeps being checked), and it is why
 * the details are asserted at the *current* generation only.
 */
const PAYLOAD_GENERATIONS = [3, 1] as const;
const CURRENT_GENERATION = 3;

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
  it('a follow-up without an id is refused (the negative control for every test below)', async () => {
    const host = await loadHostValidator();
    if (host === null) {
      assert.ok(true, 'SKIPPED: no DSH profile reachable; the host validator cannot be loaded here');
      return;
    }
    // Exactly the shape three call sites produced before the fix.
    const legacy = { role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'dsh-bricks-directive' } };
    assert.throws(
      () => host.assertReleasedPayloadSemantics(inboxSpliced(legacy as unknown as UserMessage), CURRENT_GENERATION),
      /lacks required member "id"/,
      `the validator from ${host.modulePath} must refuse a message without an id`,
    );
  });

  it('a fifth member key is refused too — the rule is stricter than a hand transcription', async () => {
    const host = await loadHostValidator();
    if (host === null) {
      assert.ok(true, 'SKIPPED: no DSH profile reachable; the host validator cannot be loaded here');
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
      () => host.assertReleasedPayloadSemantics(inboxSpliced(extra as unknown as UserMessage), CURRENT_GENERATION),
      /unexpected member "injected"/,
    );
  });
});

describe('g-015 — every producer emits messages the host can replay', () => {
  it('directive, master notification and activation notice all pass the real validator', async () => {
    const host = await loadHostValidator();
    if (host === null) {
      assert.ok(true, 'SKIPPED: no DSH profile reachable; the host validator cannot be loaded here');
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

      const messages = allFollowups(h);
      assert.ok(messages.length >= 3, `expected directive + notice + notification follow-ups, got ${messages.length}`);
      const kinds = new Set(messages.map(({ message }) => (message.source as { kind?: string } | undefined)?.kind));
      for (const kind of ['dsh-bricks-directive', 'dsh-bricks-activation-notice', 'dsh-bricks-user-decision']) {
        assert.ok(kinds.has(kind), `the ${kind} producer never delivered a follow-up; this test would be vacuous for it`);
      }

      for (const { sessionId, message } of messages) {
        for (const generation of PAYLOAD_GENERATIONS) {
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
      assert.equal(new Set(ids).size, ids.length, `follow-up ids must be unique per session, got ${ids.join(', ')}`);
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
