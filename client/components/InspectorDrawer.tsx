/**
 * `client/components/InspectorDrawer.tsx` — the right-hand detail drawer for the selected node.
 *
 * Contents depend on what is selected (DESIGN §7.1):
 *
 * - **Brick**: identity, binding, provision, open the sub-supervisor, the *user-only* write-guard
 *   unlock, and per-brick git state.
 * - **Sibling**: protocol/endpoint, mock configuration and a one-click mock verification.
 * - **Contract**: status, spec path, `Freeze contract` behind an explicit confirmation that names
 *   every consumer that will become `drifted`.
 *
 * Two behaviours are load-bearing and easy to get wrong, so they are spelled out here:
 *
 * 1. **Navigation degradation.** "Open supervisor" calls back into the parent (which owns
 *    `uiWorkspace`). When the host has no `uiWorkspace`, or the brick has no bound session, we render
 *    the copyable ids instead of a dead button — and we never throw.
 * 2. **The write guard is user-only.** The switch is not disabled decorations: it calls the
 *    user-facing HTTP route. The label says "user-only" because that is the actual authority model
 *    (no agent tool can flip it).
 *
 * @module components/InspectorDrawer
 */

import * as React from 'react';
import type { BindingRecord, Brick, Contract, Sibling, SupervisorActivity } from '../types.ts';
import type { TranslateFn } from '../i18n.ts';
import { Button, Chip, Dot, Field, Mono, Notice, Panel, Section } from '../ui.tsx';
import { FONT, RADIUS, SPACE, STATUS_BAND, TOKENS } from '../theme.ts';
import { CopyableId } from './ProposalBanner.tsx';
import type { NavigationResult } from '../hooks.ts';

export type Selection =
  | { readonly kind: 'brick'; readonly id: string }
  | { readonly kind: 'sibling'; readonly id: string }
  | { readonly kind: 'contract'; readonly id: string }
  | null;

export interface InspectorDrawerProps {
  readonly selection: Selection;
  readonly brick: Brick | null;
  readonly sibling: Sibling | null;
  readonly contract: Contract | null;
  readonly binding: BindingRecord | null;
  readonly activity: SupervisorActivity | null;
  /** Consumers of the selected contract (for the freeze confirmation). */
  readonly consumers: readonly string[];
  /** Has this contract's on-disk spec drifted from its frozen hash? (from `GET /state.contractDrift`). */
  readonly specDrifted?: boolean;
  /** Contracts that call into the selected sibling. */
  readonly siblingContracts: readonly Contract[];
  readonly inspect: { readonly git?: unknown; readonly dispatchable?: boolean; readonly dispatch?: unknown } | null;
  readonly t: TranslateFn;
  readonly onClose: () => void;
  readonly onProvision: (brickId: string) => void;
  /** Load the per-brick `inspectBrick` bundle (git state, dispatch gate) on demand. */
  readonly onLoadInspect?: (brickId: string) => void;
  readonly onOpenSupervisor: (brickId: string) => NavigationResult;
  readonly onToggleWriteGuard: (brickId: string, unlocked: boolean, minutes: number) => void;
  readonly onFreezeContract: (contractId: string) => void;
  readonly onVerify: (mode: 'mock' | 'live', contractIds?: readonly string[]) => void;
  readonly busy: boolean;
  readonly lastError?: string | null;
  readonly lastNotice?: string | null;
}

export function InspectorDrawer(props: InspectorDrawerProps): React.ReactElement {
  const { t } = props;
  const [unlockMinutes, setUnlockMinutes] = React.useState(30);
  const [freezeArmed, setFreezeArmed] = React.useState(false);
  const [navResult, setNavResult] = React.useState<NavigationResult | null>(null);

  // Arming the freeze confirmation is per-contract state: selecting another contract must not leave a
  // primed "confirm" button that the next click would honour for the wrong contract.
  React.useEffect(() => {
    setFreezeArmed(false);
    setNavResult(null);
  }, [props.selection?.kind, props.selection?.id]);

  if (props.selection === null) {
    return React.createElement(Panel, { title: t('inspector.title'), onClose: props.onClose, testId: 'inspector-drawer', closeLabel: t('common.close') },
      React.createElement('span', { style: { color: TOKENS.labelTertiary, fontSize: FONT.body } }, t('inspector.selectPrompt')));
  }

  const guardUnlockedUntil = props.binding?.write_guard_unlocked_until ?? null;
  const guardUnlocked = guardUnlockedUntil !== null && Date.parse(guardUnlockedUntil) > Date.now();

  return React.createElement(
    Panel,
    { title: t('inspector.title'), onClose: props.onClose, testId: 'inspector-drawer', closeLabel: t('common.close') },
    props.lastError !== null && props.lastError !== undefined
      ? React.createElement(Notice, { tone: 'error', testId: 'inspector-error' }, props.lastError)
      : null,
    props.lastNotice !== null && props.lastNotice !== undefined
      ? React.createElement(Notice, { tone: 'success', testId: 'inspector-notice' }, props.lastNotice)
      : null,

    // ===================== BRICK =====================
    props.selection.kind === 'brick' && props.brick !== null
      ? React.createElement(
          React.Fragment,
          null,
          React.createElement(Section, { title: props.brick.title, testId: 'inspector-brick' },
            React.createElement(Field, { label: t('brick.id'), value: React.createElement(Mono, null, props.brick.id) }),
            React.createElement(Field, { label: t('brick.layer'), value: props.brick.layer }),
            React.createElement(Field, { label: t('brick.version'), value: props.brick.version }),
            React.createElement(Field, {
              label: t('brick.kind'),
              value: React.createElement(Chip, { tone: 'neutral' },
                t(props.brick.kind === 'local' ? 'brick.kind.local' : 'brick.kind.externalPublished')),
            }),
            React.createElement(Field, {
              label: t('inspector.contractStatus'),
              value: React.createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: SPACE.sm } },
                React.createElement(Dot, { color: STATUS_BAND[props.brick.status] ?? TOKENS.labelTertiary }),
                t(`status.${props.brick.status}`)),
            }),
            props.brick.description !== undefined
              ? React.createElement(Field, { label: t('brick.description'), value: props.brick.description })
              : null,
          ),
          React.createElement(Section, { title: t('inspector.inspectGit') },
            React.createElement(Field, { label: t('inspector.dispatchable'), value: props.inspect?.dispatchable === true ? '✓' : '—' }),
            React.createElement(Field, {
              label: 'git',
              value: props.inspect?.git === undefined || props.inspect.git === null
                ? '—'
                : React.createElement(Mono, null, summarize(props.inspect.git)),
            }),
            props.binding?.workspace_id !== null && props.binding?.workspace_id !== undefined
              ? React.createElement(Field, { label: 'workspace', value: React.createElement(Mono, null, props.binding.workspace_id) })
              : null,
            props.binding?.supervisor_session_id !== null && props.binding?.supervisor_session_id !== undefined
              ? React.createElement(Field, { label: 'session', value: React.createElement(Mono, null, props.binding.supervisor_session_id) })
              : null,
            // Loaded on demand: `inspectBrick` shells out to git, so it must never run on hover.
            props.onLoadInspect !== undefined
              ? React.createElement(Button, {
                  disabled: props.busy,
                  onClick: () => props.onLoadInspect?.(props.selection!.id),
                  testId: 'load-inspect',
                }, t('inspector.loadInspect'))
              : null,
          ),
          React.createElement(Section, { title: t('inspector.title') },
            React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', gap: SPACE.sm } },
              React.createElement(Button, {
                disabled: props.busy,
                onClick: () => props.onProvision(props.selection!.id),
                testId: 'provision-brick',
              }, t('inspector.provision')),
              React.createElement(Button, {
                disabled: props.busy,
                onClick: () => setNavResult(props.onOpenSupervisor(props.selection!.id)),
                testId: 'open-supervisor',
              }, t('inspector.openSupervisor')),
            ),
            // Honest degradation: no uiWorkspace (or no bound ids) ⇒ show what to copy.
            navResult !== null && navResult.opened === false
              ? React.createElement(
                  'div',
                  { 'data-testid': 'nav-degraded', style: { display: 'flex', flexDirection: 'column', gap: SPACE.xs } },
                  React.createElement(Notice, { tone: 'info', testId: 'nav-degraded-notice' }, t('inspector.noUiWorkspace')),
                  props.binding?.supervisor_session_id !== null && props.binding?.supervisor_session_id !== undefined
                    ? React.createElement(CopyableId, { label: 'session', value: props.binding.supervisor_session_id, t })
                    : null,
                  props.binding?.workspace_id !== null && props.binding?.workspace_id !== undefined
                    ? React.createElement(CopyableId, { label: 'workspace', value: props.binding.workspace_id, t })
                    : null,
                )
              : null,
            navResult !== null && navResult.opened === true
              ? React.createElement(Notice, { tone: 'success', testId: 'nav-opened' }, '→')
              : null,
          ),
          // The write-guard unlock is a User-Only capability.
          React.createElement(Section, { title: t('inspector.writeGuard'), testId: 'write-guard-section' },
            React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: SPACE.md, flexWrap: 'wrap' } },
              React.createElement('label', { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, fontSize: FONT.body } },
                React.createElement('input', {
                  type: 'checkbox',
                  'data-testid': 'write-guard-toggle',
                  checked: guardUnlocked,
                  disabled: props.busy,
                  onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                    props.onToggleWriteGuard(props.selection!.id, event.target.checked, unlockMinutes),
                }),
                t('inspector.writeGuard'),
              ),
              React.createElement('input', {
                type: 'number',
                min: 1,
                value: unlockMinutes,
                'data-testid': 'write-guard-minutes',
                onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
                  setUnlockMinutes(Math.max(1, Number(event.target.value) || 1)),
                style: { width: 56, font: 'inherit', fontSize: FONT.body, color: TOKENS.labelPrimary, background: TOKENS.bgBase, border: `1px solid ${TOKENS.borderL2}`, borderRadius: RADIUS.sm },
              }),
              React.createElement('span', { style: { fontSize: FONT.small, color: TOKENS.labelTertiary } }, t('inspector.writeGuardUserOnly')),
            ),
            guardUnlocked
              ? React.createElement('span', { 'data-testid': 'write-guard-until', style: { fontSize: FONT.small, color: TOKENS.warnLabel } },
                  t('inspector.writeGuardOn', { until: guardUnlockedUntil ?? '' }))
              : null,
          ),
        )
      : null,

    // ===================== SIBLING =====================
    props.selection.kind === 'sibling' && props.sibling !== null
      ? React.createElement(
          React.Fragment,
          null,
          React.createElement(Section, { title: props.sibling.title, testId: 'inspector-sibling' },
            React.createElement(Field, { label: t('brick.id'), value: React.createElement(Mono, null, props.sibling.id) }),
            React.createElement(Field, {
              label: 'kind',
              value: t(props.sibling.kind === 'external-system' ? 'sibling.kind.externalSystem' : 'sibling.kind.siblingStructure'),
            }),
            React.createElement(Field, { label: t('sibling.protocol'), value: props.sibling.protocol.toUpperCase() }),
            React.createElement(Field, { label: t('sibling.endpointEnv'), value: props.sibling.endpoint_env ?? t('common.none') }),
          ),
          React.createElement(Section, { title: t('sibling.mock.strategy'), testId: 'inspector-sibling-mock' },
            props.sibling.mock === undefined || props.sibling.mock === null
              // No mock configured: say so plainly, and offer the upgrade path rather than a red light.
              ? React.createElement(Field, { label: 'mock', value: t('sibling.mock.noMock') })
              : React.createElement(React.Fragment, null,
                  React.createElement(Field, { label: 'strategy', value: props.sibling.mock.strategy }),
                  React.createElement(Field, { label: 'path', value: React.createElement(Mono, null, props.sibling.mock.path) }),
                  props.sibling.mock.start_cmd !== undefined
                    ? React.createElement(Field, { label: 'start', value: React.createElement(Mono, null, props.sibling.mock.start_cmd) })
                    : null,
                ),
          ),
          props.siblingContracts.length > 0
            ? React.createElement(Section, { title: t('sibling.callers') },
                ...props.siblingContracts.map((contract) =>
                  React.createElement(Field, { key: contract.id, label: contract.provider, value: contract.id })))
            : null,
          React.createElement('div', { style: { display: 'flex', gap: SPACE.sm, flexWrap: 'wrap' } },
            React.createElement(Button, {
              disabled: props.busy || props.sibling.mock === undefined || props.sibling.mock === null,
              onClick: () => props.onVerify('mock'),
              testId: 'verify-sibling-mock',
            }, t('sibling.mock.verify')),
          ),
        )
      : null,

    // ===================== CONTRACT =====================
    props.selection.kind === 'contract' && props.contract !== null
      ? React.createElement(
          React.Fragment,
          null,
          React.createElement(Section, { title: props.contract.id, testId: 'inspector-contract' },
            React.createElement(Field, { label: 'provider', value: props.contract.provider }),
            React.createElement(Field, { label: t('brick.version'), value: props.contract.version }),
            React.createElement(Field, { label: t('inspector.contractStatus'), value: t(`contract.status.${props.contract.status}`) }),
            React.createElement(Field, { label: t('contract.specPath'), value: React.createElement(Mono, null, props.contract.spec_path) }),
            React.createElement(Field, { label: 'spec_hash', value: props.contract.spec_hash ?? t('common.none') }),
            React.createElement(Field, {
              label: t('inspector.specDrift'),
              value: props.specDrifted === true
                ? React.createElement(Chip, { tone: 'warn', testId: 'spec-drifted' }, t('inspector.specDrifted'))
                : React.createElement(Chip, { tone: 'success', testId: 'spec-intact' }, t('inspector.specIntact')),
            }),
          ),
          // Freeze contract: two-step, with the consumer list spelled out *before* the second click.
          React.createElement(Section, { title: t('inspector.freezeContract'), testId: 'freeze-section' },
            React.createElement('span', {
              'data-testid': 'freeze-consumers',
              style: { fontSize: FONT.body, color: TOKENS.labelSecondary },
            }, t('inspector.freezeConfirm', { bricks: props.consumers.length === 0 ? t('common.none') : props.consumers.join(', ') })),
            // The route does not exist; say so where the action lives, not in a console warning.
            React.createElement('span', {
              'data-testid': 'freeze-route-missing',
              style: { fontSize: FONT.small, color: TOKENS.warnLabel },
            }, t('contract.freezeRouteMissing')),
            freezeArmed
              ? React.createElement('div', { style: { display: 'flex', gap: SPACE.sm } },
                  React.createElement(Button, {
                    tone: 'primary',
                    disabled: props.busy,
                    onClick: () => {
                      props.onFreezeContract(props.selection!.id);
                      setFreezeArmed(false);
                    },
                    testId: 'freeze-confirm',
                  }, t('inspector.freezeConfirm.recompute')),
                  React.createElement(Button, { onClick: () => setFreezeArmed(false), testId: 'freeze-cancel' }, t('common.cancel')),
                )
              : React.createElement(Button, {
                  disabled: props.busy,
                  onClick: () => setFreezeArmed(true),
                  testId: 'freeze-contract',
                }, t('inspector.freezeContract')),
          ),
          React.createElement('div', { style: { display: 'flex', gap: SPACE.sm, flexWrap: 'wrap' } },
            React.createElement(Button, {
              disabled: props.busy,
              onClick: () => props.onVerify('mock', [props.selection!.id]),
              testId: 'verify-contract-mock',
            }, `${t('inspector.verify')} · ${t('inspector.verifyMock')}`),
            React.createElement(Button, {
              disabled: props.busy,
              onClick: () => props.onVerify('live', [props.selection!.id]),
              testId: 'verify-contract-live',
            }, `${t('inspector.verify')} · ${t('inspector.verifyLive')}`),
          ),
        )
      : null,
  );
}

/** Compress an `inspectBrick().git` value into one readable line for the drawer. */
export function summarize(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value !== 'object') return String(value);
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['error', 'head', 'branch', 'clean']) {
    if (record[key] === undefined) continue;
    parts.push(`${key}=${String(record[key])}`);
  }
  return parts.length > 0 ? parts.join(' · ') : JSON.stringify(record).slice(0, 120);
}
