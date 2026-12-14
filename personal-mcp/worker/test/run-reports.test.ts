import { expect, it } from 'vitest';
import {
  BRIEF_REPORTS,
  REPORT_CHARS,
  REPORTS_KEPT,
  RUN_KINDS,
  RunReportStore,
  registerRunReportTools,
} from '../src/run-reports.ts';
import { createTestWorkStorage, createToolCaller } from './harness.ts';

function setup() {
  const store = new RunReportStore(createTestWorkStorage());
  const call = createToolCaller('run-reports-test', (server) => {
    registerRunReportTools(server, store);
  });
  return { store, call };
}

it('keeps the first report for a run and day, and serves the ones left since a time, newest first', () => {
  const { store } = setup();
  const report = { run: 'dependency_upgrade' as const, day: '2026-12-14', summary: 'Synthetic: merged one group.' };
  expect(store.report(report, new Date('2026-12-14T22:00:00Z'))).toEqual({
    run: 'dependency_upgrade',
    day: '2026-12-14',
    recorded: true,
    reported_at: '2026-12-14T22:00:00.000Z',
  });
  // A later report for the same run and day does not replace the first.
  expect(store.report({ ...report, summary: 'Synthetic: second try.' }, new Date('2026-12-14T23:00:00Z'))).toEqual({
    run: 'dependency_upgrade',
    day: '2026-12-14',
    recorded: false,
    reported_at: '2026-12-14T22:00:00.000Z',
  });
  const next = { run: 'dependency_upgrade' as const, day: '2026-12-21', summary: 'Synthetic: upgraded the toolchain.' };
  store.report(next, new Date('2026-12-21T22:30:00Z'));
  expect(store.since('2026-12-14T00:00:00Z')).toEqual([
    { ...next, reported_at: '2026-12-21T22:30:00.000Z' },
    { ...report, reported_at: '2026-12-14T22:00:00.000Z' },
  ]);
  expect(store.since('2026-12-21T22:30:01Z')).toEqual([]);
});

it("keeps the newest reports per run and refuses a day that is not the run's own", () => {
  const storage = createTestWorkStorage();
  const store = new RunReportStore(storage);
  const start = Date.parse('2026-01-01T20:00:00Z');
  for (let index = 0; index < REPORTS_KEPT + 3; index++) {
    const at = new Date(start + index * 86_400_000);
    store.report({ run: 'dependency_upgrade', day: at.toISOString().slice(0, 10), summary: `Synthetic ${index}.` }, at);
  }
  const kept = storage.sql
    .exec<{ run: string; days: number; oldest: string }>(
      'SELECT run, count(*) AS days, min(day) AS oldest FROM run_reports GROUP BY run ORDER BY run',
    )
    .toArray();
  // The three oldest days fell out.
  expect(kept).toEqual([{ run: 'dependency_upgrade', days: REPORTS_KEPT, oldest: '2026-01-04' }]);
  expect(() =>
    store.report({ run: 'dependency_upgrade', day: '2026-01-01', summary: 'Synthetic.' }, new Date('2026-03-15')),
  ).toThrow("day must be the run's own day.");
  expect(() =>
    store.report({ run: 'dependency_upgrade', day: '2026-02-30', summary: 'Synthetic.' }, new Date('2026-02-28')),
  ).toThrow('day must be a real date');
});

it('validates the tool input and answers whether the report was recorded', async () => {
  const { call } = setup();
  const day = new Date().toISOString().slice(0, 10);
  const first = await call('run_report', { run: 'dependency_upgrade', day, summary: ' Synthetic summary. ' });
  expect(first.result?.structuredContent).toMatchObject({ run: 'dependency_upgrade', day, recorded: true });
  const again = await call('run_report', { run: 'dependency_upgrade', day, summary: 'Synthetic other.' });
  expect(again.result?.structuredContent).toMatchObject({ recorded: false });
  for (const bad of [
    { run: 'graph_review', day, summary: 'Synthetic.' },
    { run: 'dependency_upgrade', day, summary: '' },
    { run: 'dependency_upgrade', day, summary: 'x'.repeat(REPORT_CHARS + 1) },
    { run: 'dependency_upgrade', day: '15 Dec', summary: 'Synthetic.' },
    { run: 'dependency_upgrade', day, summary: 'Synthetic.', extra: true },
  ]) {
    const answer = await call('run_report', bad);
    expect(answer.result?.isError || answer.error !== undefined).toBe(true);
  }
});

it("relays one Monday's report from every scheduled run", () => {
  const { store } = setup();
  RUN_KINDS.forEach((run, index) => {
    const at = new Date(Date.parse('2026-12-21T21:00:00Z') + index * 3_600_000);
    expect(store.report({ run, day: '2026-12-21', summary: `Synthetic report of ${run}.` }, at)).toMatchObject({
      recorded: true,
    });
  });
  expect(BRIEF_REPORTS).toBeGreaterThan(RUN_KINDS.length);
  const relayed = store.since('2026-12-21T00:00:00Z');
  expect(relayed.map((report) => report.run)).toEqual([...RUN_KINDS].reverse());
});
