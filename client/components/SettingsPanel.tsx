/**
 * `client/components/SettingsPanel.tsx` — brick 插件工作区设置面板（g-032）。
 *
 * 打开自蓝图视图头部的「设置」按钮。展示并切换 `write_guard.enabled`（User-Only：经既有
 * `PUT /config` 写入，切换成功后由 store 重新拉取 `GET /state`，UI 从
 * `data.config.write_guard.enabled` 反映），并只读展示其余相关配置项。
 *
 * 组件是纯 props（不自己发请求）：`BlueprintView` 拥有 store/API 与错误态，本组件只渲染。
 *
 * @module components/SettingsPanel
 */

import * as React from 'react';
import type { TranslateFn } from '../i18n.ts';
import type { BricksConfig } from '../types.ts';
import { Button, Chip, Field, Notice, Section } from '../ui.tsx';
import { FONT, RADIUS, SPACE, TOKENS } from '../theme.ts';

export interface SettingsPanelProps {
  readonly config: BricksConfig;
  /** 面板打开后首次渲染时用于聚焦的 id（可选，静态服务端渲染不会用到）。 */
  readonly t: TranslateFn;
  readonly busy: boolean;
  readonly errorText: string | null;
  readonly noticeText: string | null;
  readonly onToggleWriteGuard: (enabled: boolean) => void;
  readonly onClose: () => void;
}

export function SettingsPanel(props: SettingsPanelProps): React.ReactElement {
  const { config, t } = props;
  const writeGuard = config.write_guard;
  const enabled = writeGuard.enabled;
  const allowPaths = writeGuard.allow_paths ?? [];

  return React.createElement(
    'section',
    {
      'data-testid': 'settings-panel',
      'aria-label': t('settings.title'),
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: SPACE.md,
        padding: SPACE.md,
        border: `1px solid ${TOKENS.borderL2}`,
        borderRadius: RADIUS.md,
        background: TOKENS.bgLayer1,
      },
    },
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: SPACE.sm } },
      React.createElement('strong', { style: { fontSize: FONT.body } }, t('settings.title')),
      React.createElement(Chip, { tone: 'neutral', testId: 'settings-user-only' }, t('settings.userOnly')),
      React.createElement('span', { style: { flex: '1 1 auto' } }),
      React.createElement(Button, { onClick: props.onClose, testId: 'settings-close' }, t('common.close')),
    ),
    props.errorText !== null
      ? React.createElement(Notice, { tone: 'error', testId: 'settings-error' }, props.errorText)
      : null,
    props.noticeText !== null
      ? React.createElement(Notice, { tone: 'success', testId: 'settings-notice' }, props.noticeText)
      : null,
    React.createElement(
      Section,
      { title: t('settings.writeGuard.section'), testId: 'settings-write-guard' },
      React.createElement(
        'label',
        {
          style: { display: 'flex', alignItems: 'center', gap: SPACE.sm, fontSize: FONT.body, cursor: 'pointer' },
        },
        React.createElement('input', {
          type: 'checkbox',
          'data-testid': 'settings-write-guard-toggle',
          checked: enabled,
          'aria-checked': enabled,
          disabled: props.busy,
          onChange: (event: { target: { checked: boolean } }) => props.onToggleWriteGuard(event.target.checked),
        }),
        React.createElement('span', null, t('settings.writeGuard.enabled')),
        React.createElement(
          Chip,
          { tone: enabled ? 'success' : 'neutral', testId: 'settings-write-guard-state' },
          enabled ? t('settings.stateOn') : t('settings.stateOff'),
        ),
      ),
      React.createElement(
        'p',
        { style: { margin: 0, fontSize: FONT.small, color: TOKENS.labelTertiary } },
        t('settings.writeGuard.hint'),
      ),
      React.createElement(Field, {
        label: t('settings.writeGuard.allowPaths'),
        value: allowPaths.length === 0 ? t('common.none') : allowPaths.join(', '),
      }),
    ),
    React.createElement(
      Section,
      { title: t('settings.general.section'), testId: 'settings-general' },
      React.createElement(Field, { label: t('settings.editMode'), value: config.edit_mode }),
      React.createElement(Field, {
        label: t('settings.supervisorPreset'),
        value: config.supervisor.default_agent_preset ?? t('common.none'),
      }),
      React.createElement(Field, {
        label: t('settings.autoInitGraph'),
        value: config.supervisor.auto_init_dsh_graph ? t('settings.stateOn') : t('settings.stateOff'),
      }),
      React.createElement(Field, { label: t('settings.registryDir'), value: config.registry.local_dir }),
    ),
  );
}
