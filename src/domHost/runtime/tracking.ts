// Records reads of members the compatibility runtime does not provide.
//
// Unknown members deliberately read as `undefined`: extensions feature-detect
// with `typeof app.x === "function"`, and a stand-in that pretended to exist
// would send them down code paths that then fail. The record is what tells us
// which stock primitive to add next.

/** Keys that are hooks or conventions, not features: reading one unset is normal. */
function ignored(key: string): boolean {
  return key.startsWith('_')
    || /^on[A-Z]/.test(key)
    || key === 'then' // await / Promise.resolve probing
    || key === 'toJSON'
    || key === 'constructor'
    || key === 'getExtraMenuOptions'
    || key === 'applyToGraph'
    || key === 'nodeData'
    || key === 'length'
    || key === 'size' // Map/Set probing on plain objects
    || key === 'subgraph'; // set only on a subgraph's node; undefined on every other node in stock too
}

export function tracked<T extends object>(target: T, owner: string, record: (key: string) => void): T {
  const seen = new Set<string>();
  return new Proxy(target, {
    get(obj, key, receiver) {
      if (typeof key === 'string' && !(key in obj) && !ignored(key) && !seen.has(key)) {
        seen.add(key);
        record(key);
      }
      return Reflect.get(obj, key, receiver);
    },
  });
}

/** Process-wide tally, for the diagnostics panel and the console. */
const tally = new Map<string, number>();

export function recordMissing(feature: string) {
  const first = !tally.has(feature);
  tally.set(feature, (tally.get(feature) ?? 0) + 1);
  if (first) console.info(`[mobile extension host] not provided: ${feature}`);
}

/** How many times anything missing was reached, to tell whether an action just did. */
export function missingCount(): number {
  let total = 0;
  for (const count of tally.values()) total += count;
  return total;
}
