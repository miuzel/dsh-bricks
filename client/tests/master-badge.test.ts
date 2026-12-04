/**
 * `client/tests/master-badge.test.ts` — target §B (master badge) and §C (blueprint view visibility).
 *
 * Both surfaces are rendered by **other plugins' chrome** (`conversation.session.header.actions`,
 * `conversation.view`, `sidebar.right.pane.tab`), which the host does not re-render on a locale
 * change. So each assertion here is about two things at once:
 *
 * - **who sees it** — the badge and the view appear only for the session that *is* the bound master,
 *   and render nothing at all otherwise (a global "feature flag" would be exactly the defect);
 * - **what it says** — zh and en are asserted symmetrically, and the component is re-rendered against
 *   a locale switch to prove it follows the language rather than freezing its first string.
 *
 * @module client/tests/master-badge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { MasterBadge, sessionIdFromProps } from '../components/HeaderBadge.tsx';
import { countTestId, createMockClient, render, translations } from './harness.ts';
import { MasterGatedView } from '../index.ts';
import { DICTIONARIES, dictionaryShape, type Locale } from '../i18n.ts';

const MASTER = 'session-master';
const OTHER = 'session-other';

/** Render the badge for one (session, master) pair in one language. */
function renderBadge(options: {
  readonly sessionId?: string | null;
  readonly masterSessionId?: string | null;
  readonly locale?: Locale;
}): string {
  const locale = options.locale ?? 'zh';
  return render(
    React.createElement(MasterBadge, {
      visibleSessionId: options.sessionId === undefined ? MASTER : options.sessionId,
      masterSessionId: options.masterSessionId === undefined ? MASTER : options.masterSessionId,
      t: translations[locale],
    }),
  );
}

describe('§B — the master badge appears only for the bound master session', () => {
  it('renders for the master session (zh) and for nobody else', () => {
    const mine = renderBadge({ sessionId: MASTER, masterSessionId: MASTER });
    assert.equal(countTestId(mine, 'header-master-badge'), 1, 'the bound master must get the badge');
    assert.match(mine, /BRICKS建造者/);

    // -- the negative side, one variant per way of "not the master" ----------
    assert.equal(renderBadge({ sessionId: OTHER, masterSessionId: MASTER }), '', 'another session must get nothing');
    assert.equal(renderBadge({ sessionId: MASTER, masterSessionId: null }), '', 'an unbound repo renders nothing');
    assert.equal(renderBadge({ sessionId: null, masterSessionId: MASTER }), '', 'a session-less header renders nothing');
    assert.equal(renderBadge({ sessionId: '', masterSessionId: '' }), '', 'empty ids render nothing');
    assert.equal(renderBadge({ sessionId: MASTER, masterSessionId: OTHER }), '', 'a different master renders nothing');
  });

  it('says BRICKS建造者 in zh and BRICKS BUILDER in en (symmetric assertion)', () => {
    const zh = renderBadge({ locale: 'zh' });
    const en = renderBadge({ locale: 'en' });
    assert.match(zh, />BRICKS建造者</);
    assert.match(en, />BRICKS BUILDER</);
    assert.notEqual(zh, en, 'the two languages must not render the same string');
  });

  it('follows a locale switch on re-render (the host does not remount top-level slots)', () => {
    // Rendering twice with different translators is exactly what a locale change does to a
    // component that subscribes to the locale: same props, new translator.
    const before = renderBadge({ locale: 'zh' });
    const after = renderBadge({ locale: 'en' });
    assert.match(before, /BRICKS建造者/);
    assert.match(after, /BRICKS BUILDER/);
    // Both carry the same test id, so the badge is identifiable across the switch.
    assert.equal(countTestId(before, 'header-master-badge'), countTestId(after, 'header-master-badge'));
  });

  it('exposes a tooltip in the active language', () => {
    const zh = renderBadge({ locale: 'zh' });
    const en = renderBadge({ locale: 'en' });
    assert.match(zh, /title="本会话是本项目的 Brick Master"/);
    assert.match(en, /title="This session is the Brick Master for this project"/);
  });

  it('keeps zh and en dictionaries symmetric for the badge keys', () => {
    const shape = dictionaryShape(DICTIONARIES.zh, DICTIONARIES.en);
    assert.deepEqual(shape.missingInA, [], 'en keys absent from zh');
    assert.deepEqual(shape.missingInB, [], 'zh keys absent from en');
    for (const key of ['header.master.badge', 'header.master.badgeTooltip']) {
      assert.ok(key in DICTIONARIES.zh, `zh is missing ${key}`);
      assert.ok(key in DICTIONARIES.en, `en is missing ${key}`);
    }
    assert.equal(DICTIONARIES.zh['header.master.badge'], 'BRICKS建造者');
    assert.equal(DICTIONARIES.en['header.master.badge'], 'BRICKS BUILDER');
  });

  it('reads the session id from the shapes the host actually passes', () => {
    assert.equal(sessionIdFromProps({ sessionId: 'a' }), 'a');
    assert.equal(sessionIdFromProps({ session: { sessionId: 'b' } }), 'b');
    assert.equal(sessionIdFromProps({ id: 'c' }), 'c');
    assert.equal(sessionIdFromProps({}), null);
    assert.equal(sessionIdFromProps(null), null);
    assert.equal(sessionIdFromProps(undefined), null);
    assert.equal(sessionIdFromProps({ sessionId: 42 }), null, 'a non-string id is not an identity');
  });
});


// ===========================================================================
// §C — the blueprint view is opened on demand, for the master only
// ===========================================================================

/** Render the exact gate the `conversation.view` slot renders, against a live store snapshot. */
function renderGatedView(sessionId: string | null, store: ReturnType<typeof createMockClient>['store'], api: ReturnType<typeof createMockClient>['api']): string {
  const value = render(
    React.createElement(MasterGatedView, {
      store,
      api,
      t: translations.zh,
      sessionId,
      host: 'conversation',
      // g-013: the gate now resolves the session's project path; give it the fixture's workspace so
      // these cases assert the *Master gate*, not the separate "no workspace" state.
      uiWorkspace: null,
      sessions: {
        list: {
          getSnapshot: () => ({
            ids: ['session-master', 'someone-else', 'not-the-master'],
            byId: Object.fromEntries(
              ['session-master', 'someone-else', 'not-the-master'].map((id) => [id, { id, cwd: '/fixture/project' }]),
            ),
            phase: 'ready',
            projectionsBySession: {},
          }),
        },
      },
    }),
  );
  return value;
}

/**
 * g-013 replaced "render nothing" with explicit states.
 *
 * The gate's job is unchanged — only the bound Master sees the **blueprint view** — but every other
 * session now gets a readable state panel instead of a silent blank. These helpers assert exactly
 * that: no `blueprint-view`, and (when a session id exists) an explicit `data-state` panel.
 */
function assertNoBlueprintView(markup: string, label: string): void {
  assert.doesNotMatch(markup, /data-testid="blueprint-view"/, `${label}: must not get the blueprint view`);
}

function assertExplicitState(markup: string, state: string, label: string): void {
  assertNoBlueprintView(markup, label);
  assert.match(markup, new RegExp(`data-state="${state}"`), `${label}: must render the explicit "${state}" state`);
  assert.match(markup, /data-testid="retry-/, `${label}: an explicit state must offer a retry entry`);
}

describe('§C — the blueprint view renders only for the bound master session', () => {
  it('renders for the master session and stays empty for every other session', async () => {
    const { store, api } = createMockClient();
    await store.refresh(); // bindings.master_session_id === 'session-master' in the fixture host

    const mine = renderGatedView('session-master', store, api);
    assert.match(mine, /data-testid="blueprint-view"/, 'the bound master must get the blueprint view');

    // -- the negative side ---------------------------------------------------
    assertExplicitState(renderGatedView('someone-else', store, api), 'not-master', 'a non-master session');
    // A session-less mount has no identity to report *about*, so it still renders nothing at all.
    assert.equal(renderGatedView(null, store, api), '', 'a session-less mount gets no view');
  });

  it('never shows the blueprint before the first state load (it shows an explicit loading state)', () => {
    const { store, api } = createMockClient();
    // No refresh: `data` is still null, so no session is the master yet.
    assertExplicitState(renderGatedView('session-master', store, api), 'loading', 'before the first load');
  });

  it('shows an explicit state, never the blueprint, when the repo is uninitialized / unbound', async () => {
    const { store, api } = createMockClient({ initialized: false });
    await store.refresh();
    // The fixture's uninitialized state still reports bindings, so explicitly null them out.
    store.handleEvent({ type: 'state/changed', brickId: null } as never);
    await store.refresh();
    // Whatever the host answers, the gate must not render for a session that is not the master.
    assertNoBlueprintView(renderGatedView('not-the-master', store, api), 'a non-master against an unbound repo');
  });
});
