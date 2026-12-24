/** What Home reads (src/ops-status.ts), checked as Home checks it. Synthetic facts only. */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { expect, it } from 'vitest';
import { appStatus, type AppFacts } from '../src/ops-status.ts';

const NOW = Date.parse('2026-12-22T20:00:00Z');
const BACKUP = { status: 'ok', last_backup_at: NOW - 7_200_000, last_key: 'backups/x/', since: 0 } as const;

const read = (facts: Partial<AppFacts>) => {
  const known = {
    host: 'memory.example.test',
    accessProblems: [],
    restoring: false,
    unrestored: null,
    readDay: '2026-12-22',
  };
  const status = appStatus({ ...known, backup: BACKUP, copy: null, verify: null, ...facts }, NOW);
  fromWire(OpsStatusSchema, status as never, { strict: true });
  return { ...status, codes: status.signals.map(({ code }) => code) };
};

it('says how old the backup is, and nothing of what is remembered', () => {
  const status = read({});
  expect(status).toMatchObject({ app: 'memory', health: 'ok', codes: [], capabilities: [] });
  expect(status.counters).toEqual({ backup_age_seconds: 7200 });
});

it('says that nothing reads the memory any more, but not before anything did', () => {
  expect(read({ readDay: '2026-12-19' }).codes).toEqual([]);
  expect(read({ readDay: '2026-12-18' }).codes).toEqual(['memory_unread']);
  expect(read({ readDay: null }).codes).toEqual([]);
});

it('names an unfinished restore, and a login that no owner request can pass', () => {
  const troubled = read({ accessProblems: ['access_audience'], restoring: true });
  expect(troubled.codes).toEqual(['access_not_configured', 'maintenance_mode']);
  expect(troubled.modes).toMatchObject({ maintenance: true });
});
