import { act, Profiler, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeCardErrorPopover } from '../ErrorPopover';
import { useNavigationStore } from '@/hooks/useNavigation';

describe('NodeCardErrorPopover across panel switches', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useNavigationStore.getState().setCurrentPanel('workflow');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useNavigationStore.getState().setCurrentPanel('workflow');
  });

  const render = async (open: boolean, onClose: () => void, onRender: () => void) => {
    const anchorRef = createRef<HTMLButtonElement>();
    await act(async () => {
      root.render(
        <Profiler id="popover" onRender={onRender}>
          <NodeCardErrorPopover
            nodeId={1}
            open={open}
            errors={[{ type: 'value', message: 'Bad value' } as never]}
            anchorRef={anchorRef}
            onClose={onClose}
          />
        </Profiler>,
      );
    });
  };

  it('does no render work while closed when the panel changes', async () => {
    const onRender = vi.fn();
    await render(false, () => {}, onRender);
    onRender.mockClear();
    await act(async () => {
      useNavigationStore.getState().setCurrentPanel('queue');
    });
    expect(onRender).not.toHaveBeenCalled();
  });

  it('still closes when the panel changes while open', async () => {
    const onClose = vi.fn();
    await render(true, onClose, () => {});
    await act(async () => {
      useNavigationStore.getState().setCurrentPanel('outputs');
    });
    expect(onClose).toHaveBeenCalled();
  });
});
