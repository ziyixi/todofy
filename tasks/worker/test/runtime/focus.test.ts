/** Focus day queues, the timer and time records (src/focus*.ts) over the owner API and a real D1. Synthetic rows. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { CompleteTaskRequestSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { localDate } from '@ziyixi/task-dates';
import { DAY_STEPS } from '../../src/focus.ts';
import { objectReceiptHash, startHarness, type Harness } from './harness.ts';

const ZONE = 'America/Los_Angeles';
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
}
interface WireDay {
  day: string;
  task_ids?: string[];
  done_task_ids?: string[];
}
interface WireEntry {
  name: string;
  task_id: string;
  day: string;
  seconds: number;
  clock_seconds?: number;
  start_time?: string;
  source: string;
  area?: string;
  etag: string;
}
interface WireTimer {
  state: string;
  task_id?: string;
  day?: string;
  area?: string;
  target_seconds?: number;
  saved_seconds?: number;
  finished_task_id?: string;
  finished_seconds?: number;
  segment_start_time?: string;
  pause_time?: string;
  etag: string;
}
interface WireFocus {
  days: WireDay[];
  entries?: WireEntry[];
  tasks?: { task_id: string; title: string; parent_id?: string; parent_title?: string; completed?: boolean }[];
  today: string;
}

const today = () => localDate(Date.now(), ZONE);
async function ok<T>(response: Response): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<T>;
}
async function refusal(response: Response): Promise<string> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  return ((await response.json()) as { error: { status: string } }).error.status;
}
async function task(title: string, extra: Record<string, unknown> = {}): Promise<WireTask> {
  return ok(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title,
      planning_flags: ['task'],
      ...extra,
    }),
  );
}
function move(body: Record<string, unknown>, requestId = randomUUID()) {
  return harness.mutate('POST', '/api/tasks/v1/focusDays:moveStep', { request_id: requestId, ...body });
}
async function read(start: string, end = start): Promise<WireFocus> {
  return ok(await harness.fetch(`/api/tasks/v1/focusDays?start_day=${start}&end_day=${end}`));
}
async function queue(day: string): Promise<{ open: string[]; done: string[] }> {
  const found = (await read(day)).days[0];
  return { open: found?.task_ids ?? [], done: found?.done_task_ids ?? [] };
}
async function timer(): Promise<WireTimer> {
  return ok(await harness.fetch('/api/tasks/v1/focusTimer'));
}
async function command(action: string, extra: Record<string, unknown> = {}, requestId = randomUUID()) {
  const { etag } = await timer();
  return harness.mutate('POST', '/api/tasks/v1/focusTimer:command', { etag, request_id: requestId, action, ...extra });
}
/** Moves the session's times back, as if `seconds` had passed. */
async function elapse(seconds: number) {
  await harness.db
    .prepare(
      `UPDATE focus_timer SET started_at=started_at-?1,segment_start=segment_start-?1,paused_at=paused_at-?1
      WHERE id='timer'`,
    )
    .bind(seconds * 1000)
    .run();
}
/** The timer's stored times, in ms. */
async function timerRow() {
  const row = await harness.db
    .prepare("SELECT segment_start,paused_at,saved_seconds FROM focus_timer WHERE id='timer'")
    .first<{ segment_start: number | null; paused_at: number | null; saved_seconds: number }>();
  if (!row) throw new Error('The Focus timer row is missing');
  return row;
}
/** When the running segment began, in ms. */
async function segmentStart(): Promise<number> {
  const { segment_start: start } = await timerRow();
  if (start === null) throw new Error('The timer is not running');
  return start;
}
const iso = (ms: number) => new Date(ms).toISOString();
function addEntry(fields: Record<string, unknown>, requestId = randomUUID()) {
  return harness.mutate('POST', `/api/tasks/v1/focusEntries?request_id=${requestId}`, fields);
}
function editEntry(entry: WireEntry, seconds: number, mask = 'seconds') {
  return harness.mutate(
    'PATCH',
    `/api/tasks/v1/${entry.name}?request_id=${randomUUID()}&update_mask=${mask}&etag=${entry.etag}`,
    { seconds },
  );
}
async function stepRows(day: string) {
  return (
    await harness.db
      .prepare('SELECT task_id,position,done_at,deleted_at FROM day_steps WHERE day=? ORDER BY position')
      .bind(day)
      .all()
  ).results;
}

test('a step is added, reordered, moved to another day and removed, each in one write', async () => {
  const [a, b, c] = [await task('Synthetic step A'), await task('Synthetic step B'), await task('Synthetic step C')];
  for (const step of [a, b, c]) await ok(await move({ task_id: step.id, destination_day: '2030-10-21' }));
  expect(await queue('2030-10-21')).toEqual({ open: [a.id, b.id, c.id], done: [] });
  const reordered = await ok<{ days: WireDay[] }>(
    await move({ task_id: c.id, source_day: '2030-10-21', destination_day: '2030-10-21', before_task_id: a.id }),
  );
  expect(reordered.days).toEqual([{ day: '2030-10-21', task_ids: [c.id, a.id, b.id] }]);
  const moved = await ok<{ days: WireDay[] }>(
    await move({ task_id: a.id, source_day: '2030-10-21', destination_day: '2030-10-22' }),
  );
  expect(moved.days).toEqual([
    { day: '2030-10-21', task_ids: [c.id, b.id] },
    { day: '2030-10-22', task_ids: [a.id] },
  ]);
  const removed = await ok<{ days: WireDay[] }>(await move({ task_id: b.id, source_day: '2030-10-21' }));
  expect(removed.days).toEqual([{ day: '2030-10-21', task_ids: [c.id] }]);
  const week = await read('2030-10-20', '2030-10-26');
  expect(week.days.map((day) => day.day)).toEqual([
    '2030-10-20',
    '2030-10-21',
    '2030-10-22',
    '2030-10-23',
    '2030-10-24',
    '2030-10-25',
    '2030-10-26',
  ]);
  expect(week.days.map((day) => day.task_ids ?? [])).toEqual([[], [c.id], [a.id], [], [], [], []]);
  expect(week.tasks?.map((row) => row.title).sort()).toEqual(['Synthetic step A', 'Synthetic step C']);
  // Removed and moved-away rows are kept as deleted, never removed from D1.
  expect((await stepRows('2030-10-21')).filter((row) => row.deleted_at !== null)).toHaveLength(2);
});

test('a step goes before another by the midpoint, and a gap too small to halve renumbers the day', async () => {
  const steps = [await task('Synthetic gap 1'), await task('Synthetic gap 2'), await task('Synthetic gap 3')];
  for (const step of steps.slice(0, 2)) await ok(await move({ task_id: step.id, destination_day: '2030-11-01' }));
  await harness.db
    .prepare('UPDATE day_steps SET position=? WHERE day=? AND task_id=?')
    .bind(1 + 1e-7, '2030-11-01', steps[1]?.id)
    .run();
  await ok(await move({ task_id: steps[2]?.id, destination_day: '2030-11-01', before_task_id: steps[1]?.id }));
  expect((await stepRows('2030-11-01')).map((row) => [row.task_id, row.position])).toEqual([
    [steps[0]?.id, 1],
    [steps[2]?.id, 2],
    [steps[1]?.id, 3],
  ]);
  const first = await task('Synthetic gap first');
  await ok(await move({ task_id: first.id, destination_day: '2030-11-01', before_task_id: steps[0]?.id }));
  expect((await stepRows('2030-11-01'))[0]).toMatchObject({ task_id: first.id, position: 0.5 });
});

test('a missing before step, a full day and a completed step are refused without writing', async () => {
  const day = '2030-12-01';
  const steps = await Promise.all(Array.from({ length: 20 }, (_, index) => task(`Synthetic full ${String(index)}`)));
  await harness.db.batch(
    steps.map((step, index) =>
      harness.db
        .prepare('INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES(?,?,?,1,1)')
        .bind(day, step.id, index + 1),
    ),
  );
  const extra = await task('Synthetic 21st step');
  const done = await task('Synthetic completed step');
  await ok(
    await harness.mutate('POST', `/api/tasks/v1/${done.name}:complete`, { etag: done.etag, request_id: randomUUID() }),
  );
  const receipts = () => harness.db.prepare('SELECT count(*) AS n FROM requests').first<{ n: number }>();
  const before = { rows: await stepRows(day), receipts: await receipts() };
  expect(await refusal(await move({ task_id: extra.id, destination_day: day }))).toBe('FAILED_PRECONDITION');
  expect(
    await refusal(await move({ task_id: extra.id, destination_day: '2030-12-02', before_task_id: steps[0]?.id })),
  ).toBe('FAILED_PRECONDITION');
  expect(await refusal(await move({ task_id: extra.id, source_day: '2030-12-02' }))).toBe('FAILED_PRECONDITION');
  expect(await refusal(await move({ task_id: done.id, destination_day: '2030-12-03' }))).toBe('FAILED_PRECONDITION');
  expect(await refusal(await move({ task_id: 'missing-task', destination_day: '2030-12-03' }))).toBe('NOT_FOUND');
  expect(await stepRows(day)).toEqual(before.rows);
  expect(await stepRows('2030-12-02')).toEqual([]);
  expect(await stepRows('2030-12-03')).toEqual([]);
  expect(await receipts()).toEqual(before.receipts);
  // A step already on the full day may still move within it.
  await ok(await move({ task_id: steps[19]?.id, source_day: day, destination_day: day, before_task_id: steps[0]?.id }));
  expect((await queue(day)).open[0]).toBe(steps[19]?.id);
});

test('malformed days and empty moves are invalid', async () => {
  const step = await task('Synthetic malformed');
  for (const body of [
    { task_id: step.id, destination_day: '2030-13-01' },
    { task_id: step.id, destination_day: '2030-10-1' },
    { task_id: step.id, source_day: 'tomorrow' },
    { task_id: step.id },
    { task_id: step.id, source_day: '2030-10-21', before_task_id: step.id },
  ])
    expect(await refusal(await move(body)), JSON.stringify(body)).toBe('INVALID_ARGUMENT');
  for (const query of [
    'start_day=2030-10-21&end_day=2030-10-28',
    'start_day=2030-10-22&end_day=2030-10-21',
    'start_day=x&end_day=2030-10-21',
  ])
    expect(await refusal(await harness.fetch(`/api/tasks/v1/focusDays?${query}`)), query).toBe('INVALID_ARGUMENT');
});

test('a move replays its frozen answer, and its request ID is refused for other input', async () => {
  const [a, b] = [await task('Synthetic replay A'), await task('Synthetic replay B')];
  await ok(await move({ task_id: a.id, destination_day: '2030-10-25' }));
  const requestId = randomUUID();
  const first = await ok(await move({ task_id: b.id, destination_day: '2030-10-25' }, requestId));
  await ok(await move({ task_id: a.id, source_day: '2030-10-25' }));
  expect(await ok(await move({ task_id: b.id, destination_day: '2030-10-25' }, requestId))).toEqual(first);
  expect(await queue('2030-10-25')).toEqual({ open: [b.id], done: [] });
  expect(await refusal(await move({ task_id: a.id, destination_day: '2030-10-25' }, requestId))).toBe(
    'INVALID_ARGUMENT',
  );
});

test('a step re-added to a day where it is done is open again', async () => {
  // A recurring step stays open when it completes; its row on that day is done.
  const step = await task('Synthetic recurring step', { due_date: '2030-10-21', recurrence: 'every day' });
  await ok(await move({ task_id: step.id, destination_day: '2030-10-23' }));
  await harness.db.prepare("UPDATE day_steps SET done_at=1 WHERE day='2030-10-23' AND task_id=?").bind(step.id).run();
  expect(await queue('2030-10-23')).toEqual({ open: [], done: [step.id] });
  const reopened = await ok<{ days: WireDay[] }>(await move({ task_id: step.id, destination_day: '2030-10-23' }));
  expect(reopened.days).toEqual([{ day: '2030-10-23', task_ids: [step.id] }]);
  expect(await queue('2030-10-23')).toEqual({ open: [step.id], done: [] });
});

test('a deleted task leaves the queues and its records stay', async () => {
  const parent = await task('Synthetic parent');
  const step = await task('Synthetic deleted step', { parent_id: parent.id, kind: 'step' });
  await ok(await move({ task_id: step.id, destination_day: '2026-10-01' }));
  await ok(await addEntry({ task_id: step.id, day: '2026-10-01', seconds: 600, area: 'work' }));
  const current = await ok<WireTask>(await harness.fetch(`/api/tasks/v1/${step.name}`));
  await ok(
    await harness.mutate('DELETE', `/api/tasks/v1/${step.name}?etag=${current.etag}&request_id=${randomUUID()}`),
  );
  const day = await read('2026-10-01');
  expect(day.days[0]?.task_ids ?? []).not.toContain(step.id);
  expect(day.entries?.filter((entry) => entry.task_id === step.id)).toHaveLength(1);
  expect(day.tasks?.find((row) => row.task_id === step.id)).toMatchObject({
    title: 'Synthetic deleted step',
    parent_id: parent.id,
    parent_title: 'Synthetic parent',
  });
  expect(await refusal(await move({ task_id: step.id, source_day: '2026-10-01' }))).toBe('NOT_FOUND');
  // Its place is free again: the day still takes DAY_STEPS other steps.
  const others = await Promise.all(
    Array.from({ length: DAY_STEPS }, (_, index) => task(`Synthetic step after a deletion ${String(index)}`)),
  );
  await harness.db.batch(
    others
      .slice(1)
      .map((other, index) =>
        harness.db
          .prepare("INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES('2026-10-01',?,?,1,1)")
          .bind(other.id, index + 1),
      ),
  );
  await ok(await move({ task_id: others[0]?.id, destination_day: '2026-10-01' }));
  expect((await queue('2026-10-01')).open).toHaveLength(DAY_STEPS);
});

test("a deleted project's or section's steps leave the queues too", async () => {
  const day = '2026-10-02';
  const make = async (kind: string, body: Record<string, unknown>) =>
    ok<WireTask>(await harness.mutate('POST', `/api/tasks/v1/${kind}?request_id=${randomUUID()}`, body));
  const remove = async (resource: WireTask) =>
    ok(
      await harness.mutate('DELETE', `/api/tasks/v1/${resource.name}?etag=${resource.etag}&request_id=${randomUUID()}`),
    );
  const project = await make('projects', { title: 'Synthetic deleted project' });
  const kept = await make('projects', { title: 'Synthetic kept project' });
  const section = await make('sections', { title: 'Synthetic deleted section', project_id: kept.id });
  const inProject = await task('Synthetic project step', { project_id: project.id });
  const inSection = await task('Synthetic section step', { project_id: kept.id, section_id: section.id });
  const child = await task('Synthetic section child', { parent_id: inSection.id, kind: 'step' });
  const outside = await task('Synthetic unrelated step');
  for (const step of [inProject, inSection, child, outside])
    await ok(await move({ task_id: step.id, destination_day: day }));
  await remove(project);
  await remove(section);
  expect(await queue(day)).toEqual({ open: [outside.id], done: [] });
  expect((await stepRows(day)).filter((row) => row.deleted_at === null).map((row) => row.task_id)).toEqual([
    outside.id,
  ]);
});

test('the timer starts on Tasks today, pauses, resumes and stops into one record with its area', async () => {
  const step = await task('Synthetic timed step');
  const started = await ok<{ timer: WireTimer; entry?: WireEntry }>(
    await command('start', { task_id: step.id, area: 'personal' }),
  );
  expect(started.timer).toMatchObject({ state: 'running', task_id: step.id, day: today(), area: 'personal' });
  expect(started.entry).toBeUndefined();
  expect(await refusal(await command('start', { task_id: step.id }))).toBe('FAILED_PRECONDITION');
  expect(await refusal(await command('resume'))).toBe('FAILED_PRECONDITION');
  await elapse(600);
  const paused = await ok<{ timer: WireTimer }>(await command('pause', { task_id: step.id }));
  expect(paused.timer).toMatchObject({ state: 'paused' });
  expect(paused.timer.saved_seconds).toBeGreaterThanOrEqual(600);
  expect(await refusal(await command('pause'))).toBe('FAILED_PRECONDITION');
  expect(await refusal(await command('finish'))).toBe('FAILED_PRECONDITION');
  expect(await refusal(await command('stop', { task_id: 'another-step' }))).toBe('FAILED_PRECONDITION');
  await ok(await command('resume'));
  await elapse(300);
  const stopped = await ok<{ timer: WireTimer; entry?: WireEntry }>(await command('stop'));
  expect(stopped.timer).toMatchObject({ state: 'idle' });
  expect(stopped.timer.task_id).toBeUndefined();
  expect(stopped.entry).toMatchObject({
    task_id: step.id,
    day: today(),
    seconds: 900,
    source: 'timer',
    area: 'personal',
  });
  expect(stopped.entry?.start_time).toBeDefined();
  expect(await refusal(await command('stop'))).toBe('FAILED_PRECONDITION');
  const entries = (await read(today())).entries ?? [];
  expect(entries.filter((entry) => entry.task_id === step.id)).toEqual([stopped.entry]);
});

test('a stale etag conflicts and a repeated command replays its answer', async () => {
  const step = await task('Synthetic replayed timer');
  const { etag } = await timer();
  const requestId = randomUUID();
  const body = { etag, request_id: requestId, action: 'start', task_id: step.id };
  const first = await ok(await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', body));
  expect(await ok(await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', body))).toEqual(first);
  const stale = await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', {
    etag,
    request_id: randomUUID(),
    action: 'stop',
  });
  expect(stale.status).toBe(409);
  // A session under a minute saves nothing.
  const stopped = await ok<{ entry?: WireEntry }>(await command('stop'));
  expect(stopped.entry).toBeUndefined();
  expect((await read(today())).entries?.filter((entry) => entry.task_id === step.id) ?? []).toEqual([]);
});

test('a pomodoro finishes at its target and counting up stops at 4 hours', async () => {
  const step = await task('Synthetic pomodoro');
  await ok(await command('start', { task_id: step.id, target_seconds: 1500, area: 'work' }));
  await elapse(1800);
  const finished = await ok<{ timer: WireTimer; entry?: WireEntry }>(await command('finish', { task_id: step.id }));
  expect(finished.timer).toMatchObject({ state: 'idle', finished_task_id: step.id, finished_seconds: 1500 });
  expect(finished.entry).toMatchObject({ seconds: 1500, area: 'work' });
  expect(await refusal(await command('start', { task_id: step.id, target_seconds: 30 }))).toBe('INVALID_ARGUMENT');
  const counted = await ok<{ timer: WireTimer }>(await command('start', { task_id: step.id }));
  expect(counted.timer.target_seconds).toBeUndefined();
  expect(counted.timer.finished_task_id).toBeUndefined();
  await elapse(24 * 3600);
  expect(await refusal(await command('finish'))).toBe('FAILED_PRECONDITION');
  // Left running for a day: saved with the 45 minutes of a task without an estimate (focus-ask.test.ts).
  const stopped = await ok<{ entry?: WireEntry }>(await command('stop'));
  expect(stopped.entry).toMatchObject({ seconds: 2700, clock_seconds: 14_400 });
});

test('records are created, changed and deleted with etags, within their bounds', async () => {
  const step = await task('Synthetic records');
  const created = await ok<WireEntry>(
    await addEntry({ task_id: step.id, day: '2026-10-02', seconds: 900, area: 'work' }),
  );
  expect(created).toMatchObject({ task_id: step.id, day: '2026-10-02', seconds: 900, source: 'manual', area: 'work' });
  expect(created.start_time).toBeUndefined();
  const changed = await ok<WireEntry>(await editEntry(created, 2400));
  expect(changed).toMatchObject({ seconds: 2400 });
  expect(changed.etag).not.toBe(created.etag);
  expect((await editEntry(created, 1200)).status).toBe(409);
  expect(await refusal(await editEntry(changed, 0))).toBe('INVALID_ARGUMENT');
  expect(await refusal(await editEntry(changed, 90))).toBe('INVALID_ARGUMENT');
  // An immutable field may be named only with its stored value.
  const named = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${changed.name}?request_id=${randomUUID()}&update_mask=seconds,day&etag=${changed.etag}`,
    { seconds: 1800, day: '2026-10-03' },
  );
  expect(await refusal(named)).toBe('INVALID_ARGUMENT');
  const deleted = await harness.mutate(
    'DELETE',
    `/api/tasks/v1/${changed.name}?etag=${changed.etag}&request_id=${randomUUID()}`,
  );
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await read('2026-10-02')).entries ?? []).toEqual([]);
  expect((await editEntry(changed, 600)).status).toBe(404);
  const tomorrow = localDate(Date.now() + 36 * 3600 * 1000, ZONE);
  expect(await refusal(await addEntry({ task_id: step.id, day: tomorrow, seconds: 600 }))).toBe('INVALID_ARGUMENT');
  expect(await refusal(await addEntry({ task_id: step.id, day: '2026-10-02', seconds: 0 }))).toBe('INVALID_ARGUMENT');
  expect(await refusal(await addEntry({ task_id: step.id, day: '2026-10-02', seconds: 600, area: 'home' }))).toBe(
    'INVALID_ARGUMENT',
  );
  expect(await refusal(await addEntry({ task_id: 'missing-task', day: '2026-10-02', seconds: 600 }))).toBe('NOT_FOUND');
});

test('a day holds 30 records, an active session holding one place', async () => {
  const step = await task('Synthetic busy day');
  const fill = (day: string, count: number) =>
    harness.db
      .prepare(
        `INSERT INTO focus_entries(id,task_id,day,seconds,source,created_at,updated_at)
        SELECT 'fill-'||?1||'-'||value,?2,?1,60,'manual',1,1 FROM json_each(?3)`,
      )
      .bind(day, step.id, JSON.stringify(Array.from({ length: count }, (_, index) => index)))
      .run();
  await fill('2026-10-05', 30);
  expect(await refusal(await addEntry({ task_id: step.id, day: '2026-10-05', seconds: 600 }))).toBe(
    'FAILED_PRECONDITION',
  );
  const live = await harness.db
    .prepare('SELECT count(*) AS n FROM focus_entries WHERE day=? AND deleted_at IS NULL')
    .bind(today())
    .first<{ n: number }>();
  await fill(today(), 29 - (live?.n ?? 0));
  await ok(await command('start', { task_id: step.id }));
  expect(await refusal(await addEntry({ task_id: step.id, day: today(), seconds: 600 }))).toBe('FAILED_PRECONDITION');
  await elapse(120);
  const stopped = await ok<{ entry?: WireEntry }>(await command('stop'));
  expect(stopped.entry?.seconds).toBe(120);
  expect(await refusal(await command('start', { task_id: step.id }))).toBe('FAILED_PRECONDITION');
  expect((await timer()).state).toBe('idle');
  await harness.db.prepare('UPDATE focus_entries SET deleted_at=1 WHERE task_id=?').bind(step.id).run();
});

test('a read answers Tasks today, and a range over its row bound is refused', async () => {
  expect((await read('2026-10-10')).today).toBe(today());
  const step = await task('Synthetic over-cap reader');
  await harness.db
    .prepare(
      `INSERT INTO focus_entries(id,task_id,day,seconds,source,created_at,updated_at)
      SELECT 'over-'||value,?,'2026-09-01',60,'manual',1,1 FROM json_each(?)`,
    )
    .bind(step.id, JSON.stringify(Array.from({ length: 501 }, (_, index) => index)))
    .run();
  expect(await refusal(await harness.fetch('/api/tasks/v1/focusDays?start_day=2026-09-01&end_day=2026-09-01'))).toBe(
    'FAILED_PRECONDITION',
  );
});

test('a read binding reads Focus and cannot change it', async () => {
  const reader = await harness.mf.getWorker('tasks-read');
  const read = await reader.fetch(
    'https://tasks.internal/api/tasks/v1/focusDays?start_day=2030-10-21&end_day=2030-10-21',
  );
  expect(read.status).toBe(200);
  expect((await reader.fetch('https://tasks.internal/api/tasks/v1/focusTimer')).status).toBe(200);
  const write = await reader.fetch('https://tasks.internal/api/tasks/v1/focusDays:moveStep', {
    method: 'POST',
    body: JSON.stringify({ request_id: randomUUID(), task_id: 'any', destination_day: '2030-10-21' }),
  });
  expect(write.status).toBe(403);
});

async function complete(step: WireTask, focusDay?: string, action: 'complete' | 'reopen' = 'complete') {
  const current = await ok<WireTask>(await harness.fetch(`/api/tasks/v1/${step.name}`));
  return harness.mutate('POST', `/api/tasks/v1/${step.name}:${action}`, {
    etag: current.etag,
    request_id: randomUUID(),
    ...(focusDay === undefined ? {} : { focus_day: focusDay }),
  });
}
test('away detection pauses at the moment the owner left, and Keep resumes as if the session never paused', async () => {
  const step = await task('Synthetic away step');
  await ok(await command('start', { task_id: step.id, area: 'work' }));
  // The session started at t0, 20 minutes ago; the owner left at t0+5m.
  await elapse(1200);
  const t0 = await segmentStart();
  const paused = await ok<{ timer: WireTimer }>(await command('pause', { effective_time: iso(t0 + 300_000) }));
  expect(paused.timer).toMatchObject({ state: 'paused', saved_seconds: 300 });
  expect(Date.parse(paused.timer.pause_time ?? '')).toBe(t0 + 300_000);
  expect(await timer()).toEqual(paused.timer);
  // Keep, sent at t0+30m: Resume at pause_time.
  await elapse(600);
  const pauseTime = (await timer()).pause_time ?? '';
  const kept = await ok<{ timer: WireTimer }>(await command('resume', { effective_time: pauseTime }));
  expect(kept.timer).toMatchObject({ state: 'running', saved_seconds: 300, segment_start_time: pauseTime });
  expect(kept.timer.pause_time).toBeUndefined();
  expect((await timerRow()).paused_at).toBeNull();
  // Stopped at t0+40m: forty minutes, as if it never paused.
  await elapse(600);
  const stopped = await ok<{ entry?: WireEntry }>(await command('stop'));
  expect(stopped.entry).toMatchObject({ task_id: step.id, seconds: 2400, source: 'timer', area: 'work' });
});

test('Discard resumes from now, and Stop while paused leaves the away time out', async () => {
  const step = await task('Synthetic discarded away time');
  await ok(await command('start', { task_id: step.id }));
  await elapse(1200);
  const t0 = await segmentStart();
  await ok(await command('pause', { effective_time: iso(t0 + 300_000) }));
  await elapse(600);
  const before = Date.now();
  const discarded = await ok<{ timer: WireTimer }>(await command('resume'));
  expect(Date.parse(discarded.timer.segment_start_time ?? '')).toBeGreaterThanOrEqual(before);
  await elapse(600);
  expect((await ok<{ entry?: WireEntry }>(await command('stop'))).entry?.seconds).toBe(900);

  await ok(await command('start', { task_id: step.id }));
  await elapse(1200);
  const t1 = await segmentStart();
  await ok(await command('pause', { effective_time: iso(t1 + 300_000) }));
  await elapse(600);
  expect((await ok<{ entry?: WireEntry }>(await command('stop'))).entry?.seconds).toBe(300);
});

test('a pause or resume time outside its range is moved to the nearer end', async () => {
  const step = await task('Synthetic clamped pause');
  await ok(await command('start', { task_id: step.id }));
  await elapse(600);
  const start = await segmentStart();
  // Before the running segment began: it pauses at its start, and that segment counts nothing.
  const early = await ok<{ timer: WireTimer }>(await command('pause', { effective_time: iso(start - 3_600_000) }));
  // The wire form leaves a zero out.
  expect(early.timer.saved_seconds).toBeUndefined();
  expect(Date.parse(early.timer.pause_time ?? '')).toBe(start);
  // Resumed before the pause: it resumes at the pause.
  const resumed = await ok<{ timer: WireTimer }>(await command('resume', { effective_time: iso(start - 60_000) }));
  expect(Date.parse(resumed.timer.segment_start_time ?? '')).toBe(start);
  // In the future: now.
  const before = Date.now();
  const late = await ok<{ timer: WireTimer }>(await command('pause', { effective_time: iso(before + 3_600_000) }));
  const pausedAt = Date.parse(late.timer.pause_time ?? '');
  expect(pausedAt).toBeGreaterThanOrEqual(before);
  expect(pausedAt).toBeLessThanOrEqual(Date.now());
  expect(late.timer.saved_seconds).toBeGreaterThanOrEqual(600);
  expect(late.timer.saved_seconds).toBeLessThan(605);
  // A pause made before the release has no pause time: it resumes now.
  await harness.db.prepare("UPDATE focus_timer SET paused_at=NULL WHERE id='timer'").run();
  expect((await timer()).pause_time).toBeUndefined();
  const legacy = Date.now();
  const resumedNow = await ok<{ timer: WireTimer }>(await command('resume', { effective_time: iso(start) }));
  expect(Date.parse(resumedNow.timer.segment_start_time ?? '')).toBeGreaterThanOrEqual(legacy);
  await ok(await command('stop'));
});

test('only Pause and Resume take an effective time, and a replay with another time is refused', async () => {
  const step = await task('Synthetic effective time');
  const at = iso(Date.now());
  expect(await refusal(await command('start', { task_id: step.id, effective_time: at }))).toBe('INVALID_ARGUMENT');
  await ok(await command('start', { task_id: step.id }));
  expect(await refusal(await command('stop', { effective_time: at }))).toBe('INVALID_ARGUMENT');
  const { etag } = await timer();
  const requestId = randomUUID();
  const body = { etag, request_id: requestId, action: 'pause', effective_time: at };
  const first = await ok(await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', body));
  expect(await ok(await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', body))).toEqual(first);
  const other = await harness.mutate('POST', '/api/tasks/v1/focusTimer:command', {
    ...body,
    effective_time: iso(Date.parse(at) - 60_000),
  });
  expect(await refusal(other)).toBe('INVALID_ARGUMENT');
  await ok(await command('stop'));
});

test('completing a paused step clears its pause time with the session', async () => {
  const step = await task('Synthetic paused completion');
  await ok(await command('start', { task_id: step.id }));
  await elapse(600);
  await ok(await command('pause'));
  expect((await timerRow()).paused_at).not.toBeNull();
  await ok(await complete(step));
  expect((await timer()).state).toBe('idle');
  expect((await timerRow()).paused_at).toBeNull();
});

async function entriesOf(step: WireTask, day: string): Promise<WireEntry[]> {
  return ((await read(day)).entries ?? []).filter((entry) => entry.task_id === step.id);
}

test('completing a timed step saves its session on the timer day and marks that day done', async () => {
  const step = await task('Synthetic timed completion');
  for (const day of [today(), '2030-10-27']) await ok(await move({ task_id: step.id, destination_day: day }));
  await ok(await command('start', { task_id: step.id, area: 'work' }));
  await elapse(1500);
  await ok(await complete(step, '2030-10-27'));
  expect(await entriesOf(step, today())).toEqual([
    expect.objectContaining({ day: today(), seconds: 1500, source: 'timer', area: 'work' }),
  ]);
  expect((await queue(today())).done).toContain(step.id);
  // Completed on the timer's day: the focus_day's row is on neither list.
  expect(await queue('2030-10-27')).toEqual({ open: [], done: [] });
  const idle = await timer();
  expect(idle).toMatchObject({ state: 'idle' });
  expect(idle.task_id).toBeUndefined();
});

test('completing a parent settles a session timing one of its steps', async () => {
  const parent = await task('Synthetic outcome');
  const step = await task('Synthetic timed child', { parent_id: parent.id, kind: 'step' });
  await ok(await move({ task_id: step.id, destination_day: today() }));
  await ok(await command('start', { task_id: step.id, target_seconds: 1500 }));
  await elapse(3000);
  await ok(await complete(parent));
  const [saved] = await entriesOf(step, today());
  expect(saved).toMatchObject({ seconds: 1500, source: 'timer' });
  expect(saved?.area).toBeUndefined();
  expect((await queue(today())).done).toContain(step.id);
  expect((await timer()).state).toBe('idle');
});

test('without a related session, focus_day is settled, and Tasks today when it is empty', async () => {
  const [planned, later] = [await task('Synthetic planned completion'), await task('Synthetic today completion')];
  await ok(await move({ task_id: planned.id, destination_day: '2030-10-28' }));
  await ok(await move({ task_id: later.id, destination_day: today() }));
  const other = await task('Synthetic unrelated timer');
  await ok(await command('start', { task_id: other.id }));
  const running = await timer();
  await ok(await complete(planned, '2030-10-28'));
  await ok(await complete(later));
  expect(await queue('2030-10-28')).toEqual({ open: [], done: [planned.id] });
  expect((await queue(today())).done).toContain(later.id);
  // The unrelated session keeps running, untouched.
  expect(await timer()).toEqual(running);
  expect(await entriesOf(planned, '2030-10-28')).toEqual([]);
  await ok(await command('stop'));
  expect(await refusal(await complete(await task('Synthetic bad day'), '2030-02-30'))).toBe('INVALID_ARGUMENT');
});

test('a recurring step is done on its day and stays open for the next date', async () => {
  const step = await task('Synthetic daily step', { due_date: '2030-10-21', recurrence: 'every day' });
  await ok(await move({ task_id: step.id, destination_day: '2030-10-29' }));
  const next = await ok<{ completed?: boolean; due_date: string }>(await complete(step, '2030-10-29'));
  expect(next.completed).toBeUndefined();
  expect(await queue('2030-10-29')).toEqual({ open: [], done: [step.id] });
  // Re-adding it to the same day plans it again.
  await ok(await move({ task_id: step.id, destination_day: '2030-10-29' }));
  expect(await queue('2030-10-29')).toEqual({ open: [step.id], done: [] });
});

test("undoing a recurring step's completion opens its row at its old place, and no earlier one's", async () => {
  const day = '2030-12-14';
  const complete = async (step: WireTask) => {
    const occurrence = randomUUID();
    const body = { etag: step.etag, request_id: occurrence, focus_day: day };
    const answer = await harness.mutate('POST', `/api/tasks/v1/${step.name}:complete`, body);
    return { task: await ok<WireTask & { due_date: string }>(answer), occurrence };
  };
  // The one write that the clients' Undo makes.
  const undo = async ({ task: after, occurrence }: Awaited<ReturnType<typeof complete>>, date: string) =>
    ok<WireTask>(
      await harness.mutate(
        'PATCH',
        `/api/tasks/v1/${after.name}?request_id=${randomUUID()}&undo_completion_id=${occurrence}&update_mask=due_date,due_datetime,due_timezone,deadline,lead_days&etag=${after.etag}`,
        { due_date: date },
      ),
    );
  const routine = await task('Synthetic undone routine', { due_date: day, recurrence: 'every day' });
  const other = await task('Synthetic step after it');
  for (const step of [routine, other]) await ok(await move({ task_id: step.id, destination_day: day }));
  const back = await undo(await complete(routine), day);
  expect(await queue(day)).toEqual({ open: [routine.id, other.id], done: [] });
  // Completed twice on one day: the Undo of the second leaves the row that the first one settled.
  const first = await complete(back);
  await undo(await complete(first.task), first.task.due_date);
  expect(await queue(day)).toEqual({ open: [other.id], done: [routine.id] });
});

test('reopening a step opens its row on the day its completion settled', async () => {
  const parent = await task('Synthetic reopened outcome');
  const step = await task('Synthetic reopened step', { parent_id: parent.id, kind: 'step' });
  await ok(await move({ task_id: step.id, destination_day: '2030-10-30' }));
  await ok(await move({ task_id: parent.id, destination_day: '2030-10-30' }));
  await ok(await complete(parent, '2030-10-30'));
  expect(await queue('2030-10-30')).toEqual({ open: [], done: [step.id, parent.id] });
  await ok(await complete(step, undefined, 'reopen'));
  expect(await queue('2030-10-30')).toEqual({ open: [step.id, parent.id], done: [] });
});

test("undoing a parent's completion reopens the steps and rows it closed, not a step completed before", async () => {
  const parent = await task('Synthetic undone outcome');
  const step = await task('Synthetic undone step', { parent_id: parent.id, kind: 'step' });
  const earlier = await task('Synthetic earlier step', { parent_id: parent.id, kind: 'step' });
  await ok(await move({ task_id: step.id, destination_day: '2030-10-31' }));
  await ok(await move({ task_id: earlier.id, destination_day: '2030-10-31' }));
  await ok(await complete(earlier, '2030-10-31'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ok(await complete(parent, '2030-10-31'));
  expect(await queue('2030-10-31')).toEqual({ open: [], done: [step.id, earlier.id] });
  await ok(await complete(parent, undefined, 'reopen'));
  expect(await queue('2030-10-31')).toEqual({ open: [step.id], done: [earlier.id] });
  const read = async (one: WireTask) =>
    (await ok<WireTask & { completed?: boolean }>(await harness.fetch(`/api/tasks/v1/${one.name}`))).completed === true;
  expect([await read(parent), await read(step), await read(earlier)]).toEqual([false, false, true]);
});

test('a completion receipt stored before focus_day existed still replays', async () => {
  const step = await task('Synthetic legacy completion');
  const requestId = randomUUID();
  const decoded = fromWire(CompleteTaskRequestSchema, {
    name: step.name,
    etag: step.etag,
    request_id: requestId,
  }).message;
  const legacy = Object.fromEntries(Object.entries(decoded).filter(([key]) => key !== 'focusDay'));
  const stored = { name: step.name, id: step.id, title: 'Synthetic legacy completion', etag: '2', completed: true };
  await harness.db
    .prepare('INSERT INTO requests(id,fingerprint,response,created_at,revision_guard) VALUES(?,?,?,1,1)')
    .bind(requestId, await objectReceiptHash('completeTask', legacy), JSON.stringify(stored))
    .run();
  const replayed = await harness.mutate('POST', `/api/tasks/v1/${step.name}:complete`, {
    etag: step.etag,
    request_id: requestId,
  });
  expect(await ok(replayed)).toMatchObject(stored);
  const other = await harness.mutate('POST', `/api/tasks/v1/${step.name}:complete`, {
    etag: step.etag,
    request_id: requestId,
    focus_day: '2030-10-21',
  });
  expect(await refusal(other)).toBe('INVALID_ARGUMENT');
});

async function refusedPrecondition(response: Response) {
  expect(response.status).toBe(400);
  const body = await response.json<{ error: { status: string; details: { reason?: string }[] } }>();
  expect(body.error.status).toBe('FAILED_PRECONDITION');
  expect(body.error.details.some((detail) => detail.reason === 'PRECONDITION_FAILED')).toBe(true);
}

test('new queue writes reject ordinary outcomes and accept Steps, Standalone actions and Quick tasks', async () => {
  await harness.db.prepare("DELETE FROM day_steps WHERE day='2030-10-21'").run();
  const outcome = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic ordinary outcome',
    }),
  );
  await refusedPrecondition(await move({ task_id: outcome.id, destination_day: '2030-10-21' }));
  expect(
    (await harness.db.prepare('SELECT task_id FROM day_steps WHERE task_id=?').bind(outcome.id).all()).results,
  ).toEqual([]);
  const step = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic executable Step',
      parent_id: outcome.id,
      kind: 'step',
    }),
  );
  const standalone = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic Standalone action',
      planning_flags: ['task'],
    }),
  );
  const quick = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic Quick task',
      planning_flags: ['quick'],
    }),
  );
  for (const item of [step, standalone, quick]) {
    await ok(await move({ task_id: item.id, destination_day: '2030-10-21' }));
  }
  expect(
    (
      await harness.db
        .prepare("SELECT task_id FROM day_steps WHERE day='2030-10-21' AND deleted_at IS NULL ORDER BY position")
        .all()
    ).results.map((row) => row['task_id']),
  ).toEqual([step.id, standalone.id, quick.id]);
});

test('a successful exact receipt replays after reclassification and deletion without restoring the queue', async () => {
  const item = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic replayed action',
      planning_flags: ['task'],
    }),
  );
  const requestId = randomUUID();
  const request = { task_id: item.id, destination_day: '2030-10-22' };
  const first = await ok(await move(request, requestId));
  const changed = await ok<WireTask>(
    await harness.mutate(
      'PATCH',
      `/api/tasks/v1/${item.name}?request_id=${randomUUID()}&etag=${item.etag}&update_mask=planning_flags`,
      { planning_flags: [] },
    ),
  );
  await refusedPrecondition(await move(request));
  expect(await ok(await move(request, requestId))).toEqual(first);
  await ok(
    await harness.mutate('DELETE', `/api/tasks/v1/${item.name}?request_id=${randomUUID()}&etag=${changed.etag}`),
  );
  expect(await ok(await move(request, requestId))).toEqual(first);
  expect(
    (
      await harness.db
        .prepare('SELECT task_id FROM day_steps WHERE task_id=? AND deleted_at IS NULL')
        .bind(item.id)
        .all()
    ).results,
  ).toEqual([]);
});

test('an old queue entry can still be removed after it loses executable classification', async () => {
  const item = await ok<WireTask>(
    await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title: 'Synthetic old queued outcome',
    }),
  );
  await harness.db
    .prepare("INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES('2030-10-23',?,1,1,1)")
    .bind(item.id)
    .run();
  await ok(await move({ task_id: item.id, source_day: '2030-10-23' }));
  expect(
    (
      await harness.db
        .prepare('SELECT task_id FROM day_steps WHERE task_id=? AND deleted_at IS NULL')
        .bind(item.id)
        .all()
    ).results,
  ).toEqual([]);
});
