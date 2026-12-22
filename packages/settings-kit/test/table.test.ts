/** The published version in the service's own table, and the accepted one beside it. */
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { keptInTable, settingsTable, type SettingsDatabase } from '../src/index.ts';

function table() {
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE settings (name TEXT PRIMARY KEY, body TEXT, revision TEXT, updated_ms INTEGER)');
  const written: number[] = [];
  const database: SettingsDatabase = {
    prepare: (statement) => ({
      bind: (...values) => ({
        first: () => Promise.resolve(sql.prepare(statement).get(...values) ?? null),
        run: () => {
          written.push(Number(sql.prepare(statement).run(...values).changes));
          return Promise.resolve();
        },
      }),
    }),
  };
  return { sql, database, written };
}

it('reads a row of the table the Settings workflow writes', async () => {
  const { sql, database } = table();
  sql.prepare('INSERT INTO settings VALUES (?, ?, ?, ?)').run('cap', '7', 'a'.repeat(40), 5);
  expect(await settingsTable(database, 'cap')).toEqual({ body: '7', revision: 'a'.repeat(40), publishedMs: 5 });
  expect(await settingsTable(database, 'other')).toBeNull();
});

it('keeps the accepted version beside it, and writes nothing for the same text', async () => {
  const { database, written } = table();
  const kept = keptInTable(database, 'cap');
  expect(await kept.get()).toBeUndefined();
  const seven = { body: '7', revision: 'a'.repeat(40), publishedMs: 5 };
  await kept.put(seven);
  await kept.put({ ...seven, revision: 'b'.repeat(40) });
  expect(await kept.get()).toEqual(seven);
  await kept.put({ ...seven, body: '8' });
  expect((await kept.get())?.body).toBe('8');
  expect(await settingsTable(database, 'cap')).toBeNull();
  expect(written).toEqual([1, 0, 1]);
});
