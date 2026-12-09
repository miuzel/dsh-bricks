/**
 * `client/components/SiblingCard.tsx` — one card in the Siblings Wing (a neighbouring/external system).
 *
 * The card is deliberately *not* shaped like a brick: a dashed outline and a boundary chip mark it as
 * outside the building. Its mock light follows {@link mockHealth}, whose whole job is to never show a
 * red "Mock failed" for a sibling that simply never configured a mock.
 *
 * @module components/SiblingCard
 */

import * as React from 'react';
import type { Sibling } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Chip, Dot } from '../ui.tsx';
import { FONT, MOCK_LIGHT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import { mockHealth, type MockHealth } from '../canvas-model.ts';
import type { CardRelation } from './BrickCard.tsx';

export interface SiblingCardProps {
  readonly sibling: Sibling;
  /** Result of the last verification for this sibling, if any. */
  readonly mockResult?: { readonly ok: boolean; readonly reason?: string | null } | null;
  readonly callerCount: number;
  readonly selected: boolean;
  readonly dimmed: boolean;
  /** Relation to the currently hovered/selected brick (a sibling is only ever an in-edge). */
  readonly relation?: CardRelation;
  readonly t: TranslateFn;
  readonly onSelect: (siblingId: string) => void;
  readonly onHover: (siblingId: string | null) => void;
  readonly onVerify?: (siblingId: string) => void;
  readonly innerRef?: (node: HTMLElement | null) => void;
}

const MOCK_KEY: Readonly<Record<MockHealth, string>> = {
  ready: 'sibling.mock.ready',
  drifted: 'sibling.mock.drifted',
  failed: 'sibling.mock.failed',
  none: 'sibling.mock.noMock',
};

export function SiblingCard(props: SiblingCardProps): React.ReactElement {
  const { sibling, t } = props;
  const health = mockHealth(sibling, props.mockResult ?? null);
  const hasMock = health !== 'none';
  return React.createElement(
    'div',
    {
      ref: props.innerRef,
      'data-testid': `sibling-${sibling.id}`,
      'data-sibling-id': sibling.id,
      'data-selected': props.selected ? 'true' : 'false',
      'data-dimmed': props.dimmed ? 'true' : 'false',
      'data-mock-health': health,
      tabIndex: 0,
      role: 'button',
      'aria-pressed': props.selected,
      onClick: () => props.onSelect(sibling.id),
      onKeyDown: (event: React.KeyboardEvent) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          props.onSelect(sibling.id);
        }
      },
      onMouseEnter: () => props.onHover(sibling.id),
      onMouseLeave: () => props.onHover(null),
      style: {
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.xs,
        height: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        padding: `${SPACE.sm}px ${SPACE.md}px`,
        // Dashed outline = "outside this building".
        border: `1px ${props.selected || props.relation === 'in' ? 'solid' : 'dashed'} ${props.selected ? TOKENS.business : props.relation === 'in' ? TOKENS.link : TOKENS.borderL3}`,
        // The wing keeps its dashed "outside the building" outline by default; only an active relation
        // switches it to solid, which is exactly the moment the reader is looking at this card.
        outline: props.relation === 'in' ? `2px solid ${TOKENS.link}` : undefined,
        borderRadius: RADIUS.md,
        background: TOKENS.bgLayer1,
        color: TOKENS.labelPrimary,
        cursor: 'pointer',
        opacity: props.dimmed ? 0.4 : 1,
        transition: 'opacity 120ms ease',
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm } },
      React.createElement(Dot, {
        color: MOCK_LIGHT[health] ?? TOKENS.labelTertiary,
        label: t(MOCK_KEY[health]),
        testId: `mock-light-${sibling.id}`,
      }),
      React.createElement('span', {
        style: { flex: '1 1 auto', fontSize: FONT.title, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: sibling.title,
      }, sibling.title),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', gap: SPACE.xs } },
      React.createElement(Chip, { tone: 'neutral', testId: `sibling-kind-${sibling.id}` },
        t(sibling.kind === 'external-system' ? 'sibling.kind.externalSystem' : 'sibling.kind.siblingStructure')),
      React.createElement(Chip, { tone: 'accent', testId: `sibling-protocol-${sibling.id}` }, sibling.protocol.toUpperCase()),
      // Mock chip is rendered **only** when a mock exists: a "No mock" chip on every sibling would be
      // noise, and a red one would be a false alarm.
      hasMock
        ? React.createElement(Chip, {
            tone: health === 'ready' ? 'success' : health === 'drifted' ? 'warn' : 'error',
            testId: `mock-chip-${sibling.id}`,
            title: sibling.mock?.path,
          }, t(MOCK_KEY[health]))
        : null,
      props.callerCount > 0
        ? React.createElement(Chip, { tone: 'neutral', testId: `callers-${sibling.id}` }, `← ${props.callerCount}`)
        : null,
    ),
    sibling.endpoint_env !== undefined && sibling.endpoint_env !== null && sibling.endpoint_env !== ''
      ? React.createElement('code', {
          style: {
            fontSize: FONT.small,
            color: TOKENS.labelTertiary,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
          title: t('sibling.endpointEnv'),
        }, sibling.endpoint_env)
      : null,
    React.createElement('span', {
      style: { marginTop: 'auto', fontSize: FONT.small, color: TOKENS.labelTertiary, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      title: sibling.id,
    }, sibling.id),
  );
}
