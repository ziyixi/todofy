import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { ProjectSchema, SectionSchema, TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api, EMPTY_CATALOG } from './api';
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
