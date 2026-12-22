/** A better-sqlite3 client that records the rows each statement returns. */
import type Database from 'better-sqlite3';

export interface StatementRecord {
  sql: string;
  rows: number;
}

/**
 * Wrap the client so every executed statement records how many rows it
 * RETURNED. `prepare` is the only entry point the Drizzle SQLite session uses;
 * statements materialise rows through `all`/`get`, and the session calls
 * `raw()` first whenever it maps result rows, so `raw` is wrapped too.
 */
export function countingClient(
  sqlite: Database.Database,
  records: StatementRecord[]
): Database.Database {
  const wrapStatement = (statement: Database.Statement): Database.Statement =>
    new Proxy(statement, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property === 'raw') {
          return () => wrapStatement(target.raw());
        }
        if (property === 'all' || property === 'get') {
          return (...args: unknown[]) => {
            const result = (value as (...a: unknown[]) => unknown).apply(
              target,
              args
            );
            const rows = Array.isArray(result)
              ? result.length
              : result === undefined
                ? 0
                : 1;
            records.push({ sql: target.source, rows });
            return result;
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database.Statement;
  return new Proxy(sqlite, {
    get(target, property) {
      if (property === 'prepare') {
        return (source: string) => wrapStatement(target.prepare(source));
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Database.Database;
}
