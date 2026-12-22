import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { ListTasksResponseSchema } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { api, type Task } from './api';
import type { Route } from './routes';
import { useTaskActions } from './useTaskActions';
import { useTaskView } from './useTaskView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps a Task's direct goal during date edits and omits the direct field when editing a Step", async () => {
  const update = vi
    .spyOn(api, 'updateTask')
    .mockImplementation((request) =>
      Promise.resolve(create(TaskSchema, { ...request?.task, id: 'synthetic', etag: '2' })),
    );
  const catalog = vi.spyOn(api, 'getGoalCatalog');
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false)),
  );
  const task = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    title: 'Synthetic linked task',
    kind: 'task',
    keyResultId: 'synthetic-result',
    effectiveKeyResultId: 'synthetic-result',
    etag: '1',
  });
  await act(() => result.current.saveTask({ ...task, dueDate: '2026-10-26' }, task));
  expect(update.mock.lastCall?.[0]?.task?.keyResultId).toBe('synthetic-result');
  expect(update.mock.lastCall?.[0]?.updateMask?.paths).toContain('key_result_id');
  const step = create(TaskSchema, {
    ...task,
    kind: 'step',
    keyResultId: '',
    parentId: 'synthetic-parent',
  });
  await act(() => result.current.saveTask({ ...step, description: 'Updated Step description' }, step));
  expect(update.mock.lastCall?.[0]?.task).not.toHaveProperty('keyResultId');
  expect(update.mock.lastCall?.[0]?.updateMask?.paths).not.toContain('key_result_id');
  expect(catalog).not.toHaveBeenCalled();
});

it('refreshes the current project after a save finishes in the view we left', async () => {
  const source = create(TaskSchema, {
    id: 'moving',
    name: 'tasks/moving',
    title: 'Move to studio',
    etag: '1',
  });
  const studio = create(TaskSchema, {
    id: 'studio',
    title: 'Existing studio task',
    projectId: 'studio',
  });
  const moved = create(TaskSchema, {
    ...source,
    projectId: 'studio',
    etag: '2',
  });
  let persisted = false;
  vi.spyOn(api, 'listTasks').mockImplementation((request) =>
    Promise.resolve(
      create(ListTasksResponseSchema, {
        tasks: request?.projectId === 'studio' ? [studio, ...(persisted ? [moved] : [])] : persisted ? [] : [source],
      }),
    ),
  );
  let finish!: (task: typeof source) => void;
  vi.spyOn(api, 'updateTask').mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { result, rerender } = renderHook(
    (route: Route) => {
      const list = useTaskView(route, '', '', 'sort_order', false);
      return { list, actions: useTaskActions(route, 'sort_order', list) };
    },
    { initialProps: { page: 'inbox', id: '' } },
  );
  await waitFor(() => expect(result.current.list.tasks).toEqual([source]));
  let saved!: Promise<Task>;
  act(() => {
    saved = result.current.actions.saveTask(moved, source);
  });
  rerender({ page: 'project', id: 'studio' });
  await waitFor(() => expect(result.current.list.tasks).toEqual([studio]));
  persisted = true;
  await act(async () => {
    finish(moved);
    await saved;
  });
  expect(result.current.list.tasks).toEqual([studio, moved]);
});

it('can duplicate again with a refreshed etag after a definite conflict', async () => {
  const task = create(TaskSchema, {
    id: 'template',
    name: 'tasks/template',
    title: 'Synthetic template',
    etag: '1',
  });
  const status = parseStatus(409, {
    error: { code: 409, status: 'ABORTED', message: 'Task changed' },
  });
  if (!status) throw new Error('Synthetic conflict status is invalid');
  let copies = 0;
  vi.spyOn(api, 'duplicateTask').mockImplementation((request) => {
    if (request?.etag === '1') return Promise.reject(new RpcStatusError(status));
    copies++;
    return Promise.resolve(create(TaskSchema, { ...task, id: 'copy' }));
  });
  vi.spyOn(api, 'listTasks').mockResolvedValue(create(ListTasksResponseSchema));
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false)),
  );
  await act(() => result.current.duplicateTask(task));
  expect(result.current.notice).toBe('Task changed');
  await act(() => result.current.duplicateTask(create(TaskSchema, { ...task, etag: '2' })));
  expect(copies).toBe(1);
  expect(result.current.notice).toBe('Task duplicated');
});

it('replays the same duplicate after a lost response even if the source was then edited', async () => {
  const task = create(TaskSchema, {
    id: 'template',
    name: 'tasks/template',
    title: 'Synthetic template',
    etag: '1',
  });
  const receipts = new Set<string>();
  let copies = 0;
  vi.spyOn(api, 'duplicateTask').mockImplementation((request) => {
    const id = request?.requestId || '';
    if (!receipts.has(id)) {
      receipts.add(id);
      copies++;
      return Promise.reject(new TypeError('Synthetic lost response'));
    }
    return Promise.resolve(create(TaskSchema, { ...task, id: 'copy' }));
  });
  vi.spyOn(api, 'listTasks').mockResolvedValue(create(ListTasksResponseSchema));
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false)),
  );
  await act(() => result.current.duplicateTask(task));
  await act(() => result.current.duplicateTask(create(TaskSchema, { ...task, etag: '2' })));
  expect(copies).toBe(1);
  expect(result.current.notice).toBe('Task duplicated');
});

it('invalidates planning only after confirmed native task changes', async () => {
  const task = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    title: 'Synthetic step',
    etag: '1',
  });
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(task);
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, completed: true }));
  vi.spyOn(api, 'deleteTask').mockResolvedValue({} as Awaited<ReturnType<typeof api.deleteTask>>);
  const read = vi.spyOn(api, 'listTasks');
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() => {
    const list = useTaskView(route, '', '', 'sort_order', false);
    return useTaskActions(route, 'sort_order', list);
  });
  expect(result.current.mutationRevision).toBe(0);
  await act(() => result.current.saveTask({ ...task, title: 'Synthetic confirmed change' }, task));
  expect(result.current.mutationRevision).toBe(1);
  await act(() => result.current.complete(task));
  expect(result.current.mutationRevision).toBe(2);
  await act(() => result.current.deleteTask(task));
  expect(result.current.mutationRevision).toBe(3);
  update.mockRejectedValueOnce(new Error('Synthetic failed write'));
  await act(async () => {
    await expect(result.current.saveTask({ ...task, title: 'Synthetic rejected change' }, task)).rejects.toThrow(
      'Synthetic failed write',
    );
  });
  expect(result.current.mutationRevision).toBe(3);
  expect(read).not.toHaveBeenCalled();
});

it('replays an uncertain recurring completion with its original source etag and UUID', async () => {
  const task = create(TaskSchema, {
    id: 'recurring',
    name: 'tasks/recurring',
    title: 'Synthetic daily action',
    etag: '1',
    recurrence: 'every day',
  });
  const receipts = new Set<string>();
  let occurrences = 0;
  const complete = vi.spyOn(api, 'completeTask').mockImplementation((request) => {
    const requestId = request?.requestId || '';
    if (!receipts.has(requestId)) {
      receipts.add(requestId);
      occurrences++;
      return Promise.reject(new TypeError('Synthetic lost completion response'));
    }
    return Promise.resolve(create(TaskSchema, { ...task, etag: '2', completedCount: 1 }));
  });
  const route = { page: 'focus' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false), '2026-10-17'),
  );
  await act(() => result.current.complete(task));
  await act(() => result.current.complete(create(TaskSchema, { ...task, etag: '2' })));
  expect(occurrences).toBe(1);
  expect(complete.mock.calls[1]![0]).toEqual(complete.mock.calls[0]![0]);
  // The task list names no Focus day: Tasks settles its own today's queue in the same write.
  const anyRequestId: unknown = expect.any(String);
  expect(complete.mock.calls[0]![0]).toEqual({
    name: task.name,
    etag: '1',
    requestId: anyRequestId,
    focusDay: undefined,
  });
  expect(result.current.notice).toBe('Occurrence completed · next date scheduled');
  expect(result.current.mutationRevision).toBe(1);
});

it('keeps an uncertain batch completion selected and replays it once', async () => {
  const task = create(TaskSchema, {
    id: 'batch-step',
    name: 'tasks/batch-step',
    title: 'Synthetic selected step',
    etag: '1',
    recurrence: 'every day',
  });
  vi.spyOn(api, 'listTasks').mockResolvedValue(create(ListTasksResponseSchema, { tasks: [task] }));
  const receipts = new Set<string>();
  let occurrences = 0;
  const close = vi.spyOn(api, 'completeTask').mockImplementation((request) => {
    const requestId = request?.requestId || '';
    if (!receipts.has(requestId)) {
      receipts.add(requestId);
      occurrences++;
      return Promise.reject(new TypeError('Synthetic lost batch reply'));
    }
    return Promise.resolve(create(TaskSchema, { ...task, etag: '2', completedCount: 1 }));
  });
  const route = { page: 'inbox' as const, id: '' };
  const { result } = renderHook(() =>
    useTaskActions(route, 'sort_order', useTaskView(route, '', '', 'sort_order', false), '2026-10-17'),
  );
  await waitFor(() => expect(result.current.selected.size).toBe(0));
  await waitFor(() => expect(api.listTasks).toHaveBeenCalled());
  act(() => result.current.setSelected(new Set([task.id])));
  await act(() => result.current.batch('complete'));
  expect(result.current.selected.has(task.id)).toBe(true);
  await act(() => result.current.batch('complete'));
  expect(occurrences).toBe(1);
  expect(close.mock.calls[1]![0]).toEqual(close.mock.calls[0]![0]);
  expect(close.mock.calls[0]![0].focusDay).toBeUndefined();
  expect(result.current.selected.size).toBe(0);
});

it('keeps a confirmed completion successful when the task list refresh fails', async () => {
  const task = create(TaskSchema, {
    id: 'refresh-failure',
    name: 'tasks/refresh-failure',
    title: 'Synthetic task',
    etag: '1',
  });
  const source = vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, completed: true }));
  const list = {
    tasks: [task],
    replace: vi.fn(),
    remove: vi.fn(),
    refresh: vi.fn(() => {
      return Promise.reject(new Error('Synthetic refresh failure'));
    }),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list));
  await act(async () => {
    expect(await result.current.complete(task)).toBeUndefined();
  });
  expect(source).toHaveBeenCalledOnce();
  expect(result.current.notice).toMatch(/^Task completed\. The task list could not refresh/);
});

it('keeps a confirmed batch completion successful when its final refresh fails', async () => {
  const task = create(TaskSchema, {
    id: 'batch-refresh',
    name: 'tasks/batch-refresh',
    title: 'Synthetic task',
    etag: '1',
  });
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, completed: true }));
  const list = {
    tasks: [task],
    refresh: vi.fn().mockRejectedValue(new Error('Synthetic refresh failure')),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list));
  act(() => result.current.setSelected(new Set([task.id])));
  await act(() => result.current.batch('complete'));
  expect(result.current.selected.size).toBe(0);
  expect(result.current.notice).toMatch(/^Selected tasks completed.*could not refresh/);
});

it('does not write generic task data for an unchanged draft while planning can save separately', async () => {
  const task = create(TaskSchema, {
    id: 'unchanged-full-task',
    name: 'tasks/unchanged-full-task',
    etag: '8',
    title: 'Synthetic unchanged task',
    description: 'Keep the complete description.',
    labelIds: ['synthetic-label'],
    kind: 'task',
    effort: 'deep',
  });
  const update = vi.spyOn(api, 'updateTask');
  const listRead = vi.spyOn(api, 'listTasks').mockResolvedValue(create(ListTasksResponseSchema, { tasks: [task] }));
  const { result } = renderHook(() => {
    const list = useTaskView({ page: 'inbox', id: '' }, '', '', 'sort_order', false);
    return useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list);
  });
  await waitFor(() => expect(listRead).toHaveBeenCalledTimes(1));
  let saved: Task | undefined;
  await act(async () => {
    saved = await result.current.saveTask({ ...task, labelIds: [...task.labelIds] }, task);
  });
  expect(saved).toBe(task);
  expect(saved?.description).toBe('Keep the complete description.');
  expect(update).not.toHaveBeenCalled();
  expect(listRead).toHaveBeenCalledTimes(1);
  expect(result.current.mutationRevision).toBe(0);
});

it('completes a selected parent once for its selected child, naming no Focus day', async () => {
  const parent = create(TaskSchema, {
    id: 'batch-parent',
    name: 'tasks/batch-parent',
    title: 'Synthetic selected parent',
    etag: '1',
  });
  const child = create(TaskSchema, {
    id: 'batch-child',
    name: 'tasks/batch-child',
    title: 'Synthetic selected child',
    parentId: parent.id,
    etag: '1',
  });
  const other = create(TaskSchema, {
    id: 'batch-other',
    name: 'tasks/batch-other',
    title: 'Synthetic other task',
    etag: '1',
  });
  const completed: string[] = [];
  const close = vi.spyOn(api, 'completeTask').mockImplementation((request) => {
    completed.push(request?.name || '');
    return Promise.resolve(create(TaskSchema, { completed: true }));
  });
  const list = {
    tasks: [parent, child, other],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'today', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([parent.id, child.id, other.id])));
  await act(() => result.current.batch('complete'));
  expect(completed).toEqual([parent.name, other.name]);
  expect(close.mock.calls.map(([body]) => body?.focusDay)).toEqual([undefined, undefined]);
  expect(result.current.notice).toBe('Selected tasks completed');
  expect(result.current.selected.size).toBe(0);
});

it('reads a subtask selected in an expanded branch, then moves only its selected parent', async () => {
  const parent = create(TaskSchema, {
    id: 'expanded-parent',
    name: 'tasks/expanded-parent',
    title: 'Synthetic listed parent',
    etag: '1',
  });
  // Shown only in the parent's expanded branch, so it is not one of the list's rows.
  const child = create(TaskSchema, {
    id: 'expanded-child',
    name: 'tasks/expanded-child',
    title: 'Synthetic expanded child',
    parentId: parent.id,
    etag: '1',
  });
  const read = vi.spyOn(api, 'getTask').mockResolvedValue(child);
  const moved: string[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    moved.push(request?.task?.name || '');
    return Promise.resolve(create(TaskSchema));
  });
  const list = {
    tasks: [parent],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'today', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([parent.id, child.id])));
  await act(() => result.current.batch('move', 'synthetic-project'));
  expect(read).toHaveBeenCalledExactlyOnceWith({ name: child.name });
  expect(moved).toEqual([parent.name]);
  expect(result.current.notice).toBe('Selected tasks moved');
  expect(result.current.selected.size).toBe(0);
});

it.each(['complete', 'move'] as const)(
  "reads Today's unlisted middle parent so a selected grandparent covers its selected grandchild (%s)",
  async (action) => {
    const grandparent = create(TaskSchema, {
      id: 'today-grandparent',
      name: 'tasks/today-grandparent',
      title: 'Synthetic dated grandparent',
      dueDate: '2026-10-17',
      etag: '1',
    });
    // Undated, so Today does not list it.
    const middle = create(TaskSchema, {
      id: 'today-middle',
      name: 'tasks/today-middle',
      title: 'Synthetic undated parent',
      parentId: grandparent.id,
      etag: '1',
    });
    const grandchild = create(TaskSchema, {
      id: 'today-grandchild',
      name: 'tasks/today-grandchild',
      title: 'Synthetic dated grandchild',
      parentId: middle.id,
      dueDate: '2026-10-17',
      etag: '1',
    });
    const read = vi.spyOn(api, 'getTask').mockResolvedValue(middle);
    const written: string[] = [];
    vi.spyOn(api, 'completeTask').mockImplementation((request) => {
      written.push(request?.name || '');
      return Promise.resolve(create(TaskSchema, { completed: true }));
    });
    vi.spyOn(api, 'updateTask').mockImplementation((request) => {
      written.push(request?.task?.name || '');
      return Promise.resolve(create(TaskSchema));
    });
    const list = {
      tasks: [grandchild, grandparent],
      refresh: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof useTaskView>;
    const { result } = renderHook(() => useTaskActions({ page: 'today', id: '' }, 'sort_order', list, '2026-10-17'));
    act(() => result.current.setSelected(new Set([grandchild.id, grandparent.id])));
    await act(() => result.current.batch(action, 'synthetic-project'));
    expect(read).toHaveBeenCalledExactlyOnceWith({ name: middle.name });
    expect(written).toEqual([grandparent.name]);
    expect(result.current.notice).toBe(action === 'complete' ? 'Selected tasks completed' : 'Selected tasks moved');
    expect(result.current.selected.size).toBe(0);
  },
);

it('bulk priority and label edits write every selected task once and keep the selection; delete covers descendants', async () => {
  const parent = create(TaskSchema, {
    id: 'bulk-parent',
    name: 'tasks/bulk-parent',
    title: 'Synthetic bulk parent',
    etag: '1',
  });
  const child = create(TaskSchema, {
    id: 'bulk-child',
    name: 'tasks/bulk-child',
    title: 'Synthetic bulk child',
    parentId: parent.id,
    labelIds: ['synthetic-label'],
    etag: '1',
  });
  const updates: { name: string; paths: string[] }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    updates.push({
      name: request?.task?.name || '',
      paths: [...(request?.updateMask?.paths ?? [])],
    });
    return Promise.resolve(create(TaskSchema));
  });
  const deleted: string[] = [];
  vi.spyOn(api, 'deleteTask').mockImplementation((request) => {
    deleted.push(request?.name || '');
    return Promise.resolve({} as never);
  });
  const list = {
    tasks: [parent, child],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([parent.id, child.id])));
  await act(() => result.current.batch('priority', 1));
  expect(updates).toEqual([
    { name: parent.name, paths: ['priority'] },
    { name: child.name, paths: ['priority'] },
  ]);
  expect(result.current.notice).toBe('Selected tasks updated');
  expect(result.current.selected.size).toBe(2);
  updates.length = 0;
  // The child already has the label, so only the parent is written.
  await act(() => result.current.batch('label', 'synthetic-label'));
  expect(updates).toEqual([{ name: parent.name, paths: ['label_ids'] }]);
  expect(result.current.selected.size).toBe(2);
  await act(() => result.current.batch('delete'));
  expect(deleted).toEqual([parent.name]);
  expect(result.current.notice).toBe('Selected tasks deleted');
  expect(result.current.selected.size).toBe(0);
});

it('bulk date reschedules each task and clearing the date clears its repeat', async () => {
  const task = create(TaskSchema, {
    id: 'bulk-dated',
    name: 'tasks/bulk-dated',
    title: 'Synthetic repeating task',
    dueDate: '2026-10-17',
    recurrence: 'every week',
    etag: '1',
  });
  const requests: { paths: string[]; dueDate?: string; recurrence?: string }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    requests.push({
      paths: [...(request?.updateMask?.paths ?? [])],
      dueDate: request?.task?.dueDate,
      recurrence: request?.task?.recurrence,
    });
    return Promise.resolve(create(TaskSchema));
  });
  const list = {
    tasks: [task],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([task.id])));
  await act(() => result.current.batch('date', '2026-10-20', 'UTC'));
  expect(requests).toEqual([
    {
      paths: ['due_date', 'due_datetime', 'due_timezone'],
      dueDate: '2026-10-20',
      recurrence: undefined,
    },
  ]);
  expect(result.current.notice).toBe('Selected tasks rescheduled');
  expect(result.current.selected.size).toBe(0);
  act(() => result.current.setSelected(new Set([task.id])));
  await act(() => result.current.batch('date', '', 'UTC'));
  expect(requests[1]).toEqual({
    paths: ['due_date', 'due_datetime', 'due_timezone', 'recurrence'],
    dueDate: '',
    recurrence: '',
  });
});

function listView() {
  return {
    tasks: [],
    setTasks: vi.fn(),
    nextPage: '',
    completedMatches: 0,
    loading: false,
    error: '',
    setError: vi.fn(),
    read: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    replace: vi.fn(),
    remove: vi.fn(),
  };
}

it('replays a queued Plan completion with its original baseline, while the next occurrence gets a new identity', async () => {
  const first = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    etag: 'before',
    recurrence: 'every day',
  });
  const next = create(TaskSchema, {
    ...first,
    etag: 'advanced',
    dueDate: '2026-10-20',
    completedCount: 1,
  });
  const close = vi.spyOn(api, 'completeTask').mockResolvedValue(next);
  const list = listView();
  const { result } = renderHook(() => useTaskActions({ page: 'plan', id: '' }, 'sort_order', list));
  const finish = result.current.finishTask;
  const requestId = crypto.randomUUID();
  await act(async () => {
    await finish(first, requestId, '2026-10-19');
  });
  expect(result.current.finishTask).toBe(finish);
  await act(async () => {
    await result.current.finishTask(next, requestId, '2026-10-19');
  });
  // The replay sends the same request, Focus day included.
  expect(close.mock.calls.map(([body]) => [body.requestId, body.etag, body.focusDay])).toEqual([
    [requestId, 'before', '2026-10-19'],
    [requestId, 'before', '2026-10-19'],
  ]);
  const following = crypto.randomUUID();
  await act(async () => {
    await result.current.finishTask(next, following, '2026-10-20');
  });
  expect(close.mock.calls.at(-1)![0]).toMatchObject({
    requestId: following,
    etag: 'advanced',
    focusDay: '2026-10-20',
  });
});

it("Plan's finish action cannot turn into Reopen when a fresh read finds the task already completed", async () => {
  const completed = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    etag: 'done',
    completed: true,
  });
  const close = vi.spyOn(api, 'completeTask').mockResolvedValue(completed);
  const reopen = vi.spyOn(api, 'reopenTask');
  const list = listView();
  const { result } = renderHook(() => useTaskActions({ page: 'plan', id: '' }, 'sort_order', list));
  await act(async () => {
    await result.current.finishTask(completed, crypto.randomUUID(), '2026-10-19');
  });
  expect(close).toHaveBeenCalledOnce();
  expect(reopen).not.toHaveBeenCalled();
});

it("keeps Plan's completion action across Plan and Focus, and reads Plan again only for writes Plan did not issue", async () => {
  const task = create(TaskSchema, {
    id: 'synthetic',
    name: 'tasks/synthetic',
    etag: '1',
  });
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '2', completed: true }));
  const list = listView();
  const { result, rerender } = renderHook((route: Route) => useTaskActions(route, 'sort_order', list), {
    initialProps: { page: 'plan', id: '' },
  });
  const finish = result.current.finishTask;
  rerender({ page: 'focus', id: '' });
  expect(result.current.finishTask).toBe(finish);
  // Plan reads its own completion back, so it counts for the sidebar's counts only.
  await act(async () => {
    await finish(task, crypto.randomUUID(), '2026-10-19');
  });
  expect([result.current.mutationRevision, result.current.planRevision]).toEqual([1, 0]);
  // A completion from the task dialog opened over Plan is one Plan did not issue.
  await act(async () => {
    await result.current.complete(task);
  });
  expect([result.current.mutationRevision, result.current.planRevision]).toEqual([2, 1]);
});

it('offers Undo after a completion, an edit and a deletion, and reverses each over the new etag', async () => {
  const task = create(TaskSchema, {
    id: 'synthetic-undo',
    name: 'tasks/synthetic-undo',
    title: 'Synthetic undo',
    priority: 4,
    deadline: '2026-11-01',
    leadDays: 3,
    etag: '1',
  });
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, completed: true, etag: '2' }));
  const reopen = vi.spyOn(api, 'reopenTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '3' }));
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '5' }));
  vi.spyOn(api, 'deleteTask').mockResolvedValue({} as never);
  const undelete = vi.spyOn(api, 'undeleteTask').mockResolvedValue(task);
  const list = {
    tasks: [task],
    refresh: vi.fn().mockResolvedValue(undefined),
    replace: vi.fn(),
    remove: vi.fn(),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  await act(() => result.current.complete(task));
  expect(result.current.notice).toBe('Task completed');
  expect(result.current.canUndo).toBe(true);
  await act(() => result.current.undo());
  expect(reopen).toHaveBeenCalledWith(expect.objectContaining({ name: task.name, etag: '2' }));
  expect(result.current.notice).toBe('Undone');
  expect(result.current.canUndo).toBe(false);

  await act(() => result.current.setPriority(task, 1));
  expect(result.current.canUndo).toBe(true);
  await act(() => result.current.undo());
  expect(update.mock.lastCall?.[0]).toMatchObject({
    etag: '5',
    task: { priority: 4 },
    updateMask: { paths: ['priority'] },
  });
  // A cleared deadline comes back with its start-ahead days.
  await act(() => result.current.setDeadline(task, ''));
  await act(() => result.current.undo());
  expect(update.mock.lastCall?.[0]).toMatchObject({
    task: { deadline: '2026-11-01', leadDays: 3 },
    updateMask: { paths: ['deadline', 'lead_days'] },
  });

  await act(() => result.current.deleteTask(task));
  expect(result.current.notice).toBe('Task deleted');
  await act(() => result.current.undo());
  expect(undelete).toHaveBeenCalledWith(expect.objectContaining({ name: task.name }));
  // Any other notice, or Dismiss, withdraws Undo.
  await act(() => result.current.setPriority(task, 2));
  expect(result.current.canUndo).toBe(true);
  act(() => result.current.setNotice(''));
  expect(result.current.canUndo).toBe(false);
});

it("undoes a recurring completion by moving its dates back over the result's etag, never by reopening", async () => {
  const dates = { dueDate: '2030-10-22', dueDatetime: '2030-10-22T16:00:00Z', deadline: '2030-10-24', leadDays: 1 };
  const routine = { id: 'synthetic-routine', name: 'tasks/synthetic-routine', title: 'Synthetic routine', etag: '1' };
  const task = create(TaskSchema, {
    ...routine,
    ...dates,
    recurrence: 'every Tue',
    dueTimezone: 'America/Los_Angeles',
  });
  // Tasks advanced it instead of completing it: the next occurrence, still open, under a new etag.
  const next = { dueDate: '2030-10-29', dueDatetime: '2030-10-29T16:00:00Z', deadline: '2030-10-31', etag: '2' };
  vi.spyOn(api, 'completeTask').mockResolvedValue(create(TaskSchema, { ...task, ...next, completedCount: 1 }));
  const reopen = vi.spyOn(api, 'reopenTask');
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(create(TaskSchema, { ...task, etag: '3' }));
  const list = { tasks: [task], refresh: vi.fn().mockResolvedValue(undefined), replace: vi.fn(), remove: vi.fn() };
  const view = list as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'today', id: '' }, 'sort_order', view, '2030-10-22'));
  await act(() => result.current.complete(task));
  expect([result.current.notice, result.current.canUndo]).toEqual(['Occurrence completed · next date scheduled', true]);
  await act(() => result.current.undo());
  expect(reopen).not.toHaveBeenCalled();
  expect(update).toHaveBeenCalledOnce();
  expect(update.mock.lastCall?.[0]).toMatchObject({
    etag: '2',
    task: { name: task.name, ...dates, dueTimezone: 'America/Los_Angeles' },
    updateMask: { paths: ['due_date', 'due_datetime', 'due_timezone', 'deadline', 'lead_days'] },
  });
  expect([result.current.notice, result.current.canUndo]).toEqual(['Undone', false]);
});

it("a batch's Undo reverses the writes that ran, newest first, also after a failure", async () => {
  const first = create(TaskSchema, {
    id: 'synthetic-first',
    name: 'tasks/synthetic-first',
    priority: 4,
    etag: '1',
  });
  const second = create(TaskSchema, {
    id: 'synthetic-second',
    name: 'tasks/synthetic-second',
    priority: 3,
    etag: '1',
  });
  const third = create(TaskSchema, {
    id: 'synthetic-third',
    name: 'tasks/synthetic-third',
    priority: 2,
    etag: '1',
  });
  const writes: { name: string; etag: string; priority?: number }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    const name = request?.task?.name || '';
    if (name === third.name && request?.task?.priority === 1)
      return Promise.reject(new Error('Synthetic failed write'));
    writes.push({
      name,
      etag: request?.etag || '',
      priority: request?.task?.priority,
    });
    return Promise.resolve(create(TaskSchema, { name, etag: '2' }));
  });
  const list = {
    tasks: [first, second, third],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([first.id, second.id, third.id])));
  await act(() => result.current.batch('priority', 1));
  expect(result.current.notice).toMatch(/Could not confirm/);
  expect(result.current.canUndo).toBe(true);
  writes.length = 0;
  await act(() => result.current.undo());
  expect(writes).toEqual([
    { name: second.name, etag: '2', priority: 3 },
    { name: first.name, etag: '2', priority: 4 },
  ]);
  expect(result.current.notice).toBe('Undone');
});

it('bulk deadline keeps the selection, bulk duplicate copies each topmost task once, and both undo', async () => {
  const parent = create(TaskSchema, {
    id: 'synthetic-parent',
    name: 'tasks/synthetic-parent',
    deadline: '2026-10-30',
    leadDays: 3,
    etag: '1',
  });
  const child = create(TaskSchema, {
    id: 'synthetic-child',
    name: 'tasks/synthetic-child',
    parentId: parent.id,
    etag: '1',
  });
  const updates: { name: string; deadline?: string; paths: string[] }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    updates.push({
      name: request?.task?.name || '',
      deadline: request?.task?.deadline,
      paths: [...(request?.updateMask?.paths ?? [])],
    });
    return Promise.resolve(create(TaskSchema, { name: request?.task?.name, etag: '2' }));
  });
  vi.spyOn(api, 'getTask').mockImplementation((request) =>
    Promise.resolve(create(TaskSchema, { name: request?.name, etag: '7' })),
  );
  const copies: string[] = [];
  vi.spyOn(api, 'duplicateTask').mockImplementation((request) => {
    // The copy is made from a fresh read, at its current etag.
    expect(request?.etag).toBe('7');
    copies.push(request?.name || '');
    return Promise.resolve(
      create(TaskSchema, {
        name: `${request?.name}-copy`,
        etag: '1',
      }),
    );
  });
  const deleted: { name: string; etag: string }[] = [];
  vi.spyOn(api, 'deleteTask').mockImplementation((request) => {
    deleted.push({ name: request?.name || '', etag: request?.etag || '' });
    return Promise.resolve({} as never);
  });
  const list = {
    tasks: [parent, child],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([parent.id, child.id])));
  await act(() => result.current.batch('deadline', '2026-11-02'));
  expect(updates).toEqual([
    { name: parent.name, deadline: '2026-11-02', paths: ['deadline'] },
    { name: child.name, deadline: '2026-11-02', paths: ['deadline'] },
  ]);
  expect(result.current.notice).toBe('Deadline set on selected tasks');
  expect(result.current.selected.size).toBe(2);
  updates.length = 0;
  await act(() => result.current.undo());
  // The parent's old deadline comes back with its start-ahead days.
  expect(updates.map((update) => update.paths)).toEqual([
    ['deadline', 'lead_days'],
    ['deadline', 'lead_days'],
  ]);
  expect(updates[1]).toMatchObject({
    name: parent.name,
    deadline: '2026-10-30',
  });
  // Duplicating the parent copies its child too, so the child is not copied again.
  act(() => result.current.setSelected(new Set([parent.id, child.id])));
  await act(() => result.current.batch('duplicate'));
  expect(copies).toEqual([parent.name]);
  expect(result.current.notice).toBe('Selected tasks duplicated');
  expect(result.current.selected.size).toBe(0);
  await act(() => result.current.undo());
  expect(deleted).toEqual([{ name: `${parent.name}-copy`, etag: '7' }]);
});

it('a selected row dropped on the sidebar with others selected carries the whole selection', async () => {
  const first = create(TaskSchema, {
    id: 'synthetic-first',
    name: 'tasks/synthetic-first',
    etag: '1',
  });
  const second = create(TaskSchema, {
    id: 'synthetic-second',
    name: 'tasks/synthetic-second',
    etag: '1',
  });
  const updates: { name: string; projectId?: string; labelIds?: string[] }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    updates.push({
      name: request?.task?.name || '',
      projectId: request?.task?.projectId,
      labelIds: request?.task?.labelIds,
    });
    return Promise.resolve(create(TaskSchema, { name: request?.task?.name, etag: '2' }));
  });
  const read = vi.spyOn(api, 'getTask');
  const list = {
    tasks: [first, second],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  act(() => result.current.setSelected(new Set([first.id, second.id])));
  await act(() => result.current.dropOnCategory(first.id, { page: 'label', id: 'synthetic-label' }, 'UTC'));
  expect(updates).toEqual([
    { name: first.name, labelIds: ['synthetic-label'] },
    { name: second.name, labelIds: ['synthetic-label'] },
  ]);
  expect(result.current.selected.size).toBe(2);
  updates.length = 0;
  await act(() => result.current.dropOnCategory(second.id, { page: 'project', id: 'synthetic-project' }, 'UTC'));
  expect(updates.map((update) => update.projectId)).toEqual(['synthetic-project', 'synthetic-project']);
  expect(result.current.notice).toBe('Selected tasks moved');
  expect(read).not.toHaveBeenCalled();
});

it("adds pasted lines as tasks under each line's request ID, and Undo deletes them newest first", async () => {
  const created: { requestId: string; taskId: string; title: string }[] = [];
  vi.spyOn(api, 'createTask').mockImplementation((request) => {
    const title = request?.task?.title || '';
    if (title === 'Synthetic third') return Promise.reject(new Error('Synthetic failed create'));
    created.push({
      requestId: request?.requestId || '',
      taskId: request?.taskId || '',
      title,
    });
    return Promise.resolve(
      create(TaskSchema, {
        name: `tasks/${request?.taskId}`,
        title,
        etag: '1',
      }),
    );
  });
  const deleted: string[] = [];
  vi.spyOn(api, 'deleteTask').mockImplementation((request) => {
    deleted.push(request?.name || '');
    return Promise.resolve({} as never);
  });
  const list = {
    tasks: [],
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'inbox', id: '' }, 'sort_order', list, '2026-10-17'));
  const draft = (title: string, requestId: string) => ({
    draft: {
      title,
      description: '',
      projectId: '',
      sectionId: '',
      parentId: '',
      priority: 4,
      labelIds: [],
      dueDate: '',
      deadline: '',
      kind: 'task',
    } as unknown as Parameters<typeof result.current.addTasks>[0][number]['draft'],
    requestId,
  });
  let failure: unknown;
  await act(async () => {
    await result.current
      .addTasks([
        draft('Synthetic first', 'line-1'),
        draft('Synthetic second', 'line-2'),
        draft('Synthetic third', 'line-3'),
      ])
      .catch((reason: unknown) => {
        failure = reason;
      });
  });
  expect(failure).toBeInstanceOf(Error);
  expect(created).toEqual([
    { requestId: 'line-1', taskId: 'line-1', title: 'Synthetic first' },
    { requestId: 'line-2', taskId: 'line-2', title: 'Synthetic second' },
  ]);
  expect(result.current.notice).toBe('2 tasks added');
  expect(list.refresh).toHaveBeenCalledTimes(1);
  await act(() => result.current.undo());
  expect(deleted).toEqual(['tasks/line-2', 'tasks/line-1']);
});

it('a drop on a board day changes only the date, skips the same day, and carries a selection', async () => {
  const first = create(TaskSchema, {
    id: 'synthetic-first',
    name: 'tasks/synthetic-first',
    dueDate: '2026-10-18',
    deadline: '2026-10-30',
    etag: '1',
  });
  const second = create(TaskSchema, {
    id: 'synthetic-second',
    name: 'tasks/synthetic-second',
    dueDate: '2026-10-19',
    etag: '1',
  });
  const updates: { name: string; paths: string[]; dueDate?: string }[] = [];
  vi.spyOn(api, 'updateTask').mockImplementation((request) => {
    updates.push({
      name: request?.task?.name || '',
      paths: [...(request?.updateMask?.paths ?? [])],
      dueDate: request?.task?.dueDate,
    });
    return Promise.resolve(create(TaskSchema, { name: request?.task?.name, etag: '2' }));
  });
  const list = {
    tasks: [first, second],
    replace: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof useTaskView>;
  const { result } = renderHook(() => useTaskActions({ page: 'upcoming', id: '' }, 'sort_order', list, '2026-10-17'));
  let changed: boolean | undefined;
  await act(async () => {
    changed = await result.current.dropOnDay(first, '2026-10-18', 'UTC');
  });
  expect(changed).toBe(false);
  expect(updates).toEqual([]);
  await act(async () => {
    changed = await result.current.dropOnDay(first, '2026-10-21', 'UTC');
  });
  expect(changed).toBe(true);
  expect(updates).toEqual([
    {
      name: first.name,
      paths: ['due_date', 'due_datetime', 'due_timezone'],
      dueDate: '2026-10-21',
    },
  ]);
  expect(result.current.canUndo).toBe(true);
  updates.length = 0;
  act(() => result.current.setSelected(new Set([first.id, second.id])));
  await act(async () => {
    await result.current.dropOnDay(second, '2026-10-22', 'UTC');
  });
  expect(updates.map((update) => [update.name, update.dueDate])).toEqual([
    [first.name, '2026-10-22'],
    [second.name, '2026-10-22'],
  ]);
  expect(result.current.notice).toBe('Selected tasks rescheduled');
});
