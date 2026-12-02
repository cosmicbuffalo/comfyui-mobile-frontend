// Who to redraw when an extension asks for it (node.setDirtyCanvas,
// graph.setDirtyCanvas). Stock redraws the whole canvas on its next frame;
// here each surface that shows a node subscribes to it.

type Listener = () => void;

const byNode = new WeakMap<object, Set<Listener>>();
const everyone = new Set<Listener>();
let drawing = 0;

/** Subscribes a surface to its node's redraw requests (and the graph's). */
export function onNodeRedraw(node: object, listener: Listener): () => void {
  let set = byNode.get(node);
  if (!set) { set = new Set(); byNode.set(node, set); }
  set.add(listener);
  everyone.add(listener);
  return () => { set!.delete(listener); everyone.delete(listener); };
}

/**
 * A node asked to be drawn again, or the whole graph (no node). Ignored while
 * a draw hook runs: many call setDirtyCanvas from inside it, which on stock
 * only marks the next frame.
 */
export function requestNodeRedraw(node?: object) {
  if (drawing) return;
  for (const listener of node ? byNode.get(node) ?? [] : everyone) listener();
}

export function whileDrawing<T>(fn: () => T): T {
  drawing += 1;
  try { return fn(); } finally { drawing -= 1; }
}

export function isDrawing() {
  return drawing > 0;
}
