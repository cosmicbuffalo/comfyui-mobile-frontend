import { afterEach, describe, expect, it } from 'vitest';
import { keepFavicon } from '../useAnimatedFavicon';

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the tab icon', () => {
  let stop = () => {};
  afterEach(() => { stop(); document.head.querySelectorAll('link').forEach((l) => l.remove()); });

  function appIcon() {
    const link = document.createElement('link');
    link.rel = 'icon';
    link.setAttribute('href', 'data:image/png;base64,APP');
    document.head.appendChild(link);
    stop = keepFavicon(link, () => 'data:image/png;base64,APP');
    return link;
  }

  it('is put back when a hosted script points it at its own icon', async () => {
    const link = appIcon();
    document.querySelector<HTMLLinkElement>("link[rel='icon']")!.setAttribute('href', '/extensions/pack/favicon.ico');
    await settle();
    expect(link.getAttribute('href')).toBe('data:image/png;base64,APP');
  });

  it('stays the only icon when a hosted script adds or replaces the link', async () => {
    const link = appIcon();
    const touch = document.createElement('link');
    touch.rel = 'apple-touch-icon';
    document.head.appendChild(touch);
    const added = document.createElement('link');
    added.rel = 'shortcut icon';
    added.href = '/extensions/pack/busy.ico';
    link.remove();
    document.head.appendChild(added);
    await settle();
    expect([...document.head.querySelectorAll('link[rel~="icon"]')]).toEqual([link]);
    expect(touch.isConnected).toBe(true);
  });
});
