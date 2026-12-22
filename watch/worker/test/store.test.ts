/** Additive evidence migration against real SQLite, including rollback's older version marker. */
import { expect, it } from 'vitest';
import { changeMessage } from '../src/model.ts';
import { SCHEMA_VERSION, Store } from '../src/store.ts';
import { sqlStorage } from './sqlite.ts';

it('adds evidence columns without losing legacy changes and tolerates rollback then re-upgrade', () => {
  const target = new Store(sqlStorage());
  target.migrate();
  for (const name of ['before_context', 'after_context', 'context_available', 'context_truncated'])
    target.run(`ALTER TABLE changes DROP COLUMN ${name}`);
  target.run(`UPDATE meta SET value = '3' WHERE key = 'schema_version'`);
  target.run(`INSERT INTO changes (id, watch_id, state, trigger_kind, summary, added, removed, diff, detect_time)
    VALUES ('legacy', 'synthetic', 'confirmed', 'any_change', 'Synthetic change', 1, 0, '[]', 1000)`);
  target.migrate();
  const legacy = target.change('synthetic', 'legacy');
  if (legacy === undefined) throw new Error('legacy change was lost');
  expect(changeMessage(legacy, 'Synthetic').contextAvailable).toBe(false);
  target.run(`UPDATE meta SET value = '3' WHERE key = 'schema_version'`);
  expect(() => {
    target.migrate();
  }).not.toThrow();
  expect(target.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
  // v6: the backup's record of its evidence copies.
  target.run(
    `INSERT INTO backup_evidence (key, sha256, bytes) VALUES ('captures/synthetic/a.json', ?, 2)`,
    'a'.repeat(64),
  );
  expect(target.all(`SELECT key, bytes FROM backup_evidence`)).toEqual([
    { key: 'captures/synthetic/a.json', bytes: 2 },
  ]);
});
