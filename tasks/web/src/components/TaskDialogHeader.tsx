import type { CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, CopyPlus, CornerLeftUp, Ellipsis, Link, Trash2 } from 'lucide-react';
import { MenuButton } from '@ziyixi/ui-kit';
import type { Catalog, Task, TaskDraft } from '../api';
import './task-dialog-header.css';

/** Where the open task sits: its parent (a step or subtask), the task it was opened from, or its project › section. */
export function TaskDialogHeading({
  task,
  draft,
  catalog,
  onOpen,
  onBack,
}: {
  /** The saved task; a new one has none. */
  task?: Task;
  draft: TaskDraft;
  catalog: Catalog;
  onOpen: (id: string) => void;
  /** Back to the task this one was opened from. */
  onBack?: () => void;
}) {
  // ui: task.details/step.parent
  if (task?.parentId)
    return (
      <button
        type="button"
        className="dialog-place-button"
        aria-label="Open parent task"
        title="Open parent task"
        onClick={() => onOpen(task.parentId)}
      >
        <CornerLeftUp size={13} aria-hidden="true" />
        <span className="dialog-place-text">{task.parentTitle || 'Parent task'}</span>
      </button>
    );
  if (task && onBack)
    return (
      <button type="button" className="dialog-place-button" onClick={onBack}>
        <ChevronLeft size={14} aria-hidden="true" />
        Back
      </button>
    );
  const project =
    catalog.projects.find((item) => item.id === draft.projectId) ?? catalog.projects.find((item) => item.inbox);
  const section = draft.sectionId ? catalog.sections.find((item) => item.id === draft.sectionId) : undefined;
  // ui: task.details/header
  return (
    <span className="dialog-place">
      <span
        className="dialog-place-dot"
        aria-hidden="true"
        style={{ '--dot': project?.color || 'var(--tasks-grey)' } as CSSProperties}
      />
      <span className="dialog-place-text">{project?.title || 'Inbox'}</span>
      {section && (
        <>
          <ChevronRight size={11} aria-hidden="true" className="dialog-place-chevron" />
          <span className="dialog-place-text">{section.title}</span>
        </>
      )}
      {/* ui: task.details/new-task */}
      {!task && <span className="dialog-place-new">· New task</span>}
    </span>
  );
}

/** A saved task's More: Duplicate, Copy link to task, then Delete (which asks first). */
export function TaskDialogMore({
  isStep,
  onDuplicate,
  onCopyLink,
  onDelete,
}: {
  isStep: boolean;
  onDuplicate?: () => void;
  onCopyLink?: () => void;
  onDelete: () => void;
}) {
  return (
    // surface: details.more
    <MenuButton
      label="More actions"
      icon={<Ellipsis size={16} />}
      align="end"
      items={[
        ...(onDuplicate ? [{ label: 'Duplicate', icon: <CopyPlus size={15} />, onSelect: onDuplicate }] : []),
        ...(onCopyLink ? [{ label: 'Copy link to task', icon: <Link size={15} />, onSelect: onCopyLink }] : []),
        ...(onDuplicate || onCopyLink ? [{ separator: true as const }] : []),
        { label: isStep ? 'Delete step' : 'Delete task', icon: <Trash2 size={15} />, danger: true, onSelect: onDelete },
      ]}
    />
  );
}
