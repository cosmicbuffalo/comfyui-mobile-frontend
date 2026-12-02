import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComboControl } from '../ComboControl';

// A closed list whose saved value a newer pack version renamed (easy-use's
// "Select the prefix to add to the text" became "…prefix add to…"). Like stock,
// the prompt sends the declared default instead, so the run is not broken.
const CLOSED = {
  options: ['Select the prefix add to the text', 'Detailed photo of'],
  default: 'Select the prefix add to the text',
};

describe('ComboControl with a value its closed list no longer holds', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: true,
      media: '(pointer: coarse)',
      addEventListener: () => {},
      removeEventListener: () => {},
    })));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const render = async (value: string, options: Record<string, unknown>) => {
    await act(async () => {
      root.render(
        <ComboControl containerClass="" name="prefix" value={value} options={options} onChange={() => {}} hasPin={false} />,
      );
    });
  };

  it('reports a closed-list value the server lacks as missing, since it is sent as saved', async () => {
    await render('Select the prefix to add to the text', CLOSED);

    expect(container.querySelector('.combo-control-missing')?.textContent).toBe('Missing on ComfyUI server');
  });

  it('keeps an invalid Branch selection instead of claiming another branch will run', async () => {
    await render('Removed branch', { options: ['Remaining branch'], widgetType: 'COMFY_BRANCH_SELECTOR' });

    expect(container.querySelector('.combo-control-missing')).not.toBeNull();
  });

  it('does not report a value outside the list for an input the node validates itself', async () => {
    // ComfyUI skips the combo check for an input named in VALIDATE_INPUTS, so
    // the node, not the list, decides (a number saved before it became a list).
    await render('20000', { options: [4096, 8192, 16384], __selfValidated: true });

    expect(container.querySelector('.combo-control-missing')).toBeNull();
    expect(container.textContent).toContain('20000');
  });

  it('still reports a file the server does not have', async () => {
    await render('gone.safetensors', { options: ['a.safetensors', 'b.safetensors'] });

    expect(container.querySelector('.combo-control-missing')?.textContent).toBe('Missing on ComfyUI server');
  });
});
