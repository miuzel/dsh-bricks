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
    proposal.note !== undefined && proposal.note !== ''
      ? React.createElement('span', { style: { color: TOKENS.labelSecondary } }, proposal.note)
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
