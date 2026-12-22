import { type ComponentProps, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api, EMPTY_CATALOG, ReadAgain, type Task, type TaskDraft } from '../api';
import { settle } from '../../test/react';
import { TaskDialog } from './TaskDialog';
import { TaskQuickEdit } from './TaskQuickEdit';

vi.mock('./Dialog', () => ({
  Dialog: ({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) => (
    <section role="dialog" aria-label={title}>
      <button onClick={onClose}>Close dialog</button>
      {children}
    </section>
  ),
}));

const opened = create(TaskSchema, {
  id: 'synthetic',
  name: 'tasks/synthetic',
  etag: '1',
  title: 'Synthetic task',
  description: 'Synthetic description',
  priority: 4,
  kind: 'task',
});
/** The task as it is on the server, which another device writes to as well. */
let served: Task;
beforeEach(() => {
  served = opened;
  vi.spyOn(api, 'getTask').mockImplementation(() => Promise.resolve(served));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function elsewhere(values: Partial<Task>) {
  served = create(TaskSchema, { ...served, ...values, etag: `${Number(served.etag) + 1}` });
}
function refusal() {
  return new RpcStatusError({
    code: 10,
    httpStatus: 409,
    status: 'ABORTED',
    message: 'Changed',
    reason: 'ETAG_MISMATCH',
    metadata: {},
    fieldViolations: [],
    raw: {},
  });
}
/** Refuses a write over an older read, as Tasks does. */
const save = vi.fn((draft: TaskDraft, original?: Task) => {
  if (original?.etag !== served.etag) return Promise.reject(refusal());
  elsewhere(draft);
  return Promise.resolve(served);
});
beforeEach(() => save.mockClear());

function details(props: Partial<ComponentProps<typeof TaskDialog>> = {}) {
  const onClose = vi.fn();
  render(
    <TaskDialog
      task={opened}
      catalog={EMPTY_CATALOG}
      onSave={save}
      onClose={onClose}
      onDelete={async () => {}}
      onComplete={() => Promise.resolve(undefined)}
      onDoToday={() => {}}
      onOpen={() => {}}
      onChildAdded={() => {}}
      {...props}
    />,
  );
  return onClose;
}
const taskName = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Task name' });
const rename = (title: string) => fireEvent.change(taskName(), { target: { value: title } });
const press = (name: string) => settle(() => fireEvent.click(screen.getByRole('button', { name })));

it('saves over a task that another device changed something else of, and loses neither change', async () => {
  const onClose = details();
  rename('Synthetic new name');
  elsewhere({ priority: 1, description: 'Synthetic description from the phone' });
  await press('Save changes');
  expect(served).toMatchObject({
    title: 'Synthetic new name',
    priority: 1,
    description: 'Synthetic description from the phone',
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps what was typed when another device changed the same, says what it is there, and saves on top next', async () => {
  const onClose = details();
  rename('Synthetic new name');
  elsewhere({ title: 'Synthetic name from the phone', priority: 1 });
  await press('Close dialog');
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('name “Synthetic name from the phone”');
  expect(taskName().value).toBe('Synthetic new name');
  expect(served.title).toBe('Synthetic name from the phone');
  await press('Save changes');
  expect(served).toMatchObject({ title: 'Synthetic new name', priority: 1 });
  expect(onClose).toHaveBeenCalledOnce();
});

it('can complete a task on the second try after it changed elsewhere', async () => {
  const complete = vi.fn((task: Task) =>
    Promise.resolve(task.etag === served.etag ? undefined : new ReadAgain().message),
  );
  const onClose = details({ onComplete: complete });
  elsewhere({ title: 'Synthetic name from the phone' });
  await press('Complete task');
  expect(screen.getByRole('alert').textContent).toContain('changed on another device');
  expect(taskName().value).toBe('Synthetic name from the phone');
  await press('Complete task');
  expect(onClose).toHaveBeenCalledOnce();
});

it('can delete a task on the second try after it changed elsewhere', async () => {
  const remove = vi.fn((task: Task) =>
    task.etag === served.etag ? Promise.resolve() : Promise.reject(new ReadAgain()),
  );
  const onClose = details({ onDelete: remove });
  elsewhere({ title: 'Synthetic name from the phone' });
  await press('Delete');
  expect(screen.getByRole('alert').textContent).toContain('changed on another device');
  await press('Delete');
  expect(onClose).toHaveBeenCalledOnce();
});

it('removes a dependency on the second try after the task changed elsewhere, and keeps what was typed', async () => {
  const dependencies = [
    {
      $typeName: 'tasks.ui.v1.TaskDependency' as const,
      prerequisiteId: 'first',
      title: 'Synthetic first',
      done: false,
    },
  ];
  served = create(TaskSchema, { ...opened, dependencies });
  vi.spyOn(api, 'updateTask').mockImplementation(({ etag }) => {
    if (etag !== served.etag) return Promise.reject(refusal());
    elsewhere({ dependencies: [] });
    return Promise.resolve(served);
  });
  details({ task: served });
  rename('Synthetic new name');
  elsewhere({ priority: 1 });
  await press('Remove dependency Synthetic first');
  expect(screen.getByRole('alert').textContent).toContain('changed on another device');
  expect(taskName().value).toBe('Synthetic new name');
  await press('Remove dependency Synthetic first');
  expect(screen.queryByRole('button', { name: 'Remove dependency Synthetic first' })).toBeNull();
});

it('moves on with a subtask that changed elsewhere', async () => {
  const parent = create(TaskSchema, { ...opened, childCount: 1 });
  const child = create(TaskSchema, {
    ...opened,
    id: 'child',
    name: 'tasks/child',
    title: 'Synthetic child',
    parentId: opened.id,
  });
  served = child;
  vi.spyOn(api, 'listTasks').mockResolvedValue({
    $typeName: 'tasks.ui.v1.ListTasksResponse',
    tasks: [child],
    nextPageToken: '',
    openCount: 1,
    completedCount: 0,
  } as unknown as Awaited<ReturnType<typeof api.listTasks>>);
  const complete = vi.fn((task: Task) =>
    Promise.resolve(task.etag === served.etag ? undefined : new ReadAgain().message),
  );
  details({ task: parent, onComplete: complete });
  await settle(() => {});
  elsewhere({ title: 'Synthetic child from the phone' });
  await press('Complete Synthetic child');
  expect(screen.getByRole('alert').textContent).toContain('changed on another device');
  await press('Complete Synthetic child from the phone');
  expect(complete.mock.lastCall?.[0].etag).toBe(served.etag);
});

it('keeps both changes in the quick editor, or says what the other one is', async () => {
  const onClose = vi.fn();
  render(
    <TaskQuickEdit task={opened} catalog={EMPTY_CATALOG} onSave={save} onClose={onClose} onOpenDetails={() => {}} />,
  );
  await settle(() => {});
  rename('Synthetic new name');
  elsewhere({ description: 'Synthetic description from the phone' });
  elsewhere({ title: 'Synthetic name from the phone' });
  await press('Save');
  const editor = within(screen.getByRole('group', { name: 'Edit Synthetic task' }));
  expect(editor.getByRole('alert').textContent).toContain('name “Synthetic name from the phone”');
  expect(taskName().value).toBe('Synthetic new name');
  await press('Save');
  expect(served).toMatchObject({
    title: 'Synthetic new name',
    description: 'Synthetic description from the phone',
  });
  expect(onClose).toHaveBeenCalledOnce();
});
