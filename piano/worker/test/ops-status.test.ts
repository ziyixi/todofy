/** What Home reads (src/ops-status.ts), checked as Home checks it. Synthetic facts only. */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const hoursAgo = (hours: number) => NOW - hours * 3_600_000;
const FACTS: AppFacts = {
  accessProblems: [],
  host: 'piano.example.test',
  pieces: 12,
  restoring: false,
  unrestored: null,
  backup: { status: 'ok', last_backup_at: hoursAgo(2), last_key: 'backups/x/', since: hoursAgo(500) },
  copy: { status: 'ok', copied_at: hoursAgo(1), backup_at: hoursAgo(2), code: null, since: hoursAgo(500) },
  verify: null,
};

function read(facts: Partial<AppFacts> = {}) {
  const status = appStatus({ ...FACTS, ...facts }, NOW);
  fromWire(OpsStatusSchema, status as never, { strict: true });
  return { ...status, codes: status.signals.map(({ code }) => code) };
}

it('says how many pieces there are and how old the backup is', () => {
  const counters = { pieces: 12, backup_age_seconds: 7200 };
  expect(read()).toMatchObject({ app: 'piano', health: 'ok', codes: [], counters, capabilities: [] });
});

it('names every trouble, the one that stops the page first', () => {
  const copy = { ...FACTS.copy, backup_at: hoursAgo(100) };
  const troubled = read({ accessProblems: ['access_audience'], restoring: true, copy } as Partial<AppFacts>);
  expect(troubled.codes).toEqual(['access_not_configured', 'maintenance_mode', 'second_copy_stale']);
  expect(troubled).toMatchObject({ health: 'down', modes: { maintenance: true } });
});
