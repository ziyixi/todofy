/**
 * What Mailsort's daily backup holds (src/backup.ts), over the store's own schema in Node's SQLite: docs/backup.md names
 * every table, and only rows of the owner's make a store worth a backup. @ziyixi/backup-kit tests the job itself;
 * test/runtime/backup.test.ts backs a store up and restores it in workerd. Synthetic values only.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { expect, it } from 'vitest';
import { backupJob } from '../src/backup.ts';
import { Store } from '../src/store.ts';

const DOCS = readFileSync(decodeURIComponent(new URL('../../docs/backup.md', import.meta.url).pathname), 'utf8');

/** A migrated store on SQLite, behind as much of SqlStorage as the store and the kit use. */
function migrated(): { sql: SqlStorage; store: Store } {
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const statement = db.prepare(query);
      const rows = statement.columns().length > 0 ? statement.all(...params) : (statement.run(...params), []);
      return { toArray: () => rows, rowsRead: rows.length, rowsWritten: 0 };
    },
  } as unknown as SqlStorage;
  const store = new Store(sql);
  store.migrate();
  return { sql, store };
}

it('holds every table by its primary key, and docs/backup.md names each one', () => {
  const tables = backupJob.storeTables(migrated().sql);
  expect(tables).toHaveLength(23);
  for (const { name } of tables) expect(DOCS, name).toContain(`\`${name}\``);
  expect(Object.fromEntries(tables.map((table) => [table.name, table.key]))).toMatchObject({
    meta: ['key'],
    decisions: ['message_id'],
    flow: ['day', 'stage', 'outcome', 'label'],
  });
});

it('does not restore over a store whose only remaining business row is a decision', () => {
  const { sql, store } = migrated();
  expect(backupJob.storeIsEmpty(sql)).toBe(true);
  store.run(`INSERT INTO decisions (message_id,thread_id,received_at,decided_at,outcome,decider)
     VALUES ('abc0000000000001','thread',1,2,'skipped','claude')`);
  expect(backupJob.storeIsEmpty(sql)).toBe(false);
});

it('a store is empty while only the rows a new object fills by itself are there, which a restore deletes', () => {
  const { sql, store } = migrated();
  store.setMeta('installed_at', '1');
  store.run(`INSERT INTO pending (message_id, added_at) VALUES ('abc0000000000001', 1)`);
  store.addUsage('2026-10-01', 'gmail_calls', 3);
  store.putRequest('r1', 'UpdateSettings', 'settings', '{}', 1);
  // A backup_now that Ops refused on the new object (store_empty) is no record of the owner's.
  store.run(
    `INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at) VALUES ('op-2026-10-01-0000aaaa', '{}', 'backup_now', '2026-10-01', 1, 'refused', 'store_empty', 1)`,
  );
  expect(backupJob.storeIsEmpty(sql)).toBe(true);
  backupJob.deleteNoDataRows(sql);
  // The version stays: it says which tables are there.
  expect(store.all('SELECT key FROM meta')).toEqual([{ key: 'schema_version' }]);
  store.run(
    `INSERT INTO labels (id, seq, display_name, gmail_state, create_time, update_time, etag) VALUES ('p1', 1, 'P1', 'pending', 1, 1, 'e')`,
  );
  expect(backupJob.storeIsEmpty(sql)).toBe(false);
});
