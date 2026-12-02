import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueueTopBarControls } from '../QueueTopBarControls';
import { useOutputsStore } from '@/hooks/useOutputs';
import * as api from '@/api/client';

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return { ...actual, loadFileState: vi.fn(), deleteFile: vi.fn(async () => undefined) };
});

const serverRejects: Record<string, string[]> = {};

describe('Queue delete-rejected confirmation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    for (const key of Object.keys(serverRejects)) delete serverRejects[key];
    vi.mocked(api.loadFileState).mockImplementation(async (source = 'output') => ({
      favorite: [],
      hidden: [],
      reject: serverRejects[source] ?? [],
    }));
    useOutputsStore.setState({ rejected: [], favorites: [], hiddenIds: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  const openWithChord = async () => {
    await act(async () => {
      root.render(<QueueTopBarControls />);
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Backspace', metaKey: true, bubbles: true, cancelable: true,
      }));
    });
  };

  it('names the input files it will delete, not only the output folder', async () => {
    serverRejects.output = ['result.png'];
    serverRejects.input = ['reference.png'];
    await openWithChord();

    const dialog = document.body.textContent ?? '';
    expect(dialog).toContain('1 from the input folder');
    expect(dialog).toContain('1 from the output folder');
  });

  it('puts focus on the delete button so Enter confirms', async () => {
    serverRejects.output = ['result.png'];
    await openWithChord();

    expect(document.activeElement?.textContent).toBe('Delete rejected');
  });

  it('counts a rejected temp file that only the cold-start read of temp reveals', async () => {
    serverRejects.temp = ['preview.png'];
    await openWithChord();

    expect(document.body.textContent).toContain('1 from the temp folder');
  });

  it('does not offer the action while a source failed to load', async () => {
    serverRejects.output = ['result.png'];
    vi.mocked(api.loadFileState).mockImplementation(async (source = 'output') => {
      if (source === 'temp') throw new Error('down');
      return { favorite: [], hidden: [], reject: serverRejects[source] ?? [] };
    });
    await openWithChord();

    expect(document.body.textContent).not.toContain('Delete rejected');
  });
  it('offers the action once a failed source loads on a later attempt', async () => {
    serverRejects.output = ['result.png'];
    let tempDown = true;
    vi.mocked(api.loadFileState).mockImplementation(async (source = 'output') => {
      if (source === 'temp' && tempDown) throw new Error('down');
      return { favorite: [], hidden: [], reject: serverRejects[source] ?? [] };
    });
    await openWithChord();
    expect(document.body.textContent).not.toContain('Delete rejected');

    tempDown = false;
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Backspace', metaKey: true, bubbles: true, cancelable: true,
      }));
    });
    expect(document.body.textContent).toContain('Delete rejected');
  });
});
