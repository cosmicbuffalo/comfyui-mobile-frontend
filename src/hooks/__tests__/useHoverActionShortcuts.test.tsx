import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  useHoverActionShortcuts,
} from '@/hooks/useHoverActionShortcuts';
import { useImageViewerStore } from '@/hooks/useImageViewer';
import { useOutputsStore } from '@/hooks/useOutputs';

function Tile({
  id,
  enabled,
  onFavorite,
  onReject,
}: {
  id: string;
  enabled: boolean;
  onFavorite: () => void;
  onReject: () => void;
}) {
  const { hoverProps } = useHoverActionShortcuts({ enabled, onFavorite, onReject });
  return <div data-testid={id} {...hoverProps} />;
}

describe('useHoverActionShortcuts', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onFavorite: Mock<() => void>;
  let onReject: Mock<() => void>;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onFavorite = vi.fn<() => void>();
    onReject = vi.fn<() => void>();
    useImageViewerStore.setState({ viewerOpen: false });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  const renderTile = (enabled = true) => {
    act(() => {
      root.render(
        <Tile id="tile" enabled={enabled} onFavorite={onFavorite} onReject={onReject} />,
      );
    });
    return container.querySelector<HTMLDivElement>('[data-testid="tile"]')!;
  };

  const enter = (element: HTMLElement) => {
    act(() => {
      element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
  };

  const leave = (element: HTMLElement) => {
    act(() => {
      element.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
    });
  };

  const press = (key: string, options: KeyboardEventInit & { from?: HTMLElement } = {}) => {
    const { from, ...init } = options;
    act(() => {
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      });
      (from ?? window).dispatchEvent(event);
    });
  };

  it('does nothing until the pointer is over the tile', () => {
    renderTile();
    press('f');
    press('x');
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('runs the favorite and reject actions while hovered', () => {
    const tile = renderTile();
    enter(tile);
    press('f');
    press('x');
    expect(onFavorite).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('accepts the shifted keys the viewer also accepts', () => {
    const tile = renderTile();
    enter(tile);
    press('F');
    press('X');
    expect(onFavorite).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('stops once the pointer leaves', () => {
    const tile = renderTile();
    enter(tile);
    leave(tile);
    press('f');
    expect(onFavorite).not.toHaveBeenCalled();
  });

  it('stays off for a tile with no favorite/reject actions', () => {
    const tile = renderTile(false);
    enter(tile);
    press('f');
    press('x');
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('leaves the keys to the fullscreen viewer while it is open', () => {
    // Opening the viewer is a tap on this very tile, so the hover is still
    // live underneath the overlay — both handlers would otherwise fire.
    const tile = renderTile();
    enter(tile);
    act(() => {
      useImageViewerStore.setState({ viewerOpen: true });
    });
    press('f');
    press('x');
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('leaves the keys to the Outputs viewer while it is open', () => {
    const tile = renderTile();
    enter(tile);
    act(() => {
      useOutputsStore.setState({ outputsViewerOpen: true });
    });
    press('f');
    press('x');
    act(() => {
      useOutputsStore.setState({ outputsViewerOpen: false });
    });
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('leaves the keys alone while a dialog is open', () => {
    const tile = renderTile();
    enter(tile);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    press('f');
    expect(onFavorite).not.toHaveBeenCalled();
  });

  it('ignores keystrokes that are text entry or a browser chord', () => {
    const tile = renderTile();
    enter(tile);

    const input = document.createElement('input');
    document.body.appendChild(input);
    press('f', { from: input });
    press('x', { from: input });
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();

    press('f', { metaKey: true });
    press('f', { ctrlKey: true });
    press('x', { altKey: true });
    expect(onFavorite).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('acts on the tile the pointer moved to, not the one it left', () => {
    const otherFavorite = vi.fn<() => void>();
    act(() => {
      root.render(
        <>
          <Tile id="tile" enabled onFavorite={onFavorite} onReject={onReject} />
          <Tile id="other" enabled onFavorite={otherFavorite} onReject={() => {}} />
        </>,
      );
    });
    const first = container.querySelector<HTMLDivElement>('[data-testid="tile"]')!;
    const second = container.querySelector<HTMLDivElement>('[data-testid="other"]')!;
    enter(first);
    leave(first);
    enter(second);
    press('f');
    expect(onFavorite).not.toHaveBeenCalled();
    expect(otherFavorite).toHaveBeenCalledTimes(1);
  });
});
