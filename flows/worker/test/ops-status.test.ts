import { expect, it } from 'vitest';
import { PLAN_BY_ID, stuckFlows } from '../src/engine.ts';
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
  lastFailure: null,
  failures: {},
  stuckFlows: [],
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
    {
      ...healthy,
      accessProblems: ['access_audience'],
      failedRuns: 2,
      failures: { watch_unavailable: 2 },
      lastFailure: NOW,
      stuckFlows: ['RATE-limited'],
      restoring: true,
    },
    NOW,
  );
  const codes = status.signals.map(({ code }) => code);
  expect(codes).toContain('access_not_configured');
  expect(status.signals).toContainEqual(
    expect.objectContaining({
      code: 'run_failed',
      metrics: { count: 2, cause_watch_unavailable: 2, last_failure_ms: NOW },
    }),
  );
  expect(status.signals).toContainEqual(
    expect.objectContaining({ code: 'start_stuck', metrics: { count: 1, cause_rate_limited: 1 } }),
  );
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
  db.run(
    `INSERT INTO run_steps (run_id,step,position,state,started,ended,tries,input,output,line,failure,attempted)
    VALUES ('recent','read',0,'failed',?,?,1,'{}','{}','','not_found',?)`,
    NOW - HOUR,
    NOW,
    NOW,
  );
  expect(db.failures(NOW)).toEqual({ not_found: 1 });
  // When the failed step began, not when it gave up: a wait may have begun long before.
  expect(db.lastFailure(NOW)).toBe(NOW - HOUR);
  const recent = db.find('recent');
  if (recent) db.retry(recent, NOW);
  expect(db.failedCount(NOW)).toBe(0);
  expect(db.lastFailure(NOW)).toBeNull();
});

it('counts a flow as stuck after two hours without an answer, or when its source never gave one', () => {
  const db = emptyStore();
  const poll = (id: string, lastAnswer: number | null, error: string) => {
    db.savePoll(id, { lastAnswer, nextPoll: NOW, error });
    return stuckFlows(db, NOW);
  };
  expect(poll('page_changed', NOW - 2 * HOUR, 'unavailable')).toEqual([]);
  expect(poll('page_changed', NOW - 2 * HOUR - 1, 'unavailable')).toEqual(['unavailable']);
  expect(poll('page_broken', null, 'watch_not_configured').sort()).toEqual(['unavailable', 'watch_not_configured']);
  db.paused('page_broken', true, NOW);
  expect(stuckFlows(db, NOW)).toEqual(['unavailable']);
  expect(poll('page_changed', NOW - 3 * HOUR, '')).toEqual([]);
});
