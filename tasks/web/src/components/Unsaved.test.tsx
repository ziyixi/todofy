import { type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api, EMPTY_CATALOG, type Task, type TaskDraft } from '../api';
import { settle } from '../../test/react';
import { refusal } from '../../test/refusal';
import { QuickAddSheet } from './QuickAddSheet';
import { TaskDialog } from './TaskDialog';
import { TaskQuickEdit } from './TaskQuickEdit';
import { TaskTreeAdd } from './TaskTreeParts';

vi.mock('./Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => <section>{children}</section> }));

const task = create(TaskSchema, { id: 'one', name: 'tasks/one', etag: '1', title: 'Synthetic task', kind: 'task' });
const host = {
  onSave: vi.fn((draft: TaskDraft, original?: Task) =>
    Promise.resolve(create(TaskSchema, { ...(original ?? task), ...draft })),
  ),
  onClose: vi.fn(),
  onOpenDetails: vi.fn(),
  onLost: vi.fn(),
};
beforeEach(() => {
  vi.spyOn(api, 'getTask').mockResolvedValue({ ...task, description: 'Synthetic whole description' });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const type = (field: string, value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: field }), { target: { value } });
/** Whether the browser would ask before the page is left. */
function asks() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const editor = () => render(<TaskQuickEdit {...host} task={task} catalog={EMPTY_CATALOG} />);

it('saves what was typed in the quick editor when its row goes, also before the whole task was read', async () => {
  const { unmount } = editor();
  type('Task name', 'Synthetic new name');
  expect(asks()).toBe(true);
  unmount();
  expect(asks()).toBe(false);
  await waitFor(() => expect(host.onSave).toHaveBeenCalledOnce());
  expect(host.onSave.mock.lastCall?.[0]).toMatchObject({
    title: 'Synthetic new name',
    description: 'Synthetic whole description',
  });
  expect(host.onLost).not.toHaveBeenCalled();
});

it('says why the quick editor could not save as its row went', async () => {
  host.onSave.mockRejectedValueOnce(refusal(503, 'UNAVAILABLE', 'Synthetic outage'));
  const { unmount } = editor();
  await settle(() => {});
  type('Description', 'Synthetic words');
  unmount();
  await waitFor(() => expect(host.onLost).toHaveBeenCalledOnce());
  expect(host.onLost.mock.lastCall?.[0]).toMatch(/“Synthetic task” was not saved: Synthetic outage/u);
});

it('writes nothing for a quick editor that was not touched, was cancelled or was saved', async () => {
  editor().unmount();
  const cancelled = editor();
  type('Task name', 'Synthetic given up');
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Task name' }), { key: 'Escape' });
  cancelled.unmount();
  await settle(() => {});
  expect(host.onSave).not.toHaveBeenCalled();
  const kept = editor();
  type('Task name', 'Synthetic saved');
  await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Details' })));
  // Details opens on what was typed here.
  await waitFor(() => expect(host.onOpenDetails).toHaveBeenCalledOnce());
  kept.unmount();
  await settle(() => {});
  expect(host.onSave).toHaveBeenCalledOnce();
});

it("adds the name typed in a branch's line when the line goes, and says why it could not", async () => {
  const child = create(TaskSchema, { id: 'child', title: 'Synthetic child' });
  const createTask = vi
    .spyOn(api, 'createTask')
    .mockResolvedValueOnce(child)
    .mockRejectedValueOnce(refusal(503, 'UNAVAILABLE', 'Synthetic outage'));
  const onAdded = vi.fn();
  const onError = vi.fn();
  function leaveWith(title: string) {
    const { unmount } = render(<TaskTreeAdd parent={task} onAdded={onAdded} onError={onError} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add subtask' }));
    type('New subtask of Synthetic task', title);
    expect(asks()).toBe(Boolean(title));
    unmount();
  }
  leaveWith('Synthetic child');
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(child));
  leaveWith('Synthetic lost child');
  await waitFor(() => expect(onError).toHaveBeenCalledOnce());
  expect(onError.mock.lastCall?.[0]).toContain('“Synthetic lost child” was not added');
  leaveWith('');
  await settle(() => {});
  expect(createTask).toHaveBeenCalledTimes(2);
});

it('asks before the page is left with a changed or half-written task', async () => {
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
  for (const saved of [task, undefined]) {
    const { unmount } = dialog(saved);
    expect(asks()).toBe(false);
    type('Task name', 'Synthetic half');
    expect(asks()).toBe(true);
    unmount();
    expect(asks()).toBe(false);
  }
  render(<QuickAddSheet {...host} catalog={EMPTY_CATALOG} onMore={vi.fn()} onKeep={vi.fn()} />);
  expect(asks()).toBe(false);
  type('Task name', 'Synthetic half');
  expect(asks()).toBe(true);
  await settle(() => fireEvent.click(screen.getByRole('button', { name: 'Add task' })));
  expect(asks()).toBe(false);
});
