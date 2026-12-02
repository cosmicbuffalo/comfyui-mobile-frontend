import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LGraphNode } from '@/domHost/runtime/litegraph';
import { NodeMenuButton } from '../NodeMenuButton';

function nodeOfType(type: string): LGraphNode {
  return { type, getTitle: () => type, getExtraMenuOptions: () => [{ content: 'Show connections', callback: () => {} }] } as unknown as LGraphNode;
}

const hasButton = (type: string) => renderToStaticMarkup(<NodeMenuButton node={nodeOfType(type)} itemKey="root/node:1" />).includes('desktop-panel-menu');

describe('the pack menu button on a card', () => {
  it('is offered for a node whose pack adds menu entries', () => {
    expect(hasButton('SomePackNode')).toBe(true);
  });

  it('is not offered when the pack hooks the node but adds nothing that works here', () => {
    const none = { type: 'SomePackNode', getTitle: () => 'n', getExtraMenuOptions: () => {} } as unknown as LGraphNode;
    const canvasOnly = { type: 'SomePackNode', getTitle: () => 'n', getExtraMenuOptions: () => [{ content: 'Recreate node' }] } as unknown as LGraphNode;
    for (const node of [none, canvasOnly]) expect(renderToStaticMarkup(<NodeMenuButton node={node} itemKey="root/node:1" />)).toBe('');
  });

  it('is not offered for Set and Get relays, whose entries act on the desktop canvas', () => {
    for (const type of ['SetNode', 'GetNode', 'easy setNode', 'easy getNode']) expect(hasButton(type)).toBe(false);
  });
});
