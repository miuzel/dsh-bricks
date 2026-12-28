/**
 * `client/tests/about-version.test.ts` — g-038: version trigger + About popover.
 *
 * Covers: the header renders the `v{PLUGIN_VERSION}` trigger, the single source of the version,
 * the popover content and its three external links (target/rel), placement (flip + clamp),
 * Esc / outside-click / re-click close wiring, aria roles/ids, no native `title`, i18n zh/en key
 * symmetry, and the source-level "no version literal in components/tests" guard.
 *
 * The real DOM interaction runs through a minimal fake DOM in a child process (the entry file
 * `about-version.browser.tsx`); the parent asserts only its JSON result, so the test file stays
 * free of any version literal.
 *
 * @module client/tests/about-version
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as React from 'react';

import { attrOf, createMockClient, render, translations } from './harness.ts';
import { BlueprintView } from '../components/BlueprintView.tsx';
import {
  ABOUT_ISSUE_URL,
  ABOUT_POPOVER_EDGE,
  ABOUT_POPOVER_GAP,
  ABOUT_POPOVER_ID,
  ABOUT_POPOVER_MIN_HEIGHT,
  ABOUT_POPOVER_WIDTH,
  ABOUT_REPO_URL,
  aboutPopoverPlacement,
} from '../components/AboutVersion.tsx';
import { PLUGIN_VERSION } from '../constants.ts';
import { dictionaryShape, en, zh } from '../i18n.ts';

const EXPECTED_VERSION = (JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string }).version;

/** SSR render (no effects) so the header state is observable before any interaction. */
async function renderView(open: boolean, locale: 'zh' | 'en' = 'zh'): Promise<string> {
  const { store, api } = createMockClient();
  await store.refresh();
  return render(
    React.createElement(BlueprintView, {
      store,
      api,
      t: translations[locale],
      initialAboutOpen: open,
    } as React.ComponentProps<typeof BlueprintView>),
  );
}

describe('g-038: version single source', () => {
  it('PLUGIN_VERSION equals package.json version', () => {
    assert.equal(PLUGIN_VERSION, EXPECTED_VERSION);
  });

  it('no component/i18n source spells the version literal; only client/constants.ts holds it', () => {
    const root = process.cwd();
    const clientDir = join(root, 'client');
    const literal = new RegExp(`['"\`]v${PLUGIN_VERSION.replace(/\./g, '\\.')}['"\`]`);
    const offenders: string[] = [];
    const isComponentOrI18n = (rel: string): boolean =>
      rel === 'client/i18n.ts' || rel.startsWith('client/components/');
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name)) continue;
        const rel = full.slice(root.length + 1).split('\\').join('/');
        if (!isComponentOrI18n(rel)) continue;
        if (literal.test(readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    };
    walk(clientDir);
    assert.deepEqual(offenders, []);
  });
});

describe('g-038: About popover placement', () => {
  it('places above when there is room, clamped horizontally inside the viewport', () => {
    const placed = aboutPopoverPlacement({ left: 400, top: 500, bottom: 530 }, 1000, 800);
    assert.equal(placed.placement, 'above');
    assert.equal(placed.width, ABOUT_POPOVER_WIDTH);
    assert.equal(placed.left, 400);
    assert.equal(placed.top, undefined);
    assert.equal(placed.bottom, 800 - 500 + ABOUT_POPOVER_GAP);
  });

  it('flips below when the space above is too small', () => {
    const placed = aboutPopoverPlacement({ left: 100, top: 100, bottom: 130 }, 1000, 800);
    assert.equal(placed.placement, 'below');
    assert.equal(placed.top, 130 + ABOUT_POPOVER_GAP);
    assert.equal(placed.bottom, undefined);
    // The above rule is exactly the minimum-height threshold.
    const atThreshold = aboutPopoverPlacement(
      { left: 100, top: ABOUT_POPOVER_MIN_HEIGHT + ABOUT_POPOVER_EDGE, bottom: 290 },
      1000,
      800,
    );
    assert.equal(atThreshold.placement, 'above');
    const belowThreshold = aboutPopoverPlacement(
      { left: 100, top: ABOUT_POPOVER_MIN_HEIGHT + ABOUT_POPOVER_EDGE - 1, bottom: 290 },
      1000,
      800,
    );
    assert.equal(belowThreshold.placement, 'below');
  });

  it('clamps to both viewport edges, including when the viewport is narrower than the popover', () => {
    const left = aboutPopoverPlacement({ left: -50, top: 500, bottom: 530 }, 1000, 800);
    assert.equal(left.left, ABOUT_POPOVER_EDGE);
    const right = aboutPopoverPlacement({ left: 980, top: 500, bottom: 530 }, 1000, 800);
    assert.equal(right.left, 1000 - ABOUT_POPOVER_EDGE - ABOUT_POPOVER_WIDTH);
    const narrow = aboutPopoverPlacement({ left: 10, top: 10, bottom: 40 }, 300, 600);
    assert.equal(narrow.width, 300 - ABOUT_POPOVER_EDGE * 2);
    assert.equal(narrow.left, ABOUT_POPOVER_EDGE);
    // The popover never starts at a negative top.
    const topEdge = aboutPopoverPlacement({ left: 10, top: 0, bottom: 30 }, 320, 600);
    assert.ok((topEdge.top ?? 0) >= 0);
  });
});

describe('g-038: About on the real BlueprintView header', () => {
  it('open=false renders the closed trigger before the settings button', async () => {
    const markup = await renderView(false);
    assert.match(markup, /data-testid="blueprint-view"/);
    assert.match(markup, /data-testid="about-version-trigger"/);
    assert.equal(attrOf(markup, 'about-version-trigger', 'aria-expanded'), 'false');
    assert.equal(attrOf(markup, 'about-version-trigger', 'aria-controls'), ABOUT_POPOVER_ID);
    assert.match(markup, /data-testid="about-version"/, 'trigger has a wrapper root');
    assert.match(
      markup,
      /data-testid="about-version-trigger"[\s\S]*data-testid="settings-button"/,
      'version trigger sits left of the settings button',
    );
    assert.doesNotMatch(markup, /data-testid="about-popover"/);
    assert.match(markup, new RegExp(`>v${PLUGIN_VERSION.replace(/\./g, '\\.')}<`));
  });

  it('open=true renders the title, thanks and three external links with target/rel', async () => {
    const markup = await renderView(true);
    assert.match(markup, /data-testid="about-popover"/);
    assert.match(markup, /role="tooltip"/);
    assert.match(markup, new RegExp(`id="${ABOUT_POPOVER_ID}"`));
    assert.equal(attrOf(markup, 'about-version-trigger', 'aria-expanded'), 'true');
    assert.match(markup, new RegExp(`关于 dsh-bricks v${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
    assert.match(markup, /data-testid="about-thanks"/);
    for (const id of ['about-repo-link', 'about-star-link', 'about-issue-link']) {
      const tag = openingTag(markup, id);
      assert.ok(tag !== null, `${id} exists`);
      assert.match(tag!, /target="_blank"/, `${id} opens in a new tab`);
      assert.match(tag!, /rel="noreferrer"/, `${id} rel=noreferrer`);
    }
    assert.ok(openingTag(markup, 'about-repo-link')!.includes(`href="${ABOUT_REPO_URL}"`));
    assert.ok(openingTag(markup, 'about-star-link')!.includes(`href="${ABOUT_REPO_URL}"`));
    assert.ok(openingTag(markup, 'about-issue-link')!.includes(`href="${ABOUT_ISSUE_URL}"`));
    assert.equal(ABOUT_ISSUE_URL, `${ABOUT_REPO_URL}/issues/new`);
  });

  it('an open popover is position:fixed and there is at most one', async () => {
    const markup = await renderView(true);
    assert.equal((markup.match(/data-testid="about-popover"/g) ?? []).length, 1);
    const style = attrOf(markup, 'about-popover', 'style') ?? '';
    assert.match(style, /position:\s*fixed/);
  });

  it('never puts a native title attribute on the trigger or popover', async () => {
    for (const markup of [await renderView(false), await renderView(true)]) {
      for (const id of ['about-version-trigger', 'about-popover']) {
        const tag = openingTag(markup, id);
        if (tag === null) continue;
        assert.doesNotMatch(tag, /\btitle="/, `${id} must not use native title`);
      }
    }
  });

  it('renders English copy in en and uses the version constant', async () => {
    const markup = await renderView(true, 'en');
    assert.match(markup, new RegExp(`About dsh-bricks v${PLUGIN_VERSION.replace(/\./g, '\\.')}`));
    assert.match(markup, /GitHub repository/);
    assert.match(markup, /Open Issue/);
    assert.doesNotMatch(markup, /关于 dsh-bricks/);
  });

});

describe('g-038: About real DOM interaction (fake DOM)', () => {
  it('single popover: open → Esc closes; outside mousedown closes; link mousedown stays inside; re-click toggles', () => {
    const script = join(process.cwd(), 'client', 'tests', 'about-version.browser.tsx');
    const raw = execFileSync(process.execPath, ['--import', './client/tests/tsx-loader.mjs', script], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    const result = JSON.parse(raw.trim().split('\n').pop()!) as Record<string, unknown>;
    assert.deepEqual(result, {
      initialOpen: false,
      afterOpen: true,
      afterEsc: false,
      afterReopen: true,
      afterOutsideDown: false,
      afterReopenForLink: true,
      afterInsideLinkDown: true,
      afterTriggerClick: false,
      popoverCountWhileOpen: 1,
      popoverRole: 'tooltip',
      popoverId: ABOUT_POPOVER_ID,
      triggerControls: ABOUT_POPOVER_ID,
    });
  });
});

describe('g-038: About i18n zh/en symmetry', () => {
  it('zh and en have identical key sets and all about.* keys exist', () => {
    const shape = dictionaryShape(zh, en);
    assert.deepEqual(shape.missingInA, []);
    assert.deepEqual(shape.missingInB, []);
    for (const key of [
      'about.triggerLabel',
      'about.title',
      'about.thanks',
      'about.repoLabel',
      'about.repoUrl',
      'about.star',
      'about.issue',
    ]) {
      assert.ok(key in zh, `zh missing ${key}`);
      assert.ok(key in en, `en missing ${key}`);
    }
  });
});

// -- helpers ---------------------------------------------------------------

function openingTag(markup: string, testId: string): string | null {
  const index = markup.indexOf(`data-testid="${testId}"`);
  if (index === -1) return null;
  const start = markup.lastIndexOf('<', index);
  const end = markup.indexOf('>', start);
  return markup.slice(start, end);
}

function findFirst(
  node: React.ReactNode,
  predicate: (element: React.ReactElement) => boolean,
): React.ReactElement | null {
  for (const child of React.Children.toArray(node)) {
    if (!React.isValidElement(child)) continue;
    if (predicate(child)) return child;
    const element = child as React.ReactElement<{ children?: React.ReactNode }>;
    const found = findFirst(element.props.children, predicate);
    if (found !== null) return found;
  }
  return null;
}
