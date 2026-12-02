/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { STOCK_MODULES } from '../runtime/modules';

// The /scripts shims read these keys off window.comfyAPI one for one.
const m = STOCK_MODULES as Record<string, any>;

function pngWithText(chunks: Array<[string, string]>) {
  const enc = new TextEncoder();
  const parts: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const chunk = (type: string, data: number[]) => {
    const len = data.length;
    parts.push((len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...enc.encode(type), ...data, 0, 0, 0, 0);
  };
  for (const [key, value] of chunks) chunk('tEXt', [...enc.encode(key), 0, ...enc.encode(value)]);
  chunk('IEND', []);
  return new Blob([new Uint8Array(parts)], { type: 'image/png' });
}

describe('stock modules the shims read', () => {
  it('provides the legacy toolbar components, built the way stock builds them', () => {
    const { ComfyButton } = m.button;
    const { ComfyButtonGroup } = m.buttonGroup;
    let clicked = 0;
    const a = new ComfyButton({ icon: 'cog', tooltip: 'Settings', content: 'Go', action: () => { clicked += 1; } });
    const b = new ComfyButton({ icon: 'close', enabled: false });
    const group = new ComfyButtonGroup(a);
    group.append(b);
    expect([...group.element.children]).toEqual([a.element, b.element]);
    expect(a.element.className).toBe('comfyui-button');
    expect(a.iconElement.className).toBe('mdi mdi-cog');
    expect(a.element.title).toBe('Settings');
    expect(a.contentElement.textContent).toBe('Go');
    expect(b.element.classList.contains('disabled')).toBe(true);
    expect((b.element as HTMLButtonElement).disabled).toBe(true);
    a.element.click();
    expect(clicked).toBe(1);
    group.remove(a);
    expect([...group.element.children]).toEqual([b.element]);
  });

  it('opens a split button popup from its arrow', () => {
    const { ComfyButton } = m.button;
    const { ComfySplitButton } = m.splitButton;
    const item = document.createElement('div');
    const split = new ComfySplitButton({ primary: new ComfyButton({ content: 'Run' }), mode: 'click' }, item);
    document.body.append(split.element);
    expect(split.popup.element.contains(item)).toBe(true);
    split.arrow.element.click();
    expect(split.popup.open).toBe(true);
    expect(split.arrow.element.classList.contains('popup-open')).toBe(true);
    split.element.remove();
  });

  it('builds a ComfyWidgets constructor\'s own type whatever inputData[0] says', async () => {
    const { LGraphNode } = await import('../runtime/litegraph');
    const { setExtensionRuntime } = await import('../runtime/nodeClasses');
    const { extensionRuntime } = await import('../runtime/app');
    setExtensionRuntime(extensionRuntime);
    const node: any = new LGraphNode('t');
    // Crystools' Show Metadata.
    const text = m.widgets.ComfyWidgets.STRING(node, '', ['', { default: '', multiline: true }]).widget;
    expect(text.element.tagName).toBe('TEXTAREA');
    expect(text.inputEl).toBe(text.element);
    const combo = m.widgets.ComfyWidgets.COMBO(node, 'What', [['Prompt', 'Workflow'], { default: 'Prompt' }]).widget;
    expect([combo.type, combo.value, combo.options.values]).toEqual(['combo', 'Prompt', ['Prompt', 'Workflow']]);
    expect(m.widgets.ComfyWidgets.BOOLEAN(node, 'Active', ['', { default: true }]).widget.type).toBe('toggle');
  });

  it('runs a prop setter on the first assignment, as stock does', () => {
    const seen: unknown[] = [];
    const target: any = {};
    target.x = m.utils.prop(target, 'x', 1, (v: unknown, p: unknown) => seen.push([v, p]));
    target.x = 2;
    expect(seen).toEqual([[1, undefined], [2, 1]]);
  });

  it('reads every text chunk of a PNG', async () => {
    const file = pngWithText([['workflow', '{"nodes":[]}'], ['parameters', 'a cat\nSteps: 20']]);
    expect(await m.pnginfo.getPngMetadata(file)).toEqual({ workflow: '{"nodes":[]}', parameters: 'a cat\nSteps: 20' });
    expect(await m.png.getFromPngFile(file)).toHaveProperty('workflow');
  });

  it('declines the A1111 graph rebuild instead of half-doing it', async () => {
    expect(await m.pnginfo.importA1111({}, 'a cat\nSteps: 20, Seed: 1')).toBe('core-nodes-unavailable');
  });

  it('shows a ComfyDialog\'s own content, so its buttons work and close() takes it down', () => {
    const { ComfyDialog } = m.dialog;
    let clicked = 0;
    const button = document.createElement('button');
    button.textContent = 'Apply';
    button.addEventListener('click', () => { clicked += 1; });
    const dialog = new ComfyDialog('div', [button]);

    dialog.show('first');
    // The node on screen is the dialog's own, not a copy of it.
    expect(button.isConnected).toBe(true);
    expect(dialog.element.contains(button)).toBe(false);
    button.click();
    expect(clicked).toBe(1);
    dialog.textElement.textContent = 'second';
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('second');

    dialog.close();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Back where a pack expects to find it.
    expect(dialog.element.contains(button)).toBe(true);

    // And it can be shown again.
    dialog.show('third');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('third');
    dialog.close();
    dialog.element.remove();
  });
});
