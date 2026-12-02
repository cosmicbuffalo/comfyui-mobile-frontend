import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeCardOutputPreview } from '@/components/WorkflowPanel/NodeCard/OutputPreview';
import { useOutputsStore } from '@/hooks/useOutputs';

/**
 * A batch result is triaged where it is looked at: each tile carries the same
 * favorite/reject buttons and the same state frame the queue card gives an
 * output. Tiles without a server-side file id (a live preview, an input) get
 * neither — there is nothing to mark.
 */
describe('NodeCardOutputPreview batch tiles', () => {
  let container: HTMLDivElement;
  let root: Root;
  let favorites: string[];
  let rejected: string[];

  const TILES = [
    { displaySrc: '/preview/a.png', alt: 'Batch', fileId: 'output/a.png' },
    { displaySrc: '/preview/b.png', alt: 'Batch', fileId: 'output/b.png' },
  ];

  beforeEach(() => {
    ({ favorites, rejected } = useOutputsStore.getState());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useOutputsStore.setState({ favorites, rejected });
  });

  const render = (previewImages: Array<Record<string, unknown>>) => act(async () => {
    root.render(
      <NodeCardOutputPreview
        show
        previewImage={null}
        previewImages={previewImages as never}
        displayName="Batch node"
        isExecuting={false}
        overallProgress={null}
        displayNodeProgress={0}
      />,
    );
  });

  const tiles = () => [...container.querySelectorAll('.output-batch-tile')];

  it('offers favorite and reject on every tile of a saved batch', async () => {
    useOutputsStore.setState({ favorites: [], rejected: [] });

    await render(TILES);

    expect(tiles()).toHaveLength(2);
    for (const tile of tiles()) {
      expect(tile.querySelector('.favorite-badge-container')).not.toBeNull();
      expect(tile.querySelector('.rejected-badge-container')).not.toBeNull();
    }
  });

  it('frames each tile in its own state colour', async () => {
    useOutputsStore.setState({ favorites: ['output/a.png'], rejected: ['output/b.png'] });

    await render(TILES);

    const [favorited, rejectedTile] = tiles();
    expect(favorited.querySelector('.favorite-state-outline')).not.toBeNull();
    expect(favorited.querySelector('.rejected-media')).toBeNull();
    expect(rejectedTile.querySelector('.rejected-state-outline')).not.toBeNull();
    // Rejected media dims, and only the media — never the badges over it.
    expect(rejectedTile.querySelector('img.rejected-media')).not.toBeNull();
  });

  it('leaves unmarked tiles unframed', async () => {
    useOutputsStore.setState({ favorites: [], rejected: [] });

    await render(TILES);

    for (const tile of tiles()) {
      expect(tile.querySelector('.output-batch-tile-frame')).toBeNull();
    }
  });

  it('offers nothing on a tile with no server-side file behind it', async () => {
    useOutputsStore.setState({ favorites: [], rejected: [] });

    await render([
      { displaySrc: '/preview/live.png', alt: 'Live' },
      TILES[0],
    ]);

    const [transient, saved] = tiles();
    expect(transient.querySelector('.favorite-badge-container')).toBeNull();
    expect(transient.querySelector('.rejected-badge-container')).toBeNull();
    // Its saved neighbour still gets the full set.
    expect(saved.querySelector('.favorite-badge-container')).not.toBeNull();
  });
});
