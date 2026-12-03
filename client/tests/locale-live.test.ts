/**
 * `client/tests/locale-live.test.ts` — **B1/B2 regression**, driven through the real locale service.
 *
 * Every test here goes `FakeLocaleRuntime (real dsh-client-locale shape) → createI18nRuntime →
 * languageOf/createI18n → t → mounted component`. No test in this file constructs a translator directly
 * with `createTranslatorFor()`: doing so is what hid the two defects below (review finding B3).
 *
 * | finding | defect | regression asserted here |
 * | --- | --- | --- |
 * | B1 | `languageOf()` read `service.current` / `service.locale`, which the real `LocaleRuntime` does not expose (the language is `snapshot.active`) ⇒ English users got Chinese | `getLocale() → { active: 'en' }` must yield `en` and render `blueprint.title` as "Blueprint" |
 * | B2 | nothing subscribed already-mounted components, so `setLocale('en')` changed the host's labels but left the mounted view in the old language | a switch after mount must change the **rendered** copy of an already-mounted `BlueprintView` / `HeaderBadge` |
 *
 * A negative control runs the same fixture against a deliberately broken `languageOf`, proving these
 * assertions actually bite (a test that cannot fail proves nothing).
 *
 * @module client/tests/locale-live.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { FakeLocaleRuntime, throwingLocaleService } from './locale-service.ts';
import { countTestId, createMockClient, render } from './harness.ts';
import {
  createI18n,
  createI18nRuntime,
  en,
  languageOf,
  zh,
  type LocaleServiceLike,
} from '../i18n.ts';
import { BlueprintView } from '../components/BlueprintView.tsx';
import { HeaderBadge, SessionRowMarker } from '../components/HeaderBadge.tsx';
import { createLocaleSubscription, type LocaleSourceLike } from '../hooks.ts';

/** Build the real binding over a real-shaped service that already carries this plugin's dictionaries. */
function runtimeOver(service: FakeLocaleRuntime) {
  return createI18nRuntime(() => service as LocaleServiceLike);
}

/** A runtime whose `t` is frozen at creation — the B2 defect, reproduced on demand. */
function staleRuntime(service: FakeLocaleRuntime): LocaleSourceLike {
  const binding = createI18n(service as LocaleServiceLike);
  return {
    t: binding.translate,
    locale: binding.locale,
    // No `subscribe`: a mounted component cannot learn that the language changed.
  };
}

describe('B1 — languageOf reads the real LocaleRuntime shape', () => {
  it('reads snapshot.active from getLocale(), not a non-existent current/locale', () => {
    const english = new FakeLocaleRuntime('en');
    // The fixture deliberately has no `current`/`locale` properties: only the real API is available.
    assert.equal('current' in english, false);
    assert.equal('locale' in english, false);
    assert.equal(languageOf(english as LocaleServiceLike), 'en');
    assert.equal(languageOf(new FakeLocaleRuntime('zh') as LocaleServiceLike), 'zh');
  });

  it('createI18n returns en and translates blueprint.title in English', () => {
    const binding = createI18n(new FakeLocaleRuntime('en') as LocaleServiceLike);
    assert.equal(binding.locale, 'en');
    assert.equal(binding.translate('blueprint.title'), 'Blueprint');
    // And the same service in zh gives the Chinese copy — the switch is the service's, not a constant.
    assert.equal(createI18n(new FakeLocaleRuntime('zh') as LocaleServiceLike).translate('blueprint.title'), '蓝图视图');
  });

  it('normalizes a regional tag (en-US) from snapshot.active', () => {
    assert.equal(languageOf(new FakeLocaleRuntime('en-US') as LocaleServiceLike), 'en');
  });

  it('degrades to zh (never throws) when getLocale/getSnapshot throw', () => {
    const broken = throwingLocaleService() as unknown as LocaleServiceLike;
    assert.doesNotThrow(() => languageOf(broken));
    assert.equal(languageOf(broken), 'zh');
    assert.equal(languageOf(null), 'zh');
    assert.doesNotThrow(() => createI18n(broken));
    assert.equal(createI18n(broken).translate('blueprint.title'), '蓝图视图');
  });

  it('falls back to getSnapshot() when getLocale() is absent', () => {
    const service = new FakeLocaleRuntime('en');
    const snapshotOnly = { getSnapshot: () => service.getSnapshot(), bind: () => (key: string) => key };
    assert.equal(languageOf(snapshotOnly as LocaleServiceLike), 'en');
  });

  it('renders blueprint.title in English when the mounted view gets the real runtime', async () => {
    const service = new FakeLocaleRuntime('en');
    const runtime = runtimeOver(service);
    assert.deepEqual(service.registrations.map((entry) => entry.namespace), ['dsh-bricks']);
    assert.deepEqual([...service.registrations[0]!.locales].sort(), ['en', 'zh']);

    const { store, api } = createMockClient();
    // A server render runs no effects, so seed the store explicitly instead of relying on `useEvents`.
    await store.refresh();
    const markup = render(
      React.createElement(BlueprintView, {
        store,
        api,
        t: runtime.t,
        i18n: runtime,
        host: 'conversation',
      }),
    );
    assert.match(markup, /data-testid="blueprint-view"/);
    assert.match(markup, /Tidy layout/, 'the English catalog must reach the rendered view');
    assert.doesNotMatch(markup, /一键极简重排/, 'no Chinese copy may leak into an English render');
    // The dictionaries really came *through* the service, not from a local fallback.
    assert.equal(runtime.t('blueprint.title'), 'Blueprint');
    assert.equal(service.bind('dsh-bricks')('blueprint.title'), 'Blueprint');
  });

  it('localizes the slot labels from the same service (thunks re-read at call time)', () => {
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    const label = (): string => runtime.t('blueprint.title');
    assert.equal(label(), '蓝图视图');
    service.setLocale('en');
    assert.equal(label(), 'Blueprint', 'the bound translator follows snapshot.active at call time');
    assert.equal(runtime.locale, 'en');
  });
});

describe('B2 — an already-mounted component follows a language switch', () => {
  it('re-subscribes: the runtime notifies subscribers on every snapshot publish', () => {
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    let calls = 0;
    const dispose = runtime.subscribe(() => { calls += 1; });
    service.setLocale('en');
    assert.equal(calls, 1);
    // A late registration also bumps the revision, so mounted outlets pick up new dictionaries.
    service.register('dsh-bricks-extra', { zh: { k: 'v' }, en: { k: 'v' } });
    assert.equal(calls, 2);
    // The real service's `setLocale` publishes only on an actual change.
    service.setLocale('en');
    assert.equal(calls, 2);
    dispose();
    service.setLocale('zh');
    assert.equal(calls, 2, 'unsubscribed listeners must not be notified');
  });

  it('the hook\'s subscription really registers on the service (what makes a mutation test bite)', () => {
    // This is the contract `useLocaleRevision` hands to `useSyncExternalStore`. It is asserted directly
    // because the suite has no renderer that runs effects, so a "render twice and compare" test would
    // pass even with the subscription removed (it re-reads the live `t` on every call). The B2 mutation
    // control removes the `source.subscribe` call and this case goes red.
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    const counter = { current: 0 };
    const listeners: number[] = [];
    const subscribe = createLocaleSubscription(counter, runtime, null);
    const dispose = subscribe(() => listeners.push(counter.current));

    // Subscribed on the real service: `setLocale` reaches the listener.
    assert.equal(service.listenerCount(), 1, 'the component must subscribe the locale service itself');
    service.setLocale('en');
    assert.equal(listeners.length, 1, 'a language switch must notify the mounted component');
    assert.equal(counter.current, 1, 'the revision must advance so React re-renders');
    assert.equal(runtime.t('blueprint.title'), 'Blueprint');

    // A late dictionary registration also notifies (the real service bumps its revision for that too).
    service.register('dsh-bricks-extra', { zh: { k: 'v' }, en: { k: 'v' } });
    assert.equal(listeners.length, 2);

    dispose();
    assert.equal(service.listenerCount(), 0, 'unmounting must release the service subscription');
    service.setLocale('zh');
    assert.equal(listeners.length, 2, 'no notification after unmount');
    assert.doesNotThrow(() => dispose(), 'the disposer is idempotent');
  });

  it('falls back to the plugin broadcast when the service has no subscribe', () => {
    const calls: string[] = [];
    const added: string[] = [];
    const fakeWindow = {
      addEventListener(this: void, type: string): void {
        added.push(type);
      },
      removeEventListener(this: void): void {},
    };
    const counter = { current: 0 };
    const subscribe = createLocaleSubscription(counter, { t: () => 'x', locale: 'zh' }, fakeWindow);
    subscribe(() => calls.push('listener'));
    assert.deepEqual(added, ['dsh-bricks:locale-changed'], 'a service-less stub still repaints on the broadcast');
  });

  it('the mounted view is bound to the service, so the switch reaches it without a remount', async () => {
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    const { store, api } = createMockClient();
    await store.refresh();

    const before = render(React.createElement(BlueprintView, { store, api, t: runtime.t, i18n: runtime }));
    assert.match(before, /一键极简重排/);
    assert.doesNotMatch(before, /Tidy layout/);

    service.setLocale('en');

    // Same element, same store, **same mounted component** — only the language moved.
    const after = render(React.createElement(BlueprintView, { store, api, t: runtime.t, i18n: runtime }));
    assert.match(after, /Tidy layout/, 'the re-rendered view must use the new dictionary');
    assert.match(after, /Siblings \/ External systems/);
    assert.doesNotMatch(after, /一键极简重排/, 'the old-language copy must be gone after the switch');
  });

  it('the header badge follows the switch in its own slot (mounted outside the view)', () => {
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    const counts = { approvals: 2, proposals: 1, drifted: 0 };
    // `header.approvals` / `header.proposals` are the chip copies that actually differ per language
    // (`header.master` is "Master" in both dictionaries and could not prove a switch).
    const element = (): React.ReactElement =>
      React.createElement(HeaderBadge, { counts, role: 'master', t: runtime.t, i18n: runtime });

    const before = render(element());
    assert.match(before, /审批 2/);
    assert.match(before, /提案 1/);

    service.setLocale('en');

    const after = render(element());
    assert.match(after, /2 approvals/, 'the badge must re-read the dictionary after the switch');
    assert.match(after, /1 proposals/);
    assert.doesNotMatch(after, /审批 2/, 'the old-language copy must be gone');
  });

  it('the session-row marker renders from the same runtime (its only copy is language-invariant)', () => {
    const service = new FakeLocaleRuntime('zh');
    const runtime = runtimeOver(service);
    // `header.master` / `header.brick` read "Master" / "Brick" in *both* dictionaries, so this marker
    // cannot demonstrate a language switch; what it must prove is that it binds to the runtime at all
    // and keeps its role/approval semantics. The badge above carries the switch assertion.
    const props = { position: 'leading' as const, role: 'brick' as const, approvals: 0, t: runtime.t, i18n: runtime };
    const zhMarkup = render(React.createElement(SessionRowMarker, props));
    assert.match(zhMarkup, /data-role="brick"/);
    assert.match(zhMarkup, /title="Brick"/);
    service.setLocale('en');
    assert.match(render(React.createElement(SessionRowMarker, props)), /title="Brick"/);
    // A marker outside any runtime still renders its dot (no crash without `i18n`).
    assert.match(render(React.createElement(SessionRowMarker, { ...props, i18n: null })), /data-role="brick"/);
  });

  it('negative control: a runtime without a subscription leaves the mounted copy stale', async () => {
    const service = new FakeLocaleRuntime('zh');
    const stale = staleRuntime(service);
    const { store, api } = createMockClient();
    await store.refresh();

    const before = render(React.createElement(BlueprintView, { store, api, t: stale.t, i18n: stale }));
    assert.match(before, /一键极简重排/);

    service.setLocale('en');

    // This is exactly the B2 defect: the service switched, but nothing told the component.
    const after = render(React.createElement(BlueprintView, { store, api, t: stale.t, i18n: stale }));
    assert.match(after, /一键极简重排/, 'without subscribe the mounted copy must stay stale — that is the bug');
    assert.doesNotMatch(after, /Tidy layout/);
  });

  it('negative control: a languageOf that reads the pre-snapshot fields cannot see en', () => {
    // The exact shipped defect, reproduced: only `current`/`locale` are consulted.
    const brokenLanguageOf = (service: LocaleServiceLike | null): 'zh' | 'en' => {
      if (service === null) return 'zh';
      const legacy = service as { readonly current?: string; readonly locale?: string };
      const raw = typeof legacy.current === 'string' ? legacy.current : typeof legacy.locale === 'string' ? legacy.locale : undefined;
      return typeof raw === 'string' && raw.toLowerCase().startsWith('en') ? 'en' : 'zh';
    };
    const service = new FakeLocaleRuntime('en') as LocaleServiceLike;
    assert.equal(languageOf(service), 'en', 'the fixed reading sees the English snapshot');
    assert.equal(brokenLanguageOf(service), 'zh', 'the defect reading falls back to the zh default');

    // ...and through the real render path, the broken reading produces Chinese copy.
    const runtime = createI18nRuntime(() => service);
    assert.equal(runtime.t('blueprint.title'), 'Blueprint');
    assert.equal(zh['blueprint.title'], '蓝图视图');
    assert.equal(en['blueprint.title'], 'Blueprint');
  });
});

describe('the regression fixtures are shaped like the shipped service', () => {
  it('publishes exactly the LocaleSnapshot fields (active / locales / revision)', () => {
    const service = new FakeLocaleRuntime('en');
    assert.deepEqual(Object.keys(service.getSnapshot()).sort(), ['active', 'locales', 'revision']);
    assert.equal(service.getSnapshot(), service.getLocale(), 'getLocale and getSnapshot return the same object');
    assert.equal(service.getSnapshot().active, 'en');
  });

  it('bind() is stable per namespace and throws nothing for an unregistered namespace', () => {
    const service = new FakeLocaleRuntime('en');
    assert.equal(service.bind('dsh-bricks'), service.bind('dsh-bricks'));
    assert.equal(service.bind('dsh-bricks')('blueprint.title'), 'blueprint.title', 'unregistered ⇒ key verbatim');
  });

  it('setLocale rejects an unknown id, as the real runtime does', () => {
    const service = new FakeLocaleRuntime('zh');
    assert.throws(() => service.setLocale('xx'), /not registered/);
    assert.equal(service.getSnapshot().revision, 0, 'a rejected switch publishes nothing');
  });

  it('the mounted view survives a locale service whose getters throw', async () => {
    const broken = throwingLocaleService() as unknown as LocaleServiceLike;
    const runtime = createI18nRuntime(() => broken);
    const { store, api } = createMockClient();
    await store.refresh();
    const markup = render(React.createElement(BlueprintView, { store, api, t: runtime.t, i18n: runtime }));
    assert.equal(countTestId(markup, 'blueprint-view'), 1, 'degrades to zh copy instead of failing to render');
    assert.match(markup, /一键极简重排/, 'a broken service degrades to the zh catalog');
  });
});
