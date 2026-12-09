/**
 * Wraps a D1Database and counts the queries sent through it the way the per-invocation limit is budgeted here: each
 * `batch` and `exec` is 1, each statement's `run`, `all`, `first` or `raw` is 1. A query is counted when it is sent,
 * failed or not. Statements prepared on the wrapper may go into its `batch` (they are unwrapped first).
 */
export function countQueries(db: D1Database): { db: D1Database; count: () => number } {
  let n = 0;
  const inner = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const sent = <R>(call: () => R): R => {
      n++;
      return call();
    };
    const w = {
      bind: (...values: unknown[]) => wrap(s.bind(...values)),
      run: () => sent(() => s.run()),
      all: () => sent(() => s.all()),
      first: (column?: string) => sent(() => (column === undefined ? s.first() : s.first(column))),
      raw: (options?: { columnNames?: boolean }) => sent(() => (options?.columnNames ? s.raw({ columnNames: true }) : s.raw())),
    };
    inner.set(w, s);
    return w as unknown as D1PreparedStatement;
  };
  const wrapped = {
    prepare: (query: string) => wrap(db.prepare(query)),
    batch: (statements: D1PreparedStatement[]) => {
      n++;
      return db.batch(statements.map((s) => inner.get(s) ?? s));
    },
    exec: (query: string) => {
      n++;
      return db.exec(query);
    },
  };
  return { db: wrapped as unknown as D1Database, count: () => n };
}
