import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LinkDestinationsPopover, type LinkDestinationRow } from '../LinkDestinationsPopover';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const row = (nodeId: number, bypassed: boolean, isOrigin = false): LinkDestinationRow => ({ nodeId, title: `Node ${nodeId}`, slotLabel: null, bypassed, isOrigin });

describe('LinkDestinationsPopover', () => {
  it('lists the way back first even when it runs through a bypassed node', async () => {
    await act(async () => root.render(
      <LinkDestinationsPopover slotLabel="out" typeClass="" direction="output" showRewireHint={false} onSelect={() => {}}
        rows={[row(3, true, true), row(1, false), row(2, true)]} />,
    ));
    const order = [...host.querySelectorAll('[role="menuitem"]')].map((el) => el.getAttribute('data-link-destination'));
    expect(order).toEqual(['3', '1', '2']);
    expect(document.activeElement?.getAttribute('data-link-origin')).toBe('true');
  });

  it('navigates from its initial focus with arrows, Home, and End', async () => {
    await act(async () => root.render(
      <LinkDestinationsPopover slotLabel="out" typeClass="" direction="output" showRewireHint={false} onSelect={() => {}}
        rows={[row(1, false), row(2, false), row(3, true)]} />,
    ));
    const focusedId = () => document.activeElement?.getAttribute('data-link-destination');
    const press = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      act(() => { document.activeElement?.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    };
    expect(focusedId()).toBe('1');
    press('ArrowUp');
    expect(focusedId()).toBe('3');
    press('ArrowDown');
    expect(focusedId()).toBe('1');
    press('End');
    expect(focusedId()).toBe('3');
    press('Home');
    expect(focusedId()).toBe('1');
  });
});
