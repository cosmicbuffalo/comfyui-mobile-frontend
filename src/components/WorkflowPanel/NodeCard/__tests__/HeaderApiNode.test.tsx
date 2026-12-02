import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeCardHeader } from '../Header';

describe('NodeCardHeader API node mark', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render = (isApiNode: boolean) => act(async () => {
    root.render(
      <NodeCardHeader
        nodeId={3}
        displayName="Paid image"
        isEditingLabel={false}
        labelValue="Paid image"
        labelInputRef={createRef<HTMLInputElement>()}
        onLabelChange={() => {}}
        onLabelBlur={() => {}}
        isCollapsed={false}
        isBypassed={false}
        overallProgress={null}
        hasErrors={false}
        errorIconRef={createRef<HTMLButtonElement>()}
        errorPopoverOpen={false}
        setErrorPopoverOpen={() => {}}
        toggleNodeFold={() => {}}
        isApiNode={isApiNode}
      />,
    );
  });

  it('marks an API node, with a label that says runs spend credits', async () => {
    await render(true);
    const badge = container.querySelector<HTMLElement>('.api-node-badge');
    expect(badge?.textContent).toBe('API');
    expect(badge?.getAttribute('aria-label')).toBe('API node: runs on Comfy.org and spends credits');
    // After the node id, as the other header marks are.
    const order = [...container.querySelectorAll('#node-id-badge-3, .api-node-badge')].map((el) => el.className.includes('api-node-badge'));
    expect(order).toEqual([false, true]);
  });

  it('leaves other nodes unmarked', async () => {
    await render(false);
    expect(container.querySelector('.api-node-badge')).toBeNull();
  });
});
