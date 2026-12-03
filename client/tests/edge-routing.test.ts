/**
 * `client/tests/edge-routing.test.ts` — the SVG edge layer's geometry, exercised with synthetic boxes.
 *
 * A server render has no measured DOM, so the real canvas renders no `<svg>` edges (documented
 * degradation). This suite supplies boxes directly and renders {@link EdgeLayer} on its own, which is
 * exactly the input the measuring effect would produce — so the routing rules are proven without a
 * browser.
 *
 * @module client/tests/edge-routing.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { blueprintFixture, render, translations } from './harness.ts';
import { EdgeLayer, buildEdgeGeometry, type NodeBox } from '../components/EdgeLayer.tsx';

const chineseTranslator = translations.zh;

/** Lay out the fixture by hand: L2 on top, then L1, then L0, siblings to the right. */
function boxes(): ReadonlyMap<string, NodeBox> {
  return new Map<string, NodeBox>([
    ['api-gateway', { id: 'api-gateway', kind: 'brick', x: 0, y: 0, width: 200, height: 90, layerLevel: 2 }],
    ['auth-core', { id: 'auth-core', kind: 'brick', x: 0, y: 140, width: 200, height: 90, layerLevel: 1 }],
    ['audit-logger', { id: 'audit-logger', kind: 'brick', x: 0, y: 280, width: 200, height: 90, layerLevel: 0 }],
    ['config-store', { id: 'config-store', kind: 'brick', x: 220, y: 280, width: 200, height: 90, layerLevel: 0 }],
    ['billing-system', { id: 'billing-system', kind: 'sibling', x: 520, y: 200, width: 200, height: 90 }],
    ['sms-gateway', { id: 'sms-gateway', kind: 'sibling', x: 520, y: 320, width: 200, height: 90 }],
  ]);
}

describe('edge geometry', () => {
  it('classifies internal vs cross-boundary edges', () => {
    const geometry = buildEdgeGeometry(blueprintFixture(), boxes(), chineseTranslator);
    const byId = new Map(geometry.map((edge) => [edge.edgeId, edge]));
    assert.equal(byId.get('e1')!.kind, 'internal', 'auth-core → audit-logger is internal');
    assert.equal(byId.get('e2')!.kind, 'internal', 'api-gateway → auth-core is internal');
    assert.equal(byId.get('e3')!.kind, 'external', 'api-gateway → billing-system crosses the boundary');
  });

  it('routes internal edges from the source bottom port down to the target top port', () => {
    const geometry = buildEdgeGeometry(blueprintFixture(), boxes(), chineseTranslator);
    const e1 = geometry.find((edge) => edge.edgeId === 'e1')!;
    // auth-core bottom (140+90=230) → audit-logger top (280), same column centre (100).
    assert.equal(e1.y1, 230);
    assert.equal(e1.y2, 280);
    assert.equal(e1.x1, 100);
    assert.equal(e1.x2, 100);
    assert.ok(e1.y1 < e1.y2, 'internal edges always point strictly downward');
  });

  it('routes cross-boundary edges from the brick right port to the sibling left port', () => {
    const geometry = buildEdgeGeometry(blueprintFixture(), boxes(), chineseTranslator);
    const e3 = geometry.find((edge) => edge.edgeId === 'e3')!;
    assert.equal(e3.x1, 200, 'leaves the brick’s right edge');
    assert.equal(e3.x2, 520, 'enters the sibling’s left edge');
    assert.ok(e3.x2 > e3.x1, 'cross-boundary edges always point rightward into the wing');
  });

  it('carries the contract label `id@range` on every edge', () => {
    const geometry = buildEdgeGeometry(blueprintFixture(), boxes(), chineseTranslator);
    assert.ok(geometry.every((edge) => /@\^/.test(edge.label)), 'every edge is labelled contract@range');
  });

  it('skips an edge whose endpoint has no box (never draws a dangling line)', () => {
    const partial = new Map(boxes());
    partial.delete('audit-logger');
    const geometry = buildEdgeGeometry(blueprintFixture(), partial, chineseTranslator);
    assert.ok(!geometry.some((edge) => edge.edgeId === 'e1'));
  });
});

describe('edge rendering', () => {
  it('marks internal edges solid and cross-boundary edges dashed', () => {
    const markup = render(
      React.createElement(EdgeLayer, {
        blueprint: blueprintFixture(),
        boxes: boxes(),
        focus: null,
        t: chineseTranslator,
        width: 900,
        height: 480,
      }),
    );
    assert.equal(attrOfEdge(markup, 'e1', 'data-edge-kind'), 'internal');
    assert.equal(attrOfEdge(markup, 'e3', 'data-edge-kind'), 'external');
    // The dashed stroke is what visually distinguishes "calls next door".
    const e3 = markup.slice(markup.indexOf('data-testid="edge-e3"'));
    assert.match(e3.slice(0, 600), /stroke-dasharray="5 4"/, 'cross-boundary edge is dashed');
    const e1 = markup.slice(markup.indexOf('data-testid="edge-e1"'));
    assert.doesNotMatch(e1.slice(0, 600), /stroke-dasharray/, 'internal edge is a solid line');
  });

  it('dims edges outside the focus set', () => {
    const markup = render(
      React.createElement(EdgeLayer, {
        blueprint: blueprintFixture(),
        boxes: boxes(),
        // Focusing auth-core keeps e1 (down) and e2 (up, dependents) lit. e3's *other* endpoint
        // (billing-system) is outside the focus, but an edge is dimmed only when BOTH endpoints are
        // unrelated — a boundary call from a highlighted brick is exactly the chain the user asked to
        // see, so it must stay visible.
        focus: new Set(['auth-core', 'audit-logger', 'api-gateway']),
        t: chineseTranslator,
        width: 900,
        height: 480,
      }),
    );
    assert.equal(attrOfEdge(markup, 'e3', 'data-dimmed'), 'false', 'an edge touching a focused brick stays lit');
    assert.equal(attrOfEdge(markup, 'e1', 'data-dimmed'), 'false');

    // A focus set that touches neither endpoint of e3 must dim it.
    const unrelated = render(
      React.createElement(EdgeLayer, {
        blueprint: blueprintFixture(),
        boxes: boxes(),
        focus: new Set(['config-store']),
        t: chineseTranslator,
        width: 900,
        height: 480,
      }),
    );
    assert.equal(attrOfEdge(unrelated, 'e3', 'data-dimmed'), 'true', 'a fully unrelated edge fades out');
  });
});

function attrOfEdge(markup: string, edgeId: string, attribute: string): string | null {
  const index = markup.indexOf(`data-testid="edge-${edgeId}"`);
  if (index === -1) return null;
  const tagEnd = markup.indexOf('>', index);
  const tag = markup.slice(index, tagEnd);
  const match = new RegExp(`${attribute}="([^"]*)"`).exec(tag);
  return match === null ? null : match[1]!;
}
