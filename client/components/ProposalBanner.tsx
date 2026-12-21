/**
 * `client/components/ProposalBanner.tsx` — pending proposals and background approvals, on top of the
 * canvas.
 *
 * Two independent bands, because they answer different questions:
 *
 * - **Proposal band**: the Master wants to change the blueprint. The user reviews and calls
 *   `Approve & apply` / `Reject with comment`. Both are **User-Only HTTP routes** — there is no agent
 *   tool for them, and this component must say so (`proposal.userOnly`) so the authority boundary is
 *   visible, not just enforced.
 * - **Approval band**: a background sub-supervisor is blocked on a DSH approval/question. The only
 *   useful action is "jump to that session", which is handled by the parent (uiWorkspace navigation).
 *
 * Rejection requires a comment: it travels back to the Master, and a bare rejection teaches it
 * nothing. The approve button is disabled while a decision is in flight so a double click cannot
 * submit two decisions for one proposal (the second would fail as `PROPOSAL_NOT_PENDING`).
 *
 * @module components/ProposalBanner
 */

import * as React from 'react';
import type { PendingApproval, PendingQuestion, Proposal, ProposalPreview } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Button, Chip, Mono, Notice, Section } from '../ui.tsx';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import {
  describeProposalChanges,
  describeProposalWhy,
  fieldsLabel,
  tallyParts,
  type LabelRef,
  type ProposalChangeRow,
  type ProposalDiffSummary,
  type ProposalWhy,
} from '../proposal-diff.ts';

export interface ProposalBannerProps {
  readonly proposals: readonly Proposal[];
  readonly approvals: readonly PendingApproval[];
  readonly questions: readonly PendingQuestion[];
  readonly pendingProposalId: string | null;
  readonly deciding: boolean;
  readonly t: TranslateFn;
  readonly onSelectProposal: (proposalId: string) => void;
  readonly onApprove: (proposalId: string) => void;
  readonly onReject: (proposalId: string, comment: string) => void;
  readonly onJump: (target: { readonly sessionId: string; readonly brickId: string }) => void;
  /** Error text (already translated) shown when the last decision failed. */
  readonly errorText?: string | null;
  readonly brickTitle: (brickId: string) => string;
  /** Blueprint revision currently on disk, used to say how far a pending proposal has drifted. */
  readonly currentRevision?: number;
}

/** Resolve a `{ key, params }` label with the active-language translator. */
function label(t: TranslateFn, ref: LabelRef): string {
  return t(ref.key, ref.params ?? {});
}

/**
 * The **always-visible** half of the change view: revision span, destructive verdict and a per-category
 * tally. Three pending proposals each carrying a diff must not push the canvas off screen (g-016
 * requirement 4), so the band is height-bounded somewhere — but **only the part that cannot carry the
 * danger signal is allowed inside the scrolling region**.
 *
 * That split is the whole point (N-1 in att-001's review). A first cut put `maxHeight`/`overflowY` on
 * one band containing rows, destructive ids and tally alike; with enough changes the destructive ids
 * were simply pushed below the fold, which restores the original g-016 defect shape ("collapsed and now
 * the danger is invisible") one layer down. Enlarging the cap would only move the threshold — the
 * failure is structural, so the fix is structural:
 *
 * - {@link DangerZone} — revision, verdict chip, destructive ids, breaking contracts. **No `maxHeight`,
 *   no `overflow`, ever.** A danger line that needs scrolling to find is a danger line that was hidden.
 * - {@link TallyZone} — the per-category counts. This is *summary echo*, not a signal: it may be
 *   clipped, because nothing decision-relevant lives only here (each count is backed by a row inside
 *   the (collapsible, user-opened) detail list, and by the category rows below).
 *
 * The danger colour is `TOKENS.error` — visibly hotter than the `warn` border of the panel itself,
 * which is what makes it stand out at a glance.
 */
function DangerZone(props: {
  readonly summary: ProposalDiffSummary;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { summary, t } = props;
  const revisionText = summary.fromRevision !== null && summary.toRevision !== null
    ? t('proposal.diff.revision', { from: summary.fromRevision, to: summary.toRevision })
    : t('proposal.diff.revisionUnknown');
  return React.createElement(
    'div',
    {
      'data-testid': 'proposal-diff-verdict',
      'data-destructive': summary.destructive ? 'true' : 'false',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.xs,
        padding: `${SPACE.xs}px ${SPACE.sm}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${summary.destructive ? TOKENS.error : TOKENS.borderL2}`,
        background: summary.destructive ? TOKENS.warnTertiary : TOKENS.bgLayer2,
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, flexWrap: 'wrap', fontSize: FONT.small } },
      React.createElement(Mono, null, revisionText),
      summary.unavailable
        ? React.createElement(Chip, { tone: 'warn', testId: 'proposal-diff-unavailable' }, t('proposal.diff.unavailable'))
        : summary.empty
          ? React.createElement(Chip, { tone: 'neutral', testId: 'proposal-diff-empty' }, t('proposal.diff.empty'))
          : React.createElement(Chip, { tone: 'neutral', testId: 'proposal-diff-total' },
              t('proposal.diff.total', { count: summary.totalChanges })),
      summary.unavailable || summary.empty
        ? null
        : summary.destructive
          ? React.createElement(Chip, { tone: 'error', testId: 'proposal-diff-destructive' },
              t('proposal.diff.destructive', { count: summary.destructiveCount }))
          : React.createElement(Chip, { tone: 'success', testId: 'proposal-diff-safe' }, t('proposal.diff.safe')),
    ),
    summary.destructiveEntityIds.length > 0
      ? React.createElement('span',
          { 'data-testid': 'proposal-diff-destructive-ids', style: { fontSize: FONT.small, color: TOKENS.error, fontWeight: 600, wordBreak: 'break-all' } },
          t('proposal.diff.destructiveIds', { ids: summary.destructiveEntityIds.join(', ') }))
      : null,
    summary.breakingContractIds.length > 0
      ? React.createElement('span',
          { 'data-testid': 'proposal-diff-breaking-contracts', style: { fontSize: FONT.small, color: TOKENS.error, wordBreak: 'break-all' } },
          t('proposal.diff.breakingContracts', { ids: summary.breakingContractIds.join(', ') }))
      : null,
  );
}

/**
 * The per-category echo. **The only clipped region in the diff view** — and it holds no danger signal of
 * its own: `data-destructive` rows are repeated in {@link DangerZone} above (outside the clip), so
 * losing a tally line to the fold costs the reader an overview, never a warning.
 */
function TallyZone(props: {
  readonly summary: ProposalDiffSummary;
  readonly t: TranslateFn;
}): React.ReactElement | null {
  const { summary, t } = props;
  if (summary.tallies.length === 0) return null;
  return React.createElement(
    'div',
    { 'data-testid': 'proposal-diff-tally', style: { display: 'flex', gap: SPACE.md, flexWrap: 'wrap', fontSize: FONT.small, color: TOKENS.labelSecondary, maxHeight: 72, overflowY: 'auto' } },
    ...summary.tallies.map((tally) => React.createElement('span', {
      key: tally.entity,
      'data-entity': tally.entity,
      style: tally.destructive > 0 ? { color: TOKENS.error } : undefined,
    }, `${label(t, { key: `proposal.diff.category.${tally.entity}` })} ${tallyParts(tally).map((part) => label(t, part)).join(' ')}`)),
  );
}

/**
 * Summary band = never-clipped verdict + bounded tally echo. Kept as one named unit so tests can assert
 * the containment rule ("no destructive id lives inside a clipped ancestor") structurally rather than by
 * trusting a pixel budget.
 */
function DiffSummaryBand(props: {
  readonly summary: ProposalDiffSummary;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { summary, t } = props;
  return React.createElement(
    'div',
    { 'data-testid': 'proposal-diff-summary', 'data-destructive': summary.destructive ? 'true' : 'false', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
    React.createElement(DangerZone, { summary, t }),
    React.createElement(TallyZone, { summary, t }),
  );
}

/**
 * One readable change row: localized category + action, the entity id, the affected fields and — for a
 * destructive change — the Master's own `reason`, verbatim. The reason is data from the Master, not UI
 * copy, so it is shown untranslated (translating it would paraphrase the justification being reviewed).
 */
function ChangeRow(props: {
  readonly row: ProposalChangeRow;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { row, t } = props;
  return React.createElement(
    'div',
    {
      'data-testid': 'proposal-diff-change',
      'data-kind': row.kind,
      'data-destructive': row.destructive ? 'true' : 'false',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: `${SPACE.xs}px ${SPACE.sm}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${row.destructive ? TOKENS.error : TOKENS.borderL1}`,
        borderLeft: `3px solid ${row.destructive ? TOKENS.error : TOKENS.borderL3}`,
        background: row.destructive ? TOKENS.warnTertiary : TOKENS.bgLayer1,
        fontSize: FONT.small,
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, flexWrap: 'wrap' } },
      row.destructive
        ? React.createElement(Chip, { tone: 'error', testId: 'proposal-diff-destructive-badge' }, t('proposal.diff.destructiveShort'))
        : null,
      React.createElement('span', { style: { color: TOKENS.labelTertiary } },
        `${label(t, row.categoryLabel)} · ${label(t, row.actionLabel)}`),
      React.createElement(Mono, null, row.entityId),
    ),
    React.createElement('span', { style: { color: TOKENS.labelSecondary, wordBreak: 'break-all' } }, label(t, fieldsLabel(row))),
    row.reason !== null
      ? React.createElement('span',
          { 'data-testid': 'proposal-diff-reason', style: { color: row.destructive ? TOKENS.error : TOKENS.labelTertiary, wordBreak: 'break-all' } },
          t('proposal.diff.reason', { reason: row.reason }))
      : null,
  );
}

/**
 * The **on-demand** half: the per-change rows.
 *
 * Collapsed by default *except* when the diff is destructive: a dangerous change should be shown, not
 * merely countable. A plain `React.useState` toggle (not native `<details>`) because the label itself
 * must switch with the locale, and this repo ships no CSS pipeline to style an open/closed summary —
 * an inline style attribute is the only channel, and `details[open]` cannot be reached from one.
 *
 * **Reset across proposals.** Switching from proposal A to proposal B must re-seat the default for B, or
 * a collapsed safe proposal can inherit A's expansion and an expanded proposal leaves the *next* one
 * expanded, costing the glance-overview. The parent therefore gives this component a React `key` derived
 * from the proposal's identity (see `ProposalDiffView`): a key change unmounts and re-mounts it, so
 * `useState(destructive)` runs fresh and the correct `data-open` is reported **synchronously, in the same
 * render**. The earlier fix used a `useEffect` for this, which only corrects the value *after* a commit —
 * the first frame of a newly selected proposal showed a stale `data-open`, and no server-side render
 * (which never runs effects) could observe the reset at all.
 */
function DiffDetail(props: {
  readonly rows: readonly ProposalChangeRow[];
  readonly destructive: boolean;
  readonly t: TranslateFn;
}): React.ReactElement | null {
  const { rows, destructive, t } = props;
  // Hooks must run before the early return; the empty-row case simply never paints.
  const [open, setOpen] = React.useState(destructive);
  if (rows.length === 0) return null;
  return React.createElement(
    'div',
    { 'data-testid': 'proposal-diff-details', 'data-open': open ? 'true' : 'false', style: { fontSize: FONT.small } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'proposal-diff-toggle',
        'aria-expanded': open,
        onClick: () => setOpen((value) => !value),
        style: {
          font: 'inherit',
          fontSize: FONT.small,
          color: TOKENS.labelSecondary,
          background: 'transparent',
          border: 'none',
          padding: `${SPACE.xs}px 0`,
          cursor: 'pointer',
          textAlign: 'left',
        },
      },
      `${open ? t('proposal.diff.hide') : t('proposal.diff.show')} · ${t('proposal.diff.total', { count: rows.length })}`,
    ),
    open
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs, marginTop: SPACE.xs } },
          ...rows.map((row) => React.createElement(ChangeRow, { key: row.key, row, t })),
        )
      : null,
  );
}

/**
 * The whole change view for one proposal: summary band + collapsible rows.
 *
 * Split out (and exported) so the suite can render it alone, and so an unavailable diff produces a
 * sentence instead of a blank region — the g-016 failure mode was exactly "the panel answered nothing".
 */
export function ProposalDiffView(props: {
  readonly proposal: Proposal;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { proposal, t } = props;
  const { summary, rows } = describeProposalChanges(proposal.preview?.diff ?? null);
  // Identity of "which detail is being shown". Keying on proposal id *and* the derived destructiveness
  // means both a proposal switch and a same-proposal re-declare with a different verdict force a fresh
  // mount, so the collapsed/expanded default can never leak from the previous diff (see `DiffDetail`).
  const resetKey = `${proposal.id}:${summary.destructive ? 'd' : 's'}:${rows.length}`;
  // The region marker rides on a wrapper *inside* the titled section: `Section` exposes only
  // `title`/`testId`, and `data-testid="proposal-diff"` + `data-destructive` must sit on one element so
  // the danger verdict is machine-readable from a single tag.
  return React.createElement(
    Section,
    { title: t('proposal.diff.title') },
    React.createElement(
      'div',
      { 'data-testid': 'proposal-diff', 'data-proposal': proposal.id, 'data-destructive': summary.destructive ? 'true' : 'false', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
      React.createElement(DiffSummaryBand, { summary, t }),
      React.createElement(DiffDetail, { key: resetKey, rows, destructive: summary.destructive, t }),
    ),
  );
}

/**
 * Resolve a {@link ProposalWhy} into its human text (g-031). The derived branch is assembled here, not
 * inside the pure helper, because each category name goes through the live translator — a sentence
 * pre-baked in `proposal-diff.ts` would capture the locale at call time (the thing this module is
 * designed to avoid).
 */
function whyText(why: ProposalWhy, t: TranslateFn): string {
  if (why.source !== 'derived' || why.counts === undefined) {
    return t(why.text.key, why.text.params ?? {});
  }
  const { title, total, destructiveCount, facts } = why.counts;
  const factsText = facts
    .map((fact) => t('proposal.why.fact', {
      category: t(`proposal.diff.category.${fact.entity}`),
      count: fact.count,
    }))
    .join(t('proposal.why.factsJoiner'));
  const destructive = destructiveCount > 0
    ? t(title === '' ? 'proposal.why.destructive' : 'proposal.why.destructiveWhenStated', { count: destructiveCount })
    : '';
  return t(title === '' ? 'proposal.why.derivedNoTitle' : 'proposal.why.derived', {
    title,
    total,
    facts: factsText,
    destructive,
  });
}

/**
 * The **always-visible** "why this revision" block (g-031). Sits at the top of the approve panel and
 * is never folded: the human reason is the first thing the decision rests on, and it is a single
 * sentence, so it costs almost no height. `data-why-source` keeps the provenance machine-checkable
 * (`note` verbatim / `derived` fact sentence / `missing` explicit gap).
 */
function WhySection(props: {
  readonly proposal: Proposal;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { proposal, t } = props;
  const why = describeProposalWhy(proposal);
  return React.createElement(
    'div',
    {
      'data-testid': 'proposal-why',
      'data-why-source': why.source,
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.xs,
        padding: `${SPACE.sm}px ${SPACE.md}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${TOKENS.borderL2}`,
        background: TOKENS.bgLayer2,
      },
    },
    React.createElement('span', {
      style: { fontSize: FONT.small, fontWeight: 600, color: TOKENS.labelTertiary, letterSpacing: '0.04em' },
    }, t('proposal.why.title')),
    React.createElement('span', {
      'data-testid': 'proposal-why-text',
      style: { fontSize: FONT.body, color: why.source === 'missing' ? TOKENS.labelTertiary : TOKENS.labelPrimary, lineHeight: 1.5 },
    }, whyText(why, t)),
  );
}

/** One head/tail sentence inside the impact section; the ids are named separately from the sentence. */
function ImpactLine(props: {
  readonly testId: string;
  readonly heading: string;
  readonly label: string;
  readonly tone: 'warn' | 'error';
}): React.ReactElement {
  const { testId, heading, label, tone } = props;
  const color = tone === 'error' ? TOKENS.error : TOKENS.warnLabel;
  return React.createElement(
    'div',
    { 'data-testid': testId, style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: FONT.small } },
    React.createElement('span', { style: { fontWeight: 600, color } }, heading),
    React.createElement('span', { style: { color: TOKENS.labelSecondary, wordBreak: 'break-all' } }, label),
  );
}

/**
 * Build the readable impact lines from the proposal's preview fields (g-031). Returns `null` when the
 * proposal has no preview at all, so the caller can say "impact cannot be judged" instead of painting
 * an empty section.
 */
function impactContent(proposal: Proposal, summary: ProposalDiffSummary, t: TranslateFn): {
  readonly lines: React.ReactElement[];
  readonly none: boolean;
  readonly unavailable: boolean;
} {
  const preview: ProposalPreview | undefined = proposal.preview;
  if (preview === undefined) return { lines: [], none: true, unavailable: true };
  const drifted = (preview.driftedBrickIds ?? []).filter((id) => typeof id === 'string' && id !== '');
  const mocks = (preview.invalidatedSiblingMocks ?? []).filter((item) => typeof item?.siblingId === 'string' && item.siblingId !== '');
  const breaking = summary.breakingContractIds.filter((id) => id !== '');
  const unavailable = summary.unavailable && drifted.length === 0 && mocks.length === 0 && breaking.length === 0;
  if (unavailable) return { lines: [], none: true, unavailable: true };
  const lines: React.ReactElement[] = [];
  if (drifted.length > 0) {
    lines.push(React.createElement(ImpactLine, {
      testId: 'proposal-impact-drifted',
      heading: t('proposal.impact.driftedHeading'),
      label: t('proposal.impact.drifted', { ids: drifted.join(', ') }),
      tone: 'warn',
    }));
  }
  if (mocks.length > 0) {
    lines.push(React.createElement(ImpactLine, {
      testId: 'proposal-impact-mocks',
      heading: t('proposal.impact.mocksHeading'),
      label: t('proposal.impact.mocks', { ids: mocks.map((item) => item.siblingId).join(', ') }),
      tone: 'warn',
    }));
  }
  if (breaking.length > 0) {
    lines.push(React.createElement(ImpactLine, {
      testId: 'proposal-impact-breaking',
      heading: t('proposal.impact.breakingHeading'),
      label: t('proposal.impact.breaking', { ids: breaking.join(', ') }),
      tone: 'error',
    }));
  }
  return { lines, none: lines.length === 0, unavailable: false };
}

/**
 * The **on-demand** half of the approve panel (g-031): the revision content (`ProposalDiffView`) and the
 * impact section, both inside one collapsed-by-default container.
 *
 * **Always collapsed by default**, including for a destructive proposal. The destructive signal itself
 * is NOT inside this fold — {@link DangerZone} and the impact's breaking-contract line stay outside it
 * (the structural N-1 / g-016 rule), so folding never hides a danger; the user expands to read the
 * rows, not to learn that something is dangerous.
 *
 * Reset across proposals: the parent keys this component on the proposal identity, so switching from
 * an expanded proposal to another one re-seats the default synchronously (see `PendingProposalSummary`).
 */
function ProposalDetailView(props: {
  readonly proposal: Proposal;
  readonly summary: ProposalDiffSummary;
  readonly t: TranslateFn;
  /** Test-only: force the initial open/collapsed state of the details fold. */
  readonly initialOpen?: boolean;
}): React.ReactElement {
  const { proposal, summary, t, initialOpen } = props;
  const [open, setOpen] = React.useState(initialOpen ?? false);
  const impact = impactContent(proposal, summary, t);
  const toggleText = summary.unavailable
    ? open ? t('proposal.diff.toggle.exit') : t('proposal.diff.toggle.all')
    : open
      ? t('proposal.diff.toggle.hide.changeCount', { count: summary.totalChanges })
      : t('proposal.diff.toggle.changeCount', { count: summary.totalChanges });
  return React.createElement(
    'div',
    { 'data-testid': 'proposal-details', 'data-open': open ? 'true' : 'false', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
    React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': 'proposal-details-toggle',
        'aria-expanded': open,
        onClick: () => setOpen((value) => !value),
        style: {
          font: 'inherit',
          fontSize: FONT.small,
          color: TOKENS.labelSecondary,
          background: 'transparent',
          border: 'none',
          padding: `${SPACE.xs}px 0`,
          cursor: 'pointer',
          textAlign: 'left',
        },
      },
      toggleText,
    ),
    open
      ? React.createElement(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: SPACE.sm } },
          React.createElement(ProposalDiffView, { proposal, t }),
          React.createElement(
            Section,
            { title: t('proposal.diff.section.impact') },
            React.createElement(
              'div',
              { 'data-testid': 'proposal-impact', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
              ...impact.lines,
              impact.none
                ? React.createElement('span', { 'data-testid': 'proposal-impact-none', style: { fontSize: FONT.small, color: TOKENS.labelTertiary } },
                    t(impact.unavailable ? 'proposal.impact.unavailable' : 'proposal.impact.none'))
                : null,
            ),
          ),
        )
      : null,
  );
}

export function PendingProposalSummary(props: {
  readonly proposal: Proposal;
  readonly t: TranslateFn;
  /**
   * Revision the on-disk blueprint is at right now (from `GET /state`). A proposal captured at an
   * older revision can still be approved — the engine lands it on top of the current blueprint — but
   * the user must be told that *before* pressing approve, not surprised afterwards (g-019).
   */
  readonly currentRevision?: number;
  /** Test-only: force the initial open/collapsed state of the details fold. */
  readonly initialOpen?: boolean;
}): React.ReactElement {
  const { proposal, t, currentRevision, initialOpen } = props;
  const { summary } = describeProposalChanges(proposal.preview?.diff ?? null);
  // `currentRevision === undefined` ⇒ the state has not loaded yet; claiming "up to date" would be
  // a lie, so the drift band is simply not rendered.
  const span = currentRevision === undefined ? 0 : currentRevision - proposal.base_revision;
  const stale = currentRevision !== undefined && span > 0;
  const staleParams = { base: proposal.base_revision, current: currentRevision ?? proposal.base_revision, span };
  /**
   * No creation-time snapshot ⇒ the overwrite check **could not run**. That is a different, and
   * more important, uncertainty than "how far behind is it": a span is a number the user can weigh,
   * whereas "unprovable" means the only defence left is the reader's own eyes on the change list.
   * So it gets its own `error`-tone band rendered *above* the diff, not folded into the warn chip —
   * a queryable `data-provable` keeps the distinction machine-checkable (g-019 ruling 2).
   */
  const unprovable = stale && proposal.base_snapshot === undefined;
  // The detail fold resets per proposal identity (g-016's remount reset): switching proposals must
  // re-seat the default (collapsed), or a user-opened fold would leak from one proposal to the next.
  const detailKey = `${proposal.id}:${summary.destructive ? 'd' : 's'}:${summary.totalChanges}`;
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs, fontSize: FONT.body } },
    // g-031: the top of the panel is the human reason for this revision, before any detail.
    React.createElement(WhySection, { proposal, t }),
    React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.small } },
      t('proposal.baseRevision', { revision: proposal.base_revision })),
    stale
      ? React.createElement(Chip, {
          tone: 'warn',
          testId: 'proposal-stale',
          title: t('proposal.staleHint'),
        }, t('proposal.stale', staleParams))
      : null,
    unprovable
      ? React.createElement(
          Notice,
          { tone: 'error', testId: 'proposal-unprovable' },
          t('proposal.stale.unprovable', staleParams),
        )
      : null,
    // g-016 + g-031: the always-visible verdict band (revision span, destructive count, affected
    // destructive ids, breaking frozen contracts) stays OUTSIDE the fold, so a collapsed detail never
    // hides that something is dangerous.
    React.createElement(
      'div',
      { 'data-testid': 'proposal-diff', 'data-proposal': proposal.id, 'data-destructive': summary.destructive ? 'true' : 'false', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
      React.createElement(DiffSummaryBand, { summary, t }),
      React.createElement(ProposalDetailView, { key: detailKey, proposal, summary, t, ...(initialOpen === undefined ? {} : { initialOpen }) }),
    ),
  );
}

export function ProposalBanner(props: ProposalBannerProps): React.ReactElement | null {
  const { t } = props;
  const pending = props.proposals.filter((proposal) => proposal.status === 'pending');
  const [comment, setComment] = React.useState('');
  const selected = pending.find((proposal) => proposal.id === props.pendingProposalId) ?? pending[0] ?? null;

  // Reset the comment box whenever the reviewed proposal changes: a comment typed for proposal A must
  // never be silently submitted against proposal B.
  React.useEffect(() => {
    setComment('');
  }, [selected?.id]);

  if (pending.length === 0 && props.approvals.length === 0 && props.questions.length === 0) return null;

  return React.createElement(
    'div',
    { 'data-testid': 'proposal-banner', style: { display: 'flex', flexDirection: 'column', gap: SPACE.sm } },
    // -- approvals / questions ----------------------------------------------
    props.approvals.length > 0
      ? React.createElement(
          Notice,
          {
            tone: 'warn',
            testId: 'approval-banner',
            onAction: {
              label: t('approval.jump'),
              run: () => props.onJump({ sessionId: props.approvals[0]!.sessionId, brickId: props.approvals[0]!.brickId }),
            },
          },
          React.createElement('span', null,
            t('approval.banner', {
              title: props.brickTitle(props.approvals[0]!.brickId),
              tool: props.approvals[0]!.toolName ?? t('common.unknown'),
            }),
            props.approvals.length > 1
              ? React.createElement('span', { style: { marginLeft: SPACE.sm, color: TOKENS.labelTertiary } },
                  t('approval.banner.more', { count: props.approvals.length - 1 }))
              : null),
        )
      : null,
    props.questions.length > 0
      ? React.createElement(
          Notice,
          {
            tone: 'info',
            testId: 'question-banner',
            onAction: {
              label: t('approval.jump'),
              run: () => props.onJump({ sessionId: props.questions[0]!.sessionId, brickId: props.questions[0]!.brickId }),
            },
          },
          t('approval.banner', {
            title: props.brickTitle(props.questions[0]!.brickId),
            tool: props.questions[0]!.id,
          }),
        )
      : null,
    // -- proposals -----------------------------------------------------------
    selected !== null
      ? React.createElement(
          'div',
          {
            'data-testid': 'proposal-panel',
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: SPACE.sm,
              padding: SPACE.md,
              borderRadius: RADIUS.md,
              border: `1px solid ${TOKENS.warn}`,
              background: TOKENS.bgLayer1,
            },
          },
          React.createElement(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: SPACE.md, flexWrap: 'wrap' } },
            React.createElement('strong', { style: { fontSize: FONT.title } },
              `${t('proposal.title')} ${selected.id}: ${selected.title}`),
            React.createElement(Chip, { tone: 'warn' }, t('proposal.banner', { count: pending.length })),
            React.createElement('span', { style: { flex: '1 1 auto' } }),
            React.createElement(Button, {
              tone: 'primary',
              disabled: props.deciding,
              onClick: () => props.onApprove(selected.id),
              testId: 'approve-proposal',
            }, t('proposal.approve')),
          ),
          React.createElement(PendingProposalSummary, { proposal: selected, t, ...(props.currentRevision === undefined ? {} : { currentRevision: props.currentRevision }) }),
          // Review switch when several proposals are pending.
          pending.length > 1
            ? React.createElement(
                'div',
                { style: { display: 'flex', gap: SPACE.sm, flexWrap: 'wrap' } },
                ...pending.map((proposal) => React.createElement(Button, {
                  key: proposal.id,
                  onClick: () => props.onSelectProposal(proposal.id),
                  testId: `select-proposal-${proposal.id}`,
                  style: proposal.id === selected.id ? { borderColor: TOKENS.business } : undefined,
                }, proposal.id)),
              )
            : null,
          React.createElement(Section, { title: t('proposal.rejectComment') },
            React.createElement('textarea', {
              'data-testid': 'reject-comment',
              value: comment,
              rows: 2,
              onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setComment(event.target.value),
              style: {
                font: 'inherit',
                fontSize: FONT.body,
                color: TOKENS.labelPrimary,
                background: TOKENS.bgBase,
                border: `1px solid ${TOKENS.borderL2}`,
                borderRadius: RADIUS.sm,
                padding: SPACE.sm,
                resize: 'vertical',
              },
            }),
            React.createElement(
              'div',
              { style: { display: 'flex', gap: SPACE.sm, alignItems: 'center' } },
              React.createElement(Button, {
                tone: 'danger',
                disabled: props.deciding || comment.trim() === '',
                onClick: () => props.onReject(selected.id, comment.trim()),
                testId: 'reject-proposal',
              }, t('proposal.reject')),
              React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.labelTertiary } }, t('proposal.userOnly')),
            ),
          ),
          React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.labelTertiary } }, t('proposal.userOnly')),
        )
      : null,
    props.errorText !== null && props.errorText !== undefined
      ? React.createElement(Notice, { tone: 'error', testId: 'proposal-error' }, props.errorText)
      : null,
  );
}

/** A copyable id with a copy button (used by the degradation path when uiWorkspace is absent). */
export function CopyableId(props: {
  readonly label: string;
  readonly value: string;
  readonly t: TranslateFn;
  readonly onCopy?: (value: string) => void;
}): React.ReactElement {
  const [copied, setCopied] = React.useState(false);
  return React.createElement(
    'div',
    { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, flexWrap: 'wrap' } },
    React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.small, minWidth: 84 } }, props.label),
    React.createElement(Mono, null, props.value),
    React.createElement(Button, {
      onClick: () => {
        props.onCopy?.(props.value);
        setCopied(true);
      },
      testId: `copy-${props.label}`,
    }, copied ? props.t('inspector.copied') : props.t('inspector.copyId')),
  );
}
