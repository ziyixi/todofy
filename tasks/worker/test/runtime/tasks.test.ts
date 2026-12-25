import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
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
  title: string;
  completed?: boolean;
  completed_count?: number;
  completed_child_count?: number;
  due_date?: string;
  deadline?: string;
  recurrence?: string;
}
async function createTask(title: string, extra: Record<string, unknown> = {}): Promise<WireTask> {
  const response = await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, { title, ...extra });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<WireTask>;
}

test('persists CRUD, refuses stale etags, and replays a lost-response mutation exactly', async () => {
  const task = await createTask('Synthetic task');
  const requestId = randomUUID();
  const path = `/api/tasks/v1/${task.name}?request_id=${requestId}&update_mask=title&etag=${task.etag}`;
  const body = { title: 'Changed task', etag: task.etag };
  const first = await harness.mutate('PATCH', path, body);
  expect(first.status, await first.clone().text()).toBe(200);
  const saved = await first.json();
  const repeat = await harness.mutate('PATCH', path, body);
  expect(await repeat.json()).toEqual(saved);
  const stale = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=title&etag=${task.etag}`,
    { title: 'Stale', etag: task.etag },
  );
  expect(stale.status).toBe(409);
  const reused = await harness.mutate('PATCH', path, {
    title: 'Other input',
    etag: task.etag,
  });
  expect(reused.status).toBe(400);
  const read = await harness.fetch(`/api/tasks/v1/${task.name}`);
  expect(((await read.json()) as WireTask).title).toBe('Changed task');
});

test('an update writes only the fields its mask names; no mask, or a completion by mask, is refused', async () => {
  const label = (await (
    await harness.mutate('POST', `/api/tasks/v1/labels?request_id=${randomUUID()}`, { title: 'Synthetic mask label' })
  ).json()) as { id: string };
  const task = await createTask('Synthetic masked task', {
    description: 'Synthetic kept description',
    priority: 3,
    due_date: '2030-05-01',
    label_ids: [label.id],
  });
  const stored = () =>
    harness.db
      .prepare(
        'SELECT title,description,priority,due_date,label_ids,recurrence,completed,revision FROM tasks WHERE id=?',
      )
      .bind(task.id)
      .first();
  const before = await stored();
  // A client that sends its whole draft changes only what the mask names.
  const draft = {
    title: 'Synthetic masked title',
    description: 'Synthetic overwritten description',
    priority: 1,
    due_date: '2030-06-01',
    label_ids: [],
    recurrence: 'every day',
  };
  const saved = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=title&etag=${task.etag}`,
    draft,
  );
  expect(saved.status, await saved.clone().text()).toBe(200);
  const after = await stored();
  expect(after).toEqual({ ...before, title: 'Synthetic masked title', revision: Number(task.etag) + 1 });
  const etag = ((await saved.json()) as WireTask).etag;

  const unmasked = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&etag=${etag}`,
    draft,
  );
  expect(unmasked.status).toBe(400);
  expect(await unmasked.text()).toContain('update_mask');
  // Completion goes through CompleteTask, which records the occurrence; a mask cannot set it.
  const completed = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=completed&etag=${etag}`,
    { completed: true },
  );
  expect(completed.status).toBe(400);
  expect(await stored()).toEqual(after);
  expect(await completions(task)).toHaveLength(0);
});

test('a stale etag refuses delete, complete and reopen, which then change nothing', async () => {
  const task = await createTask('Synthetic guarded task');
  const renamed = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=title&etag=${task.etag}`,
    { title: 'Synthetic guarded task, renamed elsewhere' },
  );
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const current = (await renamed.json()) as WireTask;

  // Another tab still holds the first etag: its delete and its completion would discard the rename.
  const staleDelete = await harness.mutate(
    'DELETE',
    `/api/tasks/v1/${task.name}?etag=${task.etag}&request_id=${randomUUID()}`,
  );
  expect(staleDelete.status).toBe(409);
  const unguarded = await harness.mutate('DELETE', `/api/tasks/v1/${task.name}?request_id=${randomUUID()}`);
  expect(unguarded.status).toBe(400);
  const staleComplete = await harness.mutate('POST', `/api/tasks/v1/${task.name}:complete`, {
    etag: task.etag,
    request_id: randomUUID(),
  });
  expect(staleComplete.status).toBe(409);
  const kept = await readTask(task);
  expect(kept).toMatchObject({ title: 'Synthetic guarded task, renamed elsewhere', etag: current.etag });
  expect(kept.completed).toBeFalsy();
  expect(await completions(task)).toHaveLength(0);

  const done = await complete(current);
  expect(done.completed).toBe(true);
  const staleReopen = await harness.mutate('POST', `/api/tasks/v1/${task.name}:reopen`, {
    etag: current.etag,
    request_id: randomUUID(),
  });
  expect(staleReopen.status).toBe(409);
  expect(await readTask(task)).toMatchObject({ completed: true, etag: done.etag });
  expect(await completions(task)).toHaveLength(1);
});

test('completion preserves history and advances a recurring task only once', async () => {
  const task = await createTask('Recurring task', {
    due_date: '2026-10-20',
    recurrence: 'every Tue',
  });
  const input = { etag: task.etag, request_id: randomUUID() };
  const path = `/api/tasks/v1/${task.name}:complete`;
  const done = await harness.mutate('POST', path, input);
  expect(done.status, await done.clone().text()).toBe(200);
  const next = (await done.json()) as WireTask;
  expect(next.completed).not.toBe(true);
  expect(next.completed_count).toBe(1);
  expect(await (await harness.mutate('POST', path, input)).json()).toEqual(next);
  const history = await harness.fetch(`/api/tasks/v1/completions?task_id=${task.id}`);
  expect(((await history.json()) as { completions: unknown[] }).completions).toHaveLength(1);
  expect(((await (await harness.fetch(`/api/tasks/v1/${task.name}`)).json()) as WireTask).completed_count).toBe(1);
});

async function readTask(task: WireTask): Promise<WireTask> {
  const response = await harness.fetch(`/api/tasks/v1/${task.name}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<WireTask>;
}
async function complete(
  task: WireTask,
  action: 'complete' | 'reopen' = 'complete',
  request = randomUUID(),
): Promise<WireTask> {
  const response = await harness.mutate('POST', `/api/tasks/v1/${task.name}:${action}`, {
    etag: task.etag,
    request_id: request,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<WireTask>;
}
async function completions(task: WireTask): Promise<{ task_id: string }[]> {
  const response = await harness.fetch(`/api/tasks/v1/completions?task_id=${task.id}`);
  return ((await response.json()) as { completions?: { task_id: string }[] }).completions ?? [];
}

test('a recurring parent records one occurrence and reopens its subtasks and Steps for the next cycle', async () => {
  const parent = await createTask('Synthetic weekly routine', { due_date: '2030-10-22', recurrence: 'every Tue' });
  const step = await complete(await createTask('Synthetic routine step', { parent_id: parent.id, kind: 'step' }));
  const subtask = await createTask('Synthetic routine subtask', { parent_id: parent.id });
  const before = await readTask(parent);
  expect(before.completed_child_count).toBe(1);
  const stepHistory = (await completions(step)).length;
  const next = await complete(before);
  expect(next.due_date).toBe('2030-10-29');
  expect(next.completed).toBeFalsy();
  expect(next.completed_child_count).toBeUndefined();
  expect((await readTask(parent)).completed_child_count).toBeUndefined();
  const reopenedStep = await readTask(step);
  expect(reopenedStep.completed).toBeFalsy();
  expect(reopenedStep.etag).not.toBe(step.etag);
  const openSubtask = await readTask(subtask);
  expect(openSubtask.completed).toBeFalsy();
  expect(openSubtask.etag).toBe(subtask.etag);
  expect((await completions(parent)).map((row) => row.task_id)).toEqual([parent.id]);
  expect(await completions(step)).toHaveLength(stepHistory);
  expect(await completions(subtask)).toHaveLength(0);
});

test('a parent completes its recurring subtask, ending that repetition', async () => {
  const parent = await createTask('Synthetic one-off parent');
  const child = await createTask('Synthetic recurring child', { due_date: '2030-10-22', recurrence: 'every Tue' });
  const moved = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${child.name}?request_id=${randomUUID()}&update_mask=parent_id&etag=${child.etag}`,
    { parent_id: parent.id },
  );
  expect(moved.status, await moved.clone().text()).toBe(200);
  await complete(parent);
  const closed = await readTask(child);
  expect(closed.completed).toBe(true);
  expect(closed.due_date).toBe('2030-10-22');
  expect(await completions(child)).toHaveLength(1);
});

test('a recurring deadline moves with its occurrence and a month-end rule is stored as the clamped rule', async () => {
  const task = await createTask('Synthetic deadline routine', {
    due_date: '2030-10-22',
    deadline: '2030-10-23',
    recurrence: 'every Tue',
  });
  const next = await complete(task);
  expect([next.due_date, next.deadline]).toEqual(['2030-10-29', '2030-10-30']);
  expect((await readTask(task)).deadline).toBe('2030-10-30');
  const monthEnd = await createTask('Synthetic month-end bill', { due_date: '2030-01-31', recurrence: 'every month' });
  expect(monthEnd.recurrence).toBe('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=31,-1;BYSETPOS=1');
  expect((await complete(monthEnd)).due_date).toBe('2030-02-28');
});

test('two tabs completing a recurring task under one etag advance it once; the other records nothing', async () => {
  const task = await createTask('Synthetic two-tab routine', { due_date: '2030-10-22', recurrence: 'every Tue' });
  const finish = () =>
    harness.mutate('POST', `/api/tasks/v1/${task.name}:complete`, { etag: task.etag, request_id: randomUUID() });
  const answers = await Promise.all([finish(), finish()]);
  expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
  const winner = answers.find((answer) => answer.status === 200);
  const next = (await winner?.json()) as WireTask;
  expect(next).toMatchObject({ due_date: '2030-10-29', completed_count: 1 });
  expect(await readTask(task)).toMatchObject({ due_date: '2030-10-29', completed_count: 1, etag: next.etag });
  expect(await completions(task)).toHaveLength(1);
});

test('a date edit without the original completion ID keeps the occurrence', async () => {
  const task = await createTask('Synthetic undone routine', {
    due_date: '2030-10-22',
    deadline: '2030-10-24',
    lead_days: 1,
    recurrence: 'every Tue',
  });
  const next = await complete(task);
  expect([next.due_date, next.deadline, next.completed_count]).toEqual(['2030-10-29', '2030-10-31', 1]);
  // Even the same fields and dates as Undo do not withdraw history on their own.
  const restore = () =>
    harness.mutate(
      'PATCH',
      `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=due_date,due_datetime,due_timezone,deadline,lead_days&etag=${next.etag}`,
      { due_date: '2030-10-22', due_datetime: '', due_timezone: '', deadline: '2030-10-24', lead_days: 1 },
    );
  const undone = await restore();
  expect(undone.status, await undone.clone().text()).toBe(200);
  const restored = await readTask(task);
  expect(restored).toMatchObject({
    due_date: '2030-10-22',
    deadline: '2030-10-24',
    recurrence: next.recurrence,
    completed_count: 1,
  });
  expect(restored.completed).toBeFalsy();
  expect(await harness.db.prepare('SELECT lead_days FROM tasks WHERE id=?').bind(task.id).first()).toEqual({
    lead_days: 1,
  });
  // The occurrence stays in the history, and a second Undo under the same etag is refused.
  expect(await completions(task)).toHaveLength(1);
  expect((await restore()).status).toBe(409);
  // Completing it again advances from the restored date, as the first time.
  expect((await complete(restored)).due_date).toBe('2030-10-29');
  expect(await completions(task)).toHaveLength(2);
});

test('a recurring Undo withdraws only the requested occurrence, and restores the prior date and count', async () => {
  const original = await createTask('Synthetic repeating history', { due_date: '2030-10-22', recurrence: 'every Tue' });
  const first = await complete(original);
  const id = randomUUID();
  const path = `/api/tasks/v1/${first.name}`;
  const second = await harness.mutate('POST', `${path}:complete`, { etag: first.etag, request_id: id });
  const next = (await second.json()) as WireTask;
  expect(next.completed_count).toBe(2);
  const request = randomUUID();
  const undo = (occurrence: string, date: string) =>
    harness.mutate(
      'PATCH',
      `${path}?request_id=${request}&undo_completion_id=${occurrence}&update_mask=due_date,due_datetime,due_timezone,deadline,lead_days&etag=${next.etag}`,
      { due_date: date, due_datetime: '', due_timezone: '', deadline: '', lead_days: 0 },
    );
  expect((await undo(randomUUID(), '2030-10-29')).status).toBe(400);
  expect((await undo(id, '2030-10-22')).status).toBe(400);
  expect(await completions(next)).toHaveLength(2);
  const restored = await undo(id, '2030-10-29');
  expect(restored.status, await restored.clone().text()).toBe(200);
  const answer: unknown = await restored.json();
  expect(answer).toMatchObject({ completed_count: 1, due_date: first.due_date });
  expect(await (await undo(id, '2030-10-29')).json()).toEqual(answer);
  expect(await completions(next)).toHaveLength(1);
  expect(await readTask(next)).toMatchObject({ completed_count: 1, due_date: first.due_date });
});

async function patchTask(task: WireTask, fields: Record<string, unknown>, query = ''): Promise<WireTask> {
  const response = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=${Object.keys(fields).join(',')}&etag=${task.etag}${query}`,
    fields,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<WireTask>;
}
/** The date a client moves (row menu, drag, batch), and the Undo of a recurring completion. */
const moveDate = (task: WireTask, date: string) =>
  patchTask(task, { due_date: date, due_datetime: '', due_timezone: '' });
const undoCompletion = (task: WireTask, date: string, completion = '') =>
  patchTask(
    task,
    { due_date: date, due_datetime: '', due_timezone: '', deadline: '', lead_days: 0 },
    completion && `&undo_completion_id=${completion}`,
  );

test('a repeating task moved off its day keeps its rhythm, also in a copy and after an Undo', async () => {
  const task = await createTask('Synthetic fortnightly routine', {
    due_date: '2030-10-22',
    recurrence: 'every 2 weeks Tue',
  });
  const moved = await moveDate(await moveDate(task, '2030-10-23'), '2030-10-24');
  const copied = await harness.mutate('POST', `/api/tasks/v1/${task.name}:duplicate`, {
    etag: moved.etag,
    request_id: randomUUID(),
  });
  expect(copied.status, await copied.clone().text()).toBe(200);
  expect((await complete((await copied.json()) as WireTask)).due_date).toBe('2030-11-05');
  const next = await complete(moved);
  expect(next.due_date).toBe('2030-11-05');
  const again = await complete(await undoCompletion(next, '2030-10-24'));
  expect(again.due_date).toBe('2030-11-05');
  // The occurrence after it counts from its own date; a move to a day the rule names starts the two weeks there.
  expect((await complete(again)).due_date).toBe('2030-11-19');
  expect((await complete(await moveDate(await readTask(task), '2030-11-26'))).due_date).toBe('2030-12-10');
});

test('a repeating task that ends after some times keeps its rhythm after an Undo', async () => {
  const recurrence = 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;COUNT=5';
  const moved = await moveDate(
    await createTask('Synthetic counted routine', { due_date: '2030-10-22', recurrence }),
    '2030-10-24',
  );
  const completion = randomUUID();
  const next = await complete(moved, 'complete', completion);
  expect(next).toMatchObject({ due_date: '2030-11-05', recurrence: recurrence.replace('=5', '=4') });
  const undone = await undoCompletion(next, '2030-10-24', completion);
  expect(undone.recurrence).toBe(recurrence);
  expect((await complete(undone)).due_date).toBe('2030-11-05');
});

test('a moved date leaves the repeat rule, so moving it back leaves the day of the month as it was', async () => {
  const task = await createTask('Synthetic monthly routine', { due_date: '2030-01-15', recurrence: 'every month' });
  const moved = await moveDate(task, '2030-01-31');
  expect(moved.recurrence).toBe('every month');
  const back = await moveDate(moved, '2030-01-15');
  const next = await complete(back);
  expect(next.due_date).toBe('2030-02-15');
  // Completed where it was moved to, it still takes the last day of a shorter month.
  expect((await complete(await moveDate(next, '2030-03-31'))).due_date).toBe('2030-04-30');
});

test('Undo of a recurring completion ticks its Steps again and reopens its Focus row; an ordinary edit does not', async () => {
  const stored = async (id: string) =>
    harness.db.prepare('SELECT completed,completed_at FROM tasks WHERE id=?').bind(id).first();
  const queued = async (id: string) =>
    (
      await harness.db.prepare('SELECT done_at IS NOT NULL AS done FROM day_steps WHERE task_id=?').bind(id).all()
    ).results.map((row) => row.done);
  const parent = await createTask('Synthetic checklist', {
    due_date: '2030-10-22',
    recurrence: 'every Tue',
    planning_flags: ['task'],
  });
  const ticked = await complete(await createTask('Synthetic ticked step', { parent_id: parent.id, kind: 'step' }));
  const open = await createTask('Synthetic open step', { parent_id: parent.id, kind: 'step' });
  const before = await stored(ticked.id);
  await harness.db
    .prepare("INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES('2030-10-22',?,1,1,1)")
    .bind(parent.id)
    .run();
  const finish = async () => {
    const response = await harness.mutate('POST', `/api/tasks/v1/${parent.name}:complete`, {
      etag: (await readTask(parent)).etag,
      request_id: randomUUID(),
      focus_day: '2030-10-22',
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json() as Promise<WireTask>;
  };
  const next = await finish();
  expect([await stored(ticked.id), await queued(parent.id)]).toEqual([{ completed: 0, completed_at: null }, [1]]);
  const restored = await undoCompletion(next, '2030-10-22');
  expect(restored).toMatchObject({ due_date: '2030-10-22', completed_child_count: 1 });
  expect([await stored(ticked.id), await queued(parent.id)]).toEqual([before, [0]]);
  expect(await stored(open.id)).toEqual({ completed: 0, completed_at: null });
  // The same date chosen by hand, or an Undo after another edit, moves the date and nothing else.
  const second = await finish();
  await moveDate(second, '2030-10-22');
  expect([await stored(ticked.id), await queued(parent.id)]).toEqual([{ completed: 0, completed_at: null }, [1]]);
});

test('text that counts from this moment is read at the current time, and only today', async () => {
  const preview = (body: Record<string, string>) =>
    harness.mutate('POST', '/api/tasks/v1/dates:previewDate', { text: 'in 2 hours', ...body });
  const response = await preview({});
  expect(response.status, await response.clone().text()).toBe(200);
  const due = Date.parse(((await response.json()) as { due_datetime: string }).due_datetime);
  expect(Math.abs(due - Date.now() - 2 * 3_600_000)).toBeLessThan(90_000);
  expect((await preview({ reference_date: '2030-10-22' })).status).toBe(400);
});

test('reopening a child reopens its completed parents, and children of a completed parent stay editable', async () => {
  const parent = await createTask('Synthetic finished parent');
  const child = await createTask('Synthetic reopened child', { parent_id: parent.id });
  const step = await createTask('Synthetic finished step', { parent_id: parent.id, kind: 'step' });
  await complete(parent);
  const doneStep = await readTask(step);
  const renamed = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${step.name}?request_id=${randomUUID()}&update_mask=title&etag=${doneStep.etag}`,
    { title: 'Synthetic renamed finished step' },
  );
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const reopened = await complete(await readTask(child), 'reopen');
  expect(reopened.completed).toBeFalsy();
  expect((await readTask(parent)).completed).toBeFalsy();
  const edited = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${child.name}?request_id=${randomUUID()}&update_mask=title&etag=${reopened.etag}`,
    { title: 'Synthetic edited child' },
  );
  expect(edited.status, await edited.clone().text()).toBe(200);
  expect((await readTask(step)).completed).toBe(true);
});

test('parent completion and deletion include descendants', async () => {
  const parent = await createTask('Parent synthetic');
  const child = await createTask('Child synthetic', { parent_id: parent.id });
  const children = await harness.fetch(`/api/tasks/v1/tasks?parent_id=${parent.id}`);
  expect(((await children.json()) as { tasks: unknown[] }).tasks).toHaveLength(1);
  const done = await harness.mutate('POST', `/api/tasks/v1/${parent.name}:complete`, {
    etag: parent.etag,
    request_id: randomUUID(),
  });
  expect(done.status).toBe(200);
  expect(((await (await harness.fetch(`/api/tasks/v1/${child.name}`)).json()) as WireTask).completed).toBe(true);
  const saved = (await done.json()) as WireTask;
  expect(
    (await harness.mutate('DELETE', `/api/tasks/v1/${parent.name}?etag=${saved.etag}&request_id=${randomUUID()}`))
      .status,
  ).toBe(200);
  expect((await harness.fetch(`/api/tasks/v1/${child.name}`)).status).toBe(404);
});

test('undelete restores exactly what one delete removed and refuses a child of a deleted parent', async () => {
  const parent = await createTask('Undelete parent synthetic');
  const child = await createTask('Undelete child synthetic', { parent_id: parent.id });
  const earlier = await createTask('Undelete earlier child synthetic', { parent_id: parent.id });
  const dependent = await createTask('Undelete dependent synthetic');
  const now = Date.now();
  await harness.db.batch([
    harness.db
      .prepare('INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES(?,?,?,?,?)')
      .bind('2026-10-20', child.id, 1, now, now),
    harness.db
      .prepare('INSERT INTO task_dependencies(task_id,prerequisite_id,created_at,updated_at) VALUES(?,?,?,?)')
      .bind(dependent.id, child.id, now, now),
  ]);
  const remove = (task: WireTask) =>
    harness.mutate('DELETE', `/api/tasks/v1/${task.name}?etag=${task.etag}&request_id=${randomUUID()}`);
  // A child deleted on its own, a moment earlier, stays deleted when its parent comes back.
  expect((await remove(earlier)).status).toBe(200);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const current = (await (await harness.fetch(`/api/tasks/v1/${parent.name}`)).json()) as WireTask;
  expect((await remove(current)).status).toBe(200);
  const orphan = await harness.mutate('POST', `/api/tasks/v1/${child.name}:undelete`, { request_id: randomUUID() });
  expect(orphan.status).toBe(400);
  expect((await harness.fetch(`/api/tasks/v1/${child.name}`)).status).toBe(404);
  const requestId = randomUUID();
  const restored = await harness.mutate('POST', `/api/tasks/v1/${parent.name}:undelete`, { request_id: requestId });
  expect(restored.status, await restored.clone().text()).toBe(200);
  const task = (await restored.json()) as WireTask & { child_count?: number };
  expect(task.id).toBe(parent.id);
  expect(task.child_count).toBe(1);
  expect((await harness.fetch(`/api/tasks/v1/${child.name}`)).status).toBe(200);
  expect((await harness.fetch(`/api/tasks/v1/${earlier.name}`)).status).toBe(404);
  const queued = await harness.db
    .prepare('SELECT deleted_at FROM day_steps WHERE task_id=?')
    .bind(child.id)
    .first<{ deleted_at: number | null }>();
  expect(queued?.deleted_at).toBeNull();
  const edge = await harness.db
    .prepare('SELECT deleted_at FROM task_dependencies WHERE task_id=? AND prerequisite_id=?')
    .bind(dependent.id, child.id)
    .first<{ deleted_at: number | null }>();
  expect(edge?.deleted_at).toBeNull();
  // A lost response replays as the task; undeleting a live task is refused.
  const replayed = await harness.mutate('POST', `/api/tasks/v1/${parent.name}:undelete`, { request_id: requestId });
  expect(((await replayed.json()) as WireTask).id).toBe(parent.id);
  const live = await harness.mutate('POST', `/api/tasks/v1/${parent.name}:undelete`, { request_id: randomUUID() });
  expect(live.status).toBe(400);
});

test("Undo of a delete is refused once the task's project or label is gone, and restores nothing", async () => {
  const post = async (kind: string, body: Record<string, unknown>) => {
    const response = await harness.mutate('POST', `/api/tasks/v1/${kind}?request_id=${randomUUID()}`, body);
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as WireTask;
  };
  const remove = (resource: WireTask) =>
    harness.mutate('DELETE', `/api/tasks/v1/${resource.name}?etag=${resource.etag}&request_id=${randomUUID()}`);
  const project = await post('projects', { title: 'Synthetic vanishing project' });
  const label = await post('labels', { title: 'Synthetic vanishing label' });
  const filed = await createTask('Synthetic filed task', { project_id: project.id });
  const child = await createTask('Synthetic filed child', { parent_id: filed.id, kind: 'step' });
  const labelled = await createTask('Synthetic labelled task', { label_ids: [label.id] });
  const now = Date.now();
  await harness.db
    .prepare('INSERT INTO day_steps(day,task_id,position,created_at,updated_at) VALUES(?,?,?,?,?)')
    .bind('2030-10-22', child.id, 1, now, now)
    .run();
  // The tasks are deleted (each notice offers Undo), then their project and label, before Undo is pressed.
  expect((await remove(await readTask(filed))).status).toBe(200);
  expect((await remove(labelled)).status).toBe(200);
  expect((await remove(project)).status).toBe(200);
  expect((await remove(label)).status).toBe(200);
  for (const task of [filed, labelled]) {
    const refused = await harness.mutate('POST', `/api/tasks/v1/${task.name}:undelete`, { request_id: randomUUID() });
    expect(refused.status, task.title).toBe(400);
    expect(await refused.text()).toContain('PRECONDITION_FAILED');
  }
  for (const task of [filed, child, labelled])
    expect((await harness.fetch(`/api/tasks/v1/${task.name}`)).status, task.title).toBe(404);
  const queued = await harness.db
    .prepare('SELECT deleted_at IS NOT NULL AS gone FROM day_steps WHERE task_id=?')
    .bind(child.id)
    .first();
  expect(queued).toEqual({ gone: 1 });
});

test('project archive reaches the change feed without losing task identity', async () => {
  const response = await harness.mutate(
    'POST',
    `/api/tasks/v1/projects?request_id=${randomUUID()}&project_id=imported-project`,
    { title: 'Synthetic project' },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const project = (await response.json()) as WireTask;
  const task = await createTask('Project synthetic', {
    project_id: project.id,
  });
  const before = await harness.fetch('/api/tasks/v1/changes?page_size=100');
  const start = ((await before.json()) as { next_page_token: string }).next_page_token;
  const archived = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${project.name}?request_id=${randomUUID()}&update_mask=archived&etag=${project.etag}`,
    { archived: true, etag: project.etag },
  );
  expect(archived.status, await archived.clone().text()).toBe(200);
  const changes = await harness.fetch(`/api/tasks/v1/changes?page_token=${start}`);
  const data = (await changes.json()) as {
    catalog_changed: boolean;
    changes: { name: string; task?: { archived: boolean } }[];
  };
  expect(data.catalog_changed).toBe(true);
  expect(data.changes.find((change) => change.name === task.name)?.task?.archived).toBe(true);
});

test('keyset pages preserve server sorting and reject a cursor for another view', async () => {
  await createTask('Zeta synthetic');
  await createTask('Alpha synthetic');
  const first = await harness.fetch('/api/tasks/v1/tasks?view=all&order_by=title&page_size=1');
  const page = (await first.json()) as {
    tasks: WireTask[];
    next_page_token: string;
  };
  expect(page.tasks[0]?.title).toBe('Alpha synthetic');
  expect(
    (await harness.fetch(`/api/tasks/v1/tasks?view=all&order_by=title&page_size=1&page_token=${page.next_page_token}`))
      .status,
  ).toBe(200);
  expect(
    (await harness.fetch(`/api/tasks/v1/tasks?view=inbox&order_by=title&page_token=${page.next_page_token}`)).status,
  ).toBe(400);
});

test('a change cursor ahead of the database fails instead of reporting an empty, current feed', async () => {
  await createTask('Synthetic change feed task');
  let token = '';
  for (;;) {
    const page = (await (await harness.fetch(`/api/tasks/v1/changes?page_size=100&page_token=${token}`)).json()) as {
      next_page_token: string;
      has_more?: boolean;
    };
    token = page.next_page_token;
    if (!page.has_more) break;
  }
  const current = await harness.fetch(`/api/tasks/v1/changes?page_token=${token}`);
  expect(current.status, await current.clone().text()).toBe(200);
  const ahead = await harness.fetch('/api/tasks/v1/changes?page_token=999999');
  expect(ahead.status).toBe(400);
  expect(await ahead.text()).toContain('Change cursor is ahead of this database');
});

test('a change baseline skips history and preserves subsequent edits without accepting a cursor', async () => {
  const task = await createTask('Synthetic task before baseline');
  const newest = await harness.db
    .prepare('SELECT max(sequence) AS sequence FROM changes')
    .first<{ sequence: number }>();
  const response = await harness.fetch('/api/tasks/v1/changes?baseline=true');
  expect(response.status, await response.clone().text()).toBe(200);
  interface ChangePage {
    changes?: { name: string; task?: { title: string } }[];
    next_page_token: string;
    has_more?: boolean;
    catalog_changed?: boolean;
  }
  const baseline = await response.json<ChangePage>();
  expect(baseline.next_page_token).toBe(String(newest?.sequence));
  expect(baseline.changes ?? []).toEqual([]);
  expect(baseline.has_more ?? false).toBe(false);
  expect(baseline.catalog_changed ?? false).toBe(false);
  const updated = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${task.name}?request_id=${randomUUID()}&update_mask=title&etag=${task.etag}`,
    { title: 'Synthetic task after baseline' },
  );
  expect(updated.status, await updated.clone().text()).toBe(200);
  const changes = await harness.fetch(`/api/tasks/v1/changes?page_token=${baseline.next_page_token}`);
  expect(changes.status, await changes.clone().text()).toBe(200);
  expect((await changes.json<ChangePage>()).changes).toMatchObject([
    { name: task.name, task: { title: 'Synthetic task after baseline' } },
  ]);
  const conflict = await harness.fetch(`/api/tasks/v1/changes?baseline=true&page_token=${baseline.next_page_token}`);
  expect(conflict.status).toBe(400);
  expect(await conflict.text()).toContain('Baseline requires an empty change cursor');
});

test('rejects an unauthorized Origin before parsing malformed JSON', async () => {
  const response = await harness.fetch('/api/tasks/v1/tasks?request_id=' + randomUUID(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://evil.example',
    },
    body: '{not json',
  });
  expect(response.status).toBe(403);
  expect(await response.text()).toContain('CSRF_FAILED');
});

test('a frozen child create inherits its parent project and replays even after the parent moves', async () => {
  const projectResponse = await harness.mutate('POST', `/api/tasks/v1/projects?request_id=${randomUUID()}`, {
    title: 'Child context project',
  });
  const project = await projectResponse.json<WireTask>();
  const parent = await createTask('Context parent', { project_id: project.id });
  const id = randomUUID();
  const url = `/api/tasks/v1/tasks?request_id=${id}`;
  const input = { title: 'Frozen child', parent_id: parent.id };
  const response = await harness.mutate('POST', url, input);
  expect(response.status, await response.clone().text()).toBe(200);
  const original = await response.json<WireTask & { project_id: string }>();
  expect(original.project_id).toBe(project.id);
  const moved = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${parent.name}?request_id=${randomUUID()}&etag=${parent.etag}&update_mask=project_id`,
    { project_id: '' },
  );
  expect(moved.status, await moved.clone().text()).toBe(200);
  expect(await (await harness.mutate('POST', url, input)).json()).toEqual(original);
});

test('simultaneous replay creates one task and uuid5 command identities remain accepted', async () => {
  const id = '54a9c65b-f819-59ef-a275-005caab56855';
  const path = `/api/tasks/v1/tasks?request_id=${id}`;
  const [first, second] = await Promise.all([
    harness.mutate('POST', path, { title: 'Concurrent synthetic' }),
    harness.mutate('POST', path, { title: 'Concurrent synthetic' }),
  ]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(await first.json()).toEqual(await second.json());
  const rows = await harness.db
    .prepare("SELECT count(*) AS total FROM tasks WHERE title='Concurrent synthetic'")
    .first<{ total: number }>();
  expect(rows?.total).toBe(1);
});

test('named bindings enforce generic read-only access', async () => {
  const reader = await harness.mf.getWorker('tasks-read');
  const writer = await harness.mf.getWorker('tasks-read-write');
  const unknown = await harness.mf.getWorker('tasks-unknown');
  expect((await reader.fetch('https://tasks.internal/api/tasks/v1/catalog')).status).toBe(200);
  expect((await reader.fetch('https://tasks.internal/api/tasks/v1/tasks', { method: 'POST', body: '{}' })).status).toBe(
    403,
  );
  expect((await unknown.fetch('https://tasks.internal/api/tasks/v1/catalog')).status).toBe(403);
  const write = () =>
    writer.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Binding synthetic' }),
    });
  const path = `https://tasks.internal/api/tasks/v1/tasks?request_id=${randomUUID()}`;
  const created = await write();
  expect(created.status, await created.clone().text()).toBe(200);
  expect(await (await write()).json()).toEqual(await created.json());
});

test('an mcp binding calls only the methods Personal MCP uses, whatever their HTTP method', async () => {
  const mcp = await harness.mf.getWorker('tasks-mcp');
  expect((await mcp.fetch('https://tasks.internal/api/tasks/v1/catalog')).status).toBe(200);
  const created = await mcp.fetch(`https://tasks.internal/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'MCP binding synthetic' }),
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const refused = [
    // ListCompletions and GetGtdReport read; CreateLabel writes. None is in MCP_METHODS.
    await mcp.fetch('https://tasks.internal/api/tasks/v1/completions'),
    await mcp.fetch('https://tasks.internal/api/tasks/v1/gtdReport'),
    await mcp.fetch(`https://tasks.internal/api/tasks/v1/labels?request_id=${randomUUID()}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Refused synthetic label' }),
    }),
  ];
  for (const response of refused) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { status: 'PERMISSION_DENIED' } });
  }
  expect(
    await harness.db.prepare("SELECT count(*) AS n FROM labels WHERE title='Refused synthetic label'").first(),
  ).toEqual({ n: 0 });
});

test('next N days includes today and N-1, excludes overdue and N, and uses deadline only without a date', async () => {
  await harness.db.batch([
    harness.db.prepare('DELETE FROM task_labels'),
    harness.db.prepare('DELETE FROM tasks'),
    harness.db.prepare('DELETE FROM labels'),
    harness.db.prepare('DELETE FROM projects'),
  ]);
  const labelResponse = await harness.mutate('POST', `/api/tasks/v1/labels?request_id=${randomUUID()}`, {
    title: 'Synthetic scope',
  });
  const label = (await labelResponse.json()) as { id: string };
  const cases = [
    { title: 'Overdue', due_date: '2026-10-16' },
    { title: 'Today', due_date: '2026-10-17' },
    { title: 'Third day', due_date: '2026-10-19' },
    { title: 'After third day', due_date: '2026-10-20' },
    { title: 'Seventh day', due_date: '2026-10-23' },
    { title: 'After seventh day', due_date: '2026-10-24' },
    { title: 'No date' },
    { title: 'Only deadline', deadline: '2026-10-18' },
    { title: 'Only overdue deadline', deadline: '2026-10-16' },
    { title: 'Only deadline today', deadline: '2026-10-17' },
    { title: 'Only future deadline', deadline: '2026-10-24' },
    { title: 'Date takes precedence', due_date: '2026-10-24', deadline: '2026-10-18' },
  ];
  for (const row of cases) {
    const response = await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      ...row,
      label_ids: [label.id],
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  async function titles(query: string, view = 'filter') {
    const parameters = new URLSearchParams({ view, query, date: '2026-10-17', page_size: '100' });
    const response = await harness.fetch(`/api/tasks/v1/tasks?${parameters.toString()}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const data = (await response.json()) as { tasks: { title: string }[] };
    return data.tasks.map((task) => task.title).sort();
  }
  expect(await titles('@Synthetic scope & (no date | 3 days)')).toEqual([
    'No date',
    'Only deadline',
    'Only deadline today',
    'Only future deadline',
    'Only overdue deadline',
    'Third day',
    'Today',
  ]);
  expect(await titles('(overdue | 7 days) & @Synthetic scope')).toEqual([
    'After third day',
    'Only deadline',
    'Only deadline today',
    'Only overdue deadline',
    'Overdue',
    'Seventh day',
    'Third day',
    'Today',
  ]);
  expect(await titles('next 3 days')).toEqual(['Only deadline', 'Only deadline today', 'Third day', 'Today']);
  expect(await titles('today')).toEqual(['Only deadline today', 'Today']);
  expect(await titles('overdue')).toEqual(['Only overdue deadline', 'Overdue']);
  expect(await titles('no date')).toEqual([
    'No date',
    'Only deadline',
    'Only deadline today',
    'Only future deadline',
    'Only overdue deadline',
  ]);
  expect(await titles('', 'today')).toEqual(['Overdue', 'Today']);
  expect(await titles('', 'upcoming')).toEqual(['After third day', 'Seventh day', 'Third day', 'Today']);
});

test('#Inbox matches tasks with no project and tasks in the Inbox project; !#Inbox excludes both', async () => {
  const label = (await (
    await harness.mutate('POST', `/api/tasks/v1/labels?request_id=${randomUUID()}`, {
      title: 'Synthetic inbox scope',
    })
  ).json()) as { id: string };
  await harness.db
    .prepare(
      "INSERT INTO projects(id,title,inbox,created_at,updated_at) VALUES('synthetic-inbox','Inbox',1,1,1),('synthetic-work','Work',0,1,1)",
    )
    .run();
  for (const [title, project_id] of [
    ['Quick Add', ''],
    ['Filed in Inbox', 'synthetic-inbox'],
    ['Work item', 'synthetic-work'],
  ]) {
    const response = await harness.mutate('POST', `/api/tasks/v1/tasks?request_id=${randomUUID()}`, {
      title,
      project_id,
      label_ids: [label.id],
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  async function titles(query: string) {
    const parameters = new URLSearchParams({ view: 'filter', query, page_size: '100' });
    const response = await harness.fetch(`/api/tasks/v1/tasks?${parameters.toString()}`);
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { tasks: { title: string }[] }).tasks.map((task) => task.title).sort();
  }
  expect(await titles('@Synthetic inbox scope & #Inbox')).toEqual(['Filed in Inbox', 'Quick Add']);
  expect(await titles('@Synthetic inbox scope & !#inbox')).toEqual(['Work item']);
  expect(await titles('@Synthetic inbox scope & #Work')).toEqual(['Work item']);
});

test('COUNT and UNTIL recurrences advance, decrement, finish permanently, and restore exact COUNT on Undo and Reopen', async () => {
  // 1. COUNT=3: complete -> COUNT=2 -> Undo -> COUNT=3 & prior date -> complete to COUNT=2 -> COUNT=1 -> permanent complete -> Reopen restores COUNT=1
  const counted = await createTask('Synthetic counted routine', {
    due_date: '2030-01-05',
    recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=3',
  });
  const req1 = randomUUID();
  const c2Res = await harness.mutate('POST', `/api/tasks/v1/${counted.name}:complete`, {
    etag: counted.etag,
    request_id: req1,
  });
  expect(c2Res.status, await c2Res.clone().text()).toBe(200);
  const c2 = (await c2Res.json()) as WireTask;
  expect(Boolean(c2.completed)).toBe(false);
  expect(c2).toMatchObject({
    due_date: '2030-01-12',
    recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=2',
  });

  // Undo recurring occurrence restores due_date AND prior COUNT=3 from completions.recurrence
  const undoRes = await harness.mutate(
    'PATCH',
    `/api/tasks/v1/${counted.name}?request_id=${randomUUID()}&update_mask=due_date,due_datetime,due_timezone,deadline,lead_days&etag=${c2.etag}&undo_completion_id=${req1}`,
    { due_date: '2030-01-05', due_datetime: '', due_timezone: '', deadline: '', lead_days: 0 },
  );
  expect(undoRes.status, await undoRes.clone().text()).toBe(200);
  const undone = (await undoRes.json()) as WireTask;
  expect(Boolean(undone.completed)).toBe(false);
  expect(undone).toMatchObject({
    due_date: '2030-01-05',
    recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=3',
  });

  // Complete 3 times -> finishes permanently on the 3rd completion
  let cur = undone;
  for (const expected of [
    { done: false, due_date: '2030-01-12', recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=2' },
    { done: false, due_date: '2030-01-19', recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=1' },
    { done: true, due_date: '2030-01-19', recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=1' },
  ]) {
    const res = await harness.mutate('POST', `/api/tasks/v1/${cur.name}:complete`, {
      etag: cur.etag,
      request_id: randomUUID(),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    cur = (await res.json()) as WireTask;
    expect(Boolean(cur.completed)).toBe(expected.done);
    expect(cur).toMatchObject({ due_date: expected.due_date, recurrence: expected.recurrence });
  }

  // Reopen restores completed=false with exact COUNT=1 and due_date
  const reopenedRes = await harness.mutate('POST', `/api/tasks/v1/${cur.name}:reopen`, {
    etag: cur.etag,
    request_id: randomUUID(),
  });
  expect(reopenedRes.status, await reopenedRes.clone().text()).toBe(200);
  const reopened = (await reopenedRes.json()) as WireTask;
  expect(Boolean(reopened.completed)).toBe(false);
  expect(reopened).toMatchObject({
    due_date: '2030-01-19',
    recurrence: 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA;COUNT=1',
  });

  // 2. UNTIL: advances up to UNTIL date then completes permanently; reopen restores active task
  const bounded = await createTask('Synthetic until routine', {
    due_date: '2030-01-01',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15;UNTIL=20300115',
  });
  const midRes = await harness.mutate('POST', `/api/tasks/v1/${bounded.name}:complete`, {
    etag: bounded.etag,
    request_id: randomUUID(),
  });
  expect(midRes.status, await midRes.clone().text()).toBe(200);
  const mid = (await midRes.json()) as WireTask;
  expect(Boolean(mid.completed)).toBe(false);
  expect(mid.due_date).toBe('2030-01-15');

  const doneRes = await harness.mutate('POST', `/api/tasks/v1/${bounded.name}:complete`, {
    etag: mid.etag,
    request_id: randomUUID(),
  });
  expect(doneRes.status, await doneRes.clone().text()).toBe(200);
  const finished = (await doneRes.json()) as WireTask;
  expect(finished).toMatchObject({ completed: true, due_date: '2030-01-15' });

  const reopenUntil = await harness.mutate('POST', `/api/tasks/v1/${bounded.name}:reopen`, {
    etag: finished.etag,
    request_id: randomUUID(),
  });
  expect(reopenUntil.status, await reopenUntil.clone().text()).toBe(200);
  const reopenedUntil = (await reopenUntil.json()) as WireTask;
  expect(Boolean(reopenedUntil.completed)).toBe(false);
  expect(reopenedUntil).toMatchObject({
    due_date: '2030-01-15',
    recurrence: 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=1,15;UNTIL=20300115',
  });
});
