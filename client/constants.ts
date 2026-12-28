/**
 * `client/constants.ts` — the client's single source of truth for the **plugin version**.
 *
 * `PLUGIN_VERSION` is the version the blueprint view shows in its header trigger and in the About
 * popover (g-038). It lives here and nowhere else: components and tests import this constant
 * rather than spelling a version literal, and the version-number test guards that it equals
 * `package.json`'s `version` and that no other client source repeats it.
 *
 * The value is inlined by esbuild (it is just a module constant), so `scripts/build-client.sh`
 * needs no `--define` and `--check` sees the same source-to-artifact mapping.
 *
 * @module client/constants
 */

/** Must equal `package.json`'s `version` — asserted by `client/tests/about-version.test.ts`. */
export const PLUGIN_VERSION = '0.2.0';
