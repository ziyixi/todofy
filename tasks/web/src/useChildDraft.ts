import { useRef, useState } from 'react';
import { api, type Task } from './api';

export type ChildKind = 'task' | 'step';
/** What a new child's line holds; the estimate is a Step's. */
export interface ChildForm {
  title: string;
  kind: ChildKind;
  minutes: number;
}

/**
 * Adds a subtask or step under `parent`, under a request ID a retry keeps; or writes the line over `landed`, the child
 * that a try with a lost answer turned out to have added.
 */
export function writeChild(parent: Task, form: ChildForm, landed: Task | undefined, requestId: string): Promise<Task> {
  const values = {
    title: form.title.trim(),
    kind: form.kind,
    durationMinutes: form.kind === 'step' ? form.minutes : 0,
  };
  if (landed)
    return api.updateTask({
      requestId,
      etag: landed.etag,
      task: { ...values, name: landed.name },
      updateMask: { paths: ['title', 'kind', 'duration_minutes'] },
    });
  return api.createTask({
    requestId,
    taskId: requestId,
    task: { ...values, parentId: parent.id, projectId: parent.projectId, sectionId: parent.sectionId, priority: 4 },
  });
}

/**
 * The line in task details that adds a subtask or step. The dialog holds it, so that saving or leaving with a name
 * typed there adds the child first (`addTyped`, false when that failed); TaskChildren draws it and sets `add`.
 */
export function useChildDraft() {
  /** The kind whose line is open. */
  const [adding, setAdding] = useState<ChildKind | null>(null);
  const [title, setTitle] = useState('');
  const [minutes, setMinutes] = useState(30);
  const add = useRef<() => Promise<boolean>>(null);
  return {
    adding,
    setAdding,
    title,
    setTitle,
    minutes,
    setMinutes,
    add,
    /** A name is typed in the open line and not added yet. */
    typed: Boolean(adding && title.trim()),
    addTyped: () => add.current?.() ?? Promise.resolve(true),
  };
}
export type ChildDraft = ReturnType<typeof useChildDraft>;
