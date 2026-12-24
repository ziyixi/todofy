import { ReadSchedulesResponseSchema } from '@ziyixi/proto/assistant/records/v1/records_service_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { describe, expect, it } from 'vitest';
import { dueBetween, lastDue, nextDue, parseSchedule } from '../src/cron.ts';
import { type ListedTask, RUNNING_MS, ScheduleStore, TASKS_MAX } from '../src/schedules.ts';
import { createTestWorkStorage } from './harness.ts';

const MINUTE = 60_000;
const at = (time: string) => Date.parse(time);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const PACIFIC = 'CRON_TZ=America/Los_Angeles';

/** Synthetic tasks: a morning one at 07:30, a check at 08:21 and an evening one on Wednesdays, all Pacific. */
const morning: ListedTask = {
  trigger_id: 'trig_morning',
  name: 'Synthetic morning',
  cron: `${PACIFIC} 30 7 * * *`,
  enabled: true,
  task: 'morning',
  valid_minutes: 270,
  evidence: 'day_brief',
};
const check: ListedTask = {
  trigger_id: 'trig_check',
  name: 'Synthetic check',
  cron: `${PACIFIC} 21 8 * * *`,
  enabled: true,
  task: 'check',
};
const START = at('2030-01-01T00:00:00Z');

function setup(tasks: readonly ListedTask[] = [morning, check]) {
  const store = new ScheduleStore(createTestWorkStorage());
  store.sync('chan-synthetic', tasks, START);
  /** The run of `task` due at `due`, as a read at `now` judges it. */
  const run = (task: string, due: string, now: string) =>
    store
      .view(at(now))
      .tasks.find((entry) => entry.task === task)
      ?.runs.find((entry) => entry.due_at === new Date(due).toISOString());
  return { store, run };
}

describe('a schedule', () => {
  it('reads five fields in their zone, or in UTC without one', () => {
    expect(parseSchedule(`${PACIFIC}  30 7 * * *`)).toEqual({ cron: '30 7 * * *', zone: 'America/Los_Angeles' });
    expect(parseSchedule('6 16 * * *')).toEqual({ cron: '6 16 * * *', zone: 'UTC' });
    for (const bad of ['', '30 7 * *', '0 30 7 * * *', '61 7 * * *', 'CRON_TZ=Nowhere/Land 30 7 * * *', '0 0 31 2 *'])
      expect(parseSchedule(bad)).toBeNull();
  });

  it('is due at the local time across a change of clocks', () => {
    const schedule = { cron: '30 7 * * *', zone: 'America/Los_Angeles' };
    // Clocks go forward on 2030-03-10 and back on 2030-11-03.
    expect(iso(nextDue(schedule, at('2030-03-09T16:00:00Z')))).toBe('2030-03-10T14:30:00.000Z');
    expect(iso(nextDue(schedule, at('2030-11-02T15:00:00Z')))).toBe('2030-11-03T15:30:00.000Z');
    // Both ends: a due time itself is the last one, and the next one comes after it.
    const due = at('2030-01-02T15:30:00Z');
    expect(lastDue(schedule, due)).toBe(due);
    expect(lastDue(schedule, due - 1)).toBe(due - 24 * 60 * MINUTE);
    expect(nextDue(schedule, due)).toBe(due + 24 * 60 * MINUTE);
    expect(dueBetween(schedule, due, due + 48 * 60 * MINUTE).map(iso)).toEqual([
      '2030-01-03T15:30:00.000Z',
      '2030-01-04T15:30:00.000Z',
    ]);
  });
});

describe('a run', () => {
  it('is done once: a second start is told to stop while it runs and after it is done', () => {
    const { store, run } = setup();
    const due = '2030-01-02T16:21:00Z';
    expect(store.start('check', at('2030-01-02T16:21:20Z'))).toMatchObject({
      task: 'check',
      channel: 'chan-synthetic',
      due_at: '2030-01-02T16:21:00.000Z',
      go: true,
      reason: 'start',
      owed: [],
      sync_due: false,
    });
    // The same start, asked again because its answer was lost, goes on; another run does not.
    expect(store.start('check', at('2030-01-02T16:22:00Z'))).toMatchObject({ go: true, reason: 'running' });
    expect(store.start('check', at('2030-01-02T16:50:00Z'))).toMatchObject({ go: false, reason: 'running' });
    expect(run('check', due, '2030-01-02T16:50:00Z')).toMatchObject({ state: 'running', starts: 1, made_up: false });
    expect(store.finish('check', 'done', null, at('2030-01-02T16:55:00Z'))).toEqual({
      task: 'check',
      recorded: true,
      due_at: '2030-01-02T16:21:00.000Z',
      outcome: 'done',
    });
    expect(store.start('check', at('2030-01-02T18:00:00Z'))).toMatchObject({ go: false, reason: 'done' });
    expect(store.finish('check', 'failed', 'late', at('2030-01-02T18:00:00Z'))).toEqual({
      task: 'check',
      recorded: false,
    });
    expect(run('check', due, '2030-01-02T18:00:00Z')).toEqual({
      due_at: '2030-01-02T16:21:00.000Z',
      state: 'done',
      made_up: false,
      starts: 1,
      started_at: '2030-01-02T16:21:20.000Z',
      finished_at: '2030-01-02T16:55:00.000Z',
      code: null,
    });
  });

  it('may start a little early, and a finish whose start was lost still counts', () => {
    const { store, run } = setup();
    expect(store.start('check', at('2030-01-02T16:18:00Z'))).toMatchObject({
      due_at: '2030-01-02T16:21:00.000Z',
      reason: 'start',
    });
    store.finish('check', 'done', null, at('2030-01-02T16:19:00Z'));
    expect(run('check', '2030-01-02T16:21:00Z', '2030-01-02T16:21:00Z')).toMatchObject({ state: 'done', starts: 1 });
    expect(store.finish('check', 'done', null, at('2030-01-03T16:30:00Z'))).toMatchObject({ recorded: true });
    expect(run('check', '2030-01-03T16:21:00Z', '2030-01-03T17:00:00Z')).toMatchObject({ state: 'done', starts: 1 });
  });

  it('that ends after the next time has come is the one recorded, and the next one still comes', () => {
    const hourly: ListedTask = { ...check, trigger_id: 'trig_hourly', task: 'hourly', cron: `${PACIFIC} 0 * * * *` };
    const { store, run } = setup([hourly]);
    const [ten, eleven] = ['2030-01-02T18:00:00Z', '2030-01-02T19:00:00Z'] as const;
    expect(store.start('hourly', at('2030-01-02T18:50:00Z'))).toMatchObject({ due_at: '2030-01-02T18:00:00.000Z' });
    const now = '2030-01-02T19:01:00Z';
    expect(store.finish('hourly', 'done', null, at(now))).toMatchObject({ due_at: '2030-01-02T18:00:00.000Z' });
    expect(run('hourly', ten, now)).toMatchObject({ state: 'done' });
    // The same end, sent again after a lost answer, is not the next run's.
    expect(store.finish('hourly', 'done', null, at(now) + 5000)).toEqual({ task: 'hourly', recorded: false });
    expect(run('hourly', eleven, now)).toMatchObject({ state: 'waiting', starts: 0 });
    store.start('hourly', at('2030-01-02T19:02:00Z'));
    store.finish('hourly', 'done', null, at('2030-01-02T19:05:00Z'));
    expect(run('hourly', eleven, '2030-01-02T19:05:00Z')).toMatchObject({ state: 'done' });
    // A run that fell silent long ago is not what ends now, and an end said twice reaches no other run.
    store.start('hourly', at('2030-01-02T20:00:00Z'));
    store.start('hourly', at('2030-01-02T21:00:00Z'));
    const end = at('2030-01-02T21:05:00Z');
    expect(store.finish('hourly', 'done', null, end)).toMatchObject({ due_at: '2030-01-02T21:00:00.000Z' });
    expect(store.finish('hourly', 'done', null, end)).toEqual({ task: 'hourly', recorded: false });
    store.start('hourly', at('2030-01-02T22:00:00Z'));
    expect(store.finish('hourly', 'done', null, at('2030-01-03T00:01:00Z'))).toMatchObject({
      due_at: '2030-01-03T00:00:00.000Z',
    });
  });

  it('is unknown, not missed, until the task reports for the first time', () => {
    const { store } = setup();
    const before = store.view(at('2030-01-05T00:00:00Z')).tasks.map((task) => [task.watched_since, task.runs.length]);
    expect(before).toEqual([
      [null, 0],
      [null, 0],
    ]);
    // A first run far outside its time is an extra one; the task is watched from its next time on.
    expect(store.start('morning', at('2030-01-05T06:00:00Z'))).toMatchObject({
      due_at: null,
      go: true,
      reason: 'extra',
    });
    const task = store.view(at('2030-01-05T07:00:00Z')).tasks.find((entry) => entry.task === 'morning');
    expect(task).toMatchObject({ watched_since: '2030-01-05T15:30:00.000Z', runs: [] });
  });

  it('that was done last stays known after its run left the view', () => {
    const { store } = setup();
    const lastDone = (now: string) => store.view(at(now)).tasks.find((entry) => entry.task === 'check')?.last_done_at;
    expect(lastDone('2030-01-01T12:00:00Z')).toBeNull();
    store.start('check', at('2030-01-02T16:21:00Z'));
    store.finish('check', 'done', null, at('2030-01-02T16:25:00Z'));
    store.start('check', at('2030-01-03T16:21:00Z'));
    store.finish('check', 'failed', 'source_unavailable', at('2030-01-03T16:22:00Z'));
    expect(lastDone('2030-02-20T00:00:00Z')).toBe('2030-01-02T16:25:00.000Z');
  });

  it('is announced a day ahead, and not once its task has stopped', () => {
    const { store } = setup();
    const upcoming = (now: string) => store.view(at(now)).tasks.map((entry) => [entry.task, entry.upcoming]);
    expect(upcoming('2030-01-01T16:00:00Z')).toEqual([
      ['check', ['2030-01-01T16:21:00.000Z']],
      ['morning', ['2030-01-02T15:30:00.000Z']],
    ]);
    store.sync('chan-synthetic', [morning], at('2030-01-01T17:00:00Z'));
    expect(upcoming('2030-01-01T17:00:00Z')).toEqual([
      ['morning', ['2030-01-02T15:30:00.000Z']],
      ['check', []],
    ]);
  });

  it('that failed or never said it was done is started once more, then stands', () => {
    const { store, run } = setup();
    const due = '2030-01-02T16:21:00Z';
    store.start('check', at(due));
    const late = new Date(at(due) + RUNNING_MS).toISOString();
    expect(run('check', due, late)).toMatchObject({ state: 'owed' });
    expect(store.start('check', at(late))).toMatchObject({ go: true, reason: 'made_up' });
    store.finish('check', 'failed', 'source_unavailable', at(late) + MINUTE);
    expect(run('check', due, '2030-01-02T19:00:00Z')).toMatchObject({
      state: 'failed',
      made_up: true,
      starts: 2,
      code: 'source_unavailable',
    });
    expect(store.start('check', at('2030-01-02T19:00:00Z'))).toMatchObject({ go: false, reason: 'too_late' });
  });
});

describe('an owed run', () => {
  /** Both tasks watched since 01-02; the check never starts on 01-03. */
  function owing() {
    const both = setup();
    for (const task of ['morning', 'check']) {
      both.store.start(task, at('2030-01-02T16:21:00Z'));
      both.store.finish(task, 'done', null, at('2030-01-02T16:30:00Z'));
    }
    return both;
  }

  it('is handed to the next task that starts, again when nothing came of it, and never to itself', () => {
    const { store, run } = owing();
    // The morning task did not start at 07:30: by 08:21 the check is handed it.
    const answer = store.start('check', at('2030-01-03T16:21:00Z'));
    expect(answer.owed).toEqual([
      { task: 'morning', name: 'Synthetic morning', trigger_id: 'trig_morning', due_at: '2030-01-03T15:30:00.000Z' },
    ]);
    // Handed out a moment ago; the quota was out again, so 45 minutes later it is handed out once more.
    expect(store.start('check', at('2030-01-03T16:25:00Z')).owed).toEqual([]);
    expect(store.start('check', at('2030-01-03T17:07:00Z')).owed).toHaveLength(1);
    // It starts late: made up. After that nobody is handed it.
    expect(store.start('morning', at('2030-01-03T17:10:00Z'))).toMatchObject({ go: true, reason: 'made_up', owed: [] });
    store.finish('morning', 'done', null, at('2030-01-03T17:12:00Z'));
    expect(run('morning', '2030-01-03T15:30:00Z', '2030-01-03T18:00:00Z')).toMatchObject({
      state: 'done',
      made_up: true,
    });
    expect(store.start('check', at('2030-01-03T18:30:00Z')).owed).toEqual([]);
  });

  it('is missed once it is no longer worth making up', () => {
    const { store, run } = owing();
    const due = '2030-01-03T15:30:00Z';
    expect(run('morning', due, '2030-01-03T15:45:00Z')).toMatchObject({ state: 'waiting' });
    expect(run('morning', due, '2030-01-03T16:00:00Z')).toMatchObject({ state: 'owed' });
    expect(run('morning', due, '2030-01-03T20:00:00Z')).toMatchObject({ state: 'missed', starts: 0, started_at: null });
    expect(store.start('check', at('2030-01-03T20:00:00Z')).owed).toEqual([]);
    expect(store.start('morning', at('2030-01-03T20:00:00Z'))).toMatchObject({ go: false, reason: 'too_late' });
  });

  it('of several comes the one that expires first, and a task that asks for no second start is left alone', () => {
    const never: ListedTask = { ...check, trigger_id: 'trig_never', task: 'never', name: 'Never', make_up: 'none' };
    const once: ListedTask = {
      ...check,
      trigger_id: 'trig_once',
      task: 'once',
      name: 'Once',
      make_up: 'rerun_unstarted',
    };
    const { store, run } = setup([check, morning, never, once]);
    for (const task of ['morning', 'check', 'never', 'once']) {
      store.start(task, at('2030-01-02T16:21:00Z'));
      store.finish(task, 'done', null, at('2030-01-02T16:22:00Z'));
    }
    store.start('once', at('2030-01-03T16:21:00Z'));
    store.sync('chan-other', [{ ...morning, trigger_id: 'trig_other', task: 'other' }], at('2030-01-03T16:21:00Z'));
    // At 10:21 the once-started one is unfinished, not owed; the morning (until 12:00) comes before the check.
    expect(store.start('other', at('2030-01-03T18:21:00Z')).owed.map((entry) => entry.task)).toEqual([
      'morning',
      'check',
    ]);
    expect(run('never', '2030-01-03T16:21:00Z', '2030-01-03T18:21:00Z')).toMatchObject({ state: 'missed' });
    expect(run('once', '2030-01-03T16:21:00Z', '2030-01-03T18:21:00Z')).toMatchObject({ state: 'unfinished' });
  });

  it('of the time a task had before is made up once by its own start too', () => {
    const { store, run } = owing();
    // The morning of 01-03 was missed; the owner moves the task to 08:15, which has passed as well.
    store.sync('chan-synthetic', [{ ...morning, cron: `${PACIFIC} 15 8 * * *` }, check], at('2030-01-03T16:20:00Z'));
    expect(store.start('check', at('2030-01-03T16:21:00Z')).owed.map((entry) => entry.task)).toEqual(['morning']);
    const due_at = '2030-01-03T15:30:00.000Z';
    expect(store.start('morning', at('2030-01-03T16:25:00Z'))).toMatchObject({ go: true, reason: 'made_up', due_at });
    expect(store.finish('morning', 'done', null, at('2030-01-03T16:30:00Z'))).toMatchObject({ recorded: true, due_at });
    expect(run('morning', due_at, '2030-01-03T18:00:00Z')).toMatchObject({ state: 'done', made_up: true, starts: 1 });
    expect(store.start('check', at('2030-01-03T18:00:00Z')).owed).toEqual([]);
    // A start by hand after that is an extra one, not a second start of the old run.
    expect(store.start('morning', at('2030-01-03T18:00:00Z'))).toMatchObject({ go: true, reason: 'extra' });
  });

  it('is handed only to a task of the same assistant, or to anyone while either is not known', () => {
    const { store } = owing();
    const other: ListedTask = { ...check, trigger_id: 'other-1', task: 'elsewhere', name: 'Elsewhere' };
    store.sync('chan-elsewhere', [other], at('2030-01-02T17:00:00Z'), 'second');
    const owed = (task: string, time: string, assistant?: string) =>
      store.start(task, at(time), assistant).owed.map((entry) => entry.task);
    // The morning's assistant is not known yet; from the check's own start on, the check's is.
    expect(owed('elsewhere', '2030-01-03T16:21:00Z', 'second')).toEqual(['morning']);
    store.sync('chan-synthetic', [morning, check], at('2030-01-03T16:30:00Z'), 'first');
    expect(owed('elsewhere', '2030-01-03T17:07:00Z', 'second')).toEqual([]);
    expect(owed('check', '2030-01-03T17:10:00Z')).toEqual(['morning']);
  });
});

describe('the assistant that runs a task', () => {
  const runners = (store: ScheduleStore) =>
    (store.summary(START) as { tasks: { task: string; assistant: string | null }[] }).tasks.map((task) => [
      task.task,
      task.assistant,
    ]);

  it('is learned from its list or its first start, and follows the task when another one takes it over', () => {
    const { store } = setup();
    expect(runners(store)).toEqual([
      ['check', null],
      ['morning', null],
    ]);
    store.start('check', at('2030-01-02T16:21:00Z'), 'first');
    store.finish('check', 'done', null, at('2030-01-02T16:30:00Z'));
    store.sync('chan-synthetic', [morning, check], at('2030-01-02T17:00:00Z'));
    expect(runners(store)).toEqual([
      ['check', 'first'],
      ['morning', null],
    ]);
    // Another assistant lists the same task with a trigger of its own: the task moves and keeps its past.
    const moved = store.sync('chan-new', [{ ...check, trigger_id: 'new-1' }], at('2030-01-02T18:00:00Z'), 'second');
    expect(moved).toMatchObject({ registered: [], changed: ['check'] });
    expect(runners(store)[0]).toEqual(['check', 'second']);
    const after = store.view(at('2030-01-02T18:00:00Z')).tasks.find((task) => task.task === 'check');
    expect(after?.runs).toHaveLength(1);
    // A trigger that changed hands with nobody named is nobody's until it reports.
    store.sync('chan-new', [{ ...check, trigger_id: 'new-2' }], at('2030-01-02T19:00:00Z'));
    expect(runners(store)[0]).toEqual(['check', null]);
  });

  it('is added to a registry that was written before it was kept', () => {
    const storage = createTestWorkStorage();
    new ScheduleStore(storage).sync('chan-synthetic', [morning], START);
    storage.sql.exec('ALTER TABLE scheduled_tasks DROP COLUMN assistant');
    const store = new ScheduleStore(storage);
    expect(runners(store)).toEqual([['morning', null]]);
    store.start('morning', at('2030-01-02T15:30:00Z'), 'first');
    expect(runners(store)).toEqual([['morning', 'first']]);
  });
});

describe("a channel's list", () => {
  it('registers, changes and stops tasks, and keeps their runs and rules', () => {
    const { store } = setup();
    store.start('check', at('2030-01-02T16:21:00Z'));
    store.finish('check', 'done', null, at('2030-01-02T16:22:00Z'));
    const now = at('2030-01-02T20:00:00Z');
    const { task: _key, valid_minutes: _valid, evidence: _evidence, ...listed } = morning;
    expect(store.sync('chan-synthetic', [{ ...listed, cron: `${PACIFIC} 45 7 * * *` }], now)).toEqual({
      channel: 'chan-synthetic',
      registered: [],
      changed: ['morning'],
      stopped: ['check'],
      refused: [],
    });
    const view = store.view(at('2030-01-03T00:00:00Z'));
    expect(view.last_sync_at).toBe('2030-01-02T20:00:00.000Z');
    expect(
      view.tasks.map((task) => [task.task, task.enabled, task.next_at, task.valid_minutes, task.runs.length]),
    ).toEqual([
      ['morning', true, '2030-01-03T15:45:00.000Z', 270, 0],
      ['check', false, null, 720, 1],
    ]);
    // A stopped task owes nothing, and its time passes without a run.
    expect(store.view(at('2030-01-05T00:00:00Z')).tasks[1]?.runs).toHaveLength(1);
    expect(store.start('check', at('2030-01-05T00:00:00Z'))).toMatchObject({ go: true, reason: 'extra' });
  });

  it('leaves other channels alone, and names what it cannot register', () => {
    const { store } = setup();
    const listed = { ...check, task: undefined };
    const answer = store.sync(
      'chan-other',
      [
        { ...listed, trigger_id: 'trig_New-1234567890' },
        { ...listed, trigger_id: 'trig_bad', cron: 'every day' },
        { ...listed, trigger_id: 'trig_often', cron: '*/10 * * * *' },
      ],
      START,
    );
    expect(answer).toMatchObject({
      registered: ['task-1234567890'],
      stopped: [],
      refused: [
        { trigger_id: 'trig_bad', reason: 'cron_not_read' },
        { trigger_id: 'trig_often', reason: 'too_often' },
      ],
    });
    const more = Array.from({ length: TASKS_MAX }, (_, index) => ({ ...listed, trigger_id: `trig_${String(index)}` }));
    const full = store.sync('chan-third', more, START) as { registered: string[]; refused: { reason: string }[] };
    expect(full.registered).toHaveLength(TASKS_MAX - 3);
    expect(new Set(full.refused.map((entry) => entry.reason))).toEqual(new Set(['registry_full']));
    expect(() => store.start('nobody', START)).toThrow('No scheduled task is registered under this key.');
  });

  it('is asked for again after a week', () => {
    const { store } = setup();
    expect(store.start('check', at('2030-01-07T16:21:00Z')).sync_due).toBe(false);
    expect(store.start('check', at('2030-01-08T16:21:00Z')).sync_due).toBe(true);
  });
});

it('records a start the server saw for the task that has that evidence, and for no other', () => {
  const { store } = setup();
  const due = '2030-01-02T15:30:00Z';
  expect(store.startBy('ops_brief', at(due))).toBeNull();
  expect(store.startBy('day_brief', at(due))).toMatchObject({ task: 'morning', go: true });
  // The task said so itself before it read its brief: it goes on, however long that took.
  expect(store.startBy('day_brief', at('2030-01-02T15:55:00Z'))).toMatchObject({ go: true, reason: 'running' });
});

it('stops a task whose evidence no call gives any more, and keeps it for the owner to start again', () => {
  const storage = createTestWorkStorage();
  const old = new ScheduleStore(storage);
  old.sync('chan-synthetic', [morning, check], START, 'claude');
  old.start('check', at('2030-01-01T16:21:00Z'));
  old.finish('check', 'done', null, at('2030-01-01T16:25:00Z'));
  storage.sql.exec("UPDATE scheduled_tasks SET evidence='ops_round' WHERE task='check'");

  const store = new ScheduleStore(storage);
  const seen = (now: number) => store.registered(now).find((entry) => entry.task === 'check');
  const later = at('2030-01-04T00:00:00Z');
  expect(seen(later)).toMatchObject({ enabled: false, evidence: 'checkin', assistant: 'claude', next_at: null });
  expect(store.view(later).tasks.find((entry) => entry.task === 'check')?.runs).toMatchObject([{ state: 'done' }]);
  expect(store.next('claude', at('2030-01-03T16:21:00Z'))).toBeNull();
  store.set({ task: 'check', enabled: true }, 'claude', later);
  expect(seen(later)).toMatchObject({ enabled: true, evidence: 'checkin' });
});

describe('an assistant on alarms, which reports no list', () => {
  it('has its old runs dropped, but for the last one that was done', () => {
    const { store } = setup();
    store.hand(['morning', 'check'], 'first', START);
    const kept = (task: string, now: number) =>
      store
        .view(now, 0)
        .tasks.find((entry) => entry.task === task)
        ?.runs.map((entry) => entry.due_at) ?? [];
    expect(store.next('first', at('2030-01-02T15:30:00Z'))).toMatchObject({ task: 'morning' });
    store.finish('morning', 'done', null, at('2030-01-02T15:31:00Z'));
    const later = at('2030-01-02T15:30:00Z') + 400 * 24 * 60 * MINUTE;
    expect(kept('check', later)).toHaveLength(401);
    store.next('first', later);
    expect(kept('check', later)[0]).toBe('2030-10-10T15:21:00.000Z');
    // Of the task that was done once, that run stays beside those of the last 120 days.
    expect(kept('morning', later).slice(0, 2)).toEqual(['2030-01-02T15:30:00.000Z', '2030-10-10T14:30:00.000Z']);
  });

  it('has its registry confirmed by each task it is handed, and by nothing else', () => {
    const { store } = setup();
    store.hand(['morning', 'check'], 'first', START);
    const synced = (now: string) => store.view(at(now)).last_sync_at;
    expect(synced('2030-01-12T15:00:00Z')).toBe('2030-01-01T00:00:00.000Z');
    expect(store.next('first', at('2030-01-12T14:00:00Z'))).toBeNull();
    expect(synced('2030-01-12T15:00:00Z')).toBe('2030-01-01T00:00:00.000Z');
    expect(store.next('first', at('2030-01-12T15:30:00Z'))).toMatchObject({
      task: 'morning',
      due_at: expect.any(String) as string,
    });
    expect(synced('2030-01-12T15:31:00Z')).toBe('2030-01-12T15:30:00.000Z');
  });
});

it('answers Home and the assistant in the shape of the contract', () => {
  const { store } = setup();
  store.start('check', at('2030-01-02T16:21:00Z'));
  const now = at('2030-02-20T00:00:00Z');
  const view = store.view(now);
  expect(() => fromWire(ReadSchedulesResponseSchema, view, { strict: true })).not.toThrow();
  const runs = view.tasks.find((task) => task.task === 'check')?.runs ?? [];
  // The last 28 days only.
  expect(runs).toHaveLength(28);
  expect(runs.at(-1)).toMatchObject({ due_at: '2030-02-19T16:21:00.000Z', state: 'owed' });
  const summary = store.summary(now) as { tasks: { runs: unknown[] }[] };
  expect(summary.tasks.map((task) => task.runs.length)).toEqual([3, 0]);
  expect(summary.tasks[0]).toMatchObject({ task: 'check', evidence: 'checkin', assistant: null });
});
