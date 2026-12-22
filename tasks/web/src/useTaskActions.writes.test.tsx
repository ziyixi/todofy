import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ProjectSchema, SectionSchema, TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { FocusDaySchema } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import { ListTasksResponseSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { api, EMPTY_CATALOG, type Task } from './api';
import { newDraft } from './task-draft';
import { useTaskActions } from './useTaskActions';
import { useTaskView } from './useTaskView';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('offers Undo for a details save, writing back only what it changed over the saved etag', async () => {
  const task = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    title: 'Synthetic task',
    kind: 'task',
    stage: 'weekly',
    etag: '1',
  });
  const update = vi.spyOn(api, 'updateTask').mockImplementation((request) =>
    Promise.resolve(
      create(TaskSchema, {
        ...task,
        title: request?.task?.title ?? '',
        etag: String(Number(request?.etag) + 1),
      }),
    ),
  );
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false)),
  );
  await act(() => result.current.saveTask({ ...task, title: 'Synthetic renamed' }, task));
  expect(result.current.notice).toBe('Task saved');
  expect(result.current.canUndo).toBe(true);
  expect(result.current.noticeTask).toBeUndefined();
  await act(() => result.current.undo());
  expect(update.mock.lastCall?.[0]).toMatchObject({
    etag: '2',
    task: { name: 'tasks/synthetic', title: 'Synthetic task' },
    updateMask: { paths: ['title'] },
  });
  expect(result.current.notice).toBe('Undone');
});

it('says where a new task went, offers to open it, and its Undo deletes it', async () => {
  const added = create(TaskSchema, {
    id: 'added',
    name: 'tasks/added',
    title: 'Synthetic added task',
    projectId: 'work',
    sectionId: 'drafts',
    etag: '1',
  });
  vi.spyOn(api, 'createTask').mockResolvedValue(added);
  const remove = vi.spyOn(api, 'deleteTask').mockResolvedValue({} as Awaited<ReturnType<typeof api.deleteTask>>);
  const catalog = {
    ...EMPTY_CATALOG,
    projects: [create(ProjectSchema, { id: 'work', title: 'Work' })],
    sections: [create(SectionSchema, { id: 'drafts', projectId: 'work', title: 'Drafts' })],
  };
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false), '2026-10-26', catalog),
  );
  await act(() => result.current.saveTask(newDraft({ title: 'Synthetic added task' })));
  expect(result.current.notice).toBe('Added to Work › Drafts');
  expect(result.current.noticeTask).toBe('added');
  await act(() => result.current.undo());
  expect(remove.mock.lastCall?.[0]).toMatchObject({ name: 'tasks/added', etag: '1' });
  expect(result.current.noticeTask).toBeUndefined();
  vi.spyOn(api, 'createTask').mockResolvedValue(create(TaskSchema, { ...added, projectId: '', sectionId: '' }));
  await act(() => result.current.saveTask(newDraft({ title: 'Synthetic added task' })));
  expect(result.current.notice).toBe('Added to Inbox');
});

/** Focus' page, with no list on it, and `completed` as what Tasks answers a completion with. */
function focusActions(task: Task, completed: Partial<Task>) {
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '2', ...completed }));
  const route = { page: 'focus' as const, id: '' };
  return renderHook(() => useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false))).result;
}

it('offers Undo for a completion from Plan or Focus, which reopens the task and has them read again', async () => {
  const task = create(TaskSchema, { id: 'step', name: 'tasks/step', title: 'Synthetic step', kind: 'step', etag: '1' });
  const reopen = vi.spyOn(api, 'reopenTask').mockResolvedValue(task);
  const actions = focusActions(task, { completed: true });
  await act(() => actions.current.finishTask(task, crypto.randomUUID(), '2030-10-22'));
  expect([actions.current.notice, actions.current.canUndo]).toEqual(['Task completed', true]);
  const reads = actions.current.planRevision;
  await act(() => actions.current.undo());
  expect(reopen.mock.lastCall?.[0]).toMatchObject({ name: 'tasks/step', etag: '2' });
  expect(actions.current.notice).toBe('Undone');
  expect(actions.current.planRevision).toBe(reads + 1);
});

it("puts a recurring step's dates back, and the step into the day its completion settled", async () => {
  const task = create(TaskSchema, {
    id: 'routine',
    name: 'tasks/routine',
    title: 'Synthetic routine',
    kind: 'step',
    dueDate: '2030-10-22',
    recurrence: 'every day',
    etag: '1',
  });
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '3' }));
  const answer = (doneTaskIds: string[]) =>
    ({ days: [create(FocusDaySchema, { day: '2030-10-22', doneTaskIds })] }) as Awaited<
      ReturnType<typeof api.listFocusDays>
    >;
  const days = vi.spyOn(api, 'listFocusDays').mockResolvedValue(answer(['routine']));
  const move = vi.spyOn(api, 'moveFocusStep').mockResolvedValue({} as Awaited<ReturnType<typeof api.moveFocusStep>>);
  const actions = focusActions(task, { dueDate: '2030-10-23' });
  await act(() => actions.current.finishTask(task, crypto.randomUUID(), '2030-10-22'));
  await act(() => actions.current.undo());
  expect(update.mock.lastCall?.[0]).toMatchObject({ etag: '2', task: { dueDate: '2030-10-22' } });
  expect(move.mock.lastCall?.[0]).toMatchObject({
    taskId: 'routine',
    sourceDay: '2030-10-22',
    destinationDay: '2030-10-22',
  });
  // Not queued that day: only its dates go back.
  days.mockResolvedValue(answer([]));
  await act(() => actions.current.finishTask(task, crypto.randomUUID(), '2030-10-22'));
  await act(() => actions.current.undo());
  expect(update).toHaveBeenCalledTimes(2);
  expect(move).toHaveBeenCalledOnce();
});

it('moves a group of overdue tasks to one date, with one Undo for all of them', async () => {
  const late = ['first', 'second'].map((id) =>
    create(TaskSchema, { id, name: `tasks/${id}`, title: `Synthetic ${id}`, dueDate: '2030-10-20', etag: '1' }),
  );
  const update = vi
    .spyOn(api, 'updateTask')
    .mockImplementation((request) =>
      Promise.resolve(create(TaskSchema, { id: request?.task?.name?.slice(6), name: request?.task?.name, etag: '2' })),
    );
  const list = { tasks: late, refresh: vi.fn().mockResolvedValue(undefined), replace: vi.fn(), remove: vi.fn() };
  const view = list as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'today', id: '' }, 'sort_order', view, '2030-10-22'));
  await act(() => result.current.rescheduleOverdue(['first', 'second'], '2030-10-23'));
  expect([result.current.notice, result.current.canUndo]).toEqual(['2 overdue tasks rescheduled', true]);
  expect(update.mock.calls.map(([request]) => request?.task)).toMatchObject([
    { name: 'tasks/first', dueDate: '2030-10-23' },
    { name: 'tasks/second', dueDate: '2030-10-23' },
  ]);
  await act(() => result.current.undo());
  expect(update.mock.calls.slice(2).map(([request]) => request?.task)).toMatchObject([
    { name: 'tasks/second', dueDate: '2030-10-20' },
    { name: 'tasks/first', dueDate: '2030-10-20' },
  ]);
});

it('keeps the actions Plan holds as the page and the day change, so that Plan does not read again', () => {
  const { result, rerender } = renderHook(
    ({ page, today }: { page: 'plan' | 'focus'; today: string }) => {
      const route = { page, id: '' };
      return useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false), today);
    },
    { initialProps: { page: 'plan', today: '2030-04-15' } },
  );
  const { finishTask, planFromFocus } = result.current;
  rerender({ page: 'focus', today: '2030-04-14' });
  expect(result.current.finishTask).toBe(finishTask);
  expect(result.current.planFromFocus).toBe(planFromFocus);
});

const inbox = { page: 'inbox' as const, id: '' };
const listed = async (tasks: Task[]) => {
  vi.spyOn(api, 'listTasks').mockResolvedValue(create(ListTasksResponseSchema, { tasks }));
  const view = renderHook(() => {
    const list = useTaskView(inbox, '', '', 'sort_order', false);
    return { list, actions: useTaskActions(inbox, 'sort_order', list, '2030-10-17') };
  });
  await waitFor(() => expect(view.result.current.list.tasks).toHaveLength(tasks.length));
  return view.result;
};
const row = (id: string, values: Pick<Partial<Task>, 'completed' | 'etag' | 'recurrence'> = {}) =>
  create(TaskSchema, { id, name: `tasks/${id}`, title: `Synthetic ${id}`, etag: '1', ...values });

it("ticks a daily task's next day on its own when the first day's answer was lost", async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-10-17T12:00:00Z') });
  const daily = row('daily', { recurrence: 'every day' });
  const complete = vi
    .spyOn(api, 'completeTask')
    .mockRejectedValueOnce(new TypeError('Synthetic lost answer'))
    .mockResolvedValue(row('daily', { recurrence: 'every day', etag: '3' }));
  const result = await listed([daily]);
  await act(() => result.current.actions.complete(daily));
  // The list was read again since: the first tick had landed, and its next day is what is ticked now.
  vi.setSystemTime(new Date('2030-10-18T12:00:00Z'));
  await act(() => result.current.actions.complete(row('daily', { recurrence: 'every day', etag: '2' })));
  expect(complete.mock.calls[1]?.[0]).toMatchObject({ etag: '2' });
  expect(complete.mock.calls[1]?.[0].requestId).not.toBe(complete.mock.calls[0]?.[0].requestId);
});

it('keeps a confirmed completion and its Undo when the read of the list after it fails', async () => {
  const complete = vi.spyOn(api, 'completeTask').mockResolvedValue(row('done', { completed: true, etag: '2' }));
  const result = await listed([row('done')]);
  vi.spyOn(api, 'listTasks').mockRejectedValue(new TypeError('Synthetic refresh failure'));
  expect(await act(() => result.current.actions.complete(row('done')))).toBeUndefined();
  expect(complete).toHaveBeenCalledOnce();
  expect([result.current.actions.notice, result.current.actions.canUndo]).toEqual(['Task completed', true]);
  // The list says so itself, in its own line.
  expect(result.current.list.error).not.toBe('');
});

it('keeps a confirmed batch, an overdue group too, and its one Undo when the read after it fails', async () => {
  vi.spyOn(api, 'updateTask').mockResolvedValue(row('late', { etag: '2' }));
  vi.spyOn(api, 'completeTask').mockResolvedValue(row('late', { completed: true, etag: '3' }));
  const result = await listed([row('late')]);
  vi.spyOn(api, 'listTasks').mockRejectedValue(new TypeError('Synthetic refresh failure'));
  await act(() => result.current.actions.rescheduleOverdue(['late'], '2030-10-23'));
  expect([result.current.actions.notice, result.current.actions.canUndo]).toEqual(['1 overdue task rescheduled', true]);
  act(() => result.current.actions.setSelected(new Set(['late'])));
  await act(() => result.current.actions.batch('complete'));
  expect(result.current.actions.selected.size).toBe(0);
  expect([result.current.actions.notice, result.current.actions.canUndo]).toEqual(['Selected tasks completed', true]);
  expect(result.current.list.error).not.toBe('');
});

it('takes a task that was completed or deleted by itself out of the selection', async () => {
  const [done, gone, kept] = [row('done'), row('gone'), row('kept')];
  vi.spyOn(api, 'completeTask').mockResolvedValue(row('done', { completed: true, etag: '2' }));
  vi.spyOn(api, 'deleteTask').mockResolvedValue({} as Awaited<ReturnType<typeof api.deleteTask>>);
  const result = await listed([done, gone, kept]);
  act(() => result.current.actions.setSelected(new Set(['done', 'gone', 'kept'])));
  await act(() => result.current.actions.complete(done));
  await act(() => result.current.actions.deleteTask(gone));
  expect([...result.current.actions.selected]).toEqual(['kept']);
});

it('completes the rest of a selection when some of it is gone or was completed elsewhere', async () => {
  const status = parseStatus(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Task not found' } });
  if (!status) throw new Error('Synthetic missing status is invalid');
  const open = row('open');
  vi.spyOn(api, 'getTask').mockImplementation((request) =>
    request?.name === 'tasks/finished'
      ? Promise.resolve(row('finished', { completed: true }))
      : Promise.reject(new RpcStatusError(status)),
  );
  const complete = vi.spyOn(api, 'completeTask').mockResolvedValue(row('open', { completed: true, etag: '2' }));
  const result = await listed([open]);
  act(() => result.current.actions.setSelected(new Set(['deleted', 'finished', 'open'])));
  await act(() => result.current.actions.batch('complete'));
  expect(complete.mock.calls.map(([request]) => request?.name)).toEqual(['tasks/open']);
  expect(result.current.actions.selected.size).toBe(0);
  expect(result.current.actions.notice).toBe('Selected tasks completed (2 were deleted or done already)');
  expect(result.current.actions.canUndo).toBe(true);
});

const refusal = (code: number, status: string, message: string, reason = status) => {
  const parsed = parseStatus(code, {
    error: {
      code,
      status,
      message,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'tasks.example.test' }],
    },
  });
  if (!parsed) throw new Error('Synthetic refusal is invalid');
  return new RpcStatusError(parsed);
};

it('says that a selection was gone or done already, and offers no Undo for it', async () => {
  vi.spyOn(api, 'getTask').mockRejectedValue(refusal(404, 'NOT_FOUND', 'Task not found'));
  const complete = vi.spyOn(api, 'completeTask');
  const result = await listed([row('other')]);
  act(() => result.current.actions.setSelected(new Set(['deleted', 'gone'])));
  await act(() => result.current.actions.batch('complete'));
  expect(result.current.actions.notice).toBe('The selected tasks are done or deleted already');
  expect(result.current.actions.canUndo).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

/** Inbox over a small server with one task, whose etag grows with each write and refuses a stale one. */
async function served(task: Task) {
  const server = { task };
  const write = (etag: string | undefined, change: Partial<Task>) => {
    if (etag !== server.task.etag)
      return Promise.reject(refusal(409, 'ABORTED', 'Synthetic conflict', 'ETAG_MISMATCH'));
    server.task = create(TaskSchema, { ...server.task, ...change, etag: String(Number(server.task.etag) + 1) });
    return Promise.resolve(server.task);
  };
  const values = (sent: { planningFlags?: string[]; priority?: number } | undefined): Partial<Task> =>
    sent?.planningFlags ? { planningFlags: sent.planningFlags } : { priority: sent?.priority ?? 4 };
  vi.spyOn(api, 'updateTask').mockImplementation((request) =>
    write(request?.etag, values(request?.task)),
  );
  vi.spyOn(api, 'completeTask').mockImplementation((request) => write(request?.etag, { completed: true }));
  const result = await listed([task]);
  vi.spyOn(api, 'listTasks').mockImplementation(() =>
    Promise.resolve(create(ListTasksResponseSchema, { tasks: server.task.completed ? [] : [server.task] })),
  );
  return { result, server, write, shown: () => result.current.list.tasks[0]! };
}

it('reads the list again when a row was changed elsewhere, so that the next try goes through', async () => {
  const { result, server, write, shown } = await served(row('one'));
  await write('1', { title: 'Synthetic renamed elsewhere' });
  await act(() => result.current.actions.complete(shown()));
  expect(result.current.actions.notice).toBe(
    'This was changed on another device. It is up to date here now; try again.',
  );
  expect(shown().title).toBe('Synthetic renamed elsewhere');
  await write('2', { title: 'Synthetic renamed twice' });
  await act(() => expect(result.current.actions.setPriority(shown(), 1)).rejects.toThrow());
  expect(shown().title).toBe('Synthetic renamed twice');
  await act(() => result.current.actions.complete(shown()));
  expect([result.current.actions.notice, server.task.completed]).toEqual(['Task completed', true]);
});

it('leaves a row that can be completed after its "Do today" was refused', async () => {
  const { result, server, shown } = await served(row('one'));
  vi.spyOn(api, 'listFocusDays').mockResolvedValue({ days: [] } as unknown as Awaited<
    ReturnType<typeof api.listFocusDays>
  >);
  vi.spyOn(api, 'moveFocusStep').mockRejectedValue(
    refusal(400, 'FAILED_PRECONDITION', 'This day already has 20 steps.'),
  );
  await act(() => result.current.actions.doToday(shown()));
  expect(result.current.actions.notice).toBe('This day already has 20 steps.');
  await act(() => result.current.actions.complete(shown()));
  expect([result.current.actions.notice, server.task.completed]).toEqual(['Task completed', true]);
});
