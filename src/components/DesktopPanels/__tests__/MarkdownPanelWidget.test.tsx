import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkdownPanelWidget } from '../panelWidgets';

const touchDomHost = vi.hoisted(() => vi.fn());
vi.mock('@/domHost/bridge', () => ({ touchDomHost }));

/** A widget whose value goes through a setter, as an extension's DOM widget does. */
function makeWidget(initial: string) {
  const writes: string[] = [];
  let value = initial;
  return {
    writes,
    widget: {
      id: 'w1',
      name: 'text',
      get value() { return value; },
      set value(next: string) { value = next; writes.push(next); },
    },
  };
}

describe('MarkdownPanelWidget', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    touchDomHost.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const doubleTap = async () => {
    const display = container.querySelector('.note-display')!;
    await act(async () => { display.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
  };

  const type = async (text: string) => {
    const textarea = container.querySelector('textarea')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('draws the text as formatted markdown, not as its source', async () => {
    const { widget } = makeWidget('# Setup\n\nUse **two** passes.');
    await act(async () => root.render(<MarkdownPanelWidget widget={widget} itemKey="1" />));

    expect(container.querySelector('.note-markdown h1')?.textContent).toBe('Setup');
    expect(container.querySelector('.note-markdown strong')?.textContent).toBe('two');
    expect(container.textContent).not.toContain('**');
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('edits in a text box on a double tap and writes each change to the widget', async () => {
    const { widget, writes } = makeWidget('first');
    await act(async () => root.render(<MarkdownPanelWidget widget={widget} itemKey="7" />));

    await doubleTap();
    expect(container.querySelector('textarea')?.value).toBe('first');

    await type('first, then *second*');
    expect(writes).toEqual(['first, then *second*']);
    expect(touchDomHost).toHaveBeenCalledWith('7');

    await act(async () => { container.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('.note-markdown em')?.textContent).toBe('second');
  });

  describe('the edit box height', () => {
    const openFrom = async (shownHeight: number, coarse: boolean) => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query.includes('coarse') }));
      const { widget } = makeWidget('one\ntwo');
      await act(async () => root.render(<MarkdownPanelWidget widget={widget} itemKey="1" />));
      Object.defineProperty(container.querySelector('.note-display')!, 'offsetHeight', { configurable: true, value: shownHeight });
      await doubleTap();
      return container.querySelector('textarea')!;
    };
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the height the note was showing at with a mouse', async () => {
      expect((await openFrom(640, false)).style.height).toBe('640px');
    });

    it('stays short on a touch screen, where the keyboard needs the room', async () => {
      const textarea = await openFrom(640, true);
      expect(textarea.style.height).toBe('');
      expect(textarea.rows).toBe(3);
    });
  });

  it('fills its box on the node in the full view, formatted and editable there too', async () => {
    const { widget, writes } = makeWidget('## Steps\n\n- one');
    await act(async () => root.render(<MarkdownPanelWidget widget={widget} itemKey="3" frame={{ position: 'absolute', top: 10, left: 10, width: 400, height: 260 }} />));

    const box = container.querySelector<HTMLElement>('[data-markdown-widget]')!;
    expect(box.style.width).toBe('400px');
    expect(box.style.height).toBe('260px');
    expect(container.querySelector('.note-markdown h2')?.textContent).toBe('Steps');
    expect(container.querySelector('.note-markdown li')?.textContent).toBe('one');

    await doubleTap();
    await type('## Steps\n\n- one\n- two');
    expect(writes).toEqual(['## Steps\n\n- one\n- two']);
    expect(touchDomHost).toHaveBeenCalledWith('3');
  });

  it('stays read-only on a bypassed node', async () => {
    const { widget } = makeWidget('text');
    await act(async () => root.render(<MarkdownPanelWidget widget={widget} itemKey="1" disabled />));
    await doubleTap();
    expect(container.querySelector('textarea')).toBeNull();
  });
});
