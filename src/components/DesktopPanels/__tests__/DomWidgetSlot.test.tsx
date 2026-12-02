import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { DomWidgetSlot } from '../panelWidgets';

it('puts back the place and size the layout gave it when a pack writes its own, as stock does every frame', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const widget = { id: 'w1', name: 'panel', element: document.createElement('div') };
  await act(async () => root.render(<DomWidgetSlot widget={widget} itemKey="root/node:1" style={{ width: 300, height: 120 }} />));
  const slot = host.querySelector<HTMLElement>('[data-widget-id="w1"]')!;
  // What WAS writes from the desktop canvas's geometry.
  await act(async () => { slot.style.width = '12px'; slot.style.height = '900px'; await Promise.resolve(); });
  expect([slot.style.width, slot.style.height]).toEqual(['300px', '120px']);
  // The layout's own changes stand.
  await act(async () => root.render(<DomWidgetSlot widget={widget} itemKey="root/node:1" style={{ width: 200, height: 80 }} />));
  await act(async () => { await Promise.resolve(); });
  expect([slot.style.width, slot.style.height]).toEqual(['200px', '80px']);
  await act(async () => root.unmount());
  host.remove();
});

it('is the positioned box a pack widget that fills its container with absolute inset 0 resolves against', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const widget = { id: 'w2', name: 'panel', element: document.createElement('div') };
  await act(async () => root.render(<DomWidgetSlot widget={widget} itemKey="root/node:1" style={{ width: 300, height: 120 }} />));
  expect(host.querySelector<HTMLElement>('[data-widget-id="w2"]')!.style.position).toBe('relative');
  await act(async () => root.unmount());
  host.remove();
});
