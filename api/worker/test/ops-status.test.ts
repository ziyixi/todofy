/** What Home reads (src/ops-status.ts), checked as Home checks it. Synthetic facts only. */
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { expect, it } from 'vitest';
import { appStatus } from '../src/ops-status.ts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const BACKUP = { status: 'ok', last_backup_at: NOW - 7_200_000, last_key: 'backups/x/', since: 0 } as const;

const read = (facts: { accessProblems: string[]; restoring: boolean }) => {
  const kept = { unrestored: null, backup: BACKUP, copy: null, verify: null };
  const status = appStatus({ host: 'api.example.test', programs: 3, calls: 12, ...kept, ...facts }, NOW);
  fromWire(OpsStatusSchema, status as never, { strict: true });
  return { ...status, codes: status.signals.map(({ code }) => code) };
};

it('says how many programs there are, how often they called and how old the backup is', () => {
  const status = read({ accessProblems: [], restoring: false });
  expect(status).toMatchObject({ app: 'api', health: 'ok', codes: [], capabilities: [] });
  expect(status.counters).toEqual({ programs: 3, calls_24h: 12, backup_age_seconds: 7200 });
});

it('names an unfinished restore, and a login that no owner request can pass', () => {
  const troubled = read({ accessProblems: ['access_audience'], restoring: true });
  expect(troubled.codes).toEqual(['access_not_configured', 'maintenance_mode']);
  expect(troubled).toMatchObject({ health: 'down', modes: { maintenance: true } });
});
