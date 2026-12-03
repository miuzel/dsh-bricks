/**
 * `client/tests/probe-components.ts` — tiny test-only components that surface a pure decision as
 * markup, so a rendering test can assert on it.
 *
 * Kept out of `client/components/` deliberately: none of this ships to the browser.
 *
 * @module client/tests/probe-components
 */

import * as React from 'react';
import { mockHealth } from '../canvas-model.ts';
import type { Sibling } from '../types.ts';

/** Renders the computed mock health of one sibling (`data-health`). */
export function MockHealthProbe(props: {
  readonly sibling: Sibling;
  readonly result?: { readonly ok: boolean; readonly reason?: string | null } | null;
}): React.ReactElement {
  const health = mockHealth(props.sibling, props.result ?? null);
  return React.createElement('span', { 'data-testid': `probe-${props.sibling.id}`, 'data-health': health }, health);
}
