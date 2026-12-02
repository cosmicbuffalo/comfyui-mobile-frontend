import { beforeEach, describe, expect, it, vi } from 'vitest';
import { describeRejectedDeletion, loadRejectedSources } from '../rejectedSources';
import { useOutputsStore } from '@/hooks/useOutputs';
import * as api from '@/api/client';

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return { ...actual, loadFileState: vi.fn() };
});

const t = (key: string, params?: Record<string, string | number>) =>
  key.replace(/\{(\w+)\}/g, (_, k) => String(params?.[k]));

describe('describeRejectedDeletion', () => {
  it('names each source that will be deleted from, input included', () => {
    const text = describeRejectedDeletion(['output/a.png', 'input/b.png', 'temp/c.png'], t);
    expect(text).toContain('1 from the output folder');
    expect(text).toContain('1 from the input folder');
    expect(text).toContain('1 from the temp folder');
    expect(text).toContain('Input files may still be used');
  });

  it('leaves out sources with nothing to delete', () => {
    const text = describeRejectedDeletion(['output/a.png'], t);
    expect(text).not.toContain('input folder');
    expect(text).not.toContain('Input files');
  });
});

describe('loadRejectedSources', () => {
  beforeEach(() => {
    useOutputsStore.setState({ rejected: [], favorites: [], hiddenIds: [] });
  });

  it('reads the temp index too, so a rejected temp file is counted', async () => {
    vi.mocked(api.loadFileState).mockImplementation(async (source) => ({
      favorite: [],
      hidden: [],
      reject: source === 'temp' ? ['x.png'] : [],
    }));
    expect(await loadRejectedSources()).toBe(true);
    expect(useOutputsStore.getState().rejected).toEqual(['temp/x.png']);
  });

  it('reports failure when a source cannot be read', async () => {
    vi.mocked(api.loadFileState).mockImplementation(async (source) => {
      if (source === 'temp') throw new Error('down');
      return { favorite: [], hidden: [], reject: [] };
    });
    expect(await loadRejectedSources()).toBe(false);
  });
});
