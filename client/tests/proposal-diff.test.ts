/**
 * `client/tests/proposal-diff.test.ts` — g-016: a Human Gate must show what is being gated.
 *
 * The defect being locked down: `prop-0001` in `cobalt-next` carried a complete `preview.diff`
 * (`brick_modified cobalt-telemetry, fields: layer, destructive, reason: architectural boundary
 * changed (layer)`) and the panel rendered *none* of it, so the user was approving blind. The suite
 * here therefore asserts the rendered markup of the real payload — not the shape of a helper.
 *
 * Two layers are covered:
 * - `describeProposalChanges` (pure): classification, tallies, degradation, unknown kinds.
 * - `ProposalDiffView` (real component, `react-dom/server`): what a browser would actually receive.
 *
 * Every claim below is backed by an assertion that **would fail if the rendering were reverted** —
 * the mutation controls in the "negative controls" block make that mechanical rather than rhetorical.
 *
 * @module client/tests/proposal-diff.test
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { attrOf, blueprintFixture, clippingRegions, cobaltProposalDiff, cobaltProposalFixture, outsideClippingRegions, proposalFixture, render, translations } from './harness.ts';
import { ProposalBanner, ProposalDiffView } from '../components/ProposalBanner.tsx';
import { describeProposalChanges } from '../proposal-diff.ts';
import { dictionaryShape, en as enDict, zh as zhDict } from '../i18n.ts';
import type { Proposal } from '../types.ts';

const noop = (): void => {};

function renderDiff(proposal: Proposal, locale: 'zh' | 'en' = 'zh'): string {
  return render(React.createElement(ProposalDiffView, { proposal, t: translations[locale] }));
}

/** Text of every element carrying `data-testid="<id>"`, tag-stripped (inner markup included). */
function regions(markup: string, testId: string): string[] {
  const out: string[] = [];
  const needle = `data-testid="${testId}"`;
  let from = 0;
  for (;;) {
    const start = markup.indexOf(needle, from);
    if (start === -1) return out;
    // Walk forward to the matching close of the tag that owns this testid, then to its closing tag.
    const open = markup.indexOf('>', start);
    const tag = markup.slice(markup.lastIndexOf('<', start) + 1, markup.indexOf(' ', start));
    const close = markup.indexOf(`</${tag}>`, open);
    out.push(markup.slice(open + 1, close === -1 ? markup.length : close).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    from = open;
  }
}

// ---------------------------------------------------------------------------
// criterion 1 — the diff is rendered as readable Chinese, not raw enums
// ---------------------------------------------------------------------------

describe('criterion 1 — the real prop-0001 diff becomes readable Chinese text', () => {
  it('renders revision span, change count and the destructive entry from the real payload', () => {
    const markup = renderDiff(cobaltProposalFixture());
    assert.match(markup, /data-testid="proposal-diff"/, 'the diff region must exist at all');
    // `proposal.diff.title` must label the region: a reserved key nobody renders is a key that rots.
    assert.match(markup, /变更内容/, 'the change region carries its section title');
    // fromRevision → toRevision (g-016 requirement 1, last bullet).
    assert.match(markup, /revision 30 → 31/);
    assert.match(markup, /1 项变更/);
    // The destructive change is destructive, so the rows open by default — the entity is readable.
    assert.match(markup, /cobalt-telemetry/);
  });

  it('names the category and action in Chinese instead of the raw enum', () => {
    const markup = renderDiff(cobaltProposalFixture());
    const row = regions(markup, 'proposal-diff-change')[0] ?? '';
    assert.match(row, /砖块 · 修改/, `expected 「砖块 · 修改」 in the row, got: ${row}`);
    assert.match(row, /字段：layer/, 'the affected field must be spelled out');
    // The raw enum must not leak into the *label*; it stays only as a machine-readable data attribute.
    assert.doesNotMatch(row.replace(/cobalt-telemetry/g, ''), /brick_modified/, 'raw kind must not be the visible label');
    assert.match(markup, /data-kind="brick_modified"/, 'but the kind still rides along for tooling');
  });

  it('renders every change category from a mixed diff (added/removed/modified across all entities)', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: {
          fromRevision: 1,
          toRevision: 2,
          changes: [
            { kind: 'brick_added', entityId: 'new-brick', fields: [], destructive: false },
            { kind: 'brick_removed', entityId: 'old-brick', fields: [], destructive: true, reason: 'brick "old-brick" removed' },
            { kind: 'edge_added', entityId: 'e9', fields: [], destructive: false },
            { kind: 'layer_modified', entityId: 'core', fields: ['level'], destructive: true, reason: 'layer level changed' },
            { kind: 'contract_status_changed', entityId: 'auth-api', fields: ['status'], destructive: true, reason: 'status frozen -> breaking' },
            { kind: 'structure_modified', entityId: 'acme-platform', fields: ['title'], destructive: false },
          ],
          destructive: true,
          destructiveChanges: [],
        },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    for (const expected of ['砖块', '依赖边', '层', '契约', '结构信息']) {
      assert.ok(markup.includes(expected), `category label ${expected} missing`);
    }
    assert.match(markup, /new-brick/);
    assert.match(markup, /old-brick/);
    assert.match(markup, /auth-api/);
    assert.equal(regions(markup, 'proposal-diff-change').length, 6, 'one row per readable change');
  });

  it('shows added/removed brick ids in the summary tally, not only as rows', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: {
          fromRevision: 3,
          toRevision: 4,
          changes: [{ kind: 'brick_added', entityId: 'x', fields: [], destructive: false }],
          destructive: false,
        },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    const tally = regions(markup, 'proposal-diff-tally')[0] ?? '';
    assert.match(tally, /砖块 \+1/, `tally should count the addition, got: ${tally}`);
  });
});

// ---------------------------------------------------------------------------
// criterion 2 — destructive changes are highlighted and carry the reason
// ---------------------------------------------------------------------------

describe('criterion 2 — destructive changes are separately highlighted and explain themselves', () => {
  it('flags the region, shows a destructive badge and the Master’s reason verbatim', () => {
    const markup = renderDiff(cobaltProposalFixture());
    // Attribute-order independent: the region and the summary band each carry `data-destructive="true"`
    // on *their own* opening tag. (Was an adjacency regex; the `proposal-diff` node is now a `Section`
    // whose style attribute sits between the two, so adjacency became an accident of markup order — the
    // claim being asserted, "this region is marked dangerous", is unchanged and still checked per tag.)
    for (const testId of ['proposal-diff', 'proposal-diff-summary', 'proposal-diff-verdict']) {
      assert.equal(attrOf(markup, testId, 'data-destructive'), 'true', `${testId} must be marked destructive`);
    }
    assert.match(markup, /破坏性变更 1 项/);
    assert.match(markup, /影响：cobalt-telemetry/);
    assert.match(markup, /破坏性/, 'the per-row destructive badge');
    // The reason is data from the Master: shown verbatim, never paraphrased or translated.
    assert.match(markup, /原因：architectural boundary changed \(layer\)/);
  });

  it('distinguishes a destructive row from a benign one inside the same list', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: {
          fromRevision: 5,
          toRevision: 6,
          changes: [
            { kind: 'brick_added', entityId: 'safe-brick', fields: [], destructive: false },
            { kind: 'brick_removed', entityId: 'doomed-brick', fields: [], destructive: true, reason: 'brick "doomed-brick" removed' },
          ],
          destructive: true,
          destructiveChanges: [],
        },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    // Scope each row by the entity id it owns, not by splitting on the testid: splitting slices a row at
    // the *next* row's attribute, which truncates the reason span of the last-but-one row.
    const ROW = '<div data-testid="proposal-diff-change"';
    // Start from the detail list, not the whole markup: the summary band names the destructive entity
    // *above* the rows, so a whole-string search would anchor on that earlier occurrence.
    const listStart = markup.indexOf('data-testid="proposal-diff-details"');
    assert.ok(listStart >= 0, 'the row list must be rendered');
    const rowOf = (id: string): string => {
      const start = markup.lastIndexOf(ROW, markup.indexOf(id, listStart));
      assert.ok(start >= listStart, `no row owns ${id}`);
      const next = markup.indexOf(ROW, start + ROW.length);
      return markup.slice(start, next === -1 ? markup.length : next);
    };
    const safe = rowOf('safe-brick');
    const danger = rowOf('doomed-brick');
    assert.match(danger, /data-destructive="true"/);
    assert.match(danger, /原因：brick &quot;doomed-brick&quot; removed/);
    assert.match(safe, /data-destructive="false"/);
    assert.doesNotMatch(safe, /原因：/, 'a benign change must not borrow the destructive styling or a reason');
  });

  it('says "no destructive change" for a purely additive diff', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: { fromRevision: 1, toRevision: 2, changes: [{ kind: 'brick_added', entityId: 'n', fields: [], destructive: false }], destructive: false },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    assert.match(markup, /data-destructive="false"/);
    assert.match(markup, /无破坏性变更/);
    assert.doesNotMatch(markup, /破坏性变更 \d+ 项/);
  });

  it('surfaces breaking frozen contracts in the always-visible band', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: { fromRevision: 1, toRevision: 2, changes: [], destructive: true, breakingContractIds: ['auth-api'] },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    assert.match(markup, /将破坏已冻结契约：auth-api/);
  });
});

// ---------------------------------------------------------------------------
// criterion 2 (cont.) — the no-data path answers with a sentence, never a blank
// ---------------------------------------------------------------------------

describe('criterion 2 — an unreadable or empty diff degrades to an explicit sentence', () => {
  it('renders the unavailable copy when preview.diff is missing entirely', () => {
    const markup = renderDiff(proposalFixture({ preview: { driftedBrickIds: [], invalidatedSiblingMocks: [] } as never }));
    assert.match(markup, /data-testid="proposal-diff"/, 'the region still renders — silence is the bug');
    assert.match(markup, /该提案没有附带变更清单/, 'an explicit fallback sentence, not an empty box');
    assert.equal(regions(markup, 'proposal-diff-change').length, 0);
  });

  it('degrades a missing/null diff to "unavailable" — no change list was attached at all', () => {
    // `null`/absent is distinct from "structurally empty": nothing was written, so the honest sentence is
    // "this proposal carries no change list", which also tells the user what to do about it.
    for (const diff of [null, undefined]) {
      const markup = renderDiff(proposalFixture({ preview: { diff: diff as never, driftedBrickIds: [], invalidatedSiblingMocks: [] } }));
      assert.match(markup, /该提案没有附带变更清单/, `diff=${String(diff)} must explain the absence`);
      assert.match(markup, /data-testid="proposal-diff-unavailable"/);
    }
    // The whole `preview` object missing is the same case, not a crash.
    const noPreview = renderDiff(proposalFixture({ preview: undefined as never }));
    assert.match(noPreview, /该提案没有附带变更清单/);
  });

  it('treats a structurally empty diff as "no blueprint change"', () => {
    for (const diff of [{}, { changes: [] }, { fromRevision: 1, toRevision: 2, changes: [], destructive: false }]) {
      const markup = renderDiff(proposalFixture({ preview: { diff: diff as never, driftedBrickIds: [], invalidatedSiblingMocks: [] } }));
      assert.match(markup, /该提案未产生任何蓝图变更/, `diff=${JSON.stringify(diff)} must degrade to the empty sentence`);
      assert.match(markup, /data-testid="proposal-diff-empty"/);
    }
  });

  it('never throws on a malformed change entry (garbage in, sentence out)', () => {
    const markup = renderDiff(proposalFixture({
      preview: {
        diff: { fromRevision: 1, toRevision: 2, changes: [null, 42, { kind: 'brick_added' }, { entityId: 'x' }], destructive: false },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    // Only entries with both `kind` and `entityId` become rows; the rest are dropped, not rendered.
    assert.equal(regions(markup, 'proposal-diff-change').length, 0);
    assert.match(markup, /该提案未产生任何蓝图变更/);
  });
});

// ---------------------------------------------------------------------------
// criterion 2 (cont.) — the whole banner, not just the isolated view
// ---------------------------------------------------------------------------

describe('criterion 2 — the real proposal banner shows the diff next to approve/reject', () => {
  const bannerProps = {
    proposals: [cobaltProposalFixture()],
    approvals: [],
    questions: [],
    pendingProposalId: null,
    deciding: false,
    t: translations.zh,
    brickTitle: (id: string) => id,
    onSelectProposal: noop,
    onApprove: noop,
    onReject: noop,
    onJump: noop,
  };

  it('puts the destructive change in the approval panel itself', () => {
    const markup = render(React.createElement(ProposalBanner, bannerProps));
    assert.match(markup, /data-testid="proposal-panel"/);
    assert.match(markup, /cobalt-telemetry/);
    assert.match(markup, /architectural boundary changed \(layer\)/);
    // The decision controls are still there — the diff complements them, it does not replace them.
    assert.match(markup, /data-testid="approve-proposal"/);
    assert.match(markup, /data-testid="reject-proposal"/);
  });

  it('labels the note when one exists and renders no empty shell when it is absent', () => {
    const withNote = render(React.createElement(ProposalBanner, {
      ...bannerProps,
      proposals: [cobaltProposalFixture({ note: '把 telemetry 下沉到 L2' })],
    }));
    assert.match(withNote, /说明: 把 telemetry 下沉到 L2/);

    const withoutNote = render(React.createElement(ProposalBanner, bannerProps));
    assert.doesNotMatch(withoutNote, /说明:/, 'no dangling label when the Master sent no note');
  });

  it('keeps three pending proposals compact: only the selected one renders its rows', () => {
    const three = ['prop-0001', 'prop-0002', 'prop-0003'].map((id, index) =>
      cobaltProposalFixture({ id, title: `Upsert ${index}`, preview: { diff: cobaltProposalDiff, driftedBrickIds: [], invalidatedSiblingMocks: [] } }));
    const markup = render(React.createElement(ProposalBanner, { ...bannerProps, proposals: three }));
    // Exactly one diff region, one summary band and one row — the unselected proposals stay as buttons.
    assert.equal(regions(markup, 'proposal-diff').length, 1);
    assert.equal(regions(markup, 'proposal-diff-summary').length, 1);
    assert.equal(regions(markup, 'proposal-diff-change').length, 1);
    for (const id of ['prop-0001', 'prop-0002', 'prop-0003']) {
      assert.match(markup, new RegExp(`data-testid="select-proposal-${id}"`));
    }
  });
});

// ---------------------------------------------------------------------------
// N-1 — the danger signal is never inside a clipped region (att-001 review)
// ---------------------------------------------------------------------------

describe('N-1 — a large diff cannot scroll the danger signal out of sight', () => {
  /**
   * The case that made N-1 a real defect rather than a hypothetical: core's `edge_removed` carries
   * `destructive: true` (core/diff.ts:283), and a single edge removal plus a long change list is enough
   * to overflow a fixed-height band. Built from the real payload shape, not hand-invented.
   */
  function largeDiffWithEdgeRemoval(extraChanges = 12): Proposal {
    const changes = [
      { kind: 'edge_removed', entityId: 'gateway->telemetry', fields: [], destructive: true, reason: 'edge "gateway->telemetry" removed' },
      ...Array.from({ length: extraChanges }, (_, index) => ({
        kind: index % 2 === 0 ? 'brick_modified' : 'brick_added',
        entityId: `filler-${index}`,
        fields: index % 2 === 0 ? ['title'] : [],
        destructive: false,
      })),
    ];
    return proposalFixture({
      id: 'prop-edge-removal',
      preview: {
        diff: {
          fromRevision: 40,
          toRevision: 41,
          changes,
          destructive: true,
          destructiveChanges: [changes[0]],
          breakingContractIds: ['telemetry-api'],
        } as never,
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    });
  }

  it('keeps the destructive ids and breaking contracts outside every clipping region', () => {
    const markup = renderDiff(largeDiffWithEdgeRemoval());
    // Nothing decision-relevant is clipped: the ids and the frozen-contract warning are readable without
    // scrolling, however many changes the proposal carries.
    for (const testId of ['proposal-diff-verdict', 'proposal-diff-destructive', 'proposal-diff-destructive-ids', 'proposal-diff-breaking-contracts']) {
      assert.ok(outsideClippingRegions(markup, testId), `${testId} must not live inside a clipped region`);
    }
    // Text is HTML-escaped in markup (`->` becomes `-&gt;`): assert on the escaped form, which is what
    // a browser would decode back to the same id.
    assert.match(regions(markup, 'proposal-diff-destructive-ids')[0] ?? '', /gateway-&gt;telemetry/);
    assert.match(regions(markup, 'proposal-diff-breaking-contracts')[0] ?? '', /telemetry-api/);
  });

  it('still bounds the panel: the tally echo is the only clipped region, and it carries no danger', () => {
    const markup = renderDiff(largeDiffWithEdgeRemoval(28));
    const clipped = clippingRegions(markup);
    // Height must stay bounded somewhere (three pending proposals must not push the canvas off screen) —
    // but the bound is on the *echo*, not on the warning.
    assert.ok(clipped.length > 0, 'the panel must still be height-bounded');
    assert.deepEqual(clipped.map((region) => region.testId), ['proposal-diff-tally'],
      `only the tally may clip, got: ${clipped.map((region) => region.testId).join(', ')}`);
    // A destructive row is named by the verdict zone; the tally never holds a name the verdict lacks.
    assert.match(regions(markup, 'proposal-diff-destructive-ids')[0] ?? '', /影响：gateway-&gt;telemetry/);
    assert.match(regions(markup, 'proposal-diff-total')[0] ?? '', /29 项变更/, 'the change count is still reported');
  });

  it('holds for every language and is independent of change count (a structural, not numeric, fix)', () => {
    for (const extra of [0, 1, 50, 400]) {
      const markup = renderDiff(largeDiffWithEdgeRemoval(extra));
      assert.ok(outsideClippingRegions(markup, 'proposal-diff-destructive-ids'), `extra=${extra} clipped the ids`);
      const enMarkup = renderDiff(largeDiffWithEdgeRemoval(extra), 'en');
      assert.ok(outsideClippingRegions(enMarkup, 'proposal-diff-destructive-ids'), `extra=${extra} clipped the ids (en)`);
    }
  });
});

// ---------------------------------------------------------------------------
// question 3 — "dangerous opens, safe stays folded" is pinned on its own
// ---------------------------------------------------------------------------

/**
 * These tests exist because att-001's behaviour was right but unasserted: nothing checked `data-open`, so
 * a mutation that ignored the `destructive` flag (`useState(false)`) was killed only incidentally, by
 * unrelated assertions. Each case below names exactly one claim about the default state.
 */
describe('question 3 — data-open states the default open/collapsed policy', () => {
  const safeDiff = {
    fromRevision: 7,
    toRevision: 8,
    changes: [{ kind: 'brick_added', entityId: 'calm-brick', fields: [], destructive: false }],
    destructive: false,
    destructiveChanges: [],
  };

  it('a destructive proposal is expanded by default (data-open="true")', () => {
    const markup = renderDiff(cobaltProposalFixture());
    assert.equal(attrOf(markup, 'proposal-diff-details', 'data-open'), 'true');
    assert.equal(attrOf(markup, 'proposal-diff-toggle', 'aria-expanded'), 'true', 'the button agrees with the state');
    // The rows themselves are painted — an expanded summary with no rows would be the same blind gate.
    assert.equal(regions(markup, 'proposal-diff-change').length, 1);
  });

  it('a safe proposal stays folded by default (data-open="false")', () => {
    const markup = renderDiff(proposalFixture({ preview: { diff: safeDiff as never, driftedBrickIds: [], invalidatedSiblingMocks: [] } }));
    assert.equal(attrOf(markup, 'proposal-diff-details', 'data-open'), 'false');
    assert.equal(attrOf(markup, 'proposal-diff-toggle', 'aria-expanded'), 'false');
    // Folded, but not silent: the summary still names the revision and the count.
    assert.match(regions(markup, 'proposal-diff-total')[0] ?? '', /1 项变更/);
    assert.equal(regions(markup, 'proposal-diff-change').length, 0, 'nothing is rendered while folded');
  });

  it('switching from a destructive proposal to a safe one folds again (the remount reset)', () => {
    // Render the banner with the dangerous proposal selected, then with the safe one selected. The detail
    // component is keyed on proposal identity, so the second render mounts fresh and the default is
    // re-seated — an expanded danger must never leave the following safe proposal expanded.
    const base = { approvals: [], questions: [], deciding: false, t: translations.zh, brickTitle: (id: string) => id,
      onSelectProposal: noop, onApprove: noop, onReject: noop, onJump: noop };
    const danger = cobaltProposalFixture();
    const safe = proposalFixture({ id: 'prop-0002', title: 'safe one', preview: { diff: safeDiff as never, driftedBrickIds: [], invalidatedSiblingMocks: [] } });
    const proposals = [danger, safe];

    const onDanger = render(React.createElement(ProposalBanner, { ...base, proposals, pendingProposalId: 'prop-0001' }));
    assert.equal(attrOf(onDanger, 'proposal-diff-details', 'data-open'), 'true');
    assert.equal(attrOf(onDanger, 'proposal-diff', 'data-proposal'), 'prop-0001');

    const onSafe = render(React.createElement(ProposalBanner, { ...base, proposals, pendingProposalId: 'prop-0002' }));
    assert.equal(attrOf(onSafe, 'proposal-diff', 'data-proposal'), 'prop-0002', 'the safe proposal is the one shown');
    assert.equal(attrOf(onSafe, 'proposal-diff-details', 'data-open'), 'false', 'the danger expansion must not leak');
  });

  it('switching back to the dangerous proposal re-opens it', () => {
    const base = { approvals: [], questions: [], deciding: false, t: translations.zh, brickTitle: (id: string) => id,
      onSelectProposal: noop, onApprove: noop, onReject: noop, onJump: noop };
    const proposals = [
      cobaltProposalFixture(),
      proposalFixture({ id: 'prop-0002', title: 'safe one', preview: { diff: safeDiff as never, driftedBrickIds: [], invalidatedSiblingMocks: [] } }),
    ];
    const back = render(React.createElement(ProposalBanner, { ...base, proposals, pendingProposalId: 'prop-0001' }));
    assert.equal(attrOf(back, 'proposal-diff-details', 'data-open'), 'true');
  });

  it('the default follows the destructive flag, not the change count', () => {
    // One dangerous change among many vs one clean change: only the flag may decide the default.
    const manySafe = proposalFixture({
      preview: {
        diff: {
          fromRevision: 1,
          toRevision: 2,
          changes: Array.from({ length: 9 }, (_, index) => ({ kind: 'brick_added', entityId: `b${index}`, fields: [], destructive: false })),
          destructive: false,
        } as never,
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    });
    assert.equal(attrOf(renderDiff(manySafe), 'proposal-diff-details', 'data-open'), 'false');
    assert.equal(attrOf(renderDiff(cobaltProposalFixture()), 'proposal-diff-details', 'data-open'), 'true');
  });
});

// ---------------------------------------------------------------------------
// criterion 3 — zh/en symmetry
// ---------------------------------------------------------------------------

describe('criterion 3 — zh/en dictionaries stay key-identical for the new keys', () => {
  it('adds every proposal.diff.* key to both languages', () => {
    const shape = dictionaryShape(zhDict, enDict);
    assert.deepEqual(shape.missingInA, [], 'every en key must exist in zh');
    assert.deepEqual(shape.missingInB, [], 'every zh key must exist in en');
    const diffKeys = Object.keys(zhDict).filter((key) => key.startsWith('proposal.diff.'));
    assert.ok(diffKeys.length >= 27, `expected the full proposal.diff.* family, got ${diffKeys.length}`);
    // `revision` and the `tally.*` counters are deliberately language-neutral (`revision 30 → 31`, `+1`):
    // one string is correct for both locales, and forcing a "translation" would be noise. Every other key
    // must actually differ, which is what catches a copy-pasted zh string left in the en dictionary.
    const neutral = new Set(['proposal.diff.revision', 'proposal.diff.tally.added', 'proposal.diff.tally.removed', 'proposal.diff.tally.modified']);
    for (const key of diffKeys) {
      assert.ok(enDict[key] !== undefined && enDict[key] !== '', `${key} must be translated, not blank`);
      if (!neutral.has(key)) assert.notEqual(enDict[key], zhDict[key], `${key} must not be a copy of the Chinese string`);
    }
  });

  it('renders the same structure in English without leaking Chinese', () => {
    const en = renderDiff(cobaltProposalFixture(), 'en');
    assert.match(en, /revision 30 → 31/);
    assert.match(en, /Bricks · modified/);
    assert.match(en, /Fields: layer/);
    assert.match(en, /Reason: architectural boundary changed \(layer\)/);
    assert.match(en, /1 destructive change\(s\)/);
    assert.match(en, /Destructive/);
    assert.doesNotMatch(en, /[砖块层契约破坏原因字段影响]/, 'no Chinese UI copy may leak into the English render');
  });
});

// ---------------------------------------------------------------------------
// Negative controls — the assertions above must be able to fail
// ---------------------------------------------------------------------------

describe('negative controls — the rendering is what makes these assertions pass', () => {
  /** A faithful imitation of the *pre-fix* `PendingProposalSummary` body. */
  function legacySummary(proposal: Proposal): string {
    return render(React.createElement('div', null,
      React.createElement('span', null, translations.zh('proposal.baseRevision', { revision: proposal.base_revision })),
      proposal.note === undefined ? null : React.createElement('span', null, proposal.note),
    ));
  }

  it('the pre-fix summary fails every readability assertion the new one passes', () => {
    const legacy = legacySummary(cobaltProposalFixture());
    assert.doesNotMatch(legacy, /cobalt-telemetry/, 'the old panel genuinely showed nothing about the change');
    assert.doesNotMatch(legacy, /architectural boundary/);
    assert.doesNotMatch(legacy, /砖块/);
    // And the fix is what flips them.
    const fixed = renderDiff(cobaltProposalFixture());
    assert.match(fixed, /cobalt-telemetry/);
    assert.match(fixed, /architectural boundary changed \(layer\)/);
  });

  it('a diff differing only in its destructive flag renders differently', () => {
    const original = renderDiff(cobaltProposalFixture());
    const disarmed = renderDiff(cobaltProposalFixture({
      preview: {
        diff: {
          ...cobaltProposalDiff,
          changes: cobaltProposalDiff.changes.map((change) => ({ ...change, destructive: false, reason: undefined })),
          destructiveChanges: [],
          destructive: false,
        },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    assert.match(original, /破坏性变更 1 项/);
    assert.match(disarmed, /无破坏性变更/);
    assert.notEqual(original, disarmed, 'flipping the flag must change the markup');
  });

  it('removing the reason from the payload removes it from the render', () => {
    const withReason = renderDiff(cobaltProposalFixture());
    const withoutReason = renderDiff(cobaltProposalFixture({
      preview: {
        diff: {
          ...cobaltProposalDiff,
          changes: cobaltProposalDiff.changes.map((change) => ({ kind: change.kind, entityId: change.entityId, fields: change.fields, destructive: true })),
          destructiveChanges: [],
        },
        driftedBrickIds: [],
        invalidatedSiblingMocks: [],
      },
    }));
    assert.match(withReason, /原因：architectural boundary changed/);
    assert.doesNotMatch(withoutReason, /原因：/);
  });
});

// ---------------------------------------------------------------------------
// pure helper
// ---------------------------------------------------------------------------

describe('describeProposalChanges — classification and degradation rules', () => {
  it('classifies each kind into entity/action without guessing', () => {
    const { rows } = describeProposalChanges(cobaltProposalDiff as never);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.entity, 'brick');
    assert.equal(rows[0]!.action, 'modified');
    assert.equal(rows[0]!.destructive, true);
    assert.equal(rows[0]!.reason, 'architectural boundary changed (layer)');
  });

  it('keeps an unknown future kind visible instead of dropping it', () => {
    const { rows, summary } = describeProposalChanges({
      fromRevision: 1,
      toRevision: 2,
      changes: [{ kind: 'brand_new_kind', entityId: 'x', fields: ['a'], destructive: false }],
    } as never);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.categoryLabel.key, 'proposal.diff.category.unknown');
    assert.equal(summary.totalChanges, 1);
  });

  it('does not double count entities named in both changes and destructiveChanges', () => {
    const { summary } = describeProposalChanges(cobaltProposalDiff as never);
    assert.deepEqual(summary.destructiveEntityIds, ['cobalt-telemetry']);
  });

  it('reports unavailable for non-object diffs and empty for structurally empty ones', () => {
    for (const value of [null, undefined, [] as never, 'nope' as never, 7 as never]) {
      assert.equal(describeProposalChanges(value as never).summary.unavailable, true, `${String(value)} is unavailable`);
    }
    assert.equal(describeProposalChanges({}).summary.empty, true);
    assert.equal(describeProposalChanges({ changes: [] }).summary.empty, true);
  });

  it('trusts the payload’s destructive verdict rather than re-deriving it', () => {
    // A brick field change that core would call benign, but flagged destructive: the UI must not
    // second-guess the Master's own verdict inside a review surface.
    const { summary } = describeProposalChanges({
      changes: [{ kind: 'brick_modified', entityId: 'b', fields: ['status'], destructive: true, reason: 'manual' }],
      destructive: true,
    } as never);
    assert.equal(summary.destructive, true);
  });
});

// ---------------------------------------------------------------------------
// g-019 — a stale proposal is approvable, and the browser says so *before* the click
// ---------------------------------------------------------------------------

describe('g-019 — the banner shows how far a pending proposal has drifted', () => {
  const bannerProps = {
    proposals: [proposalFixture()],
    approvals: [],
    questions: [],
    pendingProposalId: null,
    deciding: false,
    t: translations.zh,
    brickTitle: (id: string) => id,
    onSelectProposal: noop,
    onApprove: noop,
    onReject: noop,
    onJump: noop,
  };

  it('marks a proposal captured at an older revision, naming base / current / span', () => {
    // Fixture base is revision 7; the blueprint on disk is at 19. The fixture carries no
    // `base_snapshot`, so this case attaches one: it is the *provable* branch.
    const withSnapshot = proposalFixture({ base_snapshot: blueprintFixture() });
    const markup = render(React.createElement(ProposalBanner, { ...bannerProps, proposals: [withSnapshot], currentRevision: 19 }));
    const stale = regions(markup, 'proposal-stale');
    assert.equal(stale.length, 1, 'a stale proposal must carry the drift band');
    assert.match(stale[0]!, /revision 7/);
    assert.match(stale[0]!, /revision 19/);
    assert.match(stale[0]!, /12/);
    // The approvable verdict is honest: it says it will land on the current blueprint.
    assert.match(stale[0]!, /当前蓝图/);
  });

  it('an up-to-date proposal shows no drift band', () => {
    const markup = render(React.createElement(ProposalBanner, { ...bannerProps, currentRevision: 7 }));
    assert.equal(regions(markup, 'proposal-stale').length, 0);
  });

  it('says so when the proposal predates the snapshot and drift cannot be proven harmless', () => {
    const legacy = proposalFixture();
    delete (legacy as { base_snapshot?: unknown }).base_snapshot;
    const markup = render(React.createElement(ProposalBanner, { ...bannerProps, proposals: [legacy], currentRevision: 19 }));
    // The warn chip still reports the span …
    const stale = regions(markup, 'proposal-stale');
    assert.equal(stale.length, 1);
    assert.match(stale[0]!, /revision 7/);
    // … but "the check could not run" is its own, louder, error-tone band (g-019 ruling 2).
    const unprovable = regions(markup, 'proposal-unprovable');
    assert.equal(unprovable.length, 1, 'an unprovable proposal must carry its own warning band');
    assert.match(unprovable[0]!, /没有保存创建时的蓝图快照/);
    // It states the *outcome* truthfully (approval will be refused), not a vague "be careful".
    assert.match(unprovable[0]!, /批准会被拒绝/);
    assert.match(unprovable[0]!, /驳回.*重新提交/);
    // Announced as an alert (error tone), not a passive status: `Notice` maps error -> role="alert".
    assert.equal(attrOf(markup, 'proposal-unprovable', 'role'), 'alert');
  });

  it('the unprovable band is reserved for the no-snapshot case, not for every stale proposal', () => {
    // Same drift, but with a snapshot: the overwrite check *did* run, so shouting would be noise.
    const markup = render(React.createElement(ProposalBanner, {
      ...bannerProps,
      proposals: [proposalFixture({ base_snapshot: blueprintFixture() })],
      currentRevision: 19,
    }));
    assert.equal(regions(markup, 'proposal-stale').length, 1);
    assert.equal(regions(markup, 'proposal-unprovable').length, 0);
  });

  it('an up-to-date proposal without a snapshot is not shouted about either', () => {
    // Nothing has moved, so there is nothing to overwrite; the missing snapshot is not a hazard yet.
    const legacy = proposalFixture();
    delete (legacy as { base_snapshot?: unknown }).base_snapshot;
    const markup = render(React.createElement(ProposalBanner, { ...bannerProps, proposals: [legacy], currentRevision: 7 }));
    assert.equal(regions(markup, 'proposal-unprovable').length, 0);
  });

  it('renders no verdict at all when the current revision is unknown (loading)', () => {
    const markup = render(React.createElement(ProposalBanner, bannerProps));
    assert.equal(regions(markup, 'proposal-stale').length, 0, 'absence of data must not read as "up to date"');
  });
});
