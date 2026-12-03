/**
 * `client/tests/locale-service.ts` — a fixture that reproduces the **real** `@deepseek-ai/dsh-client-locale`
 * service shape, for the B1/B2 regression tests.
 *
 * WHY THIS FILE EXISTS (review finding B3). The original i18n suite built `zh`/`en` translators straight
 * out of `createTranslatorFor()` and handed them to components. That path never ran
 * `locale service → languageOf/createI18n → t`, so two real defects stayed invisible:
 *
 * - **B1**: `languageOf()` read `service.current` / `service.locale`, which `LocaleRuntime` does not have
 *   (it exposes `getLocale()` / `getSnapshot()`, with the language in `snapshot.active`) ⇒ English users
 *   saw Chinese.
 * - **B2**: nothing subscribed already-mounted components to the locale, so a switch changed the host's
 *   slot *labels* but left the mounted view in the old language.
 *
 * So this fixture is transcribed method-for-method from `dsh-client-locale` 0.2.3-alpha.3
 * (`src/client/index.ts`, `class LocaleRuntime`). Deliberately has **no** `current`, `locale`,
 * `preference` or `active` property — adding one here would hide the very bug this fixture exists to
 * catch.
 *
 * Implemented faithfully (the parts the plugin's binding actually touches):
 *
 * - `getLocale()` / `getSnapshot()` return the *same* frozen snapshot object, whose reference is stable
 *   between changes (the real service's uSES guarantee);
 * - `subscribe(fn)` returns an unsubscribe and is notified on **every** publish — locale switches *and*
 *   dictionary registrations — with `revision` incremented each time;
 * - `bind(ns)` returns one stable function per namespace that resolves `snapshot.active` **at call
 *   time**, walking the fallback chain then the shared `common` namespace, and finally the key itself;
 * - `register(ns, dicts)` takes all locales in one call and **throws** on a duplicate `(ns, locale)`;
 * - `setLocale(id)` throws for an unregistered id and publishes only on an actual change.
 *
 * Not implemented: `addLanguage`, the Host `ConfigForm` preference adoption, browser detection and the
 * `<html lang>` sync — none of them are reachable from this plugin, and faking them would be untested
 * surface pretending to be coverage.
 *
 * @module client/tests/locale-service
 */

/** One `LocaleDefinition` of the real catalog. */
export interface LocaleDefinitionLike {
  readonly id: string;
  readonly label: string;
  readonly fallback?: string;
}

/** The real `LocaleSnapshot` — note the language lives in `active`. */
export interface LocaleSnapshotLike {
  readonly active: string;
  readonly locales: readonly LocaleDefinitionLike[];
  readonly revision: number;
}

/** How many locales a dictionary registration must carry (the real one requires both baselines). */
type Dicts = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * A faithful stand-in for `LocaleRuntime`.
 *
 * Mirrors the real registry's lookup order: active locale's fallback chain in the entry namespace, then
 * the same chain in the shared `common` namespace, then the key verbatim.
 */
export class FakeLocaleRuntime {
  private dicts = new Map<string, Map<string, Readonly<Record<string, string>>>>();
  private bound = new Map<string, (key: string, params?: Record<string, string | number>) => string>();
  private listeners = new Set<() => void>();
  private readonly catalog = new Map<string, LocaleDefinitionLike>();
  private snapshot: LocaleSnapshotLike;
  /** Registrations the test may assert on (`register` is a write path, not a read). */
  readonly registrations: { namespace: string; locales: readonly string[] }[] = [];

  constructor(active = 'zh', extra: readonly LocaleDefinitionLike[] = []) {
    for (const definition of [
      { id: 'zh', label: '中文', fallback: 'en' },
      { id: 'en', label: 'English' },
      ...extra,
    ]) {
      this.catalog.set(definition.id, definition);
    }
    this.snapshot = Object.freeze({
      active: this.catalog.has(active) ? active : 'en',
      locales: Object.freeze([...this.catalog.values()]),
      revision: 0,
    });
  }

  /** The documented read entry. */
  getLocale(): LocaleSnapshotLike {
    return this.snapshot;
  }

  /** The LocaleFace read (uSES `getSnapshot`): same object as {@link getLocale}. */
  getSnapshot(): LocaleSnapshotLike {
    return this.snapshot;
  }

  /** The LocaleFace subscribe: every publish notifies, and returns an unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** How many live subscribers the service holds (lets a test assert subscribe/unsubscribe symmetry). */
  listenerCount(): number {
    return this.listeners.size;
  }

  /** The only user-preference write. An unknown id throws, exactly as the real service does. */
  setLocale(id: string): void {
    const match = this.catalog.get(id.toLowerCase());
    if (match === undefined) throw new Error(`locale "${id}" is not registered`);
    if (this.snapshot.active === match.id) return;
    this.publish(match.id, [...this.snapshot.locales]);
  }

  /** Register all locales of one namespace in one call; a duplicate `(ns, locale)` throws. */
  register(namespace: string, dicts: Dicts): () => void {
    const pairs = Object.entries(dicts);
    let locales = this.dicts.get(namespace);
    if (locales === undefined) {
      locales = new Map();
      this.dicts.set(namespace, locales);
    }
    for (const [locale] of pairs) {
      if (locales.has(locale.toLowerCase())) {
        throw new Error(`locale namespace "${namespace}" already has locale "${locale}"`);
      }
    }
    for (const [locale, entries] of pairs) locales.set(locale.toLowerCase(), entries);
    this.registrations.push({ namespace, locales: pairs.map(([locale]) => locale) });
    // Registration bumps the revision but does not change the active locale.
    this.publish(this.snapshot.active, this.snapshot.locales);
    return () => {
      for (const [locale] of pairs) locales?.delete(locale.toLowerCase());
    };
  }

  /** One stable translate function per namespace, reading `active` at call time. */
  bind(namespace: string): (key: string, params?: Record<string, string | number>) => string {
    const existing = this.bound.get(namespace);
    if (existing !== undefined) return existing;
    const created = (key: string, params?: Record<string, string | number>): string => {
      const chain = this.fallbackChain(this.snapshot.active);
      const template = this.lookup(namespace, key, chain)
        ?? (namespace !== 'common' ? this.lookup('common', key, chain) : undefined)
        ?? key;
      if (params === undefined) return template;
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        name in params ? String(params[name]) : match);
    };
    this.bound.set(namespace, created);
    return created;
  }

  private lookup(namespace: string, key: string, chain: readonly string[]): string | undefined {
    const locales = this.dicts.get(namespace);
    for (const locale of chain) {
      const value = locales?.get(locale.toLowerCase())?.[key];
      if (value !== undefined) return value;
    }
    return undefined;
  }

  private fallbackChain(start: string): readonly string[] {
    const chain: string[] = [];
    let current: LocaleDefinitionLike | undefined = this.catalog.get(start.toLowerCase());
    while (current !== undefined) {
      chain.push(current.id);
      current = current.fallback === undefined ? undefined : this.catalog.get(current.fallback.toLowerCase());
    }
    if (!chain.some((id) => id.toLowerCase() === 'en')) chain.push('en');
    return chain;
  }

  private publish(active: string, locales: readonly LocaleDefinitionLike[]): void {
    this.snapshot = Object.freeze({ active, locales, revision: this.snapshot.revision + 1 });
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // The real service logs and continues; one throwing subscriber must not strand the rest.
      }
    }
  }
}

/**
 * A locale service whose `getLocale()` / `getSnapshot()` throw — the half-initialized case
 * `languageOf` must degrade out of instead of aborting the client apply.
 */
export function throwingLocaleService(): {
  getLocale(): never;
  getSnapshot(): never;
  bind(namespace: string): (key: string) => string;
} {
  return {
    getLocale(): never {
      throw new Error('locale service is not initialized');
    },
    getSnapshot(): never {
      throw new Error('locale service is not initialized');
    },
    bind: () => (key: string) => key,
  };
}
