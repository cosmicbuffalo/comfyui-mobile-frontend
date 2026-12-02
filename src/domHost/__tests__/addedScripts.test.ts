import { describe, expect, it } from 'vitest';
import { watchAddedScripts } from '../loader';

describe('scripts a pack adds to the page while it loads', () => {
  it('are waited for until each has loaded or failed', async () => {
    const done = watchAddedScripts();
    const library = document.createElement('script');
    library.src = '/pack_async/library.min.js';
    const broken = document.createElement('script');
    broken.src = '/pack_async/missing.js';
    document.head.append(library, broken);

    let settled = false;
    const waiting = done().then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    library.dispatchEvent(new Event('load'));
    broken.dispatchEvent(new Event('error'));
    await waiting;
    expect(settled).toBe(true);
  });

  it('holds nothing up when no script was added', async () => {
    const done = watchAddedScripts();
    document.head.append(document.createElement('style'));
    await done();
  });
});
