import type { Section } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import type { Task } from './api';

export type TaskDropTarget = { page: 'project' | 'label'; id: string } | { page: 'inbox' | 'today' };

export type TaskDropPosition = 'before' | 'inside' | 'after';
export type TaskRowDrop = {
  kind: 'row';
  task: Task;
  position: TaskDropPosition;
  peers: readonly Task[];
};
export type TaskDrop =
  | TaskRowDrop
  | { kind: 'section'; section: Section }
  | { kind: 'category'; target: TaskDropTarget }
  | { kind: 'day'; date: string }
  | { kind: 'detach' };

/** A project or a section dragged to another place among its siblings: the same parent's projects, one project's sections. */
export interface CatalogDrag {
  kind: 'project' | 'section';
  item: { id: string; name: string; etag: string; title: string; sortOrder: number };
  siblings: readonly CatalogDrag['item'][];
}
/** The sibling the dragged project or section goes before or after. */
export interface CatalogDrop {
  target: CatalogDrag['item'];
  after: boolean;
}
