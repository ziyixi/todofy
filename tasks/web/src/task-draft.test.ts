import { expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import { newDraft, sameContent, taskDraft, valuesToRestore, worthKeeping } from './task-draft';

const task = create(TaskSchema, {
  id: 'synthetic',
  title: 'Synthetic task',
  kind: 'task',
  priority: 4,
  labelIds: ['synthetic-label'],
  projectId: 'work',
  sectionId: 'drafts',
  dueDate: '2026-10-26',
  recurrence: 'every day',
  stage: 'weekly',
});

it('keeps a new form only when something was typed, not for the defaults of its page', () => {
  expect(worthKeeping(newDraft({ projectId: 'work', dueDate: '2026-10-26' }))).toBe(false);
  expect(worthKeeping(newDraft({ title: '  ' }))).toBe(false);
  expect(worthKeeping(newDraft({ title: 'Synthetic' }))).toBe(true);
  expect(worthKeeping(newDraft({ description: 'Synthetic notes' }))).toBe(true);
});

it("reads a saved task's form back as unchanged, a label list by its IDs", () => {
  expect(sameContent({ ...taskDraft(task), labelIds: ['synthetic-label'] }, taskDraft(task))).toBe(true);
  expect(sameContent({ ...taskDraft(task), labelIds: [] }, taskDraft(task))).toBe(false);
  expect(sameContent({ ...taskDraft(task), priority: 1 }, taskDraft(task))).toBe(false);
});

it("restores only what a save changed, with the task's place and its schedule each as a whole", () => {
  const saved = (values: object) => create(TaskSchema, { ...task, ...values, etag: '2' });
  expect(valuesToRestore(task, saved({}))).toEqual({});
  expect(valuesToRestore(task, saved({ title: 'Renamed', stage: 'none' }))).toEqual({
    title: 'Synthetic task',
    stage: 'weekly',
  });
  expect(valuesToRestore(task, saved({ sectionId: '' }))).toEqual({
    projectId: 'work',
    sectionId: 'drafts',
    parentId: '',
  });
  expect(valuesToRestore(task, saved({ dueDate: '2026-10-27' }))).toEqual({
    dueDate: '2026-10-26',
    dueDatetime: '',
    dueTimezone: '',
    recurrence: 'every day',
  });
});

it("never writes a Step's goal, which it inherits from its parent", () => {
  const step = create(TaskSchema, { ...task, kind: 'step', keyResultId: 'inherited' });
  expect(valuesToRestore(step, create(TaskSchema, { ...step, keyResultId: '' }))).toEqual({});
  expect(taskDraft(step)).not.toHaveProperty('keyResultId');
});
