/**
 * A controllable IntersectionObserver for tests (jsdom has none). Which
 * elements count as near is decided by the test: `approach` reports an element
 * as intersecting to every observer watching it, `leave` as not.
 */
export class FakeIntersectionObserver {
  static instances = new Set<FakeIntersectionObserver>();
  /** Elements reported as intersecting the moment they are observed. */
  static startsNear: (element: Element) => boolean = () => true;
  /** Elements the test has approached and not since left: observing one reports it near, as a browser would. */
  static near = new Set<Element>();
  /** Every `rootMargin` an observer was made with. */
  static margins: string[] = [];

  targets = new Set<Element>();
  readonly root: Element | null;
  private callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback, options: IntersectionObserverInit = {}) {
    this.callback = callback;
    this.root = (options.root as Element | null) ?? null;
    FakeIntersectionObserver.margins.push(options.rootMargin ?? '');
    FakeIntersectionObserver.instances.add(this);
  }
  observe(element: Element) {
    this.targets.add(element);
    if (FakeIntersectionObserver.startsNear(element) || FakeIntersectionObserver.near.has(element)) queueMicrotask(() => this.report(element, true));
  }
  unobserve(element: Element) { this.targets.delete(element); }
  disconnect() { this.targets.clear(); FakeIntersectionObserver.instances.delete(this); }
  takeRecords() { return []; }
  report(element: Element, isIntersecting: boolean) {
    if (!this.targets.has(element)) return;
    this.callback([{ target: element, isIntersecting, intersectionRatio: isIntersecting ? 1 : 0 } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }

  static approach(element: Element) { this.near.add(element); for (const io of [...this.instances]) io.report(element, true); }
  static leave(element: Element) { this.near.delete(element); for (const io of [...this.instances]) io.report(element, false); }
  /** Elements still being watched, i.e. cards whose body is not built. */
  static watched(): Element[] { return [...this.instances].flatMap((io) => [...io.targets]); }

  private static previous: unknown;
  static install(startsNear: (element: Element) => boolean = () => true) {
    this.previous = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    this.startsNear = startsNear;
    this.instances.clear();
    this.near.clear();
    this.margins = [];
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersectionObserver;
  }
  static uninstall() {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = this.previous;
    this.instances.clear();
  }
}
