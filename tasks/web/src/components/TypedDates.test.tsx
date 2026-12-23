import { type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api, EMPTY_CATALOG, type Task, type TaskDraft } from '../api';
import type { KeptDraft } from '../task-draft';
import { settle } from '../../test/react';
import { refusal } from '../../test/refusal';
import { QuickAddSheet } from './QuickAddSheet';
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

const task = create(TaskSchema, { id: 'one', name: 'tasks/one', etag: '1', title: 'Synthetic task', kind: 'task' });
const host = {
  onSave: vi.fn((draft: TaskDraft, original?: Task) =>
    Promise.resolve(create(TaskSchema, { ...(original ?? task), ...draft })),
  ),
  onClose: vi.fn(),
  onKeep: vi.fn<(kept: KeptDraft) => void>(),
  onMore: vi.fn<(kept: KeptDraft) => void>(),
  onOpenDetails: vi.fn(),
  onLost: vi.fn(),
};
beforeEach(() => {
  vi.spyOn(api, 'getTask').mockResolvedValue(task);
  vi.spyOn(api, 'previewDate').mockImplementation(({ text = '' }) => {
    const [dueDate = '', time] = text.split(' at ');
    if (!/^\d{4}-/u.test(dueDate)) return Promise.reject(refusal(400, 'INVALID_ARGUMENT', 'Synthetic unreadable date'));
    const dueDatetime = time ? `${dueDate}T${time}:00Z` : '';
    return Promise.resolve({
      $typeName: 'tasks.ui.v1.PreviewDateResponse',
      dueDate,
      dueDatetime,
      dueTimezone: time ? 'UTC' : '',
      recurrence: '',
      dates: [],
    } as unknown as Awaited<ReturnType<typeof api.previewDate>>);
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const dialog = (saved?: Task) =>
  render(
    <TaskDialog
      {...host}
      task={saved}
      catalog={EMPTY_CATALOG}
      onDelete={async () => {}}
      onComplete={() => Promise.resolve(undefined)}
      onDoToday={() => {}}
      onOpen={() => {}}
      onChildAdded={() => {}}
    />,
  );
const name = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), { target: { value } });
const press = (button: string) => settle(() => fireEvent.click(screen.getByRole('button', { name: button })));
/** Types into a date panel and does not apply it. */
async function type(panel: 'Date' | 'Deadline', value: string) {
  const field = { name: panel === 'Date' ? 'Schedule' : 'Deadline text' };
  if (!screen.queryByRole('textbox', field)) await press(panel);
  fireEvent.change(await screen.findByRole('textbox', field), { target: { value } });
}
const saved = () => host.onSave.mock.lastCall?.[0];

it('adds a task with the date and the deadline that were typed and not applied', async () => {
  dialog();
  name('Synthetic new task');
  await type('Deadline', '2026-12-31');
  await type('Date', '2026-12-25');
  await press('Add task');
  await waitFor(() => expect(host.onClose).toHaveBeenCalledOnce());
  expect(host.onSave).toHaveBeenCalledOnce();
  expect(saved()).toMatchObject({ title: 'Synthetic new task', dueDate: '2026-12-25', deadline: '2026-12-31' });
});

it('stays open with the reason in the panel when a typed date cannot be read', async () => {
  dialog();
  name('Synthetic new task');
  await type('Date', '2026-12-25');
  await press('Apply');
  expect(screen.getByText('Next: 2026-12-25')).toBeTruthy();
  await type('Date', 'someday');
  await press('Add task');
  expect((await screen.findByRole('alert')).closest('.schedule-popup')?.textContent).toContain('unreadable date');
  expect(screen.queryByText('Next: 2026-12-25')).toBeNull();
  expect(host.onSave).not.toHaveBeenCalled();
  await press('Close dialog');
  expect(host.onClose).not.toHaveBeenCalled();
});

it('asks once about a typed time that a task does not keep, then takes the date', async () => {
  dialog();
  name('Synthetic new task');
  await type('Date', '2026-12-25 at 15:00');
  await press('Add task');
  expect(await screen.findByText(/is not kept/u)).toBeTruthy();
  expect(host.onSave).not.toHaveBeenCalled();
  await press('Add task');
  await waitFor(() => expect(host.onSave).toHaveBeenCalledOnce());
  expect(saved()).toMatchObject({ dueDate: '2026-12-25', dueDatetime: '' });
});

it('saves a typed date when the details are closed, and keeps it with the form of a new task', async () => {
  dialog(task);
  await type('Date', '2026-12-25');
  await press('Close dialog');
  await waitFor(() => expect(host.onClose).toHaveBeenCalledOnce());
  expect(saved()).toMatchObject({ dueDate: '2026-12-25' });
  cleanup();
  dialog();
  await type('Date', '2026-12-26');
  await press('Close dialog');
  await waitFor(() => expect(host.onKeep).toHaveBeenCalledOnce());
  expect(host.onKeep.mock.lastCall?.[0].draft).toMatchObject({ dueDate: '2026-12-26' });
});

it('takes a chosen date over what was typed before it', async () => {
  dialog(task);
  await type('Date', '2026-12-25');
  await press('No date');
  await press('Close dialog');
  expect(host.onClose).toHaveBeenCalledOnce();
  expect(host.onSave).not.toHaveBeenCalled();
});

it('takes a typed date in quick add with Add, More and closing', async () => {
  const sheet = () => render(<QuickAddSheet {...host} catalog={EMPTY_CATALOG} />);
  sheet();
  name('Synthetic phone task');
  await type('Date', '2026-12-25');
  await press('Add task');
  await screen.findByText('1 added');
  expect(saved()).toMatchObject({ title: 'Synthetic phone task', dueDate: '2026-12-25' });
  await type('Date', '2026-12-26');
  await press('More options');
  await waitFor(() => expect(host.onMore).toHaveBeenCalledOnce());
  expect(host.onMore.mock.lastCall?.[0].draft).toMatchObject({ dueDate: '2026-12-26' });
  await type('Date', '2026-12-27');
  await press('Close dialog');
  await waitFor(() => expect(host.onKeep).toHaveBeenCalledOnce());
  expect(host.onKeep.mock.lastCall?.[0].draft).toMatchObject({ dueDate: '2026-12-27' });
});

it('takes a typed date and deadline in the quick editor with Save, and when the row goes', async () => {
  const editor = () => render(<TaskQuickEdit {...host} task={task} catalog={EMPTY_CATALOG} />);
  editor();
  await settle(() => {});
  await type('Date', '2026-12-25');
  await press('Save');
  await waitFor(() => expect(host.onClose).toHaveBeenCalledOnce());
  expect(saved()).toMatchObject({ dueDate: '2026-12-25' });
  cleanup();
  const { unmount } = editor();
  await settle(() => {});
  await type('Date', '2026-12-26');
  unmount();
  await waitFor(() => expect(host.onSave).toHaveBeenCalledTimes(2));
  expect(saved()).toMatchObject({ dueDate: '2026-12-26' });
  const left = editor();
  await settle(() => {});
  await type('Deadline', '2026-12-31');
  left.unmount();
  await waitFor(() => expect(host.onSave).toHaveBeenCalledTimes(3));
  expect(saved()).toMatchObject({ dueDate: '', deadline: '2026-12-31' });
  const both = editor();
  await settle(() => {});
  await type('Deadline', '2026-12-31');
  await type('Date', '2026-12-27');
  both.unmount();
  await waitFor(() => expect(host.onSave).toHaveBeenCalledTimes(4));
  expect(saved()).toMatchObject({ dueDate: '2026-12-27', deadline: '2026-12-31' });
  expect(host.onLost).not.toHaveBeenCalled();
});
