/**
 * `client/components/BlueprintView.tsx` — the blueprint view container (mounted in `conversation.view`
 * and, deferred, in the right sidebar tab).
 *
 * This is the **only** place that owns the store and the SSE stream. Every presentational component
 * below it is pure over props, which is what lets the interaction tests render the real view against a
 * Mock Host without a live server.
 *
 * Layout: a slim header (structure, revision, edit-mode, conflict bar) → the tabs (Canvas /
 * Integration) → the body (canvas or integration panel, plus the inspector drawer when something is
 * selected). The pending-proposal banner sits *above* the canvas, not floating over it, so a user who
 * must decide something cannot scroll it away.
 *
 * @module components/BlueprintView
 */

import * as React from 'react';
import type { BricksStore, StoreState } from '../store.ts';
import type { TranslateFn } from '../i18n.ts';
import type { BricksApi } from '../api.ts';
import type { Brick, BricksLock, Contract, IntegrateResult, Proposal, ProposalDrift, Sibling } from '../types.ts';
import { Button, Chip, Mono, Notice } from '../ui.tsx';
import { FONT, SPACE, TOKENS } from '../theme.ts';
import { LayeredCanvas } from './LayeredCanvas.tsx';
import { ProposalBanner } from './ProposalBanner.tsx';
import { InspectorDrawer, type Selection } from './InspectorDrawer.tsx';
import { IntegrationPanel } from './IntegrationPanel.tsx';
import { HeaderBadge } from './HeaderBadge.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import { AboutVersion } from './AboutVersion.tsx';
import { badgeCounts, indexBlueprint, type NodeRef } from '../canvas-model.ts';
import {
  navigateToSupervisor,
  useEvents,
  useLocaleRevision,
  useStore,
  type LocaleSourceLike,
  type NavigationResult,
  type UiWorkspaceLike,
} from '../hooks.ts';
import { computeTidyOrder } from '../canvas-model.ts';

export interface BlueprintViewProps {
  readonly store: BricksStore;
  readonly api: BricksApi;
  readonly t: TranslateFn;
  /**
   * The live i18n runtime. The host injects `t` as a *function prop* and never re-renders an
   * already-mounted view, so the view must subscribe the locale service itself (review finding B2).
   * Optional: a caller that renders with a fixed translator simply gets that translator back.
   */
  readonly i18n?: LocaleSourceLike | null;
  readonly uiWorkspace?: UiWorkspaceLike | null;
  /** `conversation` (full view) or `sidebar` (narrow tab) — only affects chrome width, not features. */
  readonly host?: 'conversation' | 'sidebar' | string;
  /** Which contract/brick this session is about, when the host provides it. */
  readonly sessionId?: string | null;
  /** Test-only: start with the About popover open, without mount-time measurement. */
  readonly initialAboutOpen?: boolean;
}

export function BlueprintView(props: BlueprintViewProps): React.ReactElement {
  const { store, api } = props;
  const state = useStore(store);
  useEvents(store, true);
  // Every child below receives this `t`, so re-rendering *this* component is what re-translates the
  // whole mounted tree. The revision is a render dependency; `i18n.t` is a live getter.
  useLocaleRevision(props.i18n ?? null);
  const t = props.i18n?.t ?? props.t;

  const [tab, setTab] = React.useState<'canvas' | 'integration'>('canvas');
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  // g-038: one boolean for the single About popover, owned here so at most one exists.
  const [aboutOpen, setAboutOpen] = React.useState(props.initialAboutOpen === true);
  const [selection, setSelection] = React.useState<Selection>(null);
  const [pendingProposalId, setPendingProposalId] = React.useState<string | null>(null);
  const [deciding, setDeciding] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [running, setRunning] = React.useState(false);
  const [lock, setLock] = React.useState<BricksLock | null>(null);
  const [integrateResult, setIntegrateResult] = React.useState<IntegrateResult | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [actionNotice, setActionNotice] = React.useState<string | null>(null);
  const [order, setOrder] = React.useState<readonly { readonly layerId: string; readonly brickIds: readonly string[] }[]>([]);
  const [wingExpanded, setWingExpanded] = React.useState<boolean | null>(null);
  const [inspectResult, setInspectResult] = React.useState<{
    readonly git?: unknown;
    readonly dispatchable?: boolean;
    readonly dispatch?: unknown;
  } | null>(null);

  const data = state.data;
  const blueprint = data?.blueprint ?? null;
  const index = React.useMemo(() => indexBlueprint(blueprint), [blueprint]);
  const counts = React.useMemo(
    () =>
      badgeCounts({
        blueprint,
        proposals: data?.proposals ?? [],
        pendingApprovals: data?.pendingApprovals ?? [],
        pendingQuestions: data?.pendingQuestions ?? [],
      }),
    [blueprint, data],
  );

  const conflictText = state.conflict === null ? null : t(state.conflict.textKey);
  const errorText = actionError ?? (state.error === null ? null : t(state.error.textKey));

  const brickTitle = React.useCallback(
    (brickId: string) => blueprint?.bricks.find((brick) => brick.id === brickId)?.title ?? brickId,
    [blueprint],
  );

  // -- selection helpers ---------------------------------------------------

  const selectedBrick: Brick | null = selection?.kind === 'brick' ? index.brickById.get(selection.id) ?? null : null;
  const selectedSibling: Sibling | null = selection?.kind === 'sibling' ? index.siblingById.get(selection.id) ?? null : null;
  const selectedContract: Contract | null = selection?.kind === 'contract'
    ? blueprint?.contracts.find((contract) => contract.id === selection.id) ?? null
    : null;

  const consumers = React.useMemo(
    () => (selectedContract === null || blueprint === null
      ? []
      : blueprint.edges
          .filter((edge) => edge.contract_id === selectedContract.id)
          .map((edge) => brickTitle(edge.from))
          .filter((title, i, all) => all.indexOf(title) === i)),
    [selectedContract, blueprint, brickTitle],
  );
  /**
   * Consumers a re-freeze would *actually* move.
   *
   * Every consumer of a contract that is already drift-detected is touched; when the spec has not
   * drifted, re-freezing is a no-op for correctness and the list is empty — which is the truthful
   * answer. Guessing "all consumers" instead would make the confirmation dialog scare the user on
   * every freeze.
   */
  const affectedConsumers = React.useMemo(() => {
    if (selectedContract === null) return [];
    const drifted = data?.contractDrift?.[selectedContract.id] === true;
    return drifted ? consumers : [];
  }, [selectedContract, consumers, data]);
  const siblingContracts = React.useMemo(
    () => (selectedSibling === null || blueprint === null
      ? []
      : blueprint.contracts.filter((contract) => contract.provider === selectedSibling.id)),
    [selectedSibling, blueprint],
  );

  // -- actions -------------------------------------------------------------

  const handleApprove = React.useCallback(
    async (proposalId: string) => {
      setDeciding(true);
      setActionError(null);
      setActionNotice(null);
      // The notice is chosen by *what actually landed*, so a proposal approved several revisions
      // late cannot be reported as if it had been created against the current blueprint (g-019).
      let approved: ProposalDrift | null = null;
      const value = await store.action(
        (client) => client.approveProposal(proposalId),
        {
          successKey: 'proposal.approved',
          successParams: (result: { revision: number }) => ({ revision: result.revision }),
        },
      );
      if (value !== null && typeof value === 'object' && 'drift' in value) {
        approved = (value as { readonly drift: ProposalDrift }).drift;
      }
      setDeciding(false);
      if (value !== null) {
        setPendingProposalId(null);
        if (approved !== null && approved.stale) {
          // Derived facts (which revision it was captured at, which one it landed on) can only be
          // rendered here, not through a dictionary key with fixed params in `action()`.
          setActionNotice(t('proposal.approvedDrifted', {
            base: approved.proposal_base_revision,
            applied: approved.applied_on_revision,
            revision: approved.applied_on_revision + 1,
            span: approved.drift_span,
          }));
        }
      } else if (store.getState().conflict !== null) {
        // A content conflict carries the engine's sentence naming *which* change clashes; showing
        // only a generic key would hide the one actionable detail (g-019).
        const conflict = store.getState().conflict!;
        setActionError(conflict.code === 'PROPOSAL_CONFLICT' ? conflict.message : t(conflict.textKey));
      }
    },
    [store, t],
  );

  const handleReject = React.useCallback(
    async (proposalId: string, comment: string) => {
      setDeciding(true);
      setActionError(null);
      const value = await store.action((client) => client.rejectProposal(proposalId, comment), { successKey: 'proposal.rejected' });
      setDeciding(false);
      if (value !== null) setPendingProposalId(null);
      else if (store.getState().conflict !== null) setActionError(t(store.getState().conflict!.textKey));
    },
    [store, t],
  );

  const handleProvision = React.useCallback(
    async (brickId: string) => {
      setBusy(true);
      setActionError(null);
      const value = await store.action((client) => client.provision(brickId));
      setBusy(false);
      setActionNotice(value === null ? null : t('inspector.provision'));
    },
    [store, t],
  );

  /**
   * Load the per-brick diagnostic bundle on demand.
   *
   * Deliberately *not* fetched on selection: `inspectBrick` shells out to git, so fetching it for
   * every hover/click would make the canvas drag-lag. The drawer asks for it explicitly ("仓库状态").
   */
  const handleInspect = React.useCallback(
    async (brickId: string) => {
      setBusy(true);
      setActionError(null);
      try {
        const value = (await api.inspectBrick(brickId)) as {
          readonly git?: unknown;
          readonly dispatchable?: boolean;
          readonly dispatch?: unknown;
        };
        setInspectResult(value);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [api],
  );

  /**
   * Open the sub-supervisor for a brick.
   *
   * Never throws: `navigateToSupervisor` returns `opened:false` when `uiWorkspace` is missing or the
   * brick is unbound, and the drawer shows copyable ids in that case.
   */
  const handleOpenSupervisor = React.useCallback(
    (brickId: string): NavigationResult => {
      const binding = data?.bindings?.bricks[brickId] ?? null;
      return navigateToSupervisor(props.uiWorkspace ?? null, {
        sessionId: binding?.supervisor_session_id ?? null,
        workspaceId: binding?.workspace_id ?? null,
      });
    },
    [data, props.uiWorkspace],
  );

  const handleToggleWriteGuard = React.useCallback(
    async (brickId: string, unlocked: boolean, minutes: number) => {
      setBusy(true);
      setActionError(null);
      const value = await store.action((client) => client.setWriteGuard(brickId, unlocked, minutes));
      setBusy(false);
      setActionNotice(value === null ? null : `${t('inspector.writeGuard')}: ${unlocked ? 'on' : 'off'}`);
    },
    [store, t],
  );

  /** g-032: switch the project-level `write_guard.enabled` via the User-Only `PUT /config`. */
  const handleToggleWriteGuardEnabled = React.useCallback(
    async (enabled: boolean) => {
      setBusy(true);
      setActionError(null);
      setActionNotice(null);
      const value = await store.action(
        (client) => client.updateConfig({ write_guard: { enabled } }),
        { successKey: enabled ? 'settings.writeGuard.enabledOn' : 'settings.writeGuard.enabledOff' },
      );
      setBusy(false);
      if (value === null) {
        // The failure text goes where the toggle lives; the store's conflict banner may be unrelated.
        const conflict = store.getState().conflict;
        setActionError(conflict !== null ? conflict.message : t('error.generic', { message: '' }));
      } else {
        setActionNotice(null);
      }
    },
    [store, t],
  );

  const handleFreezeContract = React.useCallback(
    async (contractId: string) => {
      // **Honest limitation, stated rather than faked.** `brick_freeze_contract` exists only as an
      // agent tool and as `BricksService.freezeContract`; `host/http.ts` exposes no route for it, and
      // the three writable blueprint routes (`bricks`, `layers`, `bricks/:id`) cannot express a
      // contract edit. Rather than pretend by round-tripping a whole blueprint (which would re-route
      // through the proposal gate and silently drop other fields), the UI reports the gap and tells
      // the user what *will* happen — the spec hash is always computed from the file by the host, so a
      // stale `spec_hash` is never what a user could fix here anyway.
      setActionError(null);
      setActionNotice(
        data?.contractDrift?.[contractId] === true
          ? `${t('inspector.freezeConfirm', { bricks: customersOrNone(consumers, t) })} — ${t('contract.freezeRouteMissing')}`
          : t('contract.freezeRouteMissing'),
      );
    },
    [t, data, consumers],
  );

  const handleVerify = React.useCallback(
    async (mode: 'mock' | 'live', contractIds?: readonly string[]) => {
      setBusy(true);
      setActionError(null);
      const report = await store.action((client) => client.verify(mode, contractIds));
      setBusy(false);
      if (report !== null) setActionNotice(`${t('inspector.verify')}: ${report.ok ? 'ok' : 'failed'}`);
    },
    [store, t],
  );

  const handleIntegrate = React.useCallback(
    async (siblingMode: 'mock' | 'live', release: boolean) => {
      setRunning(true);
      setActionError(null);
      const result = await store.action((client) => client.integrate(siblingMode, release));
      setRunning(false);
      if (result !== null) {
        setIntegrateResult(result);
        if (result.lock !== undefined && result.lock !== null) setLock(result.lock);
      }
    },
    [store],
  );

  const handleTidy = React.useCallback(() => {
    setOrder(computeTidyOrder(blueprint, order));
  }, [blueprint, order]);

  const handleJump = React.useCallback(
    (target: { readonly sessionId: string; readonly brickId: string }) => {
      navigateToSupervisor(props.uiWorkspace ?? null, { sessionId: target.sessionId, workspaceId: null });
    },
    [props.uiWorkspace],
  );

  // -- render --------------------------------------------------------------

  if (state.status === 'loading' && data === null) {
    return React.createElement('div', { 'data-testid': 'blueprint-view-loading', style: shellStyle },
      React.createElement('span', { style: { color: TOKENS.labelTertiary } }, t('common.loading')));
  }

  if (data === null || blueprint === null) {
    return React.createElement(
      'div',
      { 'data-testid': 'blueprint-view-empty', style: { ...shellStyle, gap: SPACE.md } },
      React.createElement(Notice, { tone: errorText === null ? 'info' : 'error', testId: 'blueprint-view-empty-notice' },
        errorText ?? t('common.none')),
      React.createElement(Button, { onClick: () => void store.refresh(), testId: 'refresh-empty' }, t('common.refresh')),
    );
  }

  return React.createElement(
    'div',
    { 'data-testid': 'blueprint-view', 'data-host': props.host ?? 'conversation', style: shellStyle },
    // -- header ------------------------------------------------------------
    React.createElement(
      'header',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.md, flexWrap: 'wrap' } },
      React.createElement('strong', { style: { fontSize: FONT.heading } }, blueprint.structure.title),
      React.createElement(Mono, null, blueprint.structure.id),
      React.createElement(Chip, { tone: 'neutral', testId: 'revision-chip' }, `rev ${blueprint.revision}`),
      data.config !== null
        ? React.createElement(Chip, { tone: 'accent', testId: 'edit-mode-chip' }, data.config.edit_mode)
        : null,
      React.createElement('span', { style: { flex: '1 1 auto' } }),
      React.createElement(HeaderBadge, { counts, role: null, t, onOpenView: () => setTab('canvas') }),
      // g-038: version trigger + About popover, immediately left of the settings button.
      React.createElement(AboutVersion, {
        t,
        open: aboutOpen,
        onOpenChange: setAboutOpen,
        ...(props.initialAboutOpen === true ? { initialStatic: true } : {}),
      }),
      React.createElement(
        Button,
        {
          onClick: () => setSettingsOpen((open) => !open),
          testId: 'settings-button',
          active: settingsOpen,
        },
        t('settings.button'),
      ),
      React.createElement(Button, { onClick: () => void store.refresh(), testId: 'refresh-view' }, t('common.refresh')),
    ),
    // -- workspace settings (g-032) ----------------------------------------
    settingsOpen && data.config !== null
      ? React.createElement(SettingsPanel, {
          config: data.config,
          t,
          busy,
          errorText: actionError,
          noticeText: actionNotice,
          onToggleWriteGuard: (enabled: boolean) => void handleToggleWriteGuardEnabled(enabled),
          onClose: () => setSettingsOpen(false),
        })
      : null,
    // -- conflict ----------------------------------------------------------
    conflictText !== null
      ? React.createElement(
          Notice,
          {
            tone: 'error',
            testId: 'revision-conflict',
            // The conflict is only actionable by re-reading; offer exactly that.
            onAction: { label: t('error.reloadAndRetry'), run: () => { store.clearConflict(); void store.refresh(); } },
          },
          conflictText,
        )
      : null,
    state.status === 'reconnecting'
      ? React.createElement(Notice, { tone: 'warn', testId: 'reconnecting' }, t('error.reconnecting'))
      : null,
    // Outcome of the last action that must be read where the action happened (the proposal panel
    // closes on success, so the inspector drawer — previously the only consumer of this text — is
    // not on screen to carry it).
    actionNotice !== null
      ? React.createElement(Notice, { tone: 'success', testId: 'action-notice' }, actionNotice)
      : null,
    // -- proposals & approvals ---------------------------------------------
    React.createElement(ProposalBanner, {
      proposals: data.proposals,
      approvals: data.pendingApprovals,
      questions: data.pendingQuestions,
      pendingProposalId,
      deciding,
      t,
      brickTitle,
      ...(data.blueprint === null ? {} : { currentRevision: data.blueprint.revision }),
      onSelectProposal: (proposalId: string) => setPendingProposalId(proposalId),
      onApprove: (proposalId: string) => void handleApprove(proposalId),
      onReject: (proposalId: string, comment: string) => void handleReject(proposalId, comment),
      onJump: handleJump,
      ...(actionError === null ? {} : { errorText: actionError }),
    }),
    // -- tabs --------------------------------------------------------------
    React.createElement(
      'div',
      { role: 'tablist', style: { display: 'flex', gap: SPACE.sm, borderBottom: `1px solid ${TOKENS.borderL1}` } },
      ...[
        { key: 'canvas' as const, label: t('canvas.tab') },
        { key: 'integration' as const, label: t('canvas.integration') },
      ].map((entry) =>
        React.createElement('button', {
          key: entry.key,
          type: 'button',
          role: 'tab',
          'data-testid': `tab-${entry.key}`,
          'aria-selected': tab === entry.key,
          onClick: () => setTab(entry.key),
          style: {
            font: 'inherit',
            fontSize: FONT.body,
            padding: `${SPACE.sm}px ${SPACE.md}px`,
            background: 'transparent',
            border: 'none',
            borderBottom: `2px solid ${tab === entry.key ? TOKENS.business : 'transparent'}`,
            color: tab === entry.key ? TOKENS.labelPrimary : TOKENS.labelTertiary,
            cursor: 'pointer',
          },
        }, entry.label)),
    ),
    // -- body --------------------------------------------------------------
    React.createElement(
      'div',
      { style: { display: 'flex', gap: SPACE.md, flex: '1 1 auto', minHeight: 0, alignItems: 'stretch' } },
      React.createElement(
        'div',
        { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column' } },
        tab === 'canvas'
          ? React.createElement(LayeredCanvas, {
              blueprint,
              bindings: data.bindings?.bricks ?? {},
              activity: data.activity,
              approvals: data.pendingApprovals,
              questions: data.pendingQuestions,
              ...(data.graph === undefined ? {} : { graphBricks: data.graph.bricks }),
              order,
              selected: (selection === null ? null : { kind: selection.kind, id: selection.id }) as NodeRef | null,
              t,
              onSelect: (node: NodeRef | null) => setSelection(node === null ? null : ({ kind: node.kind, id: node.id }) as Selection),
              onOpenBadge: (brickId: string) => {
                const approval = data.pendingApprovals.find((item) => item.brickId === brickId);
                if (approval !== undefined) handleJump({ sessionId: approval.sessionId, brickId });
              },
              onTidy: handleTidy,
              onAddSibling: () => setActionError(t('contract.clientMissing')),
              wingExpanded,
              onWingExpandedChange: setWingExpanded,
              onConnection: (candidate) => {
                // The canvas already validated the connection (one rule, two callers — the host
                // re-validates it as well). **Honest limitation:** `host/http.ts` exposes no edge
                // route (`POST/DELETE /blueprint/edges` is DESIGN §5.2 roadmap, not shipped), and the
                // shipped blueprint routes cannot express a single edge without round-tripping the
                // whole blueprint through the proposal gate. So the drag is rejected visibly here
                // rather than silently doing nothing.
                setActionError(
                  t('edge.routeMissing', { from: candidate.from.id, to: candidate.to.id }),
                );
              },
            })
          : React.createElement(IntegrationPanel, {
              blueprint,
              lock,
              result: integrateResult,
              running,
              t,
              onRun: (siblingMode: 'mock' | 'live', release: boolean) => void handleIntegrate(siblingMode, release),
              onClose: () => setTab('canvas'),
              ...(errorText === null ? {} : { errorText }),
            }),
      ),
      selection !== null
        ? React.createElement(InspectorDrawer, {
            selection,
            brick: selectedBrick,
            sibling: selectedSibling,
            contract: selectedContract,
            binding: selection.kind === 'brick' ? data.bindings?.bricks[selection.id] ?? null : null,
            activity: data.activity.find((item) => item.brickId === selection.id) ?? null,
            consumers: affectedConsumers,
            siblingContracts,
            inspect: inspectResult,
            t,
            busy,
            specDrifted: selection.kind === 'contract' ? data.contractDrift?.[selection.id] === true : false,
            onClose: () => setSelection(null),
            onProvision: (brickId: string) => void handleProvision(brickId),
            onOpenSupervisor: handleOpenSupervisor,
            onLoadInspect: () => void handleInspect(selection!.id),
            onToggleWriteGuard: (brickId: string, unlocked: boolean, minutes: number) =>
              void handleToggleWriteGuard(brickId, unlocked, minutes),
            onFreezeContract: (contractId: string) => void handleFreezeContract(contractId),
            onVerify: (mode: 'mock' | 'live', contractIds?: readonly string[]) => void handleVerify(mode, contractIds),
            ...(actionError === null ? {} : { lastError: actionError }),
            ...(actionNotice === null ? {} : { lastNotice: actionNotice }),
          })
        : null,
    ),
  );
}

const shellStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: SPACE.md,
  height: '100%',
  minHeight: 0,
  padding: SPACE.lg,
  boxSizing: 'border-box',
  background: TOKENS.bgBase,
  color: TOKENS.labelPrimary,
  fontFamily: 'inherit',
  overflow: 'hidden',
};

/** `a, b` or the localized "none" — keeps the freeze sentence grammatical in both languages. */
function customersOrNone(names: readonly string[], t: TranslateFn): string {
  return names.length === 0 ? t('common.none') : names.join(', ');
}

/** Convenience for the plugin entry: the compact count snapshot a header badge needs. */
export function headerCounts(state: StoreState): ReturnType<typeof badgeCounts> {
  return badgeCounts({
    blueprint: state.data?.blueprint ?? null,
    proposals: state.data?.proposals ?? [],
    pendingApprovals: state.data?.pendingApprovals ?? [],
    pendingQuestions: state.data?.pendingQuestions ?? [],
  });
}

export type { Proposal };
