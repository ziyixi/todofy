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
});

it('drops the old outbox with its rows and leaves the event feed as it is', () => {
  const target = new Store(sqlStorage());
  target.migrate();
  target.run(`CREATE TABLE intents (intent_id TEXT PRIMARY KEY, state TEXT NOT NULL)`);
  target.run(`INSERT INTO intents VALUES ('old', 'recorded')`);
  target.run(`CREATE INDEX notifications_pending ON notifications (policy, id) WHERE delivered_at IS NULL`);
  const columns = target.all<{ name: string }>(`PRAGMA table_info(notifications)`);
  target.run(`UPDATE meta SET value = '10' WHERE key = 'schema_version'`);
  target.migrate();
  expect(target.all(`SELECT name FROM sqlite_master WHERE name IN ('intents', 'notifications_pending')`)).toEqual([]);
  expect(target.all<{ name: string }>(`PRAGMA table_info(notifications)`)).toEqual(columns);
  expect(target.getMeta('schema_version')).toBe(String(SCHEMA_VERSION));
});

it('removes retired guard_* meta rows on migration without disturbing other settings', () => {
  const target = new Store(sqlStorage());
  target.migrate();
  target.setMeta('guard_level', 'normal');
  target.setMeta('guard_until', '2026-12-01T00:00:00Z');
  target.setMeta('checks_paused_until', '2026-12-27T00:00:00Z');
  target.migrate();
  expect(target.getMeta('guard_level')).toBeNull();
  expect(target.getMeta('guard_until')).toBeNull();
  expect(target.getMeta('checks_paused_until')).toBe('2026-12-27T00:00:00Z');
});
