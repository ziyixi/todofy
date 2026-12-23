import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import {
  GoalCatalogSchema,
  KeyResultMilestoneSchema,
  KeyResultSchema,
  ObjectiveSchema,
  type KeyResult,
} from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api } from '../api';
import { outdatedWrite } from '../../test/refusal';
import { GoalEditor, GoalFocusEditor } from './GoalEditor';

vi.mock('./Dialog', () => ({
  Dialog: ({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) => (
    <section role="dialog" aria-label={title}>
      <button onClick={onClose}>Close dialog</button>
      {children}
    </section>
  ),
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const objective = create(ObjectiveSchema, {
  id: 'direction',
  name: 'objectives/direction',
  title: 'Synthetic direction',
  year: 2026,
  etag: 'objective-v1',
});

it('creates an objective in the selected year without adding results or progress', async () => {
  const saved = create(ObjectiveSchema, {
    ...objective,
    title: 'A new direction',
    year: 2027,
  });
  const createObjective = vi.spyOn(api, 'createObjective').mockResolvedValue(saved);
  const createResult = vi.spyOn(api, 'createKeyResult');
  const createProgress = vi.spyOn(api, 'createGoalProgress');
  const onClose = vi.fn();
  const onSaved = vi.fn().mockResolvedValue(undefined);
  render(<GoalEditor kind="objective" year={2027} objectives={[]} onClose={onClose} onSaved={onSaved} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), {
    target: { value: saved.title },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  const savedObjective: unknown = expect.objectContaining({ title: saved.title, year: 2027 });
  expect(createObjective).toHaveBeenCalledWith(expect.objectContaining({ objective: savedObjective }));
  expect(onSaved).toHaveBeenCalledWith(saved);
  expect(createResult).not.toHaveBeenCalled();
  expect(createProgress).not.toHaveBeenCalled();
});

it("creates a result with the owner's milestone definitions and no measured completion", async () => {
  const saved = create(KeyResultSchema, {
    id: 'new-result',
    objectiveId: objective.id,
    title: 'Publish an example',
    kind: 'outcome',
  });
  const write = vi.spyOn(api, 'createKeyResult').mockResolvedValue(saved);
  render(
    <GoalEditor
      kind="keyResult"
      year={2026}
      objectives={[objective]}
      objective={objective}
      onClose={vi.fn()}
      onSaved={async () => {}}
    />,
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Title' }), {
    target: { value: saved.title },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Floor' }), {
    target: { value: 'One working example' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Add milestone' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Milestone 1' }), {
    target: { value: 'Example can be reproduced' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(write.mock.calls[0]?.[0]?.keyResult).toEqual(
    expect.objectContaining({
      title: saved.title,
      objectiveId: objective.id,
      kind: 'outcome',
      floorText: 'One working example',
      milestones: [{ id: '', title: 'Example can be reproduced', completed: false }],
    }),
  );
  expect(write.mock.calls[0]?.[0]?.keyResult?.completed).toBeUndefined();
});

it('archives an objective through its etag and explicit update fields', async () => {
  const write = vi
    .spyOn(api, 'updateObjective')
    .mockResolvedValue(create(ObjectiveSchema, { ...objective, archived: true }));
  render(
    <GoalEditor
      kind="objective"
      year={2026}
      objectives={[objective]}
      objective={objective}
      onClose={vi.fn()}
      onSaved={async () => {}}
    />,
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'Archived' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  const archived: unknown = expect.objectContaining({ name: objective.name, archived: true });
  expect(write).toHaveBeenCalledWith(
    expect.objectContaining({
      etag: objective.etag,
      objective: archived,
      updateMask: { paths: ['title', 'description', 'source_url', 'archived'] },
    }),
  );
});

it('adds one objective when its answer was lost and the title was then changed', async () => {
  const landed = create(ObjectiveSchema, { ...objective, title: 'Synthetic first title' });
  const add = vi
    .spyOn(api, 'createObjective')
    .mockRejectedValueOnce(new TypeError('Synthetic lost answer'))
    .mockResolvedValue(landed);
  const update = vi.spyOn(api, 'updateObjective').mockResolvedValue({ ...landed, title: 'Synthetic second title' });
  const onClose = vi.fn();
  render(
    <GoalEditor kind="objective" year={2026} objectives={[]} onClose={onClose} onSaved={() => Promise.resolve()} />,
  );
  const title = screen.getByRole('textbox', { name: 'Title' });
  fireEvent.change(title, { target: { value: 'Synthetic first title' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByRole('alert');
  fireEvent.change(title, { target: { value: 'Synthetic second title' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  // The first form goes again under its own request ID; the changed title is then written over its answer.
  expect(add.mock.calls[1]).toEqual(add.mock.calls[0]);
  expect(add).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[0]?.[0]).toMatchObject({
    etag: landed.etag,
    objective: { name: landed.name, title: 'Synthetic second title' },
  });
  expect(update.mock.calls[0]?.[0].requestId).not.toBe(add.mock.calls[0]?.[0].requestId);
});

const field = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
/** Opens a form as the page does: it leaves the page when it asks to close. */
function opened(form: (onClose: () => void) => ReactNode) {
  const page = render(form(() => page.unmount()));
  return page;
}
const goal = create(KeyResultSchema, {
  id: 'kept-result',
  name: 'keyResults/kept-result',
  objectiveId: objective.id,
  year: 2026,
  title: 'Synthetic result',
  notes: 'Synthetic notes',
  kind: 'outcome',
  milestones: [{ id: 'first', title: 'Synthetic milestone' }],
  etag: 'result-v1',
});
const resultForm = (keyResult?: KeyResult) => (onClose: () => void) => (
  <GoalEditor
    kind="keyResult"
    year={2026}
    objectives={[objective]}
    objective={objective}
    keyResult={keyResult}
    onClose={onClose}
    onSaved={() => Promise.resolve()}
  />
);

it('opens a closed form again with what was typed, until Cancel', () => {
  opened(resultForm());
  type('Title', 'Synthetic typed result');
  type('Notes', 'Synthetic typed notes');
  press('Close dialog');
  // Another goal's form and another kind of form are their own.
  opened(resultForm(goal));
  expect(field('Title').value).toBe(goal.title);
  press('Close dialog');
  opened(resultForm());
  expect(field('Title').value).toBe('Synthetic typed result');
  expect(field('Notes').value).toBe('Synthetic typed notes');
  press('Cancel');
  opened(resultForm());
  expect(field('Title').value).toBe('');
});

it('lays what was typed over the goal as it is when the form opens again, and never takes a confirmation back', async () => {
  const write = vi.spyOn(api, 'updateKeyResult').mockResolvedValue(goal);
  const opening = create(KeyResultSchema, {
    ...goal,
    milestones: [
      ...goal.milestones,
      create(KeyResultMilestoneSchema, { id: 'gone', title: 'Synthetic milestone removed elsewhere' }),
    ],
  });
  opened(resultForm(opening));
  type('Title', 'Synthetic typed title');
  type('Milestone 1', 'Synthetic typed milestone');
  press('Add milestone');
  type('Milestone 3', 'Synthetic new milestone');
  press('Close dialog');
  const newer = create(KeyResultSchema, {
    ...goal,
    notes: 'Synthetic notes from another device',
    milestones: [
      ...goal.milestones.map((milestone) => ({ ...milestone, completed: true })),
      create(KeyResultMilestoneSchema, {
        id: 'elsewhere',
        title: 'Synthetic milestone from another device',
        completed: true,
      }),
    ],
    etag: 'result-v2',
  });
  opened(resultForm(newer));
  expect(field('Notes').value).toBe('Synthetic notes from another device');
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(write.mock.calls[0]?.[0]).toMatchObject({
    etag: 'result-v2',
    keyResult: {
      title: 'Synthetic typed title',
      notes: 'Synthetic notes from another device',
      milestones: [
        { id: 'first', title: 'Synthetic typed milestone', completed: true },
        { id: 'elsewhere', title: 'Synthetic milestone from another device', completed: true },
        { id: '', title: 'Synthetic new milestone', completed: false },
      ],
    },
  });
  // Saved: the next opening starts from the goal again.
  opened(resultForm(newer));
  expect(field('Title').value).toBe(goal.title);
});

it('stays open while a save runs and says why it was refused, also after the page was left meanwhile', async () => {
  let refuse!: (reason: Error) => void;
  const held = () => new Promise<KeyResult>((_, reject) => (refuse = reject));
  const write = vi
    .spyOn(api, 'createKeyResult')
    .mockImplementationOnce(held)
    .mockImplementationOnce(held)
    .mockResolvedValue(goal);
  const page = opened(resultForm());
  type('Title', 'Synthetic refused result');
  press('Save');
  press('Close dialog');
  refuse(new TypeError('Synthetic lost answer'));
  const reason = (await screen.findByRole('alert')).textContent;
  press('Save');
  // Back leaves the page while the save runs.
  page.unmount();
  refuse(new TypeError('Synthetic lost answer'));
  await new Promise((resolve) => setTimeout(resolve));
  opened(resultForm());
  expect(screen.getByRole('alert').textContent).toBe(reason);
  expect(field('Title').value).toBe('Synthetic refused result');
  // Read and closed, it is not said again.
  press('Close dialog');
  opened(resultForm());
  expect(screen.queryByRole('alert')).toBeNull();
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  // The answer was lost, so the goal may be there: the same request goes again and adds it once.
  expect(write.mock.calls[2]).toEqual(write.mock.calls[0]);
});

it('a stale objective uses the current description and waits for a second Save', async () => {
  const latest = create(ObjectiveSchema, { ...objective, etag: 'objective-v2', description: 'Second client' });
  vi.spyOn(api, 'getGoalCatalog').mockResolvedValue(create(GoalCatalogSchema, { year: 2026, objectives: [latest] }));
  const update = vi.spyOn(api, 'updateObjective').mockRejectedValueOnce(outdatedWrite()).mockResolvedValue(latest);
  opened((onClose) => (
    <GoalEditor
      year={2026}
      kind="objective"
      objectives={[objective]}
      objective={objective}
      onClose={onClose}
      onSaved={async () => {}}
    />
  ));
  type('Title', 'Synthetic draft');
  press('Save');
  expect((await screen.findByRole('alert')).textContent).toContain('Save again');
  expect(update).toHaveBeenCalledOnce();
  expect(field('Description').value).toBe('Second client');
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(update.mock.calls[1]?.[0]).toMatchObject({
    etag: latest.etag,
    objective: { title: 'Synthetic draft', description: 'Second client' },
  });
});

it('a stale focus keeps the draft and only changes focus fields on the new etag', async () => {
  const first = create(KeyResultSchema, {
    ...goal,
    id: 'old-focus',
    name: 'keyResults/old-focus',
    focusStartMonth: '2026-03',
    focusEndMonth: '2026-05',
    focusText: 'Old',
  });
  const latest = create(KeyResultSchema, { ...first, etag: 'updated', focusEndMonth: '2026-07' });
  let release!: (value: KeyResult) => void;
  const reload = vi.spyOn(api, 'getKeyResult').mockReturnValue(
    new Promise<KeyResult>((resolve) => {
      release = resolve;
    }),
  );
  const update = vi.spyOn(api, 'updateKeyResult').mockRejectedValueOnce(outdatedWrite()).mockResolvedValue(latest);
  opened((onClose) => <GoalFocusEditor keyResult={first} onClose={onClose} onSaved={async () => {}} />);
  type('Current focus', 'First draft');
  press('Save');
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  type('Current focus', 'Revised');
  release(latest);
  expect((await screen.findByRole('alert')).textContent).toContain('Save again');
  expect(update).toHaveBeenCalledOnce();
  press('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(update.mock.calls[1]?.[0]).toMatchObject({
    etag: latest.etag,
    keyResult: { focusText: 'Revised', focusEndMonth: '2026-07' },
    updateMask: { paths: ['focus_start_month', 'focus_end_month', 'focus_text'] },
  });
});

it('keeps a typed focus with its goal, and Clear focus with it', () => {
  const focused = create(KeyResultSchema, {
    ...goal,
    focusStartMonth: '2026-03',
    focusEndMonth: '2026-04',
    focusText: 'Synthetic focus',
  });
  const focusForm = (onClose: () => void) => (
    <GoalFocusEditor keyResult={focused} onClose={onClose} onSaved={() => Promise.resolve()} />
  );
  opened(focusForm);
  type('Current focus', 'Synthetic typed focus');
  press('Close dialog');
  opened(focusForm);
  expect(field('Current focus').value).toBe('Synthetic typed focus');
  press('Clear focus');
  press('Close dialog');
  opened(focusForm);
  expect(field('Current focus').value).toBe('');
  expect(screen.getByRole('button', { name: /^From/u }).textContent).toContain('Not set');
  press('Cancel');
  opened(focusForm);
  expect(field('Current focus').value).toBe('Synthetic focus');
});
