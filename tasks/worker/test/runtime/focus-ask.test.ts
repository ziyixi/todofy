/**
 * A timer left running asks and is saved with the likely time (src/focus-ask.ts), and CheckFocusStep checks a step of a
 * day off or open again without an etag (src/focus-check.ts). Over the owner API and a real D1, with synthetic rows.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { addDays, localDate } from '@ziyixi/task-dates';
import { startHarness, type Harness } from './harness.ts';

let harness: Harness;
beforeAll(async () => {
  harness = await startHarness();
});
afterAll(async () => {
  await harness.dispose();
});

interface WireTask {
  id: string;
  name: string;
  etag: string;
  completed?: boolean;
  completed_count?: number;
  recurrence?: string;
  due_date?: string;
}
interface WireEntry {
  name: string;
  task_id: string;
  day: string;
  seconds: number;
  clock_seconds?: number;
  area?: string;
  etag: string;
}
interface WireTimer {
  state: string;
  task_id?: string;
  ask_after_seconds?: number;
  suggested_seconds?: number;
  off_computer?: boolean;
  etag: string;
}
interface WireDays {
  days: { day: string; task_ids?: string[]; done_task_ids?: string[] }[];
  entries?: WireEntry[];
  tasks?: { task_id: string; due_datetime?: string }[];
}
interface Checked {
  focus_days: WireDays;
  timer: WireTimer;
}

const today = () => localDate(Date.now(), 'America/Los_Angeles');
const minutes = (count: number) => count * 60;
async function ok<T>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<T>;
}
async function refusal(response: Response): Promise<string> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  return ((await response.json()) as { error: { status: string } }).error.status;
}
const get = async <T>(path: string) => ok<T>(await harness.fetch(`/api/tasks/v1/${path}`));
const post = (path: string, body: object) => harness.mutate('POST', `/api/tasks/v1/${path}`, body);
const taskNow = (id: string) => get<WireTask>(`tasks/${id}`);
const timer = () => get<WireTimer>('focusTimer');
const days = (day: string) => get<WireDays>(`focusDays?start_day=${day}&end_day=${day}`);

/** A step queued on `day`, today unless it says otherwise; `day: ''` queues it nowhere. */
async function step(title: string, extra: Record<string, unknown> = {}, day = today()): Promise<WireTask> {
  const made = await ok<WireTask>(
    await post(`tasks?request_id=${randomUUID()}`, { title: `Synthetic ${title}`, planning_flags: ['task'], ...extra }),
  );
  if (day)
    await ok(await post('focusDays:moveStep', { request_id: randomUUID(), task_id: made.id, destination_day: day }));
  return made;
}
async function command(action: string, extra: Record<string, unknown> = {}) {
  return post('focusTimer:command', { etag: (await timer()).etag, request_id: randomUUID(), action, ...extra });
}
const start = async (task: WireTask, extra: Record<string, unknown> = {}) =>
  (await ok<{ timer: WireTimer }>(await command('start', { task_id: task.id, ...extra }))).timer;
const stop = async (extra: Record<string, unknown> = {}) =>
  (await ok<{ entry?: WireEntry }>(await command('stop', extra))).entry;
const check = (task: WireTask, done: boolean, extra: Record<string, unknown> = {}) =>
  post('focusDays:checkStep', { task_id: task.id, day: today(), done, ...extra });
const checked = async (task: WireTask, done: boolean, extra: Record<string, unknown> = {}) =>
  ok<Checked>(await check(task, done, extra));
/** Moves the session back, as if it had run for `count` minutes more; `day` moves the day it counts on. */
async function elapse(count: number, day?: string) {
  await harness.db
    .prepare(
      "UPDATE focus_timer SET started_at=started_at-?1,segment_start=segment_start-?1,day=COALESCE(?2,day) WHERE id='timer'",
    )
    .bind(minutes(count) * 1000, day ?? null)
    .run();
}
async function entriesOf(task: WireTask, day = today()): Promise<WireEntry[]> {
  return ((await days(day)).entries ?? []).filter((entry) => entry.task_id === task.id);
}
const marks = ({ focus_days: read }: Checked, task: WireTask) => ({
  open: (read.days[0]?.task_ids ?? []).includes(task.id),
  done: (read.days[0]?.done_task_ids ?? []).includes(task.id),
});
const OPEN = { open: true, done: false };
const DONE = { open: false, done: true };

describe('a timer left running', () => {
  afterEach(async () => {
    if ((await timer()).state !== 'idle') await stop();
  });

  test.each([
    ['no estimate counts as 45 minutes', {}, 90, 45],
    ['twice the estimate', { duration_minutes: 60 }, 120, 60],
    ['at least 30 minutes over a short one', { duration_minutes: 10 }, 40, 10],
    ['never later than the 4 hours a session counts', { duration_minutes: 150 }, 240, 150],
    ['nor suggests more than those', { duration_minutes: 600 }, 240, 240],
  ])('asks after its estimate: %s', async (title, extra, askAfter, suggested) => {
    const started = await start(await step(title, extra, ''));
    expect(started).toMatchObject({ ask_after_seconds: minutes(askAfter), suggested_seconds: minutes(suggested) });
    expect(await timer()).toEqual(started);
  });

  test('a pomodoro ends by itself, so it never asks', async () => {
    // What an older Worker left in the idle row must not decide how long a pomodoro was.
    await harness.db
      .prepare("UPDATE focus_timer SET ask_after_seconds=60,suggested_seconds=60 WHERE id='timer' AND state='idle'")
      .run();
    const started = await start(await step('pomodoro', {}, ''), { target_seconds: 1500 });
    expect([started.ask_after_seconds, started.suggested_seconds]).toEqual([undefined, undefined]);
    expect(await refusal(await command('keep'))).toBe('FAILED_PRECONDITION');
  });

  test('stopped before it asks, it is saved whole; after, with the estimate and what the clock showed', async () => {
    const task = await step('forgotten', { duration_minutes: 45 }, '');
    await start(task);
    await elapse(89);
    expect(await stop()).toMatchObject({ seconds: minutes(89) });
    await start(task);
    await elapse(200);
    const saved = await stop();
    expect(saved).toMatchObject({ seconds: minutes(45), clock_seconds: minutes(200) });
    expect(await entriesOf(task)).toContainEqual(saved);
    expect((await timer()).ask_after_seconds).toBeUndefined();
  });

  test('a stop that says how long it was is saved with that, at most what it counted', async () => {
    const task = await step('answered', { duration_minutes: 45 }, '');
    await start(task);
    await elapse(200);
    expect(await stop({ recorded_seconds: minutes(75) })).toMatchObject({
      seconds: minutes(75),
      clock_seconds: minutes(200),
    });
    await start(task);
    await elapse(100);
    const whole = await stop({ recorded_seconds: minutes(240) });
    expect(whole).toMatchObject({ seconds: minutes(100) });
    expect(whole?.clock_seconds).toBeUndefined();
    await start(task);
    for (const seconds of [0, 59, 90, minutes(241)])
      expect(await refusal(await command('stop', { recorded_seconds: seconds }))).toBe('INVALID_ARGUMENT');
    expect(await refusal(await command('pause', { recorded_seconds: 60 }))).toBe('INVALID_ARGUMENT');
  });

  test('keep asks later and suggests the time reached, a pause moves neither', async () => {
    await start(await step('kept', { duration_minutes: 45 }, ''));
    await elapse(92);
    const kept = await ok<{ timer: WireTimer; entry?: WireEntry }>(await command('keep'));
    expect(kept.timer).toMatchObject({
      state: 'running',
      ask_after_seconds: minutes(92 + 45),
      suggested_seconds: minutes(90),
    });
    expect(kept.entry).toBeUndefined();
    const paused = await ok<{ timer: WireTimer }>(await command('pause'));
    expect(paused.timer).toMatchObject({ ask_after_seconds: minutes(137), suggested_seconds: minutes(90) });
    await ok(await command('resume'));
    await elapse(60);
    expect(await stop()).toMatchObject({ seconds: minutes(90), clock_seconds: minutes(152) });
  });

  test('keep before it asks never brings the question nearer; after 4 hours nothing is left to keep', async () => {
    const early = await start(await step('eager', { duration_minutes: 90 }, ''));
    expect((await ok<{ timer: WireTimer }>(await command('keep'))).timer).toMatchObject({
      ask_after_seconds: early.ask_after_seconds,
      suggested_seconds: early.suggested_seconds,
    });
    await elapse(230);
    expect((await ok<{ timer: WireTimer }>(await command('keep'))).timer.ask_after_seconds).toBe(minutes(240));
    await elapse(30);
    expect(await refusal(await command('keep'))).toBe('FAILED_PRECONDITION');
  });

  test('completing the task in another place saves the suggestion too', async () => {
    const task = await step('completed elsewhere', { duration_minutes: 30 });
    await start(task);
    await elapse(180);
    await ok(await post(`${task.name}:complete`, { etag: task.etag, request_id: randomUUID() }));
    expect(await entriesOf(task)).toEqual([
      expect.objectContaining({ seconds: minutes(30), clock_seconds: minutes(180) }),
    ]);
  });

  test('the record can be set to the whole clock, which then says nothing more', async () => {
    const task = await step('corrected', { duration_minutes: 45 }, '');
    await start(task);
    await elapse(200);
    const saved = await stop();
    if (!saved) throw new Error('The session was not saved');
    const query = `request_id=${randomUUID()}&update_mask=seconds&etag=${saved.etag}`;
    const whole = await ok<WireEntry>(
      await harness.mutate('PATCH', `/api/tasks/v1/${saved.name}?${query}`, { seconds: minutes(200) }),
    );
    expect(whole).toMatchObject({ seconds: minutes(200) });
    expect(whole.clock_seconds).toBeUndefined();
  });

  test('a session older than the question never asks and is saved whole', async () => {
    const task = await step('older', { duration_minutes: 45 }, '');
    await start(task);
    await harness.db.prepare('UPDATE focus_timer SET ask_after_seconds=NULL,suggested_seconds=NULL').run();
    await elapse(200);
    expect(await stop()).toMatchObject({ seconds: minutes(200) });
    await start(task);
    await harness.db.prepare('UPDATE focus_timer SET ask_after_seconds=NULL,suggested_seconds=NULL').run();
    await elapse(200);
    await ok(await post(`${task.name}:complete`, { etag: task.etag, request_id: randomUUID() }));
    expect((await entriesOf(task)).map((entry) => entry.seconds)).toEqual([minutes(200), minutes(200)]);
  });

  test('a phone says it is off the computer, and the area is the one of the task or its parent', async () => {
    const parent = await step('outcome', { area: 'work' }, '');
    const child = await step('its step', { parent_id: parent.id, kind: 'step', planning_flags: [] }, '');
    expect((await start(child, { off_computer: true })).off_computer).toBe(true);
    expect(await refusal(await command('pause', { off_computer: true }))).toBe('INVALID_ARGUMENT');
    await elapse(5);
    expect(await stop()).toMatchObject({ area: 'work' });
    expect((await timer()).off_computer).toBeUndefined();
    expect((await start(child, { area: 'personal' })).off_computer).toBeUndefined();
    await elapse(5);
    expect(await stop()).toMatchObject({ area: 'personal' });
  });
});

describe('CheckFocusStep', () => {
  test('checks a step off and open again; a repeated request changes nothing', async () => {
    const task = await step('checked');
    expect(marks(await checked(task, false), task)).toEqual(OPEN);
    expect(marks(await checked(task, true), task)).toEqual(DONE);
    const done = await taskNow(task.id);
    expect(done).toMatchObject({ completed: true, completed_count: 1 });
    expect(marks(await checked(task, true), task)).toEqual(DONE);
    expect(await taskNow(task.id)).toEqual(done);
    expect(marks(await checked(task, false), task)).toEqual(OPEN);
    const open = await taskNow(task.id);
    expect(open.completed).toBeUndefined();
    // Undone, not only reopened: the completion left the history.
    expect(open.completed_count).toBeUndefined();
    expect(marks(await checked(task, false), task)).toEqual(OPEN);
    expect(await taskNow(task.id)).toEqual(open);
  });

  test('two taps at once complete one occurrence', async () => {
    const task = await step('tapped twice', { due_date: today(), recurrence: 'every day' });
    const both = await Promise.all([checked(task, true), checked(task, true)]);
    for (const answer of both) expect(marks(answer, task)).toEqual(DONE);
    expect((await taskNow(task.id)).due_date).toBe(addDays(today(), 1));
  });

  test('a repeating step is done once a day and is not opened again here', async () => {
    const task = await step('repeating', { due_date: today(), recurrence: 'every day' });
    await checked(task, true);
    await checked(task, true);
    expect(await taskNow(task.id)).toMatchObject({ due_date: addDays(today(), 1), completed_count: 1 });
    expect(await refusal(await check(task, false))).toBe('FAILED_PRECONDITION');
    // Timed again after it was done: the check ends that session and completes nothing more.
    await start(task);
    await elapse(20);
    const answer = await checked(task, true, { recorded_seconds: minutes(10) });
    expect(answer.timer.state).toBe('idle');
    expect(answer.focus_days.entries).toContainEqual(
      expect.objectContaining({ task_id: task.id, seconds: minutes(10), clock_seconds: minutes(20) }),
    );
    expect((await taskNow(task.id)).due_date).toBe(addDays(today(), 1));
  });

  test('saves the session of the step with the time given, and leaves a saved one alone', async () => {
    const [task, other] = [await step('timed', { duration_minutes: 45 }), await step('not timed')];
    await start(task);
    await elapse(200);
    // The other step's check does not touch the session.
    const beside = await checked(other, true, { recorded_seconds: minutes(75) });
    expect(beside.timer).toMatchObject({ state: 'running', task_id: task.id });
    const answer = await checked(task, true, { recorded_seconds: minutes(75) });
    expect(answer.timer.state).toBe('idle');
    const saved = [expect.objectContaining({ seconds: minutes(75), clock_seconds: minutes(200) })];
    expect(await entriesOf(task)).toEqual(saved);
    await checked(task, true, { recorded_seconds: minutes(15) });
    expect(await entriesOf(task)).toEqual(saved);
    await start(await step('unanswered', { duration_minutes: 45 }));
    await elapse(200);
    const { task_id: id = '' } = await timer();
    const unanswered = { ...task, id };
    await checked(unanswered, true);
    expect(await entriesOf(unanswered)).toEqual([expect.objectContaining({ seconds: minutes(45) })]);
  });

  test('a session that began yesterday counts there, and the step is done on both days', async () => {
    const yesterday = addDays(today(), -1);
    const task = await step('over midnight');
    await ok(
      await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: yesterday }),
    );
    await start(task);
    await elapse(30, yesterday);
    expect(marks(await checked(task, true), task)).toEqual(DONE);
    expect((await days(yesterday)).days[0]?.done_task_ids).toContain(task.id);
    expect(await entriesOf(task, yesterday)).toHaveLength(1);
    expect(await entriesOf(task)).toHaveLength(0);
  });

  test('a step that only the timer names can be checked off on its day, any other not', async () => {
    const task = await step('started from its menu', {}, '');
    expect(await refusal(await check(task, true))).toBe('FAILED_PRECONDITION');
    expect((await checked(task, false)).focus_days.days).toEqual([expect.objectContaining({ day: today() })]);
    await start(task);
    await elapse(5);
    expect(await refusal(await check(task, true, { day: '2030-10-21' }))).toBe('FAILED_PRECONDITION');
    expect((await checked(task, true)).timer.state).toBe('idle');
    expect((await taskNow(task.id)).completed).toBe(true);
    // A retry finds it done; opening it again needs the queue.
    await checked(task, true);
    expect(await refusal(await check(task, false))).toBe('FAILED_PRECONDITION');
  });

  test('a check about yesterday leaves the session of today alone', async () => {
    const yesterday = addDays(today(), -1);
    const task = await step('repeating on both days', { due_date: yesterday, recurrence: 'every day' });
    await ok(
      await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: yesterday }),
    );
    await checked(task, true, { day: yesterday });
    await start(task);
    await elapse(20);
    const again = await checked(task, true, { day: yesterday, recorded_seconds: minutes(5) });
    expect(again.timer).toMatchObject({ state: 'running', task_id: task.id });
    expect(marks(await checked(task, true), task)).toEqual(DONE);
    expect(await entriesOf(task)).toEqual([expect.objectContaining({ seconds: minutes(20) })]);
  });

  test('the first check about yesterday leaves the session of today alone too, while the step repeats', async () => {
    const yesterday = addDays(today(), -1);
    const repeating = await step('open on both days', { due_date: yesterday, recurrence: 'every day' });
    const single = await step('once, on both days');
    for (const task of [repeating, single])
      await ok(
        await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: yesterday }),
      );
    await start(repeating);
    await elapse(20);
    const answer = await checked(repeating, true, { day: yesterday, recorded_seconds: minutes(5) });
    expect(marks(answer, repeating)).toEqual(DONE);
    expect(answer.timer).toMatchObject({ state: 'running', task_id: repeating.id });
    expect(await entriesOf(repeating)).toEqual([]);
    expect((await days(today())).days[0]?.done_task_ids ?? []).not.toContain(repeating.id);
    expect((await checked(repeating, true)).timer.state).toBe('idle');
    expect(await entriesOf(repeating)).toEqual([expect.objectContaining({ seconds: minutes(20) })]);
    // A task that is over takes its session with it, whatever day was checked.
    await start(single);
    await elapse(20);
    expect((await checked(single, true, { day: yesterday })).timer.state).toBe('idle');
    expect(await entriesOf(single)).toEqual([expect.objectContaining({ seconds: minutes(20) })]);
    expect((await days(today())).days[0]?.done_task_ids).toContain(single.id);
  });

  test("opening one day's step never undoes the completion of another", async () => {
    const yesterday = addDays(today(), -1);
    const task = await step('twice and then over', {
      due_date: yesterday,
      recurrence: 'RRULE:FREQ=DAILY;INTERVAL=1;COUNT=2',
    });
    await ok(
      await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: yesterday }),
    );
    await checked(task, true, { day: yesterday });
    expect((await taskNow(task.id)).completed).toBeUndefined();
    await checked(task, true);
    const over = await taskNow(task.id);
    expect(over).toMatchObject({ completed: true, completed_count: 2 });
    expect(await refusal(await check(task, false, { day: yesterday }))).toBe('FAILED_PRECONDITION');
    expect(await taskNow(task.id)).toEqual(over);
    expect(marks(await checked(task, false), task)).toEqual(OPEN);
    // Completed from a list, its row of another day never said it was done: refused, not answered as open.
    const plain = await step('completed from a list');
    await ok(
      await post(`${plain.name}:complete`, { etag: plain.etag, request_id: randomUUID(), focus_day: yesterday }),
    );
    expect(await refusal(await check(plain, false))).toBe('FAILED_PRECONDITION');
  });

  test('a repeating step that only the timer names is done once, however often it is asked', async () => {
    const task = await step('repeating, from its menu', { due_date: today(), recurrence: 'every day' }, '');
    await start(task);
    await elapse(5);
    await checked(task, true);
    const once = await taskNow(task.id);
    expect(once).toMatchObject({ due_date: addDays(today(), 1), completed_count: 1 });
    await checked(task, true);
    // Its completion stands, so it is refused and not answered as open.
    expect(await refusal(await check(task, false))).toBe('FAILED_PRECONDITION');
    await start(task);
    await elapse(5);
    expect((await checked(task, true)).timer.state).toBe('idle');
    expect(await taskNow(task.id)).toEqual(once);
    expect(await refusal(await check(task, true, { day: addDays(today(), 1) }))).toBe('FAILED_PRECONDITION');
    // The owner moved it back to today, so today's is open again.
    const path = `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=due_date&etag=${once.etag}`;
    await ok(await harness.mutate('PATCH', path, { due_date: today() }));
    await start(task);
    await elapse(5);
    await checked(task, true);
    expect((await taskNow(task.id)).completed_count).toBe(2);
  });

  test("the time given is the step's own, not that of a step below it", async () => {
    const parent = await step('checked parent');
    const child = await step('timed below it', { parent_id: parent.id, kind: 'step', planning_flags: [] }, '');
    await start(child);
    await elapse(60);
    expect((await checked(parent, true, { recorded_seconds: minutes(15) })).timer.state).toBe('idle');
    expect(await entriesOf(child)).toEqual([expect.objectContaining({ seconds: minutes(60) })]);
  });

  test('a step edited after it was done, or closed by its parent, still opens again', async () => {
    const edited = await step('edited since');
    await checked(edited, true);
    const { etag } = await taskNow(edited.id);
    await ok(
      await harness.mutate(
        'PATCH',
        `/api/tasks/v1/${edited.name}?request_id=${randomUUID()}&update_mask=title&etag=${etag}`,
        { title: 'Synthetic new title' },
      ),
    );
    expect(marks(await checked(edited, false), edited)).toEqual(OPEN);
    const parent = await step('closing parent', {}, '');
    const child = await step('closed child', { parent_id: parent.id, kind: 'step', planning_flags: [] });
    await ok(await post(`${parent.name}:complete`, { etag: parent.etag, request_id: randomUUID() }));
    expect(marks(await checked(child, true), child)).toEqual(DONE);
    expect(marks(await checked(child, false), child)).toEqual(OPEN);
  });

  test('answers a due time, and refuses what it does not know', async () => {
    const task = await step('due at nine', {
      due_date: '2030-10-21',
      due_datetime: '2030-10-21T16:00:00Z',
      due_timezone: 'America/Los_Angeles',
    });
    const answer = await checked(task, true);
    expect(answer.focus_days.tasks?.find((named) => named.task_id === task.id)?.due_datetime).toMatch(
      /^2030-10-21T16:00:00/,
    );
    expect(await refusal(await post('focusDays:checkStep', { task_id: task.id, day: today() }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await refusal(await check(task, true, { day: 'today' }))).toBe('INVALID_ARGUMENT');
    expect(await refusal(await check(task, true, { recorded_seconds: 90 }))).toBe('INVALID_ARGUMENT');
    expect(await refusal(await check({ ...task, id: 'synthetic-gone' }, true))).toBe('NOT_FOUND');
  });
});

test('a record made shorter afterwards still says what the clock counted', async () => {
  const task = await step('saved whole, then corrected', { duration_minutes: 45 }, '');
  const shorten = async (saved: WireTask) => {
    const [entry] = await entriesOf(saved);
    if (!entry) throw new Error('No record');
    expect(entry.clock_seconds).toBeUndefined();
    const path = `/api/tasks/v1/${entry.name}?request_id=${randomUUID()}&update_mask=seconds&etag=${entry.etag}`;
    return ok<WireEntry>(await harness.mutate('PATCH', path, { seconds: minutes(60) }));
  };
  await start(task);
  await elapse(200);
  await stop({ recorded_seconds: minutes(240) });
  expect(await shorten(task)).toMatchObject({ seconds: minutes(60), clock_seconds: minutes(200) });
  const completed = await step('completed whole, then corrected', {}, '');
  await start(completed);
  await elapse(70);
  await ok(await post(`${completed.name}:complete`, { etag: completed.etag, request_id: randomUUID() }));
  expect(await shorten(completed)).toMatchObject({ seconds: minutes(60), clock_seconds: minutes(70) });
});

test('the assistant entrypoint admits its two methods and nothing else', async () => {
  const assistant = await harness.mf.getWorker('tasks-assistant');
  const send = (method: string, path: string, body?: object) =>
    assistant.fetch(`https://tasks.internal/api/tasks/v1/${path}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  const task = await step('checked by the assistant');
  const answer = await send('POST', 'focusDays:checkStep', { task_id: task.id, day: today(), done: true });
  expect(marks((await answer.json()) as Checked, task)).toEqual(DONE);
  const timed = await step('timed by the assistant');
  for (const command of [{ action: 'start', task_id: timed.id }, { action: 'stop' }]) {
    const body = { ...command, etag: (await timer()).etag, request_id: randomUUID() };
    expect((await send('POST', 'focusTimer:command', body)).status).toBe(200);
  }
  for (const refused of [
    await send('GET', 'focusTimer'),
    await send('GET', `tasks/${task.id}`),
    await send('DELETE', `tasks/${task.id}?etag=1&request_id=${randomUUID()}`),
  ])
    expect(refused.status).toBe(403);
});

describe('one queue day per advancing occurrence', () => {
  // Use a separate pair of day queues so the other timer tests cannot fill them.
  beforeAll(async () => {
    const shared = harness;
    harness = await startHarness();
    return async () => {
      const own = harness;
      harness = shared;
      await own.dispose();
    };
  });

  const previous = () => addDays(today(), -1);
  const repeating = () => ({ due_date: today(), recurrence: 'RRULE:FREQ=DAILY;COUNT=3' });
  const addTo = async (task: WireTask, day: string) =>
    ok(await post('focusDays:moveStep', { request_id: randomUUID(), task_id: task.id, destination_day: day }));
  const both = async (extra: Record<string, unknown>) => {
    const task = await step('on two days', extra);
    await addTo(task, previous());
    return task;
  };
  const complete = async (task: WireTask, day: string) =>
    ok<WireTask>(
      await post(task.name + ':complete', {
        request_id: randomUUID(),
        etag: (await taskNow(task.id)).etag,
        focus_day: day,
      }),
    );
  const state = async (task: WireTask, day: string) => {
    const queue = (await days(day)).days[0];
    return {
      open: queue?.task_ids?.includes(task.id) ?? false,
      done: queue?.done_task_ids?.includes(task.id) ?? false,
    };
  };
  const savedYesterday = async (task: WireTask) => {
    expect((await timer()).state).toBe('idle');
    expect(await entriesOf(task, previous())).toEqual([expect.objectContaining({ seconds: minutes(30) })]);
    expect(await entriesOf(task)).toEqual([]);
  };

  test.each(['complete', 'stop then complete', 'widget'])(
    '%s marks today once and leaves yesterday open',
    async (route) => {
      const task = await both(repeating());
      await start(task);
      await elapse(route === 'stop then complete' ? 120 : 30, previous());
      if (route === 'stop then complete') await stop({ recorded_seconds: minutes(30) });
      if (route === 'widget') await checked(task, true);
      else await complete(task, today());
      await savedYesterday(task);
      expect(await state(task, today())).toEqual(DONE);
      expect(await state(task, previous())).toEqual(OPEN);
      const next = await taskNow(task.id);
      expect(next).toMatchObject({
        due_date: addDays(today(), 1),
        completed_count: 1,
        recurrence: 'RRULE:FREQ=DAILY;COUNT=2',
      });
      await checked(task, true);
      expect(await taskNow(task.id)).toEqual(next);
      if (route === 'widget') await checked(task, true, { day: previous() });
      else await complete(task, previous());
      expect(await state(task, today())).toEqual(DONE);
      expect(await state(task, previous())).toEqual(DONE);
      expect(await taskNow(task.id)).toMatchObject({
        due_date: addDays(today(), 2),
        completed_count: 2,
        recurrence: 'RRULE:FREQ=DAILY;COUNT=1',
      });
      await savedYesterday(task);
    },
  );

  test.each(['', 'today'])('falls back to the timer day without a selected row (%s)', async (day) => {
    const task = await step('only yesterday', repeating(), previous());
    await start(task);
    await elapse(30, previous());
    await complete(task, day ? today() : '');
    await savedYesterday(task);
    expect(await state(task, previous())).toEqual(DONE);
    expect(await state(task, today())).toEqual({ open: false, done: false });
    expect(await taskNow(task.id)).toMatchObject({ due_date: addDays(today(), 1), completed_count: 1 });
  });

  test.each(['complete', 'widget'])('%s for yesterday leaves a later session running', async (route) => {
    const task = await both(repeating());
    await start(task);
    await elapse(20);
    if (route === 'widget') await checked(task, true, { day: previous() });
    else await complete(task, previous());
    expect(await timer()).toMatchObject({ state: 'running', task_id: task.id });
    expect(await entriesOf(task)).toEqual([]);
    expect(await state(task, today())).toEqual(OPEN);
    expect(await state(task, previous())).toEqual(DONE);
    expect(await taskNow(task.id)).toMatchObject({ due_date: addDays(today(), 1), completed_count: 1 });
    await stop();
  });

  test.each(['complete', 'widget', 'last count', 'until'])(
    '%s settles both days at the final completion',
    async (route) => {
      const rules: Record<string, string> = {
        'last count': 'RRULE:FREQ=DAILY;COUNT=1',
        until: 'RRULE:FREQ=DAILY;UNTIL=' + today().replaceAll('-', ''),
      };
      const task = await both(rules[route] ? { due_date: today(), recurrence: rules[route] } : {});
      await start(task);
      await elapse(30, previous());
      if (route === 'widget') await checked(task, true);
      else await complete(task, today());
      await savedYesterday(task);
      expect(await state(task, today())).toEqual(DONE);
      expect(await state(task, previous())).toEqual(DONE);
      expect(await taskNow(task.id)).toMatchObject({ completed: true, completed_count: 1 });
    },
  );

  test('an open descendant chooses the selected day for the whole subtree', async () => {
    const parent = await step('parent yesterday', repeating(), previous());
    const child = await step('child today', { parent_id: parent.id, kind: 'step', planning_flags: [] });
    await start(parent);
    await elapse(30, previous());
    await complete(parent, today());
    await savedYesterday(parent);
    expect(await state(child, today())).toEqual(DONE);
    expect(await state(parent, previous())).toEqual(OPEN);
  });
});
