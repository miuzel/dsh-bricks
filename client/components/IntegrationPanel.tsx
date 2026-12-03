/**
 * `client/components/IntegrationPanel.tsx` — lock comparison + deterministic integration.
 *
 * The lock comparison answers one question honestly: *"which bricks have moved since the last
 * integration?"* It deliberately reports only what the client can actually observe (declared version vs
 * locked version) and says so when no lock exists yet — a fabricated "everything in sync" when
 * `bricks.lock.json` is absent would be the worst possible lie for a release surface.
 *
 * The integration run is a long operation. The button stays disabled while in flight, and the result
 * — including gate failures — is rendered verbatim, because a green/red summary that hides the failed
 * gate would defeat the purpose of running the gate at all.
 *
 * @module components/IntegrationPanel
 */

import * as React from 'react';
import type { BricksLock, IntegrateResult } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Button, Chip, Field, Mono, Notice, Panel, Section } from '../ui.tsx';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';
import { computeLockComparison } from '../api.ts';
import type { Blueprint } from '../types.ts';

export interface IntegrationPanelProps {
  readonly blueprint: Blueprint;
  readonly lock: BricksLock | null;
  readonly result: IntegrateResult | null;
  readonly running: boolean;
  readonly t: TranslateFn;
  readonly onRun: (siblingMode: 'mock' | 'live', release: boolean) => void;
  readonly onClose: () => void;
  readonly errorText?: string | null;
}

const LOCK_STATUS_KEY = {
  'in-sync': 'integration.lockStatus.inSync',
  'version-drift': 'integration.lockStatus.versionDrift',
  unlocked: 'integration.lockStatus.unlocked',
  stale: 'integration.lockStatus.stale',
} as const;

const LOCK_STATUS_TONE = {
  'in-sync': 'success',
  'version-drift': 'warn',
  unlocked: 'neutral',
  stale: 'warn',
} as const;

export function IntegrationPanel(props: IntegrationPanelProps): React.ReactElement {
  const { t } = props;
  const [siblingMode, setSiblingMode] = React.useState<'mock' | 'live'>('mock');
  const [release, setRelease] = React.useState(false);
  const rows = React.useMemo(
    () => computeLockComparison(props.lock, props.blueprint.bricks),
    [props.lock, props.blueprint.bricks],
  );

  return React.createElement(
    Panel,
    {
      title: t('integration.title'),
      onClose: props.onClose,
      testId: 'integration-panel',
      closeLabel: t('common.close'),
      width: '100%',
    },
    React.createElement(Section, { title: t('integration.lockCompare'), testId: 'lock-comparison' },
      props.lock === null
        ? React.createElement(Notice, { tone: 'info', testId: 'lock-missing' }, t('integration.lockMissing'))
        : React.createElement(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
            React.createElement(Field, { label: 'revision', value: String(props.lock.blueprint_revision) }),
            React.createElement(Field, { label: 'generated_at', value: props.lock.generated_at }),
            React.createElement(
              'table',
              { 'data-testid': 'lock-table', style: { width: '100%', borderCollapse: 'collapse', fontSize: FONT.body } },
              React.createElement('thead', null,
                React.createElement('tr', null,
                  React.createElement('th', { style: thStyle }, t('integration.lockHeader')),
                  React.createElement('th', { style: thStyle }, t('integration.blueprintHeader')),
                  React.createElement('th', { style: thStyle }, t('integration.lockHeaderVersion')),
                  React.createElement('th', { style: thStyle }, ''),
                )),
              React.createElement('tbody', null,
                ...rows.map((row) => React.createElement('tr', { key: row.id, 'data-testid': `lock-row-${row.id}`, 'data-lock-status': row.status },
                  React.createElement('td', { style: tdStyle }, row.title),
                  React.createElement('td', { style: tdStyle }, row.version),
                  React.createElement('td', { style: tdStyle }, row.lockedVersion ?? '—'),
                  React.createElement('td', { style: tdStyle },
                    React.createElement(Chip, { tone: LOCK_STATUS_TONE[row.status], testId: `lock-chip-${row.id}` },
                      t(LOCK_STATUS_KEY[row.status]))),
                )),
              ),
            ),
          ),
    ),
    React.createElement(Section, { title: t('integration.run') },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: SPACE.md, flexWrap: 'wrap' } },
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: SPACE.xs, fontSize: FONT.body } },
          React.createElement('input', {
            type: 'radio',
            name: 'sibling-mode',
            'data-testid': 'sibling-mode-mock',
            checked: siblingMode === 'mock',
            onChange: () => setSiblingMode('mock'),
          }),
          t('integration.mode.mock'),
        ),
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: SPACE.xs, fontSize: FONT.body } },
          React.createElement('input', {
            type: 'radio',
            name: 'sibling-mode',
            'data-testid': 'sibling-mode-live',
            checked: siblingMode === 'live',
            onChange: () => setSiblingMode('live'),
          }),
          t('integration.mode.live'),
        ),
        React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: SPACE.xs, fontSize: FONT.body } },
          React.createElement('input', {
            type: 'checkbox',
            'data-testid': 'release-toggle',
            checked: release,
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => setRelease(event.target.checked),
          }),
          t('integration.release'),
        ),
      ),
      React.createElement(Button, {
        tone: 'primary',
        disabled: props.running,
        onClick: () => props.onRun(siblingMode, release),
        testId: 'run-integration',
      }, props.running ? t('common.loading') : t('integration.run')),
    ),
    props.errorText !== null && props.errorText !== undefined
      ? React.createElement(Notice, { tone: 'error', testId: 'integration-error' }, props.errorText)
      : null,
    props.result !== null
      ? React.createElement(Section, { title: t('integration.result'), testId: 'integration-result' },
          React.createElement(Field, {
            label: 'status',
            value: React.createElement(Chip, { tone: props.result.ok ? 'success' : 'error', testId: 'integration-status' },
              props.result.ok ? 'ok' : 'failed'),
          }),
          props.result.failures !== undefined && props.result.failures.length > 0
            ? React.createElement('div', { 'data-testid': 'integration-failures', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
                React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.labelTertiary } }, t('integration.failures')),
                ...props.result.failures.map((failure) =>
                  React.createElement(Field, {
                    key: `${failure.code}:${failure.subject}`,
                    label: failure.code,
                    value: React.createElement(Mono, null, `${failure.subject} — ${failure.message}`),
                  })))
            : null,
          props.result.lock !== null && props.result.lock !== undefined
            ? React.createElement(Field, {
                label: 'lock',
                value: React.createElement(Mono, null, `revision ${props.result.lock.blueprint_revision} · ${props.result.lock.generated_at}`),
              })
            : null,
        )
      : null,
  );
}

const thStyle: React.CSSProperties = {
  textAlign: 'left',
  fontWeight: 600,
  fontSize: FONT.small,
  color: TOKENS.labelTertiary,
  padding: `${SPACE.xs}px ${SPACE.sm}px`,
  borderBottom: `1px solid ${TOKENS.borderL1}`,
};
const tdStyle: React.CSSProperties = {
  padding: `${SPACE.xs}px ${SPACE.sm}px`,
  borderBottom: `1px solid ${TOKENS.borderL1}`,
  borderRadius: RADIUS.sm,
};
