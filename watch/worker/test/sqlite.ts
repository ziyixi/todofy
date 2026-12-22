/** Real SQLite (node:sqlite) behind the SqlStorage surface Store uses, for the tests that run in Node. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** A database's SqlStorage: `exec` with its rows, and the rows a write changed. */
export function sqlStorage(db: DatabaseSync = new DatabaseSync(':memory:')): SqlStorage {
  return {
    exec(query: string, ...params: SQLInputValue[]) {
      const statement = db.prepare(query);
      if (statement.columns().length > 0) {
        const rows = statement.all(...params).map((row) => ({ ...row }));
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
      }
      const { changes } = statement.run(...params);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(changes) };
    },
  } as unknown as SqlStorage;
}
