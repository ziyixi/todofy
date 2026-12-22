import { type ComponentProps, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { api, type Catalog, type Task } from '../api';
import { TaskDialog } from './TaskDialog';
import { TaskDependencyFields } from './TaskDependencyFields';
import { newDraft } from '../task-draft';
import { pick, selectNamed, settle, shown } from '../../test/react';
import { DETAILS_PROPERTIES, PLANNING_ROWS } from '../ui-spec';

// jsdom has no native showModal; browser regressions exercise the real Dialog.
vi.mock('./Dialog', () => ({
  Dialog: ({ title, children, onClose }: { title: string; children: ReactNode; onClose: () => void }) => (
    <section role="dialog" aria-label={title}>
      <button onClick={onClose}>Close dialog</button>
      {children}
    </section>
  ),
}));

beforeAll(() => {
  // The delete confirmation is the kit's own modal dialog: in jsdom opening and closing only set the attribute.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const catalog: Catalog = {
  projects: [],
  sections: [],
  labels: [],
  filters: [],
  timeZone: 'America/Los_Angeles',
};
const original = create(TaskSchema, {
  id: 'synthetic-editor',
  name: 'tasks/synthetic-editor',
  etag: '1',
  title: 'Synthetic editor task',
  description: 'Read [the guide](https://example.org/guide).',
  priority: 4,
  kind: 'task',
});
/** Its deletion asks first: a subtask goes with it. */
const branch = create(TaskSchema, { ...original, childCount: 1 });
type SaveTask = ComponentProps<typeof TaskDialog>['onSave'];

function editor(
  onSave: SaveTask,
  task = original,
  onDelete: ComponentProps<typeof TaskDialog>['onDelete'] = async () => {},
) {
  const onClose = vi.fn();
  return {
    onClose,
    ...render(
      <TaskDialog
        task={task}
        catalog={catalog}
        onSave={onSave}
        onClose={onClose}
        onDelete={onDelete}
        onComplete={() => Promise.resolve(undefined)}
        onDoToday={() => {}}
        onOpen={() => {}}
        onChildAdded={() => {}}
      />,
    ),
  };
}

const description = () => within(screen.getByRole('region', { name: 'Task description' }));

it('renders saved Markdown on the first render without a raw-source fallback', () => {
  editor(() => Promise.resolve(original));
  expect(description().getByRole('link', { name: 'the guide' }).getAttribute('href')).toBe('https://example.org/guide');
  expect(screen.queryByText(/\[the guide\]/)).toBeNull();
});

it('opens the description editor on a double-click of the rendered text, but not of a link', () => {
  editor(() => Promise.resolve(original));
  fireEvent.doubleClick(description().getByRole('link', { name: 'the guide' }));
  expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull();
  fireEvent.doubleClick(description().getByText(/Read/u));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' }).value).toBe(original.description);
});

it('focuses task deletion confirmation and Escape returns to its trigger without saving or closing', () => {
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  const remove = vi.fn().mockResolvedValue(undefined);
  const { onClose } = editor(save, branch, remove);
  const trigger = screen.getByRole('button', { name: 'Delete' });
  trigger.focus();
  fireEvent.click(trigger);
  const confirm = screen.getByRole('button', { name: 'Delete task' });
  expect(document.activeElement).toBe(confirm);
  fireEvent.keyDown(confirm, { key: 'Escape' });
  expect(screen.queryByRole('button', { name: 'Delete task' })).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(save).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('deletes a task with nothing under it at once, and asks when unsaved changes would go too', async () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  const { onClose } = editor(() => Promise.resolve(original), original, remove);
  const name = screen.getByRole('textbox', { name: 'Task name' });
  fireEvent.change(name, { target: { value: 'Synthetic unsaved title' } });
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(screen.getByRole('dialog', { name: 'Delete task?' }).textContent).toContain('the changes you have not saved');
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.change(name, { target: { value: original.title } });
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await settle(() => {});
  expect(remove).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it('ignores held and composing Enter in deletion and sends one pending delete without saving', async () => {
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  let finishDelete!: () => void;
  const remove = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishDelete = resolve;
      }),
  );
  const { onClose } = editor(save, branch, remove);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const confirm = screen.getByRole('button', { name: 'Delete task' });
  expect(fireEvent.keyDown(confirm, { key: 'Enter', repeat: true })).toBe(false);
  expect(fireEvent.keyDown(confirm, { key: 'Enter', isComposing: true })).toBe(false);
  fireEvent.keyDown(confirm, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('button', { name: 'Delete task' })).toBe(confirm);
  expect(remove).not.toHaveBeenCalled();
  // jsdom does not synthesize button activation from Enter; Chromium covers that native default.
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(remove).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect((confirm as HTMLButtonElement).disabled).toBe(true);
  await settle(() => finishDelete());
  expect(onClose).toHaveBeenCalledOnce();
});

it('closes an existing task only after explicit Save succeeds', async () => {
  let confirmSave!: (task: Task) => void;
  const save = vi.fn<SaveTask>(
    () =>
      new Promise((resolve) => {
        confirmSave = resolve;
      }),
  );
  const { onClose } = editor(save);
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), {
    target: { value: 'Synthetic changed task' },
  });
  const button = screen.getByRole('button', { name: 'Save changes' });
  fireEvent.click(button);
  expect(save).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button);
  expect(save).toHaveBeenCalledOnce();
  await settle(() =>
    confirmSave(
      create(TaskSchema, {
        ...original,
        title: 'Synthetic changed task',
        etag: '2',
      }),
    ),
  );
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps an existing draft open when explicit Save fails', async () => {
  const save = vi.fn<SaveTask>().mockRejectedValue(new Error('synthetic failure'));
  const { onClose } = editor(save);
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), {
    target: { value: 'Synthetic unsaved task' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task name' }).value).toBe('Synthetic unsaved task');
  expect(onClose).not.toHaveBeenCalled();
});

it('explicit Save after a successful Done closes without another save callback', async () => {
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  const { onClose } = editor(save);
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  fireEvent.click(description().getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved'));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledOnce();
});

it('Done waits for the save, then shows the saved Markdown and uses its returned etag', async () => {
  let confirmSave!: (task: Task) => void;
  const save = vi
    .fn<SaveTask>()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirmSave = resolve;
        }),
    )
    .mockImplementation((draft, task) =>
      Promise.resolve(
        create(TaskSchema, {
          ...(task ?? original),
          ...draft,
          etag: '3',
        }),
      ),
    );
  const { onClose, unmount } = editor(save);
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  const input = description().getByRole('textbox', { name: 'Description' });
  const markdown = '## Reading\n\n**Saved text** with [a link](https://example.org/saved).\n\n- Saved item';
  fireEvent.change(input, { target: { value: markdown } });
  pick('Planning stage', 'Week');
  fireEvent.click(description().getByRole('button', { name: 'Done' }));
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]?.[0].description).toBe(markdown);
  expect(save.mock.calls[0]?.[3]?.paths).toContain('stage');
  expect((input as HTMLTextAreaElement).disabled).toBe(true);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task name' }).readOnly).toBe(true);
  expect(description().getByRole<HTMLButtonElement>('button', { name: 'Done' }).disabled).toBe(true);
  expect(screen.queryByText('Saved', { exact: true })).toBeNull();
  const saved = create(TaskSchema, {
    ...original,
    description: markdown,
    etag: '2',
    stage: 'weekly',
  });
  await settle(() => confirmSave(saved));
  expect(description().queryByRole('textbox')).toBeNull();
  expect(description().getByRole('heading', { name: 'Reading' })).toBeTruthy();
  expect(description().getByRole('link', { name: 'a link' }).getAttribute('href')).toBe('https://example.org/saved');
  expect(description().getByRole('listitem').textContent).toBe('Saved item');
  expect(screen.getByRole('status').textContent).toBe('Saved');
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task name' }).readOnly).toBe(false);
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), {
    target: { value: 'Synthetic second edit' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[1]?.etag).toBe('2');
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  unmount();
  editor(() => Promise.resolve(saved), saved);
  expect(description().getByRole('heading', { name: 'Reading' })).toBeTruthy();
  expect(description().queryByRole('textbox')).toBeNull();
});

it('keeps the description draft editable on a failed Done and reports no success', async () => {
  const save = vi.fn<SaveTask>().mockRejectedValue(new Error('synthetic failure'));
  const { onClose } = editor(save);
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  fireEvent.change(description().getByRole('textbox', { name: 'Description' }), {
    target: { value: '**Draft to keep**' },
  });
  fireEvent.click(description().getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  const input = description().getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Description',
  });
  expect(input.value).toBe('**Draft to keep**');
  expect(input.disabled).toBe(false);
  expect(screen.getByRole('status').textContent).toBe('');
  expect(onClose).not.toHaveBeenCalled();
});

it('keeps Done feedback on unchanged interaction and clears it when a field changes', async () => {
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  editor(save);
  const saveButton = screen.getByRole('button', { name: 'Save changes' });
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  fireEvent.click(description().getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved'));
  expect(saveButton.textContent).toBe('Saved');
  fireEvent.click(screen.getByRole('textbox', { name: 'Task name' }));
  expect(screen.getByRole('status').textContent).toBe('Saved');
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  expect(screen.getByRole('status').textContent).toBe('Saved');
  fireEvent.change(description().getByRole('textbox', { name: 'Description' }), {
    target: { value: 'Changed draft' },
  });
  expect(screen.getByRole('status').textContent).toBe('');
  expect(saveButton.textContent).toBe('Save changes');
});

it('keeps both new-task text fields read-only until its pending create is confirmed', async () => {
  let confirmSave!: (task: Task) => void;
  const save = vi.fn<SaveTask>(
    () =>
      new Promise((resolve) => {
        confirmSave = resolve;
      }),
  );
  const onClose = vi.fn();
  render(
    <TaskDialog
      catalog={catalog}
      onSave={save}
      onClose={onClose}
      onDelete={async () => {}}
      onComplete={() => Promise.resolve(undefined)}
      onDoToday={() => {}}
      onOpen={() => {}}
      onChildAdded={() => {}}
    />,
  );
  const title = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Task name',
  });
  const input = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Description',
  });
  fireEvent.change(title, { target: { value: 'Synthetic pending create' } });
  fireEvent.change(input, {
    target: { value: 'Description sent with the create.' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }));
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]?.[0]).toMatchObject({
    title: 'Synthetic pending create',
    description: 'Description sent with the create.',
  });
  expect(save.mock.calls[0]?.[1]).toBeUndefined();
  // Read-only, not disabled: a disabled field would lose the focus the next name needs.
  expect(title.readOnly).toBe(true);
  expect(input.readOnly).toBe(true);
  expect(screen.getByRole('dialog', { name: 'Add task' })).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();
  await settle(() =>
    confirmSave(
      create(TaskSchema, {
        ...original,
        title: 'Synthetic pending create',
        description: 'Description sent with the create.',
      }),
    ),
  );
  expect(onClose).toHaveBeenCalledOnce();
});

it('maps each Execution choice atomically while Routine and hidden saved flags stay intact', async () => {
  const task = create(TaskSchema, {
    ...original,
    stage: 'committed',
    planningFlags: ['active', 'waiting', 'onhold', 'routine'],
  });
  const save = vi.fn<SaveTask>().mockImplementation((draft, current, _id, planning) =>
    Promise.resolve(
      create(TaskSchema, {
        ...(current || original),
        ...draft,
        ...planning?.values,
        etag: String(Number(current?.etag || 0) + 1),
      }),
    ),
  );
  const { onClose } = editor(save, task);
  for (const name of ['In progress', 'Waiting', 'On hold', 'Parked'])
    expect(screen.queryByRole('checkbox', { name })).toBeNull();
  expect(screen.getByRole('button', { name: 'Steps' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: /^Estimate(?:：|: )/u })).toBeNull();

  for (const [index, mode] of ['Quick', 'Standalone', 'Steps'].entries()) {
    fireEvent.click(screen.getByRole('button', { name: mode }));
    expect(screen.getByRole('switch', { name: 'Routine' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('group', { name: 'Execution' }).querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(Boolean(screen.queryByRole('button', { name: /^Estimate(?:：|: )/u }))).toBe(mode !== 'Steps');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(index + 1));
    const flags = save.mock.calls[index]?.[3]?.values.planningFlags || [];
    expect(flags).toEqual([
      ...(mode !== 'Steps' ? ['task'] : []),
      ...(mode === 'Quick' ? ['quick'] : []),
      'active',
      'waiting',
      'onhold',
      'routine',
    ]);
    expect(save.mock.calls[index]?.[3]?.paths).toContain('planning_flags');
    expect(save.mock.calls[index]?.[1]?.etag).toBe(String(index + 1));
  }
  expect(onClose).toHaveBeenCalledTimes(3);
});

it('clears and greys out the stage for Quick, and brings the saved stage back when Quick is left', async () => {
  const task = create(TaskSchema, { ...original, stage: 'committed', planningFlags: ['task'] });
  const save = vi.fn<SaveTask>().mockResolvedValue(task);
  editor(save, task);
  expect(selectNamed('Planning stage').hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Quick' }));
  expect(shown('Planning stage')).toBe('Not planned');
  expect(selectNamed('Planning stage').hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Standalone' }));
  expect(shown('Planning stage')).toBe('Committed');
  expect(selectNamed('Planning stage').hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Quick' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[3]?.paths).toEqual(['stage', 'planning_flags']);
  expect(save.mock.calls[0]?.[3]?.values).toMatchObject({ stage: 'none', planningFlags: ['task', 'quick'] });
});

it("preserves a legacy Quick's no-op mask and only changes Routine when toggled", async () => {
  const task = create(TaskSchema, {
    ...original,
    planningFlags: ['quick', 'waiting'],
  });
  const save = vi.fn<SaveTask>().mockImplementation((draft, current, _id, planning) =>
    Promise.resolve(
      create(TaskSchema, {
        ...(current || original),
        ...draft,
        ...planning?.values,
        etag: '2',
      }),
    ),
  );
  const { onClose } = editor(save, task);
  expect(screen.getByRole('button', { name: 'Quick' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[3]?.paths).toEqual([]);
  fireEvent.click(screen.getByRole('switch', { name: 'Routine' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[3]?.values.planningFlags).toEqual(['task', 'quick', 'waiting', 'routine']);
});

it('shows Parked in the Stage selector, preserves it on unrelated edits, and parks or unparks cleanly', async () => {
  const task = create(TaskSchema, { ...original, planningFlags: ['parked'] });
  const save = vi.fn<SaveTask>().mockImplementation((draft, current, _id, planning) =>
    Promise.resolve(
      create(TaskSchema, {
        ...(current || original),
        ...draft,
        ...planning?.values,
        etag: String(Number(current?.etag || 0) + 1),
      }),
    ),
  );
  const { onClose } = editor(save, task);
  expect(shown('Planning stage')).toBe('Parked');
  expect(screen.getByRole('button', { expanded: true }).textContent).toContain('Parked');
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), {
    target: { value: 'Synthetic renamed task' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[3]?.paths).toEqual([]);
  expect(save.mock.calls[0]?.[3]?.values.planningFlags).toEqual(['parked']);
  pick('Planning stage', 'Not planned');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[3]?.paths).toEqual(['planning_flags']);
  expect(save.mock.calls[1]?.[3]?.values).toMatchObject({ stage: 'none', planningFlags: [] });
  pick('Planning stage', 'Committed');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  expect(save.mock.calls[2]?.[3]?.values).toMatchObject({ stage: 'committed', planningFlags: [] });
  pick('Planning stage', 'Parked');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(4));
  expect(save.mock.calls[3]?.[3]?.values).toMatchObject({ stage: 'none', planningFlags: ['parked'] });
});

it('shows saved Waiting and On hold as chips that only clear, and a stage choice leaves Waiting', async () => {
  const task = create(TaskSchema, {
    ...original,
    stage: 'weekly',
    planningFlags: ['waiting', 'onhold', 'routine'],
  });
  const save = vi.fn<SaveTask>().mockImplementation((draft, current, _id, planning) =>
    Promise.resolve(
      create(TaskSchema, {
        ...(current || original),
        ...draft,
        ...planning?.values,
        etag: String(Number(current?.etag || 0) + 1),
      }),
    ),
  );
  const { onClose } = editor(save, task);
  fireEvent.click(screen.getByRole('button', { name: 'Clear On hold' }));
  expect(screen.queryByRole('button', { name: 'Clear On hold' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[3]).toMatchObject({
    paths: ['planning_flags'],
    values: { stage: 'weekly', planningFlags: ['waiting', 'routine'] },
  });
  pick('Planning stage', 'Committed');
  expect(screen.queryByRole('button', { name: 'Clear Waiting' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(save.mock.calls[1]?.[3]?.values.planningFlags).toEqual(['routine']);
  // Nothing in details sets either flag again.
  expect(screen.queryByRole('button', { name: /^Clear / })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Waiting' })).toBeNull();
});

it("shows a Step's date and estimate only, not its parent's project, deadline, priority or labels", () => {
  editor(
    () => Promise.resolve(original),
    create(TaskSchema, { ...original, kind: 'step', parentId: 'synthetic-parent', durationMinutes: 30 }),
  );
  expect(screen.getByRole('dialog', { name: 'Step details' }).querySelector('.task-properties')).toBeNull();
  expect(screen.getByRole('button', { name: 'Date' })).toBeTruthy();
  // Picked from the shared list (fixtures/ui.json estimate), never typed.
  expect(shown('Estimate')).toBe('30m');
  for (const name of ['Project', 'Deadline', 'Priority', 'Add labels'])
    expect(screen.queryByRole('button', { name: new RegExp(`^${name}`, 'u') })).toBeNull();
  expect(screen.queryByText('Start ahead')).toBeNull();
  expect(screen.queryByText('Effort')).toBeNull();
});

it('leaves an actual Step executable without offering an Execution mode', () => {
  editor(
    () => Promise.resolve(original),
    create(TaskSchema, {
      ...original,
      kind: 'step',
      parentId: 'synthetic-parent',
    }),
  );
  expect(screen.queryByRole('group', { name: 'Execution' })).toBeNull();
  expect(selectNamed('Estimate')).toBeTruthy();
});

it.each(['step', 'standalone', 'quick'] as const)(
  'saves and reopens a %s estimate in native details without changing its execution or clock',
  async (execution) => {
    const task = create(TaskSchema, {
      ...original,
      kind: execution === 'step' ? 'step' : 'task',
      planningFlags: execution === 'step' ? [] : execution === 'quick' ? ['quick'] : ['task'],
      dueDate: '2026-10-26',
      dueDatetime: '2026-10-26T04:25:00Z',
      dueTimezone: 'Asia/Tokyo',
    });
    const save = vi
      .fn<SaveTask>()
      .mockImplementation((draft, current) =>
        Promise.resolve(create(TaskSchema, { ...current!, ...draft, etag: '2' })),
      );
    const view = editor(save, task);
    pick('Estimate', '1h 30m');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[3]?.paths).toEqual([]);
    const saved: Task = await (save.mock.results[0]!.value as ReturnType<SaveTask>);
    expect(saved.durationMinutes).toBe(90);
    for (const field of ['kind', 'parentId', 'planningFlags', 'dueDate', 'dueDatetime', 'dueTimezone'] as const)
      expect(saved[field]).toEqual(task[field]);
    view.unmount();
    editor(save, saved);
    expect(shown('Estimate')).toBe('1h 30m');
  },
);

it('keeps the direct goal on description, planning and date edits without loading the catalog', async () => {
  const catalogRead = vi.spyOn(api, 'getGoalCatalog');
  const task = create(TaskSchema, {
    ...original,
    keyResultId: 'synthetic-result',
    effectiveKeyResultId: 'synthetic-result',
    keyResultTitle: 'Synthetic annual result',
  });
  const save = vi
    .fn<SaveTask>()
    .mockImplementation((draft, current) => Promise.resolve(create(TaskSchema, { ...current!, ...draft, etag: '2' })));
  editor(save, task);
  expect(screen.getByRole('button', { name: 'Associated goal' }).textContent).toContain('Synthetic annual result');
  expect(catalogRead).not.toHaveBeenCalled();
  pick('Planning stage', 'Week');
  fireEvent.click(description().getByRole('button', { name: 'Edit description' }));
  fireEvent.change(description().getByRole('textbox', { name: 'Description' }), {
    target: { value: 'Updated description' },
  });
  fireEvent.click(description().getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[0].keyResultId).toBe('synthetic-result');
  expect(save.mock.calls[0]?.[3]?.paths).toContain('stage');
  expect(catalogRead).not.toHaveBeenCalled();
});

it('names the goal a new task from Goals starts with', () => {
  render(
    <TaskDialog
      catalog={catalog}
      defaults={{ keyResultId: 'synthetic-result' }}
      goalTitle="Synthetic annual result"
      onSave={() => Promise.resolve(original)}
      onClose={() => {}}
      onDelete={async () => {}}
      onComplete={() => Promise.resolve(undefined)}
      onDoToday={() => {}}
      onOpen={() => {}}
      onChildAdded={() => {}}
    />,
  );
  expect(screen.getByRole('button', { name: 'Associated goal' }).textContent).toBe('Synthetic annual result');
});

it("shows a Step's inherited goal without offering a direct assignment", async () => {
  const read = vi.spyOn(api, 'getGoalCatalog');
  const task = create(TaskSchema, {
    ...original,
    kind: 'step',
    parentId: 'synthetic-parent',
    effectiveKeyResultId: 'synthetic-result',
    keyResultTitle: 'Synthetic inherited result',
  });
  const save = vi.fn<SaveTask>().mockResolvedValue(task);
  editor(save, task);
  expect(screen.getByRole('link', { name: 'Synthetic inherited result' }).getAttribute('href')).toBe(
    '#/goals/synthetic-result',
  );
  expect(screen.queryByRole('button', { name: 'Associated goal' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'Task name' }), {
    target: { value: 'Updated synthetic Step' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[0]).not.toHaveProperty('keyResultId');
  expect(read).not.toHaveBeenCalled();
});

it('lays out the properties and the planning rows in the order both clients share (fixtures/ui.json details)', () => {
  editor(
    () => Promise.resolve(original),
    create(TaskSchema, {
      ...original,
      deadline: '2026-12-31',
      planningFlags: ['task'],
    }),
  );
  const names = (selector: string) =>
    [...document.querySelectorAll(selector)].map((node) => node.textContent.trim().toLowerCase().replace(' ', '-'));
  expect(names('.task-properties .property-heading')).toEqual(DETAILS_PROPERTIES);
  expect(names('.task-planning-row .task-planning-row-label')).toEqual(PLANNING_ROWS);
});

it('shows Start ahead only once the task has a deadline, and Priority as P1 to P4', () => {
  editor(() => Promise.resolve(original));
  expect(screen.queryByRole('spinbutton', { name: 'Start ahead amount' })).toBeNull();
  const priority = screen.getByRole('group', { name: 'Priority' });
  expect(within(priority).getByRole('button', { name: 'Priority 4' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(within(priority).getByRole('button', { name: 'Priority 1' }));
  expect(within(priority).getByRole('button', { name: 'Priority 1' }).getAttribute('aria-pressed')).toBe('true');
});

it('ignores IME composition Enter in TaskDependencyFields prerequisite search', async () => {
  const prereq = create(TaskSchema, { id: 'syn-prereq', title: 'Synthetic Prerequisite' });
  vi.spyOn(api, 'listTasks').mockResolvedValue({ tasks: [prereq], nextPageToken: '' } as Awaited<
    ReturnType<typeof api.listTasks>
  >);
  const update = vi.spyOn(api, 'updateTask').mockResolvedValue(original);
  render(<TaskDependencyFields task={original} busy={false} onOpen={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add dependency' }));
  const input = screen.getByRole('textbox', { name: 'Search prerequisites' });
  fireEvent.change(input, { target: { value: 'Prereq' } });
  await screen.findByRole('option', { name: 'Synthetic Prerequisite' });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
  expect(update).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
});

/** A new task's dialog, with what its host hears. */
function newTask(props: Partial<ComponentProps<typeof TaskDialog>> = {}) {
  const host = {
    onSave: vi.fn<SaveTask>().mockResolvedValue(original),
    onClose: vi.fn(),
    onKeep: vi.fn(),
  };
  const view = render(
    <TaskDialog
      catalog={catalog}
      onDelete={async () => {}}
      onComplete={() => Promise.resolve(undefined)}
      onDoToday={() => {}}
      onOpen={() => {}}
      onChildAdded={() => {}}
      {...host}
      {...props}
    />,
  );
  return { ...host, ...view };
}
const nameField = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Task name' });
const type = (value: string) => fireEvent.change(nameField(), { target: { value } });
const closeDialog = () => fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));

it('saves the changes of a task once when its dialog is closed, and closes it only then', async () => {
  let confirmSave!: (task: Task) => void;
  const save = vi.fn<SaveTask>(
    () =>
      new Promise((resolve) => {
        confirmSave = resolve;
      }),
  );
  const { onClose } = editor(save);
  type('Synthetic changed name');
  pick('Planning stage', 'Week');
  closeDialog();
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0]?.[0].title).toBe('Synthetic changed name');
  expect(save.mock.calls[0]?.[3]?.paths).toEqual(['stage']);
  expect(onClose).not.toHaveBeenCalled();
  await settle(() => confirmSave(create(TaskSchema, { ...original, title: 'Synthetic changed name', etag: '2' })));
  expect(onClose).toHaveBeenCalledOnce();
});

it('closes an unchanged task, or one whose name was only cleared, without a write', () => {
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  const { onClose } = editor(save);
  expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  type('   ');
  closeDialog();
  expect(onClose).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
});

it('stays open when the changes could not be saved on closing, and Discard changes leaves without them', async () => {
  const save = vi.fn<SaveTask>().mockRejectedValue(new Error('synthetic failure'));
  const { onClose } = editor(save);
  type('Synthetic unsaved name');
  closeDialog();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  expect(onClose).not.toHaveBeenCalled();
  expect(nameField().value).toBe('Synthetic unsaved name');
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
});

it('saves the changes before it completes the task', async () => {
  const changed = create(TaskSchema, { ...original, title: 'Synthetic changed name', etag: '2' });
  const complete = vi.fn(() => Promise.resolve(undefined));
  const save = vi.fn<SaveTask>().mockResolvedValue(changed);
  const { onClose } = newTask({ task: original, onSave: save, onComplete: complete });
  type('Synthetic changed name');
  fireEvent.click(screen.getByRole('button', { name: 'Complete task' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledWith(changed);
});

it('Enter in the name adds the task and leaves the form ready for the next one', async () => {
  const { onSave, onClose } = newTask({ defaults: { projectId: 'work', dueDate: '2026-10-26' } });
  for (const [index, title] of ['Synthetic first', 'Synthetic second'].entries()) {
    type(title);
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: 'Notes' } });
    expect(fireEvent.keyDown(nameField(), { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(`${index + 1} added`));
    expect(nameField().value).toBe('');
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' }).value).toBe('');
  }
  expect(onSave.mock.calls.map(([draft]) => [draft.title, draft.projectId, draft.dueDate])).toEqual([
    ['Synthetic first', 'work', '2026-10-26'],
    ['Synthetic second', 'work', '2026-10-26'],
  ]);
  // Each is a create of its own: no saved task, and its own request ID.
  expect(onSave.mock.calls.map(([, task]) => task)).toEqual([undefined, undefined]);
  expect(new Set(onSave.mock.calls.map(([, , requestId]) => requestId)).size).toBe(2);
  expect(onClose).not.toHaveBeenCalled();
});

it('ignores an Enter that picks an input method candidate or repeats, and one on an empty name', () => {
  const { onSave } = newTask();
  fireEvent.keyDown(nameField(), { key: 'Enter' });
  type('Synthetic name');
  fireEvent.keyDown(nameField(), { key: 'Enter', isComposing: true });
  fireEvent.keyDown(nameField(), { key: 'Enter', keyCode: 229 });
  fireEvent.keyDown(nameField(), { key: 'Enter', repeat: true });
  expect(onSave).not.toHaveBeenCalled();
});

it('Enter in the name of a saved task saves it and stays', async () => {
  const save = vi
    .fn<SaveTask>()
    .mockResolvedValue(create(TaskSchema, { ...original, title: 'Synthetic renamed', etag: '2' }));
  const { onClose } = editor(save);
  type('Synthetic renamed');
  fireEvent.keyDown(nameField(), { key: 'Enter' });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved'));
  expect(onClose).not.toHaveBeenCalled();
});

it('hands a new form to its host when it is closed, but not when it is cancelled', () => {
  const first = newTask({ defaults: { projectId: 'work' } });
  type('Synthetic draft');
  closeDialog();
  expect(first.onKeep).toHaveBeenCalledWith({
    draft: newDraft({ projectId: 'work', title: 'Synthetic draft' }),
    planning: undefined,
    goalTitle: undefined,
  });
  expect(first.onClose).toHaveBeenCalledOnce();
  expect(first.onSave).not.toHaveBeenCalled();
  first.unmount();
  const second = newTask();
  type('Synthetic dropped');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(second.onKeep).not.toHaveBeenCalled();
  expect(second.onClose).toHaveBeenCalledOnce();
});

it('opens with a kept form, planning included, and puts the place of its button over it', () => {
  const { onKeep } = newTask();
  type('Synthetic draft');
  pick('Planning stage', 'Week');
  closeDialog();
  const kept = onKeep.mock.calls[0]?.[0] as ComponentProps<typeof TaskDialog>['kept'];
  cleanup();
  newTask({ kept, defaults: { dueDate: '2026-10-26' } });
  expect(nameField().value).toBe('Synthetic draft');
  expect(shown('Planning stage')).toBe('Week');
  expect(screen.getByRole('button', { name: 'Date' }).textContent).toContain('Oct 26');
});

it('closing waits for an add that is on its way, and stays with the form when it fails', async () => {
  const answers: { resolve: (task: Task) => void; reject: (reason: Error) => void }[] = [];
  const save = vi.fn<SaveTask>(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
  const { onClose, onKeep } = newTask({ onSave: save });
  type('Synthetic pending add');
  fireEvent.keyDown(nameField(), { key: 'Enter' });
  closeDialog();
  closeDialog();
  await settle(() => answers[0]?.reject(new Error('synthetic failure')));
  expect(screen.getByRole('alert').textContent).toContain('Could not confirm');
  expect(onClose).not.toHaveBeenCalled();
  expect(nameField().value).toBe('Synthetic pending add');
  fireEvent.keyDown(nameField(), { key: 'Enter' });
  closeDialog();
  await settle(() => answers[1]?.resolve(original));
  expect(onClose).toHaveBeenCalledOnce();
  // It was added, so there is no draft to keep; the retry sent the first request again.
  expect(onKeep).not.toHaveBeenCalled();
  expect(save.mock.calls[1]?.[2]).toBe(save.mock.calls[0]?.[2]);
});

/** Opens the line that adds a step and types `title` in it. */
function typeStep(title: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'New step' });
  fireEvent.change(input, { target: { value: title } });
  return input;
}
const step = (title: string) =>
  create(TaskSchema, { id: title, name: `tasks/${title}`, title, kind: 'step', etag: '1' });

it('adds a typed step before it saves or closes, and stays open when that fails', async () => {
  const add = vi.spyOn(api, 'createTask').mockImplementation((request) => {
    return Promise.resolve(step(request?.task?.title ?? ''));
  });
  const save = vi.fn<SaveTask>().mockResolvedValue(original);
  const { onClose, unmount } = editor(save);
  typeStep('Synthetic booked room');
  expect(screen.getByRole('button', { name: 'Discard changes' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(add.mock.calls.map(([request]) => request?.task?.title)).toEqual(['Synthetic booked room']);
  unmount();

  const again = editor(save);
  add.mockRejectedValueOnce(new TypeError('Synthetic lost answer'));
  const input = typeStep('Synthetic second step');
  closeDialog();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  expect(again.onClose).not.toHaveBeenCalled();
  expect(input.value).toBe('Synthetic second step');
  closeDialog();
  await waitFor(() => expect(again.onClose).toHaveBeenCalledOnce());
  // The same step under the same request ID, so a first try that did land is not done twice.
  expect(add.mock.calls[2]).toEqual(add.mock.calls[1]);
});

it('leaves a typed step to Discard changes, and to an Enter that ends an input method composition', async () => {
  const add = vi.spyOn(api, 'createTask');
  const { onClose } = editor(() => Promise.resolve(original));
  const input = typeStep('Synthetic half');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  // WebKit ends the composition before this key, which only its code tells apart.
  await settle(() => fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 }));
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(add).not.toHaveBeenCalled();
});

it('sends a save whose answer was lost again before what was typed since', async () => {
  const first = create(TaskSchema, { ...original, title: 'Synthetic first words', etag: '2' });
  const save = vi
    .fn<SaveTask>()
    .mockRejectedValueOnce(new TypeError('Synthetic lost answer'))
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(create(TaskSchema, { ...first, title: 'Synthetic more words', etag: '3' }));
  const { onClose } = editor(save);
  type('Synthetic first words');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  type('Synthetic more words');
  closeDialog();
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
  expect(save.mock.calls[2]?.[0].title).toBe('Synthetic more words');
  expect(save.mock.calls[2]?.[1]).toBe(first);
  expect(save.mock.calls[2]?.[2]).not.toBe(save.mock.calls[0]?.[2]);
});

it('does not add a new task twice when it was closed after a lost answer, opened again and added', async () => {
  const lost = vi.fn<SaveTask>().mockRejectedValue(new TypeError('Synthetic lost answer'));
  const { onKeep } = newTask({ onSave: lost });
  type('Synthetic lost add');
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Could not confirm'));
  closeDialog();
  const kept = onKeep.mock.calls[0]?.[0] as ComponentProps<typeof TaskDialog>['kept'];
  cleanup();
  const again = newTask({ kept });
  fireEvent.click(screen.getByRole('button', { name: 'Add task' }));
  await waitFor(() => expect(again.onClose).toHaveBeenCalledOnce());
  expect(again.onSave.mock.calls).toEqual(lost.mock.calls);
});

it('keeps the time that is typed on while its first half is placed, and the last answer wins', async () => {
  const timed = create(TaskSchema, {
    ...original,
    dueDate: '2026-12-22',
    dueDatetime: '2026-12-22T17:30:00Z',
    dueTimezone: 'America/Los_Angeles',
    planningFlags: ['task'],
  });
  const asked: { text: string; answer: (time: string) => void }[] = [];
  vi.spyOn(api, 'previewDate').mockImplementation(
    (request) =>
      new Promise((resolve) => {
        asked.push({
          text: request?.text ?? '',
          answer: (time) =>
            resolve({
              dueDate: '2026-12-22',
              dueDatetime: `2026-12-22T${time}:00Z`,
              dueTimezone: 'America/Los_Angeles',
            } as Awaited<ReturnType<typeof api.previewDate>>),
        });
      }),
  );
  const save = vi.fn<SaveTask>().mockResolvedValue(timed);
  editor(save, timed);
  fireEvent.click(screen.getByRole('button', { name: 'Date' }));
  // Half past nine is none of the preset times, so its two boxes are open.
  await screen.findByRole('group', { name: 'Time' });
  const [hours, minutes] = within(screen.getByRole('group', { name: 'Time' })).getAllByRole<HTMLInputElement>(
    'textbox',
  );
  if (!hours || !minutes) throw new Error('The time has no two boxes');
  fireEvent.change(hours, { target: { value: '1' } });
  expect(asked).toEqual([]);
  fireEvent.change(hours, { target: { value: '14' } });
  expect(hours.disabled || minutes.disabled).toBe(false);
  fireEvent.change(minutes, { target: { value: '4' } });
  fireEvent.change(minutes, { target: { value: '45' } });
  expect(asked.map(({ text }) => text)).toEqual(['2026-12-22 at 14:30', '2026-12-22 at 14:45']);
  await settle(() => asked[1]?.answer('22:45'));
  await settle(() => asked[0]?.answer('22:30'));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes', hidden: true }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(save.mock.calls[0]?.[0].dueDatetime).toBe('2026-12-22T22:45:00Z');
});
