/**
 * `client/tests/packing-redline.test.ts` — criterion 1, made machine-checkable.
 *
 * The goal's packing red-lines, each asserted against the **built artifact** rather than a promise:
 *
 * 1. `dist/client.js` is produced by `scripts/build-client.sh`;
 * 2. native React rendering — no `iframe` anywhere in source or bundle;
 * 3. every colour/space/border is a `--dsw-alias-*` token (no literal colours);
 * 4. no import of the host's private build packages (`@deepseek-ai/dsh-client-*`);
 * 5. React stays external in the bundle (a second React copy in the page is a guaranteed breakage);
 * 6. `--check` detects a stale artifact.
 *
 * The suite also asserts the **mount contract** (slots, hard-inject minimalism, thunk labels), because
 * a view that registers into the wrong seat is indistinguishable from one that does not work.
 *
 * @module client/tests/packing-redline.test
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { after, describe, it } from 'node:test';
import vm from 'node:vm';
import { copyRepo, removeCopies } from '../../host/tests/repo-copy.ts';

const ROOT = process.cwd();
const CLIENT_DIR = join(ROOT, 'client');
const BUNDLE = join(ROOT, 'dist', 'client.js');

// The staleness case builds in a private copy of the repo, which the suite must clean up.
after(removeCopies);

/** Every hand-written client source file (tests excluded: they may legitimately use literals). */
function clientSources(): readonly { readonly path: string; readonly text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'tests') continue;
        walk(full);
        continue;
      }
      if (/\.(ts|tsx)$/.test(entry.name)) out.push({ path: full, text: readFileSync(full, 'utf8') });
    }
  };
  walk(CLIENT_DIR);
  return out;
}

describe('criterion 1 — build produces dist/client.js', () => {
  it('builds the bundle', () => {
    execFileSync('bash', ['scripts/build-client.sh'], { cwd: ROOT, stdio: 'pipe' });
    assert.ok(existsSync(BUNDLE), 'dist/client.js must exist after the build');
    assert.ok(readFileSync(BUNDLE, 'utf8').length > 10_000, 'the bundle is a real client, not a stub');
  });

  it('registers with the DSH client module loader under id "dsh-bricks"', () => {
    let registered: { id?: string; factory?: unknown } | null = null as
      | { id?: string; factory?: unknown }
      | null;
    const sandbox = {
      window: { __ModuleLoader__: { load: (registration: { id?: string }) => { registered = registration; } } },
      console,
      setTimeout,
      clearTimeout,
      queueMicrotask,
    };
    vm.runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox, { filename: 'dist/client.js' });
    assert.ok(registered !== null, 'the bundle must call window.__ModuleLoader__.load');
    assert.equal(registered!.id, 'dsh-bricks');
    assert.equal(typeof registered!.factory, 'function');
  });

  it('the factory yields a cordis plugin object (name / inject / apply)', () => {
    const mod = loadBundleWithFakeRequire();
    assert.equal(mod.name, 'dsh-bricks');
    assert.ok(Array.isArray(mod.inject));
    assert.equal(typeof mod.apply, 'function');
    assert.equal(mod.default, undefined, 'cordis plugins must not rely on a default export');
  });

  it('--check passes on a fresh build and fails after a source change', () => {
    // g-015 att-007: this case must make the source tree **dirty**, so it runs in its own copy of the
    // repo. It used to rewrite the real `client/theme.ts` and build/`--check` against the real
    // `dist/`: two-ways broken. Any concurrent build in the suite saw a `dist/client.js` that did not
    // match the sources (review's 2 ms sampler recorded exactly that as `stale:true`), and a SIGKILL
    // between the `writeFileSync` and the `finally` left the `-stale-probe` literal in the shipped
    // tree forever. A private copy makes the mutation harmless and the assertion self-contained.
    const dir = copyRepo();
    const build = (...extra: readonly string[]): void => {
      execFileSync('bash', [join('scripts', 'build-client.sh'), ...extra], { cwd: dir, stdio: 'pipe' });
    };
    build();
    build('--check');

    // The change must be *observable* in the bundle: an unused export is tree-shaken away, so we
    // edit a value the shipped component actually reads.
    // Note the `dir`: this is the **copy**, never `CLIENT_DIR`.
    const copiedThemeTs = join(dir, 'client', 'theme.ts');
    const original = readFileSync(copiedThemeTs, 'utf8');
    assert.match(original, /borderL1: 'var\(--dsw-alias-border-l1\)'/, 'sanity: the probe target still exists in client/theme.ts');
    try {
      writeFileSync(copiedThemeTs, original.replace("borderL1: 'var(--dsw-alias-border-l1)'", "borderL1: 'var(--dsw-alias-border-l1-stale-probe)'"), 'utf8');
      let failed = false;
      try {
        build('--check');
      } catch {
        failed = true;
      }
      assert.ok(failed, '--check must reject a stale artifact after a source change');
    } finally {
      writeFileSync(copiedThemeTs, original, 'utf8');
    }
    // And it goes green again once the copy is rebuilt from the restored source.
    build();
    build('--check');
  });
});

describe('criterion 1 — packing red-lines', () => {
  it('renders natively: no iframe in any client source', () => {
    for (const source of clientSources()) {
      assert.doesNotMatch(source.text, /<iframe|createElement\(\s*['"]iframe/, `${source.path} must not use an iframe`);
      assert.doesNotMatch(source.text, /\bdangerouslySetInnerHTML\b/, 'native React rendering only');
    }
  });

  it('uses --dsw-alias-* tokens for every colour (no literal colours)', () => {
    const literal = /(#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\b(?:white|black|red|green|blue|gray|grey)\b)/;
    for (const source of clientSources()) {
      // Strip comments: an explanatory comment may legitimately mention `#fff`.
      const code = source.text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((line) => line.replace(/\/\/.*$/, ''))
        .join('\n');
      assert.doesNotMatch(code, literal, `${source.path} must not contain a literal colour`);
    }
  });

  it('every CSS custom property it uses is a --dsw-alias-* token', () => {
    for (const source of clientSources()) {
      for (const match of source.text.matchAll(/var\((--[a-z0-9-]+)[^)]*\)/g)) {
        assert.match(match[1]!, /^--dsw-alias-/, `${source.path}: ${match[1]} is not a --dsw-alias-* token`);
      }
    }
  });

  it('does not import the host’s private client packages', () => {
    for (const source of clientSources()) {
      assert.doesNotMatch(source.text, /from\s+['"]@deepseek-ai\/dsh-client-/, `${source.path} must not import a host private package`);
      assert.doesNotMatch(source.text, /from\s+['"]@deepseek-ai\/dsh-/, `${source.path} must not import any @deepseek-ai package`);
    }
    const bundle = readFileSync(BUNDLE, 'utf8');
    assert.doesNotMatch(bundle, /@deepseek-ai\/dsh-client-[a-z-]+/, 'and none may leak into the bundle');
    assert.doesNotMatch(bundle, /<iframe/);
  });

  it('keeps React external so the page has exactly one React', () => {
    const bundle = readFileSync(BUNDLE, 'utf8');
    assert.match(bundle, /require\("react"\)/, 'React must be resolved through the host require()');
    // A bundled React would ship its own reconciler marker; none of it may appear.
    assert.doesNotMatch(bundle, /react-dom\.development|__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED/);
  });

  it('only requires the module-table words DSH actually provides', () => {
    const bundle = readFileSync(BUNDLE, 'utf8');
    const words = [...new Set([...bundle.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]!))].sort();
    const allowed = new Set(['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client']);
    for (const word of words) assert.ok(allowed.has(word), `unexpected require("${word}") — the host table has no such word`);
  });

  it('keeps the host half untouched: the client build does not rebuild dist/host.js', () => {
    const hostBundle = join(ROOT, 'dist', 'host.js');
    // dist/host.js is produced by build-host.sh only; assert the client script never mentions it.
    const script = readFileSync(join(ROOT, 'scripts', 'build-client.sh'), 'utf8');
    assert.doesNotMatch(script, /dist\/host\.js/);
    if (existsSync(hostBundle)) assert.ok(readFileSync(hostBundle, 'utf8').includes('dsh-bricks'), 'host bundle still present');
  });
});

describe('mount contract', () => {
  it('keeps SSE_EVENT_TYPES in sync with the host\'s emitted event union (the comment claims this)', () => {
    // `client/api.ts` documents that this list is "kept in sync by the packing-redline test". Before this
    // assertion existed that was only a promise; a host that added an event type would silently stop
    // refreshing the view. Both sides are read from source: the host's union is the truth, the client's
    // list is what it subscribes to.
    const host = readFileSync(join(ROOT, 'host', 'service.ts'), 'utf8');
    const unionBlock = /export interface BricksServiceEvent \{[\s\S]*?readonly type:([\s\S]*?);\n/.exec(host);
    assert.ok(unionBlock !== null, 'host/service.ts must still declare the BricksServiceEvent type union');
    const hostTypes = [...unionBlock[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!).sort();
    assert.ok(hostTypes.length > 0, 'the union must not be empty');

    const client = readFileSync(join(ROOT, 'client', 'api.ts'), 'utf8');
    const listBlock = /export const SSE_EVENT_TYPES = \[([\s\S]*?)\] as const;/.exec(client);
    assert.ok(listBlock !== null, 'client/api.ts must still export SSE_EVENT_TYPES');
    const clientTypes = [...listBlock[1]!.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
    // The two protocol frames are client-only: the host sends them by literal in the SSE handler.
    const protocol = new Set(['hello', 'retry']);
    const domain = clientTypes.filter((type) => !protocol.has(type)).sort();

    assert.deepEqual(
      domain,
      hostTypes,
      'every host event type must be subscribed to, and no subscription may name a type the host never sends',
    );
    // Guard the reverse direction explicitly: a protocol frame the host does not send must not be invented.
    const hostSendsProtocol = ['hello', 'retry'].filter((frame) =>
      new RegExp(`send\\('${frame}'`).test(readFileSync(join(ROOT, 'host', 'http.ts'), 'utf8')));
    assert.deepEqual(hostSendsProtocol.sort(), ['hello', 'retry'], 'hello/retry must really be sent by host/http.ts');
  });

  it('hard-injects only slots + sessions, probing every optional capability', async () => {
    const mod = loadBundleWithFakeRequire();
    assert.deepEqual([...mod.inject].sort(), ['sessions', 'slots'], 'locale/uiWorkspace/sidebarRightTabs must never be hard injects');
  });

  it('registers the four required seats with thunk labels', async () => {
    const mod = loadBundleWithFakeRequire();
    const seats: { name: string; seat: Record<string, unknown> }[] = [];
    const fakeCtx = makeFakeCtx(seats);
    mod.apply(fakeCtx);
    const names = seats.map((entry) => entry.name).sort();
    assert.deepEqual(names, [
      'conversation.session.header.actions',
      'conversation.view',
      'sidebar.session.row.leading',
      'sidebar.session.row.trailing',
    ]);
    const view = seats.find((entry) => entry.name === 'conversation.view')!;
    assert.equal(view.seat['id'], 'dsh-bricks-blueprint');
    assert.equal(typeof view.seat['label'], 'function', 'labels are thunks so they follow locale changes');
    assert.ok((view.seat['label'] as () => string)() === '蓝图视图');
  });

  it('defers the right-sidebar tab and registers nothing when the capability is absent', () => {
    const mod = loadBundleWithFakeRequire();
    const seats: { name: string; seat: Record<string, unknown> }[] = [];
    // A context whose `inject(['sidebarRightTabs'], …)` callback never fires (no such service).
    const ctx = makeFakeCtx(seats, { provideOptional: false });
    assert.doesNotThrow(() => mod.apply(ctx));
    assert.ok(!seats.some((entry) => entry.name.startsWith('sidebar.right.pane')), 'no sidebar seats without the capability');
  });

  it('registers the sidebar tab + title when the capability exists', () => {
    const mod = loadBundleWithFakeRequire();
    const seats: { name: string; seat: Record<string, unknown> }[] = [];
    const ctx = makeFakeCtx(seats, { provideOptional: true });
    mod.apply(ctx);
    assert.ok(seats.some((entry) => entry.name === 'sidebar.right.pane.tab'));
    const tab = seats.find((entry) => entry.name === 'sidebar.right.pane.tab')!;
    assert.equal(tab.seat['key'], 'dsh-bricks');
    assert.ok(seats.some((entry) => entry.name === 'sidebar.right.pane.tab.title'));
  });

  it('survives a locale service that throws on property access (g-425 regression)', () => {
    const mod = loadBundleWithFakeRequire();
    const seats: { name: string; seat: Record<string, unknown> }[] = [];
    const ctx = makeFakeCtx(seats, {
      locale: {
        get: () => {
          throw new Error('cannot get property "locale" without inject');
        },
      },
    });
    assert.doesNotThrow(() => mod.apply(ctx));
    assert.ok(seats.length > 0, 'the view still mounts when locale is unavailable');
  });

  it('keeps the diagnostic store list bounded when apply() runs again', () => {
    // The host re-runs `apply()` when a required client service changes epoch, and nothing reads
    // `globalThis.__dshBricks.stores` — so it must not grow without limit. `apply()` used to
    // `unshift` forever; a few hundred re-mounts leaked a few hundred stores.
    const mod = loadBundleWithFakeRequire();
    // The bundle records into *its own* `globalThis` (a browser's window), which this vm keeps in the
    // sandbox object — asserting on the test realm's global would silently observe nothing.
    const registry = mod.globals as { __dshBricks?: { stores: unknown[] } };
    delete registry.__dshBricks;
    const seats: { name: string; seat: Record<string, unknown> }[] = [];
    for (let run = 0; run < 12; run += 1) {
      assert.doesNotThrow(() => mod.apply(makeFakeCtx(seats)));
    }
    // Assert the *bound* itself, never a copy of the constant: the point is "it does not grow",
    // and a test that restates `5` would have to be edited whenever the window size is tuned.
    const stores = registry.__dshBricks?.stores ?? [];
    assert.ok(stores.length > 0, 'apply() still records the store for diagnostics');
    assert.ok(stores.length <= 8, `the diagnostic list must stay bounded, got ${stores.length}`);
    const again = stores.length;
    for (let run = 0; run < 12; run += 1) assert.doesNotThrow(() => mod.apply(makeFakeCtx(seats)));
    assert.equal((registry.__dshBricks?.stores ?? []).length, again, 'more re-runs add nothing once the window is full');
    delete registry.__dshBricks;
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Load the built bundle with a fake loader and Node's `require` as the module table. */
interface FakeRegistration {
  readonly id: string;
  readonly factory: (req: (specifier: string) => unknown) => unknown;
}

function loadBundleWithFakeRequire(): {
  readonly name: string;
  readonly inject: readonly string[];
  readonly apply: (ctx: unknown) => void;
  /** The bundle's `globalThis` (its vm context): where `__dshBricks.stores` is actually recorded. */
  readonly globals: Record<string, unknown>;
  readonly default?: unknown;
} {
  // Typed via a holder: TS narrows a `let x = null` to `never` inside the vm callback.
  const holder: { current: FakeRegistration | null } = { current: null };
  const sandbox = {
    window: { __ModuleLoader__: { load: (registration: FakeRegistration) => { holder.current = registration; } } },
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  vm.runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox, { filename: 'dist/client.js' });
  const registered = holder.current;
  assert.ok(registered !== null, 'bundle did not register');
  // Use the real Node resolver for `react`, exactly as a browser would for a table word.
  const nodeRequire = createRequire(join(ROOT, 'client', 'index.js'));
  const mod = (registered as FakeRegistration).factory((specifier: string) => nodeRequire(specifier)) as {
    globals?: unknown;
  };
  // `apply()` writes diagnostics through the bundle's own `globalThis` (a browser's `window`), which
  // in this vm is the sandbox object — NOT the test realm's global.
  return Object.assign(mod, { globals: sandbox }) as never;
}

/** A fake cordis client context that records every registered seat. */
function makeFakeCtx(
  seats: { name: string; seat: Record<string, unknown> }[],
  options: {
    readonly provideOptional?: boolean;
    readonly locale?: { get: (name: string) => unknown };
  } = {},
): unknown {
  const provided = options.provideOptional ?? false;
  const slots = {
    register(seat: Record<string, unknown>): () => void {
      seats.push({ name: String(seat['name']), seat });
      return () => {};
    },
    inject(name: string, setup: () => unknown): unknown {
      void name;
      return setup();
    },
  };
  const sidebarSlots = slots;
  const sidebarRightTabs = {
    register(): () => void {
      return () => {};
    },
  };
  const ctx = {
    slots,
    sessions: {},
    get(name: string): unknown {
      if (name === 'locale') {
        if (options.locale !== undefined) return options.locale.get(name);
        return provided ? { bind: () => (key: string) => key } : undefined;
      }
      if (name === 'uiWorkspace') return undefined;
      if (name === 'sidebarRightTabs') return provided ? sidebarRightTabs : undefined;
      return undefined;
    },
    inject(deps: readonly string[], callback: (scope: unknown) => unknown): unknown {
      if (deps.includes('sidebarRightTabs')) {
        if (!provided) return undefined;
        return callback({ get: ctx.get, slots: sidebarSlots });
      }
      if (deps.includes('locale')) return callback(ctx);
      return undefined;
    },
    effect(): void {},
  };
  return ctx;
}
