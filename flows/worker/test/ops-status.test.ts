import { expect, it } from 'vitest';
import { PLAN_BY_ID, stuckFlowCount } from '../src/engine.ts';
import { appStatus, type AppFacts } from '../src/ops-status.ts';
import { DAY } from '../src/store.ts';
import { emptyStore } from './memory-store.ts';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const HOUR = DAY / 24;

const healthy: AppFacts = {
  accessProblems: [],
  host: 'flows.ziyixi.science',
  flows: 3,
  activeRuns: 0,
  failedRuns: 0,
  stuckFlows: 0,
  restoring: false,
  unrestored: null,
  backup: null,
  verify: null,
  copy: null,
};

it('reports clean health with counters when everything is healthy', () => {
  const status = appStatus(healthy, NOW);
  expect(status.health).toBe('ok');
  expect(status.signals).toEqual([]);
  expect(status.counters).toMatchObject({ flows: 3, active_runs: 0, failed_runs: 0, stuck_flows: 0 });
});

it('reports access_not_configured, run_failed, start_stuck and maintenance_mode', () => {
  const status = appStatus(
    { ...healthy, accessProblems: ['access_audience'], failedRuns: 2, stuckFlows: 1, restoring: true },
    NOW,
  );
  const codes = status.signals.map(({ code }) => code);
  expect(codes).toContain('access_not_configured');
  expect(status.signals).toContainEqual(expect.objectContaining({ code: 'run_failed', metrics: { count: 2 } }));
  expect(status.signals).toContainEqual(expect.objectContaining({ code: 'start_stuck', metrics: { count: 1 } }));
  expect(status.modes).toMatchObject({ maintenance: true });
});

it('counts the runs that failed in the last seven days, until they are tried again', () => {
  const db = emptyStore();
  const plan = PLAN_BY_ID.get('paper');
  if (!plan) throw new Error('missing paper flow');
  for (const [id, ended] of [
    ['old', NOW - 7 * DAY - 1],
    ['recent', NOW - 7 * DAY],
  ] as const) {
    const inputs = { link: `https://papers.example.test/${id}` };
    db.start(plan, { id, inputs, item: {}, origin: 'page', now: ended - HOUR, title: id });
    db.run("UPDATE runs SET state='failed',ended=?,due=NULL,retryable=1 WHERE id=?", ended, id);
  }
  expect(db.failedCount(NOW)).toBe(1);
  const recent = db.find('recent');
  if (recent) db.retry(recent, NOW);
  expect(db.failedCount(NOW)).toBe(0);
});

it('counts a flow as stuck after two hours without an answer, or when its source never gave one', () => {
  const db = emptyStore();
  const poll = (id: string, lastAnswer: number | null, error: string) => {
    db.savePoll(id, { lastAnswer, nextPoll: NOW, error });
    return stuckFlowCount(db, NOW);
  };
  expect(poll('page_changed', NOW - 2 * HOUR, 'unavailable')).toBe(0);
  expect(poll('page_changed', NOW - 2 * HOUR - 1, 'unavailable')).toBe(1);
  expect(poll('page_broken', null, 'watch_not_configured')).toBe(2);
  db.paused('page_broken', true, NOW);
  expect(stuckFlowCount(db, NOW)).toBe(1);
  expect(poll('page_changed', NOW - 3 * HOUR, '')).toBe(0);
});
