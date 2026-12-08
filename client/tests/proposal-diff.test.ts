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

import { cobaltProposalDiff, cobaltProposalFixture, proposalFixture, render, translations } from './harness.ts';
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
    assert.match(markup, /data-testid="proposal-diff" data-destructive="true"/);
    assert.match(markup, /data-testid="proposal-diff-summary" data-destructive="true"/);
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
