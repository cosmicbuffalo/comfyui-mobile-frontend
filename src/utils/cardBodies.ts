/**
 * Which node cards have their body built.
 *
 * A card always draws its header; its body (connections, parameters, output
 * previews, an extension's panel) is by far the larger part of a card, and on a
 * workflow of a few hundred nodes building them all at load is most of the
 * wait. So a body is built when its card first comes within a generous margin
 * of the list's viewport, and until then the card holds a placeholder of about
 * the right height.
 *
 * MOUNT ONCE, STAY MOUNTED. A body that has been built is never torn down
 * again when the card scrolls away. Tearing it down would lose what lives
 * only in it: a half-typed field, an open dropdown, a playing video, an
 * extension panel's elements. Memory is the price, and it is bounded by what
 * the user has actually scrolled past.
 *
 * `ensureCardBody` is the one way anything else asks for a body: a jump, the
 * error jump, a bookmark, a search result, link navigation and its Back pill,
 * and scroll restoration. It marks the card as needed and resolves once the
 * body is in the DOM. Nothing outside the DOM reads a body (prompts, saves,
 * run results and the extension host all work from the workflow and the host's
 * node objects), so only the DOM-touching callers need it.
 */

import { create } from 'zustand';

/** A screen or two beyond the list's edge, as a fraction of its height. */
export const NEAR_MARGIN = '200%';
/** How long `ensureCardBody` waits for a card that is not drawn at all. */
export const ENSURE_TIMEOUT_MS = 2000;

interface CardBodiesState {
  /** `${loadedAt}|${itemKey}` of every card whose body has been asked for. */
  needed: Record<string, true>;
  mark(keys: string[]): void;
}

/** The load a key belongs to (see `cardBodyKey`). */
const loadOf = (key: string) => key.slice(0, key.indexOf('|'));
/** The load whose cards are on screen: what marks name last. */
let currentLoad: string | null = null;

export const useCardBodiesStore = create<CardBodiesState>((set) => ({
  needed: {},
  mark: (keys) => set((state) => {
    if (keys.length === 0) return state;
    // A new load starts again: what the older ones marked belongs to cards
    // that are gone (their placeholders' heights are kept; see below).
    const load = loadOf(keys[0]);
    const fresh = load === currentLoad ? keys.filter((key) => !state.needed[key]) : keys;
    if (fresh.length === 0) return state;
    const needed = load === currentLoad ? { ...state.needed } : {};
    if (load !== currentLoad) {
      currentLoad = load;
      for (const key of [...ready]) if (loadOf(key) !== load) ready.delete(key);
    }
    for (const key of fresh) needed[key] = true;
    return { needed };
  }),
}));

/** The key under which a card's state is kept: a new load starts again. */
export function cardBodyKey(loadedAt: number | null | undefined, itemKey: string): string {
  return `${loadedAt ?? 0}|${itemKey}`;
}

/** Ask for bodies without waiting for them. */
export function markCardBodies(keys: string[]): void {
  useCardBodiesStore.getState().mark(keys);
}

export function isCardBodyMarked(key: string): boolean {
  return useCardBodiesStore.getState().needed[key] === true;
}

// Bodies that are in the DOM now (reported by the card after it commits, and
// withdrawn when it unmounts).
const ready = new Set<string>();
const waiters = new Map<string, Array<() => void>>();

export function isCardBodyReady(key: string): boolean {
  return ready.has(key);
}

/** Called by a card once its body is committed. */
export function reportCardBodyReady(key: string): void {
  ready.add(key);
  const pending = waiters.get(key);
  if (!pending) return;
  waiters.delete(key);
  for (const resolve of pending) resolve();
}

/** Called when a card whose body was built leaves the DOM (its group closed, another scope). */
export function withdrawCardBody(key: string): void {
  ready.delete(key);
}

/** Test seam: forget everything, as a new app session would. */
export function resetCardBodies(): void {
  ready.clear();
  waiters.clear();
  useCardBodiesStore.setState({ needed: {} });
  heights.clear();
  typeSamples.clear();
  currentLoad = null;
  holds = 0;
  watching.clear();
  watches = new WeakMap();
}

/**
 * Mark a card's body as needed and resolve true when it is in the DOM, or
 * false if it is not there by `timeoutMs` (the card itself is not drawn: its
 * group is closed, or it is in another scope). The mark stays, so a card that
 * is drawn later builds its body straight away.
 */
export function ensureCardBody(key: string, timeoutMs: number = ENSURE_TIMEOUT_MS): Promise<boolean> {
  markCardBodies([key]);
  if (ready.has(key)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => {
      const list = waiters.get(key)?.filter((fn) => fn !== done) ?? [];
      if (list.length) waiters.set(key, list); else waiters.delete(key);
      resolve(false);
    }, timeoutMs);
    waiters.set(key, [...(waiters.get(key) ?? []), done]);
  });
}

// ---- placeholder height ---------------------------------------------------

/** Heights outlive a load (a tab switched back to keeps its own); this bounds them. */
const MAX_REMEMBERED_HEIGHTS = 20000;
const heights = new Map<string, number>();
const typeSamples = new Map<string, { sum: number; count: number }>();
/** Before anything has been measured: a body of a few rows. */
const FALLBACK_BODY_HEIGHT = 160;
/** What each declared input and output adds to a body, before real samples exist. */
const ROW_HEIGHT = 48;
const BODY_BASE_HEIGHT = 150;

/** Remember a built body's real height, for its own placeholder and for its type's. */
export function recordBodyHeight(key: string, type: string, height: number): void {
  if (!(height > 0)) return;
  if (heights.size > MAX_REMEMBERED_HEIGHTS) heights.clear();
  heights.set(key, height);
  const sample = typeSamples.get(type) ?? { sum: 0, count: 0 };
  sample.sum += height;
  sample.count += 1;
  typeSamples.set(type, sample);
}

/**
 * How tall to draw a body that is not built yet: its own measured height if
 * it has had one, else the mean of its type, else a guess from its rows.
 */
export function estimateBodyHeight(key: string, type: string, rows: number): number {
  const own = heights.get(key);
  if (own) return own;
  const sample = typeSamples.get(type);
  if (sample) return Math.round(sample.sum / sample.count);
  return rows > 0 ? BODY_BASE_HEIGHT + rows * ROW_HEIGHT : FALLBACK_BODY_HEIGHT;
}

// ---- nearness -------------------------------------------------------------

interface NearWatch { io: IntersectionObserver; keys: Map<Element, string> }
let watches = new WeakMap<Element | Window, NearWatch>();
const watching = new Set<NearWatch>();

// While a jump is travelling the list scrolls past hundreds of cards on its
// way to one. Building each as it passes would cost far more than the jump
// and move the target while it is being aimed at, so nearness is not acted on
// until the jump has finished; then every card is asked again.
let holds = 0;

/**
 * Pause building bodies for cards that merely pass by. Returns the release,
 * which says whether it asked any card again (so something may be about to
 * build).
 */
export function holdNearBodies(): () => boolean {
  holds += 1;
  let released = false;
  return () => {
    if (released) return false;
    released = true;
    holds = Math.max(0, holds - 1);
    if (holds > 0) return false;
    // Observing again makes the browser report each card's current state.
    let asked = 0;
    for (const { io, keys } of watching) {
      for (const element of [...keys.keys()]) { io.unobserve(element); io.observe(element); asked += 1; }
    }
    return asked > 0;
  };
}

/**
 * Mark `key` when `element` comes within the margin of its list. Without an
 * IntersectionObserver there is nothing to measure nearness with, so the body
 * is marked at once: the app then behaves as it did before bodies were
 * deferred.
 */
export function observeNearList(element: Element, key: string): () => void {
  if (typeof IntersectionObserver !== 'function') {
    markCardBodies([key]);
    return () => {};
  }
  const root = element.closest<HTMLElement>('[data-node-list="true"]');
  const holder: Element | Window = root ?? window;
  let watch = watches.get(holder);
  if (!watch) {
    const keys = new Map<Element, string>();
    const io = new IntersectionObserver((entries) => {
      if (holds > 0) return;
      const near: string[] = [];
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const nearKey = keys.get(entry.target);
        if (!nearKey) continue;
        near.push(nearKey);
        keys.delete(entry.target);
        io.unobserve(entry.target);
      }
      if (keys.size === 0) dropWatch(holder, watch!);
      if (near.length) markCardBodies(near);
    }, { root, rootMargin: `${NEAR_MARGIN} 0px ${NEAR_MARGIN} 0px` });
    watch = { io, keys };
    watches.set(holder, watch);
    watching.add(watch);
  }
  watch.keys.set(element, key);
  watch.io.observe(element);
  const { io, keys } = watch;
  const owned = watch;
  return () => {
    keys.delete(element);
    io.unobserve(element);
    if (keys.size === 0) dropWatch(holder, owned);
  };
}

// An observer is rooted at its list, so one left registered keeps every
// discarded list reachable. Release it with its last card.
function dropWatch(holder: Element | Window, watch: NearWatch): void {
  watch.io.disconnect();
  watching.delete(watch);
  if (watches.get(holder) === watch) watches.delete(holder);
}

/** How many cards either side of a restore anchor get their bodies built with it. */
export const ANCHOR_NEIGHBOURS = 3;

/**
 * Build the body of `card` and of the few cards either side of it (document
 * order is list order). Scroll restoration uses it for the card a position
 * was saved against. Returns how many of those are not built yet.
 */
export function markCardBodiesAround(list: HTMLElement, card: HTMLElement, neighbours: number = ANCHOR_NEIGHBOURS): number {
  const all = [...list.querySelectorAll<HTMLElement>('[data-card-body-key]')];
  const at = all.indexOf(card);
  if (at < 0) return 0;
  const keys = all.slice(Math.max(0, at - neighbours), at + neighbours + 1)
    .map((element) => element.dataset.cardBodyKey)
    .filter((key): key is string => Boolean(key));
  markCardBodies(keys);
  return keys.filter((key) => !ready.has(key)).length;
}
