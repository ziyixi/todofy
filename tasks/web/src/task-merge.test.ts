import { expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Task } from './api';
import { taskDraft } from './task-draft';
import { mergeForm } from './task-merge';
import { planningDraft } from './task-planning';

const base = create(TaskSchema, {
  title: 'Synthetic',
  projectId: 'a',
  priority: 4,
  dueDate: '2026-12-01',
  kind: 'task',
});
/** The form after `mine`, over the task after `theirs`. */
function merged(mine: Partial<Task>, theirs: Partial<Task>) {
  const edited = create(TaskSchema, { ...base, ...mine });
  const { form, both } = mergeForm(
    { draft: taskDraft(edited), planning: planningDraft(edited) },
    base,
    create(TaskSchema, { ...base, ...theirs }),
  );
  return { draft: form.draft, planning: form.planning, both };
}

it('puts the changes of the form over what else changed', () => {
  const { draft, planning, both } = merged(
    { title: 'Mine', stage: 'weekly' },
    { priority: 1, labelIds: ['x'], area: 'life' },
  );
  expect(both).toEqual([]);
  expect(draft).toMatchObject({ title: 'Mine', priority: 1, labelIds: ['x'] });
  expect(planning).toMatchObject({ stage: 'weekly', area: 'life' });
});

it('has no question about a change that both made alike', () => {
  expect(merged({ priority: 1 }, { priority: 1 })).toMatchObject({ draft: { priority: 1 }, both: [] });
});

it('keeps a place, a schedule and the planning options whole, and names what both changed', () => {
  const { draft, planning, both } = merged(
    { projectId: 'b', dueDate: '2026-12-02', stage: 'weekly', deadline: '2026-12-24' },
    {
      projectId: 'c',
      sectionId: 'in-c',
      dueDate: '2026-12-03',
      dueDatetime: '2026-12-03T17:00:00Z',
      planningFlags: ['parked'],
      description: 'Theirs',
    },
  );
  expect(draft).toMatchObject({ projectId: 'b', sectionId: '', dueDate: '2026-12-02', dueDatetime: '' });
  expect(draft).toMatchObject({ deadline: '2026-12-24', description: 'Theirs' });
  expect(planning).toMatchObject({ stage: 'weekly', parked: false });
  expect(both).toEqual(['project', expect.stringMatching(/^date .*3/u), 'planning']);
});
