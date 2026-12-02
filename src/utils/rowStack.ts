/** List mechanics shared by every widget that stores its rows as one list. */
export function rowStack<T>(rows: T[], commit: (next: T[]) => void) {
  return {
    patch: (index: number, change: Partial<T>) => commit(rows.map((row, i) => i === index ? { ...row, ...change } : row)),
    move: (index: number, delta: number) => { const next = [...rows]; const [row] = next.splice(index, 1); next.splice(index + delta, 0, row); commit(next); },
    remove: (index: number) => commit(rows.filter((_, i) => i !== index)),
    add: (row: T) => commit([...rows, row]),
  };
}
