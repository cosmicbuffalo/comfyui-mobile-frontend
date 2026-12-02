// Marks the store writes that advance seeds on their own (control_after_generate
// at queue time, a run's executed-seed write-back). The undo capture ignores a
// seed-only change made inside one of these; the same change made anywhere else
// is the user setting a seed, and records as a step. Kept out of the store and
// the undo module so both can import it without a cycle.

let depth = 0;

export function inSeedBump(): boolean {
  return depth > 0;
}

export function runSeedBump<T>(fn: () => T): T {
  depth++;
  try {
    return fn();
  } finally {
    depth--;
  }
}

// Marks a store write that records what a run or a load did, which is not an
// edit. The undo capture records no step for it.
let runRecordDepth = 0;

export function inRunRecord(): boolean {
  return runRecordDepth > 0;
}

export function runRecord<T>(fn: () => T): T {
  runRecordDepth++;
  try {
    return fn();
  } finally {
    runRecordDepth--;
  }
}
