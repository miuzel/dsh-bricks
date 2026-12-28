/**
 * `client/tests/about-version.browser.tsx` — real-DOM interaction probe for g-038, run in a child
 * process by `about-version.test.ts` with a minimal fake `document` / `window`.
 *
 * Why a probe: the rest of the client suite is `react-dom/server` (no effects, no events). The
 * About popover's contract — Esc, outside mousedown, inside-link mousedown, trigger re-click, and
 * "at most one popover" — only exists once React mount effects and host listeners run, so this
 * script mounts the **real** `BlueprintView` with `react-dom/client` against a tiny fake DOM,
 * drives it with `act()`, and prints one JSON result line. No version literal lives here.
 *
 * @module client/tests/about-version.browser
 */

import { createRequire } from 'node:module';
import * as React from 'react';

import { createMockClient, translations } from './harness.ts';
import { BlueprintView } from '../components/BlueprintView.tsx';

class FakeNode {
  nodeType: number;
  private _nodeValue: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attributes: Record<string, string> = {};
  _listeners: Record<string, ((event: unknown) => void)[]> = {};
  tagName: string;
  private _style: Record<string, string> = {};

  constructor(nodeType: number, nodeValue: string, doc: FakeDocument, tagName = '') {
    this.nodeType = nodeType;
    this._nodeValue = nodeValue;
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
  }

  get children(): FakeNode[] {
    return this.childNodes.filter((child) => child.nodeType === 1);
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (this.parentNode === null) return null;
    const list = this.parentNode.childNodes;
    return list[list.indexOf(this) + 1] ?? null;
  }

  get nodeName(): string {
    if (this.nodeType === 1) return this.tagName;
    if (this.nodeType === 3) return '#text';
    if (this.nodeType === 8) return '#comment';
    return '#document';
  }

  get nodeValue(): string {
    return this._nodeValue;
  }

  set nodeValue(value: string) {
    this._nodeValue = value;
    if (this.nodeType === 3) this.textContent = value;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this._nodeValue;
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.childNodes = [];
    if (value !== '') this.appendChild(new FakeNode(3, value, this.ownerDocument));
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeNode, before: FakeNode | null): FakeNode {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (before === null) {
      this.childNodes.push(child);
    } else {
      const index = this.childNodes.indexOf(before);
      this.childNodes.splice(index === -1 ? this.childNodes.length : index, 0, child);
    }
    return child;
  }

  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  contains(other: FakeNode | null): boolean {
    let current = other;
    while (current !== null) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this._listeners[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this._listeners[type];
    if (list === undefined) return;
    const index = list.indexOf(listener);
    if (index !== -1) list.splice(index, 1);
  }

  dispatchEvent(event: { type: string; target?: unknown; bubbles?: boolean }): boolean {
    event.target ??= this;
    for (const listener of [...(this._listeners[event.type] ?? [])]) listener(event);
    if (event.bubbles === true && this.parentNode !== null) this.parentNode.dispatchEvent(event);
    return true;
  }

  getBoundingClientRect(): { left: number; top: number; bottom: number; right: number; width: number; height: number } {
    return { left: 400, top: 500, bottom: 530, right: 460, width: 60, height: 30 };
  }

  get style(): Record<string, string> {
    return this._style;
  }

  set style(value: Record<string, string>) {
    this._style = value;
  }
}

/** Patch a fake-node property onto `prototype` only when React would define/read it. */
function defineAccessor(name: string, onSet?: (value: unknown) => void): void {
  Object.defineProperty(FakeNode.prototype, name, {
    configurable: true,
    get(this: FakeNode): unknown {
      return this.attributes[name] ?? '';
    },
    set(this: FakeNode, value: unknown): void {
      onSet?.(value);
      if (value === null || value === undefined || value === '') {
        delete this.attributes[name];
      } else {
        this.attributes[name] = String(value);
      }
    },
  });
}

for (const name of [
  'id', 'className', 'href', 'title', 'ariaLabel', 'ariaDescribedby', 'ariaExpanded', 'ariaControls',
  'ariaHasPopup', 'dataTestid', 'role', 'type', 'src', 'alt', 'htmlFor', 'tabIndex', 'disabled',
]) {
  const attribute = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  // JSX prop names map to these DOM property spellings; `ariaLabel` → `aria-label`, etc.
  Object.defineProperty(FakeNode.prototype, name, {
    configurable: true,
    get(this: FakeNode): unknown {
      if (name === 'className') return this.attributes['class'] ?? '';
      if (name === 'ariaLabel') return this.attributes['aria-label'] ?? '';
      if (name === 'ariaExpanded') return this.attributes['aria-expanded'] ?? '';
      if (name === 'ariaControls') return this.attributes['aria-controls'] ?? '';
      if (name === 'ariaHasPopup') return this.attributes['aria-haspopup'] ?? '';
      if (name === 'dataTestid') return this.attributes['data-testid'] ?? '';
      return this.attributes[name] ?? '';
    },
    set(this: FakeNode, value: unknown): void {
      const key = name === 'className' ? 'class'
        : name === 'ariaLabel' ? 'aria-label'
          : name === 'ariaExpanded' ? 'aria-expanded'
            : name === 'ariaControls' ? 'aria-controls'
              : name === 'ariaHasPopup' ? 'aria-haspopup'
                : name === 'dataTestid' ? 'data-testid'
                  : attribute;
      if (value === null || value === undefined || value === '') {
        delete this.attributes[key];
      } else {
        this.attributes[key] = String(value);
      }
    },
  });
}

class FakeDocument extends FakeNode {
  documentElement: FakeNode;
  head: FakeNode;
  body: FakeNode;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument, '#document');
    this.ownerDocument = this;
    this.documentElement = new FakeNode(1, '', this, 'html');
    this.head = new FakeNode(1, '', this, 'head');
    this.body = new FakeNode(1, '', this, 'body');
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeNode {
    return new FakeNode(1, '', this, tag);
  }

  createElementNS(_ns: string, tag: string): FakeNode {
    return new FakeNode(1, '', this, tag);
  }

  createTextNode(text: string): FakeNode {
    return new FakeNode(3, text, this);
  }

  createComment(text: string): FakeNode {
    return new FakeNode(8, text, this, '');
  }

  querySelector(): null {
    return null;
  }

  querySelectorAll(): FakeNode[] {
    return [];
  }
}

async function main(): Promise<void> {
  const doc = new FakeDocument();
  const win = {
    document: doc,
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const globalObject = globalThis as Record<string, unknown>;
  class FakeHTMLIFrameElement {}
  (win as Record<string, unknown>)['HTMLIFrameElement'] = FakeHTMLIFrameElement;
  globalObject['window'] = win;
  globalObject['document'] = doc;
  globalObject['IS_REACT_ACT_ENVIRONMENT'] = true;

  const nodeRequire = createRequire(import.meta.url);
  const { act } = (await import('react')) as { act: (fn: () => void | Promise<void>) => void | Promise<void> };
  const { createRoot } = nodeRequire('react-dom/client') as {
    createRoot(container: FakeNode): { render(element: React.ReactElement): void; unmount(): void };
  };

  const { store, api } = createMockClient();
  await store.refresh();

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(BlueprintView, {
        store,
        api,
        t: translations.zh,
        host: 'conversation',
      }),
    );
  });

  const find = (testId: string): FakeNode | null => {
    const walk = (node: FakeNode): FakeNode | null => {
      if (node.nodeType === 1 && node.attributes['data-testid'] === testId) return node;
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found !== null) return found;
      }
      return null;
    };
    return walk(container);
  };
  const trigger = (): FakeNode => {
    const el = find('about-version-trigger');
    if (el === null) throw new Error('about-version-trigger not found');
    return el;
  };
  const popover = (): FakeNode | null => find('about-popover');
  const countPopovers = (): number => {
    let count = 0;
    const walk = (node: FakeNode): void => {
      if (node.attributes['data-testid'] === 'about-popover') count += 1;
      for (const child of node.childNodes) walk(child);
    };
    walk(container);
    return count;
  };
  const click = async (target: FakeNode): Promise<void> => {
    await act(async () => {
      target.dispatchEvent({ type: 'click', bubbles: true, target });
    });
  };
  const mousedown = async (target: FakeNode): Promise<void> => {
    await act(async () => {
      target.dispatchEvent({ type: 'mousedown', bubbles: true, target });
    });
  };
  const keydown = async (key: string): Promise<void> => {
    await act(async () => {
      doc.dispatchEvent({ type: 'keydown', key, target: doc });
    });
  };

  const output: Record<string, unknown> = {};
  output['initialOpen'] = popover() !== null;
  await click(trigger());
  output['afterOpen'] = popover() !== null;
  output['popoverCountWhileOpen'] = countPopovers();
  output['popoverRole'] = popover()?.attributes['role'] ?? null;
  output['popoverId'] = popover()?.attributes['id'] ?? null;
  output['triggerControls'] = trigger().attributes['aria-controls'] ?? null;

  await keydown('Escape');
  output['afterEsc'] = popover() !== null;

  await click(trigger());
  output['afterReopen'] = popover() !== null;
  const view = find('blueprint-view');
  await mousedown(view!);
  output['afterOutsideDown'] = popover() !== null;

  await click(trigger());
  output['afterReopenForLink'] = popover() !== null;
  const repoLink = find('about-repo-link');
  await mousedown(repoLink!);
  output['afterInsideLinkDown'] = popover() !== null;

  await click(trigger());
  output['afterTriggerClick'] = popover() !== null;

  process.stdout.write(JSON.stringify(output) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exitCode = 1;
});
