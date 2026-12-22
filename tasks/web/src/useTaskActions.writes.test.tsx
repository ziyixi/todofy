import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ProjectSchema, SectionSchema, TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { FocusDaySchema } from '@ziyixi/proto/tasks/ui/v1/focus_pb';
import { api, EMPTY_CATALOG, type Task } from './api';
import { newDraft } from './task-draft';
import { useTaskActions } from './useTaskActions';
import { useTaskView } from './useTaskView';

afterEach(() => {
  cleanup();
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
