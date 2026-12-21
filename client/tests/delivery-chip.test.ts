/**
 * g-035 — the brick card carries a visible delivery-semantics chip (`frozen` / `recompilable`).
 *
 * The user must be able to see at a glance which delivery semantics a brick uses and therefore
 * when the integrator is allowed to build it. The chip mirrors the core inference rule (omitted
 * `delivery.build` ⇒ dist-extract + build_cmd = recompilable, everything else frozen), and a
 * brick without a `delivery` block shows no chip (backward compatible).
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { attrOf, render, translations } from './harness.ts';
import { BrickCard } from '../components/BrickCard.tsx';

function cardFor(brick: Record<string, unknown>): string {
  const base = {
    id: 'widget',
    title: 'Widget',
    layer: 'foundation',
    kind: 'local',
    version: '1.0.0',
    status: 'ready',
    ...brick,
  };
  return render(
    React.createElement(BrickCard, {
      brick: base,
      binding: null,
      activity: null,
      approvals: [],
      questions: [],
      selected: false,
      dimmed: false,
      t: translations.zh,
      onSelect: () => {},
      onHover: () => {},
    } as never),
  );
}

describe('g-035: brick card delivery-semantics chip', () => {
  it('shows 冻结产物 for a frozen delivery', () => {
    const html = cardFor({ delivery: { mode: 'dist-extract', build: 'frozen', extract_from: 'dist/**' } });
    const chip = html.match(/data-testid="brick-delivery-widget"[^>]*>([^<]*)</);
    assert.ok(chip, 'delivery chip must be rendered');
    assert.equal(chip[1], '冻结产物');
  });

  it('shows 允许重编译 for a recompilable delivery', () => {
    const html = cardFor({ delivery: { mode: 'dist-extract', build: 'recompilable', build_cmd: 'node build.mjs' } });
    const chip = html.match(/data-testid="brick-delivery-widget"[^>]*>([^<]*)</);
    assert.ok(chip);
    assert.equal(chip[1], '允许重编译');
  });

  it('infers the policy for a backward-compatible brick (build omitted)', () => {
    const inferred = cardFor({ delivery: { mode: 'dist-extract', build_cmd: 'node build.mjs' } });
    assert.equal(inferred.match(/data-testid="brick-delivery-widget"[^>]*>([^<]*)</)?.[1], '允许重编译');
    const frozen = cardFor({ delivery: { mode: 'dist-extract' } });
    assert.equal(frozen.match(/data-testid="brick-delivery-widget"[^>]*>([^<]*)</)?.[1], '冻结产物');
  });

  it('shows no chip for a brick without a delivery block', () => {
    const html = cardFor({});
    assert.equal(attrOf(html, 'brick-delivery-widget', 'data-testid'), null);
  });

  it('renders the English label when the translator is English', () => {
    const html = render(
      React.createElement(BrickCard, {
        brick: {
          id: 'widget',
          title: 'Widget',
          layer: 'foundation',
          kind: 'local',
          version: '1.0.0',
          status: 'ready',
          delivery: { mode: 'dist-extract', build: 'frozen' },
        },
        binding: null,
        activity: null,
        approvals: [],
        questions: [],
        selected: false,
        dimmed: false,
        t: translations.en,
        onSelect: () => {},
        onHover: () => {},
      } as never),
    );
    assert.match(html, /data-testid="brick-delivery-widget"/);
    assert.match(html, />Frozen artifact</);
  });
});
