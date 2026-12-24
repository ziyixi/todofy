/** A Store over an SQLite in memory, closed after the test. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach } from 'vitest';
import { Store } from '../src/store.ts';

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
export function emptyStore(): Store {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  return new Store({
    exec(query: string, ...values: SQLInputValue[]) {
      const stmt = db.prepare(query);
      const result = stmt.columns().length ? stmt.all(...values) : null;
      return {
        rowsRead: result?.length ?? 0,
        rowsWritten: result ? 0 : Number(stmt.run(...values).changes),
        toArray: () => result ?? [],
      };
    },
  } as unknown as SqlStorage);
}
