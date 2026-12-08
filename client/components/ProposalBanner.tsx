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
import type { PendingApproval, PendingQuestion, Proposal } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Button, Chip, Mono, Notice, Section } from '../ui.tsx';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import {
  describeProposalChanges,
  fieldsLabel,
  tallyParts,
  type LabelRef,
  type ProposalChangeRow,
  type ProposalDiffSummary,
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
}

/** Resolve a `{ key, params }` label with the active-language translator. */
function label(t: TranslateFn, ref: LabelRef): string {
  return t(ref.key, ref.params ?? {});
}

/**
 * The **always-visible** half of the change view: revision span, destructive verdict and a per-category
 * tally. Deliberately capped in height and scrollable — three pending proposals each carrying a diff
 * must not push the canvas off screen (g-016 requirement 4).
 *
 * The destructive line names the affected entities inline, so "is this dangerous?" is answered without
 * opening the detail list, and the danger colour is `TOKENS.error` — visibly hotter than the `warn`
 * border of the panel itself, which is what makes it stand out at a glance.
 */
function DiffSummaryBand(props: {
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
      'data-testid': 'proposal-diff-summary',
      'data-destructive': summary.destructive ? 'true' : 'false',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.xs,
        padding: `${SPACE.xs}px ${SPACE.sm}px`,
        borderRadius: RADIUS.sm,
        border: `1px solid ${summary.destructive ? TOKENS.error : TOKENS.borderL2}`,
        background: summary.destructive ? TOKENS.warnTertiary : TOKENS.bgLayer2,
        maxHeight: 132,
        overflowY: 'auto',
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
    summary.tallies.length > 0
      ? React.createElement(
          'div',
          { 'data-testid': 'proposal-diff-tally', style: { display: 'flex', gap: SPACE.md, flexWrap: 'wrap', fontSize: FONT.small, color: TOKENS.labelSecondary } },
          ...summary.tallies.map((tally) => React.createElement('span', {
            key: tally.entity,
            'data-entity': tally.entity,
            style: tally.destructive > 0 ? { color: TOKENS.error } : undefined,
          }, `${label(t, { key: `proposal.diff.category.${tally.entity}` })} ${tallyParts(tally).map((part) => label(t, part)).join(' ')}`)),
        )
      : null,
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
 */
function DiffDetail(props: {
  readonly rows: readonly ProposalChangeRow[];
  readonly destructive: boolean;
  readonly t: TranslateFn;
}): React.ReactElement | null {
  const { rows, destructive, t } = props;
  // Hooks must run before the early return; the empty-row case simply never paints.
  const [open, setOpen] = React.useState(destructive);
  // A new diff (different destructiveness) must re-seat the default; otherwise a proposal that was
  // expanded leaves the *next* one expanded and the reader loses the glance-overview.
  React.useEffect(() => {
    setOpen(destructive);
  }, [destructive, rows.length]);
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
  return React.createElement(
    'div',
    { 'data-testid': 'proposal-diff', 'data-destructive': summary.destructive ? 'true' : 'false' },
    React.createElement(DiffSummaryBand, { summary, t }),
    React.createElement(DiffDetail, { rows, destructive: summary.destructive, t }),
  );
}

export function PendingProposalSummary(props: {
  readonly proposal: Proposal;
  readonly t: TranslateFn;
}): React.ReactElement {
  const { proposal, t } = props;
  const drifted = proposal.preview?.driftedBrickIds ?? [];
  const mocks = proposal.preview?.invalidatedSiblingMocks ?? [];
  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs, fontSize: FONT.body } },
    React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.small } },
      t('proposal.baseRevision', { revision: proposal.base_revision })),
    // The change list comes first: it is what the decision is actually about (g-016).
    React.createElement(ProposalDiffView, { proposal, t }),
    proposal.note !== undefined && proposal.note !== ''
      ? React.createElement('span', { style: { color: TOKENS.labelSecondary } },
          `${t('proposal.note')}: ${proposal.note}`)
      : null,
    drifted.length > 0
      ? React.createElement(Chip, { tone: 'warn', testId: 'proposal-drifted' },
          `${t('proposal.drifted')}: ${drifted.join(', ')}`)
      : null,
    mocks.length > 0
      ? React.createElement(Chip, { tone: 'warn', testId: 'proposal-mocks' },
          `${t('proposal.mocks')}: ${mocks.map((item) => item.siblingId).join(', ')}`)
      : null,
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
          React.createElement(PendingProposalSummary, { proposal: selected, t }),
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
