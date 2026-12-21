/**
 * `client/tests/harness.ts` — Mock Host + React render helpers for the client suite.
 *
 * **What this proves, honestly.** `MockHost` implements the `/api/dsh-bricks` contract exactly as
 * `host/http.ts` does (same prefix, same body shapes, same `{ ok:false, code }` errors, same SSE frame
 * naming), so the suite proves the *client* honours the API — request shaping, CAS-conflict handling,
 * SSE-driven badge updates, degradation without `uiWorkspace`. It does **not** prove parity with a real
 * DSH web process; that is g-006's live-GUI work.
 *
 * Rendering is `react-dom/server.renderToStaticMarkup`, which runs the *real* components (hooks,
 * effects excluded) and gives the suite the DOM-declared semantics it asserts on: `data-*` attributes,
 * text content, element nesting. That is a deliberate choice over a fake DOM: a hand-rolled DOM
 * library would let assertions pass on markup that a browser would never produce.
 *
 * @module client/tests/harness
 */

import { Readable } from 'node:stream';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  BricksEvent,
  BricksState,
  Blueprint,
  Brick,
  Contract,
  Edge,
  Layer,
  Proposal,
  Sibling,
} from '../types.ts';
import { BricksApi, type EventSourceLike, type FetchLike } from '../api.ts';
import { createTranslatorFor, type Locale } from '../i18n.ts';
import { BricksStore } from '../store.ts';

export const API_PREFIX = '/api/dsh-bricks';

/** One recorded request, for asserting what the client actually sent. */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

export interface MockHostOptions {
  readonly blueprint?: Blueprint;
  readonly proposals?: readonly Proposal[];
  readonly pendingApprovals?: BricksState['pendingApprovals'];
  readonly pendingQuestions?: BricksState['pendingQuestions'];
  readonly initialized?: boolean;
  /** Force every mutating request to fail with this code (e.g. `REVISION_CONFLICT`). */
  readonly forceError?: { readonly code: string; readonly message?: string; readonly status?: number } | null;
}

/**
 * An in-memory stand-in for the host's REST + SSE surface.
 *
 * SSE is modelled as a subscribable emitter: {@link pushEvent} delivers a frame to every open stream,
 * which is what lets a test assert "the badge appeared/cleared *without* a reload".
 */
export class MockHost {
  requests: RecordedRequest[] = [];
  readonly streams = new Set<(event: string, data: string) => void>();
  state: BricksState;
  private forceError: MockHostOptions['forceError'];

  constructor(options: MockHostOptions = {}) {
    this.state = {
      initialized: options.initialized ?? true,
      rootDir: '/mock/root',
      blueprint: options.blueprint ?? blueprintFixture(),
      config: {
        schema_version: 1,
        edit_mode: 'proposal-on-breaking',
        write_guard: { enabled: true, allow_paths: [] },
        supervisor: { default_agent_preset: null, auto_init_dsh_graph: false },
        registry: { local_dir: '~/.dsh-bricks/registry' },
        integration: { allow_workspace_link_on_release: false },
      },
      bindings: {
        master_session_id: 'session-master',
        bricks: {
          'auth-core': {
            workspace_id: 'ws-auth',
            supervisor_session_id: 'session-auth',
            write_guard_unlocked_until: null,
            write_guard_unlocked_by: null,
          },
        },
      },
      proposals: options.proposals ?? [],
      pendingApprovals: options.pendingApprovals ?? [],
      pendingQuestions: options.pendingQuestions ?? [],
      activity: [
        { sessionId: 'session-auth', brickId: 'auth-core', state: 'running', lastEventAt: '2026-01-01T00:00:00Z' },
      ],
      contractDrift: {},
    };
    this.forceError = options.forceError ?? null;
  }

  /** The `fetch` the API client will use. */
  readonly fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    this.requests.push({ method, url, body });
    return this.handle(method, url, body);
  };

  /** The `EventSource` factory the API client will use. */
  readonly eventSourceFactory = (url: string): EventSourceLike => {
    const host = this;
    const listeners = new Map<string, ((event: { data: string }) => void)[]>();
    this.requests.push({ method: 'SSE', url, body: undefined });
    const deliver = (type: string, data: string): void => {
      for (const listener of listeners.get(type) ?? []) listener({ data });
    };
    this.streams.add(deliver);
    return {
      onmessage: null,
      onerror: null,
      addEventListener(type: string, listener: (event: { data: string }) => void): void {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      close(): void {
        // `this` is the returned literal, not the host; refer to the host explicitly.
        host.streams.delete(deliver);
      },
    };
  };

  /** Push one domain event to every open stream (simulates the host's SSE broadcast). */
  pushEvent(event: BricksEvent): void {
    for (const deliver of [...this.streams]) {
      deliver(event.type, JSON.stringify(event));
    }
  }

  setForceError(next: MockHostOptions['forceError']): void {
    this.forceError = next;
  }

  /** Mutate the backing state and broadcast a change (as the host would after a write). */
  patchState(patch: Partial<BricksState>, event: BricksEvent | null = null): void {
    this.state = { ...this.state, ...patch };
    if (event !== null) this.pushEvent(event);
  }

  private json(status: number, payload: unknown): Awaited<ReturnType<FetchLike>> {
    const text = JSON.stringify(payload);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => JSON.parse(text),
      body: Readable.from([text]),
    };
  }

  private handle(method: string, url: string, body: unknown): Awaited<ReturnType<FetchLike>> {
    const route = url.slice(url.indexOf(API_PREFIX) + API_PREFIX.length).split('?')[0] ?? '';
    const query = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');

    if (method === 'GET' && route === '/events') {
      // The stream is opened through `eventSourceFactory`, never through fetch.
      return this.json(500, { ok: false, code: 'ROUTE_NOT_FOUND', message: 'use EventSource', details: {} });
    }
    const forced = this.forceError;
    if (forced !== null && forced !== undefined && method !== 'GET') {
      return this.json(forced.status ?? 409, {
        ok: false,
        code: forced.code,
        message: forced.message ?? forced.code,
        details: {},
      });
    }

    if (method === 'GET' && route === '/state') return this.json(200, this.state);
    if (method === 'GET' && route === '/proposals') {
      const status = query.get('status');
      return this.json(200, {
        proposals: status === null ? this.state.proposals : this.state.proposals.filter((p) => p.status === status),
      });
    }
    if (method === 'GET' && /^\/bricks\/[^/]+\/inspect$/.test(route)) {
      return this.json(200, { git: { head: 'abc1234', branch: 'main', clean: true }, dispatchable: true, dispatch: {} });
    }
    if (method === 'POST' && /^\/proposals\/[^/]+\/approve$/.test(route)) {
      const id = decodeURIComponent(route.split('/')[2]!);
      const note = (body as { note?: string } | undefined)?.note;
      const proposal = this.state.proposals.map((p) =>
        p.id === id ? { ...p, status: 'approved' as const, applied_revision: 8, ...(note === undefined ? {} : { decision_note: note }) } : p);
      this.state = { ...this.state, proposals: proposal };
      return this.json(200, { proposal: proposal.find((p) => p.id === id), revision: 8 });
    }
    if (method === 'POST' && /^\/proposals\/[^/]+\/reject$/.test(route)) {
      const id = decodeURIComponent(route.split('/')[2]!);
      const comment = (body as { comment?: string } | undefined)?.comment;
      const proposal = this.state.proposals.map((p) =>
        p.id === id ? { ...p, status: 'rejected' as const, ...(comment === undefined ? {} : { decision_note: comment }) } : p);
      this.state = { ...this.state, proposals: proposal };
      return this.json(200, { proposal: proposal.find((p) => p.id === id) });
    }
    if (method === 'POST' && /^\/bricks\/[^/]+\/write-guard$/.test(route)) {
      const id = decodeURIComponent(route.split('/')[2]!);
      const payload = body as { unlocked?: boolean; minutes?: number };
      const until = payload.unlocked === true
        ? new Date(Date.now() + (payload.minutes ?? 30) * 60_000).toISOString()
        : null;
      this.state = {
        ...this.state,
        bindings: this.state.bindings === null
          ? null
          : {
              ...this.state.bindings,
              bricks: {
                ...this.state.bindings.bricks,
                [id]: { ...(this.state.bindings.bricks[id] ?? emptyBinding()), write_guard_unlocked_until: until },
              },
            },
      };
      return this.json(200, { brickId: id, enabled: payload.unlocked === true, unlockedUntil: until });
    }
    if (method === 'POST' && /^\/bricks\/[^/]+\/provision$/.test(route)) {
      return this.json(200, { ok: true, workspaceId: 'ws-new' });
    }
    if (method === 'POST' && /^\/bricks\/[^/]+\/supervisor$/.test(route)) {
      return this.json(200, { ok: true, sessionId: 'session-new' });
    }
    if (method === 'POST' && route === '/verify') {
      const payload = body as { mode?: string };
      return this.json(200, {
        ok: true,
        mode: payload.mode === 'live' ? 'live' : 'mock',
        blueprintRevision: 7,
        summary: 'all contracts verified',
        contracts: [],
        mocks: [],
      });
    }
    if (method === 'POST' && route === '/integrate') {
      return this.json(200, {
        ok: true,
        release: (body as { release?: boolean }).release === true,
        siblingMode: (body as { sibling_mode?: string }).sibling_mode === 'live' ? 'live' : 'mock',
        bricks: [],
        failures: [],
        lock: {
          schema_version: 1,
          generated_at: '2026-01-02T00:00:00Z',
          blueprint_revision: 7,
          structure_version: '0.1.0',
          release: false,
          bricks: { 'audit-logger': { kind: 'external-published', version: '1.4.0', commit: null } },
          siblings: {},
        },
      });
    }
    if (method === 'POST' && route === '/blueprint/bricks') return this.json(200, { outcome: { kind: 'applied' }, revision: 9 });
    if (method === 'DELETE' && /^\/blueprint\/bricks\/[^/]+$/.test(route)) return this.json(200, { revision: 9 });
    if (method === 'PUT' && route === '/blueprint/layers') return this.json(200, { revision: 9 });
    if (method === 'PUT' && route === '/config') {
      // Mirror `BricksService.updateConfig`: shallow-merge the top-level sections that are objects,
      // so a `{ write_guard: { enabled } }` patch keeps `allow_paths` and every other section.
      const patch = (body ?? {}) as Record<string, unknown>;
      const current = this.state.config;
      if (current === null) {
        return this.json(409, { ok: false, code: 'NOT_INITIALIZED', message: 'not initialized', details: {} });
      }
      const mergeBlock = <T extends object>(base: T, incoming: unknown): T =>
        typeof incoming === 'object' && incoming !== null ? { ...base, ...(incoming as Partial<T>) } : base;
      const next = {
        ...current,
        ...(typeof patch['edit_mode'] === 'string' ? { edit_mode: patch['edit_mode'] } : {}),
        write_guard: mergeBlock(current.write_guard, patch['write_guard']),
        supervisor: mergeBlock(current.supervisor, patch['supervisor']),
        registry: mergeBlock(current.registry, patch['registry']),
        integration: mergeBlock(current.integration, patch['integration']),
      };
      this.state = { ...this.state, config: next };
      return this.json(200, { config: next });
    }

    return this.json(404, { ok: false, code: 'ROUTE_NOT_FOUND', message: `Unknown route ${route}`, details: {} });
  }
}

function emptyBinding(): { workspace_id: null; supervisor_session_id: null; write_guard_unlocked_until: null; write_guard_unlocked_by: null } {
  return {
    workspace_id: null,
    supervisor_session_id: null,
    write_guard_unlocked_until: null,
    write_guard_unlocked_by: null,
  };
}

/** Build an API + store pair wired to a mock host (the usual test setup). */
export function createMockClient(options: MockHostOptions = {}): {
  readonly host: MockHost;
  readonly api: BricksApi;
  readonly store: BricksStore;
  readonly t: ReturnType<typeof createTranslatorFor>;
  readonly setLocale: (locale: Locale) => void;
} {
  const host = new MockHost(options);
  const api = new BricksApi({
    workspace: '/mock/root',
    fetchImpl: host.fetch,
    eventSourceFactory: host.eventSourceFactory,
  });
  const store = new BricksStore(api);
  let locale: Locale = 'zh';
  const t = ((key: string, params?: Readonly<Record<string, string | number>>) => createTranslatorFor(locale)(key, params)) as ReturnType<typeof createTranslatorFor>;
  return {
    host,
    api,
    store,
    t,
    setLocale: (next: Locale) => {
      locale = next;
    },
  };
}

/** Render a React element to static markup (real components, no DOM). */
export function render(element: React.ReactElement): string {
  return renderToStaticMarkup(element);
}

/** Extract the value of one attribute from the first matching `data-testid` element's opening tag. */
export function attrOf(markup: string, testId: string, attribute: string): string | null {
  const index = markup.indexOf(`data-testid="${testId}"`);
  if (index === -1) return null;
  const tagStart = markup.lastIndexOf('<', index);
  const tagEnd = markup.indexOf('>', tagStart);
  const tag = markup.slice(tagStart, tagEnd);
  const match = new RegExp(`${attribute}="([^"]*)"`).exec(tag);
  return match === null ? null : match[1]!;
}

/** Count occurrences of a `data-testid="<id>"` marker. */
export function countTestId(markup: string, testId: string): number {
  return markup.split(`data-testid="${testId}"`).length - 1;
}

/** Ordered list of the `data-level` attributes of layer bands, in DOM order. */
export function bandLevels(markup: string): readonly string[] {
  return [...markup.matchAll(/data-testid="layer-band-[^"]*" data-level="(\d+)"/g)].map((match) => match[1]!);
}

/**
 * Every element in `markup` whose inline `style` clips its own content — `overflow: auto|scroll|hidden`,
 * or *any* `max-height`. g-016/N-1 needs exactly this: a danger line that lives inside such an element
 * can be scrolled out of sight, so "is it rendered?" is not the same question as "is it visible?".
 *
 * Returned as `{ testId, tag }`; an element with no `data-testid` gets `null` (still a clipper).
 */
export function clippingRegions(markup: string): Array<{ readonly testId: string | null; readonly tag: string }> {
  const out: Array<{ testId: string | null; tag: string }> = [];
  for (const match of markup.matchAll(/<([a-z][^\s>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = match[2] ?? '';
    const style = /\bstyle="([^"]*)"/.exec(attrs)?.[1] ?? '';
    const clipped = /overflow(-y)?\s*:\s*(auto|scroll|hidden)/.test(style) || /max-height\s*:/.test(style);
    if (!clipped) continue;
    out.push({ testId: /\bdata-testid="([^"]*)"/.exec(attrs)?.[1] ?? null, tag: match[0] });
  }
  return out;
}

/**
 * Is the element carrying `data-testid="<testId>"` rendered **outside** every clipping region?
 *
 * This is the structural form of N-1's "the danger must not be clipped". For each clipping element, the
 * target's position is compared with that element's own mutable range — `[end of open tag, start of its
 * closing tag)`. Being inside any such range means the reader could have to scroll to find it.
 *
 * The markup this component emits has no nested clipping containers; the N-1 test asserts that, so the
 * "first closing tag of the same name" scan below cannot be fooled by nesting.
 */
export function outsideClippingRegions(markup: string, testId: string): boolean {
  const target = markup.indexOf(`data-testid="${testId}"`);
  if (target === -1) return false;
  for (const match of markup.matchAll(/<([a-z][^\s>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = match[2] ?? '';
    const style = /\bstyle="([^"]*)"/.exec(attrs)?.[1] ?? '';
    if (!/overflow(-y)?\s*:\s*(auto|scroll|hidden)/.test(style) && !/max-height\s*:/.test(style)) continue;
    const openEnd = (match.index ?? 0) + match[0].length;
    if (target < openEnd) continue;
    const closeAt = markup.indexOf(`</${match[1]!}>`, openEnd);
    if (closeAt !== -1 && target < closeAt) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const layers: readonly Layer[] = [
  { id: 'foundation', level: 0, title: '基础层' },
  { id: 'core', level: 1, title: '核心领域层' },
  { id: 'application', level: 2, title: '应用入口层' },
];

const bricks: readonly Brick[] = [
  { id: 'audit-logger', title: '通用审计日志', layer: 'foundation', kind: 'external-published', version: '1.4.0', status: 'published' },
  { id: 'config-store', title: '配置中心', layer: 'foundation', kind: 'local', path: 'bricks/config-store', version: '0.1.0', status: 'scaffolded' },
  { id: 'auth-core', title: '认证核心', layer: 'core', kind: 'local', path: 'bricks/auth-core', version: '0.3.1', status: 'ready' },
  { id: 'api-gateway', title: 'API 网关', layer: 'application', kind: 'local', path: 'bricks/api-gateway', version: '0.2.0', status: 'drifted' },
];

const siblings: readonly Sibling[] = [
  {
    id: 'billing-system',
    title: '计费系统',
    kind: 'external-system',
    protocol: 'http',
    endpoint_env: 'BILLING_URL',
    mock: { strategy: 'local-server', path: 'mocks/billing-system', start_cmd: 'node server.js' },
  },
  // A sibling with **no mock**: the UI must not show it as "Mock failed".
  { id: 'sms-gateway', title: '短信网关', kind: 'external-system', protocol: 'http', endpoint_env: 'SMS_URL' },
];

const contracts: readonly Contract[] = [
  { id: 'audit-api', provider: 'audit-logger', version: '1.0.0', kind: 'http', spec_path: 'contracts/audit.yaml', status: 'frozen', spec_hash: 'sha256:aaaa' },
  { id: 'auth-api', provider: 'auth-core', version: '1.0.0', kind: 'http', spec_path: 'contracts/auth.yaml', status: 'frozen', spec_hash: 'sha256:bbbb' },
];

const edges: readonly Edge[] = [
  { id: 'e1', from: 'auth-core', to: 'audit-logger', contract_id: 'audit-api', version_range: '^1.0.0' },
  { id: 'e2', from: 'api-gateway', to: 'auth-core', contract_id: 'auth-api', version_range: '^1.0.0' },
  { id: 'e3', from: 'api-gateway', to: 'billing-system', contract_id: 'billing-api', version_range: '^2.0.0' },
];

export function blueprintFixture(overrides: Partial<Blueprint> = {}): Blueprint {
  return {
    schema_version: 1,
    revision: 7,
    structure: { id: 'acme-platform', title: 'Acme 平台', version: '0.1.0' },
    layers,
    bricks,
    siblings,
    contracts,
    edges,
    ...overrides,
  };
}

/** A blueprint with **zero** siblings (the optionality rule). */
export function blueprintWithoutSiblings(): Blueprint {
  return blueprintFixture({ siblings: [], edges: edges.filter((edge) => edge.to !== 'billing-system') });
}

export function proposalFixture(overrides: Partial<Proposal> = {}): Proposal {
  return {
    schema_version: 1,
    id: 'prop-0001',
    status: 'pending',
    edit_mode: 'proposal-on-breaking',
    base_revision: 7,
    created_at: '2026-01-01T00:00:00Z',
    created_by: { kind: 'master' },
    updated_at: '2026-01-01T00:00:00Z',
    title: '拆分认证核心',
    note: '把令牌签发拆成独立砖块',
    blueprint: blueprintFixture(),
    preview: { diff: {}, driftedBrickIds: ['api-gateway'], invalidatedSiblingMocks: [] },
    ...overrides,
  };
}

/**
 * The **real** `prop-0001` diff from `cobalt-next` (g-016), transcribed verbatim.
 *
 * Copied from `.dsh-brick-project/.dsh-bricks/.dsh-brick/proposals/prop-0001.json` rather than invented: the whole
 * g-016 defect is that this exact payload was written by the Master and never displayed, so a fixture
 * that merely "looks like" a diff would not have caught it. Keep this byte-faithful; if core's shape
 * changes, this fixture should fail loudly.
 *
 * The narrowing single change is also the honest hard case: ONE destructive change and nothing else.
 */
export const cobaltProposalDiff = {
  fromRevision: 30,
  toRevision: 31,
  changes: [
    { kind: 'brick_modified', entityId: 'cobalt-telemetry', fields: ['layer'], destructive: true, reason: 'architectural boundary changed (layer)' },
  ],
  destructive: true,
  destructiveChanges: [
    { kind: 'brick_modified', entityId: 'cobalt-telemetry', fields: ['layer'], destructive: true, reason: 'architectural boundary changed (layer)' },
  ],
  addedBrickIds: [],
  removedBrickIds: [],
  modifiedBrickIds: ['cobalt-telemetry'],
  addedSiblingIds: [],
  removedSiblingIds: [],
  modifiedSiblingIds: [],
  addedEdgeIds: [],
  removedEdgeIds: [],
  modifiedEdgeIds: [],
  addedLayerIds: [],
  removedLayerIds: [],
  modifiedLayerIds: [],
  addedContractIds: [],
  removedContractIds: [],
  modifiedContractIds: [],
  breakingContractIds: [],
  affectedBrickIds: [],
} as const;

/** A pending proposal carrying the real cobalt-next diff, plus a non-destructive extra for variety. */
export function cobaltProposalFixture(overrides: Partial<Proposal> = {}): Proposal {
  return proposalFixture({
    id: 'prop-0001',
    title: 'Upsert brick cobalt-telemetry',
    base_revision: 30,
    // No `note`: this is exactly the real payload — `brick_propose_changes` note is optional.
    note: undefined,
    preview: { diff: cobaltProposalDiff, driftedBrickIds: [], invalidatedSiblingMocks: [] },
    ...overrides,
  });
}

export const translations = {
  zh: createTranslatorFor('zh'),
  en: createTranslatorFor('en'),
};
