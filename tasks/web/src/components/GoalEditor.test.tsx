import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { KeyResultSchema, ObjectiveSchema } from '@ziyixi/proto/tasks/ui/v1/goals_pb';
import { api } from '../api';
import { GoalEditor } from './GoalEditor';

vi.mock('./Dialog', () => ({
  Dialog: ({ title, children }: { title: string; children: ReactNode }) => (
    <section role="dialog" aria-label={title}>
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
