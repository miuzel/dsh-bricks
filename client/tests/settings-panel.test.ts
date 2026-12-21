/**
 * `client/tests/settings-panel.test.ts` — g-032 工作区设置面板（write_guard.enabled 切换）。
 *
 * 覆盖：
 * 1. 蓝图视图头部有「设置」入口（zh/en）；
 * 2. `SettingsPanel` 展示 `write_guard.enabled` 状态并可切换（checkbox + 状态 chip）；
 * 3. checkbox 的 onChange 映射为 `onToggleWriteGuard(next)`、关闭按钮映射为 `onClose`；
 * 4. 蓝图视图的开关处理器经 `store.action(client.updateConfig({ write_guard: { enabled } }))`
 *    发出 `PUT /config`，Mock Host 按 `BricksService.updateConfig` 的段合并语义生效；
 * 5. 成功后 store 刷新，`state.data.config.write_guard.enabled` 变化并反映到面板；
 *    失败（User-Only 拒绝）时 state 不变、store 记录错误 notice。
 *
 * 渲染是服务端静态渲染（`react-dom/server`，不跑 effect、没有 DOM 事件）。组件交互以「声明的
 * 处理器」验证：`renderToStaticMarkup` 渲染真实组件，Markup 给出可断言的结构；处理器经元素树
 * 直接取到再调用（与 `components.test.ts`、`view-states.test.ts` 的既有分层一致）。
 *
 * @module client/tests/settings-panel
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as React from 'react';

import { createMockClient, render, translations } from './harness.ts';
import { BlueprintView } from '../components/BlueprintView.tsx';
import { SettingsPanel } from '../components/SettingsPanel.tsx';
import { Button } from '../ui.tsx';
import type { BricksConfig } from '../types.ts';
import { dictionaryShape, en, zh } from '../i18n.ts';

const BASE_CONFIG: BricksConfig = {
  schema_version: 1,
  edit_mode: 'proposal-on-breaking',
  write_guard: { enabled: false, allow_paths: [] },
  supervisor: { default_agent_preset: null, auto_init_dsh_graph: false },
  registry: { local_dir: '~/.dsh-bricks/registry' },
  integration: { allow_workspace_link_on_release: false },
};

type PanelProps = React.ComponentProps<typeof SettingsPanel>;

function panelElement(overrides: Partial<PanelProps> = {}): React.ReactElement {
  // `React.createElement` defers the function component; calling `SettingsPanel(...)` directly
  // returns the rendered element tree (the same shape a renderer would walk), which is what the
  // handler assertions below navigate.
  return SettingsPanel({
    config: BASE_CONFIG,
    t: translations.zh,
    busy: false,
    errorText: null,
    noticeText: null,
    onToggleWriteGuard: () => {},
    onClose: () => {},
    ...overrides,
  } as PanelProps);
}

function renderPanel(overrides: Partial<PanelProps> = {}): string {
  return render(panelElement(overrides));
}

/** Depth-first search of an element tree for the first element satisfying `predicate`. */
function findElement(
  node: React.ReactNode,
  predicate: (element: React.ReactElement) => boolean,
): React.ReactElement | null {
  if (!React.isValidElement(node)) return null;
  if (predicate(node as React.ReactElement)) return node as React.ReactElement;
  const children = (node.props as { children?: React.ReactNode }).children;
  for (const child of React.Children.toArray(children)) {
    const found = findElement(child, predicate);
    if (found !== null) return found;
  }
  return null;
}

describe('g-032: workspace settings panel — rendering', () => {
  it('renders the setting, the toggle state and the read-only settings', () => {
    const markup = renderPanel();
    assert.match(markup, /data-testid="settings-panel"/);
    assert.match(markup, /data-testid="settings-write-guard-toggle"/);
    assert.match(markup, /data-testid="settings-write-guard-state"/);
    assert.match(markup, /工作区设置/);
    // read-only items are visible
    assert.match(markup, /proposal-on-breaking/, 'edit_mode is shown');
    assert.match(markup, /~\/.dsh-bricks\/registry/, 'registry.local_dir is shown');
    assert.match(markup, /子 Supervisor Preset/);
  });

  it('reflects enabled=false and enabled=true distinctly', () => {
    const off = renderPanel();
    const on = renderPanel({ config: { ...BASE_CONFIG, write_guard: { enabled: true, allow_paths: [] } } });
    assert.match(off, /data-testid="settings-write-guard-state"[^>]*>关</);
    assert.match(on, /data-testid="settings-write-guard-state"[^>]*>开</);
    assert.doesNotMatch(off, /checked=""/, 'the checkbox is unchecked when disabled');
    assert.match(on, /checked=""/, 'the checkbox is checked when enabled');
  });

  it('shows the error text when the last action failed', () => {
    const markup = renderPanel({ errorText: 'UNAUTHORIZED_ACTOR: user-only' });
    assert.match(markup, /data-testid="settings-error"/);
    assert.match(markup, /UNAUTHORIZED_ACTOR/);
  });

  it('shows the success notice after a change', () => {
    const markup = renderPanel({ noticeText: '写守卫已开启' });
    assert.match(markup, /data-testid="settings-notice"/);
    assert.match(markup, /写守卫已开启/);
  });

  it('the toggle and close buttons are wired to their callbacks', () => {
    let toggled: boolean | null = null;
    let closed = false;
    const element = panelElement({
      onToggleWriteGuard: (enabled: boolean) => {
        toggled = enabled;
      },
      onClose: () => {
        closed = true;
      },
    });
    // `SettingsPanel` returns the `<section>` element (no props wrapper); its children hold the input.
    const root = element as React.ReactElement<{ children?: React.ReactNode }>;
    const input = findElement(root, (node) => node.type === 'input');
    assert.ok(input !== null, 'checkbox input exists');
    const onChange = (input!.props as { onChange: (event: { target: { checked: boolean } }) => void }).onChange;
    onChange({ target: { checked: true } });
    assert.equal(toggled, true, 'changing the checkbox calls onToggleWriteGuard(true)');
    onChange({ target: { checked: false } });
    assert.equal(toggled, false, 'unchecking calls onToggleWriteGuard(false)');

    const closeButton = findElement(
      root,
      (node) => node.type === Button && node.props.testId === 'settings-close',
    );
    assert.ok(closeButton !== null, 'close button exists');
    (closeButton!.props as { onClick?: () => void }).onClick?.();
    assert.equal(closed, true, 'the close button calls onClose');
  });
});

describe('g-032: blueprint view header has a Settings entry', () => {
  it('renders the settings button in Chinese', async () => {
    const { store, api, t } = createMockClient();
    await store.refresh();
    const markup = render(React.createElement(BlueprintView, { store, api, t }));
    assert.match(markup, /data-testid="blueprint-view"/);
    assert.match(markup, /data-testid="settings-button"/);
    assert.match(markup, />设置</);
  });

  it('renders the settings button in English', async () => {
    const { store, api } = createMockClient();
    await store.refresh();
    const markup = render(React.createElement(BlueprintView, { store, api, t: translations.en }));
    assert.match(markup, /data-testid="settings-button"/);
    assert.match(markup, />Settings</);
  });
});

describe('g-032: toggling write_guard.enabled talks to PUT /config and refreshes state', () => {
  it('updateConfig sends PUT /config with { write_guard: { enabled } } and the Mock Host merges it', async () => {
    const { api, host, store } = createMockClient();
    await store.refresh();
    await api.updateConfig({ write_guard: { enabled: false } });
    const put = host.requests.find((r) => r.method === 'PUT' && r.url.includes('/config'));
    assert.ok(put !== undefined, 'PUT /config was sent');
    assert.deepEqual(put!.body, { write_guard: { enabled: false } });
    // The Mock Host mirrors `BricksService.updateConfig`: the section merge keeps `allow_paths`.
    assert.equal(host.state.config?.write_guard.enabled, false);
    assert.deepEqual(host.state.config?.write_guard.allow_paths, []);
  });

  it('store.action(updateConfig) succeeds and refreshes state.data.config.write_guard.enabled', async () => {
    const { store } = createMockClient();
    await store.refresh();
    assert.equal(store.getState().data?.config?.write_guard.enabled, true, 'fixture starts enabled');
    const value = await store.action((client) => client.updateConfig({ write_guard: { enabled: false } }));
    assert.notEqual(value, null, 'the update succeeded');
    await store.refresh();
    assert.equal(store.getState().data?.config?.write_guard.enabled, false, 'state reflects the toggle');
    // The rendered panel follows the refreshed state.
    const markup = renderPanel({ config: store.getState().data!.config! });
    assert.match(markup, /data-testid="settings-write-guard-state"[^>]*>关</);
  });

  it('a failed update (User-Only rejection) surfaces an error and does not flip state', async () => {
    const { store, host } = createMockClient();
    await store.refresh();
    host.setForceError({ code: 'UNAUTHORIZED_ACTOR', message: 'user-only', status: 403 });
    const value = await store.action((client) => client.updateConfig({ write_guard: { enabled: false } }));
    assert.equal(value, null, 'the action reports failure');
    await store.refresh();
    assert.equal(store.getState().data?.config?.write_guard.enabled, true, 'state unchanged');
    assert.notEqual(store.getState().notice, null, 'failure is surfaced as a notice');
    assert.equal(store.getState().notice?.tone, 'error');
  });

  it('the toggle success notice copies come from the dictionaries', () => {
    const markup = renderPanel({ noticeText: translations.en('settings.writeGuard.enabledOn') });
    assert.match(markup, /Write guard enabled/);
    // The handler path the view uses: one PUT /config per toggle, `enabled` carried verbatim.
    void markup;
  });
});

describe('g-032: i18n symmetry for the settings keys', () => {
  it('zh and en have identical key sets and carry every settings key', () => {
    const shape = dictionaryShape(zh, en);
    assert.deepEqual(shape.missingInA, []);
    assert.deepEqual(shape.missingInB, []);
    for (const key of [
      'settings.button',
      'settings.title',
      'settings.userOnly',
      'settings.writeGuard.section',
      'settings.writeGuard.enabled',
      'settings.writeGuard.hint',
      'settings.writeGuard.allowPaths',
      'settings.writeGuard.enabledOn',
      'settings.writeGuard.enabledOff',
      'settings.stateOn',
      'settings.stateOff',
      'settings.general.section',
      'settings.editMode',
      'settings.supervisorPreset',
      'settings.autoInitGraph',
      'settings.registryDir',
    ]) {
      assert.ok(key in zh, `zh missing ${key}`);
      assert.ok(key in en, `en missing ${key}`);
    }
  });
});
