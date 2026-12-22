import { useEffect, useRef, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import { api, describeError, type Catalog, type Task, type TaskDraft } from '../api';
import { scheduledDate, scheduledTime } from '../task-schedule';
import { typedSchedule } from '../task-date-actions';
import { isSchedulable, standaloneChanges, type planningChanges } from '../task-planning';
import { useTypedTime } from '../useTypedTime';
import { LabelPicker } from './LabelPicker';
import { PriorityPicker } from './PriorityPicker';
import { ProjectPicker } from './ProjectPicker';
import { SchedulePicker } from './SchedulePicker';
import './task-quick-edit.css';

/** The fields the quick editor writes back: the whole editable task, as the details editor sends it. */
export function draftOf(task: Task): TaskDraft {
  return {
    title: task.title,
    description: task.description,
    projectId: task.projectId,
    sectionId: task.sectionId,
    parentId: task.parentId,
    labelIds: [...task.labelIds],
    priority: task.priority,
    dueDate: task.dueDate,
    dueDatetime: task.dueDatetime,
    dueTimezone: task.dueTimezone,
    deadline: task.deadline,
    durationMinutes: task.durationMinutes,
    recurrence: task.recurrence,
    kind: task.kind,
    effort: task.effort,
    keyResultId: task.keyResultId,
  };
}

type Property = 'date' | 'deadline' | 'priority' | 'labels' | 'project';
type Patch = (values: Partial<TaskDraft>) => void;
type OpenChange = (property: Property) => (next: boolean) => void;

/**
 * The quick editor's draft. The row is read once (GetTask) for the full description and a fresh etag; what the
 * owner already changed stays, and everything else comes from the fresh read.
 */
function useQuickEditDraft(task: Task) {
  const [original, setOriginal] = useState<Task>();
  const [draft, setDraft] = useState<TaskDraft>(() => draftOf(task));
  const [error, setError] = useState('');
  /** Made Standalone to keep a typed time. */
  const [standalone, setStandalone] = useState(false);
  const touched = useRef(new Set<keyof TaskDraft>());
  useEffect(() => {
    let active = true;
    void api
      .getTask({ name: task.name })
      .then((full) => {
        if (!active) return;
        setOriginal(full);
        // What the owner already changed stays; everything else comes from the fresh read.
        setDraft((current) => {
          const fresh = draftOf(full);
          for (const key of touched.current) (fresh as Record<string, unknown>)[key] = current[key];
          return fresh;
        });
      })
      .catch((reason: unknown) => {
        if (active) setError(describeError(reason));
      });
    return () => {
      active = false;
    };
  }, [task.name]);
  function patch(values: Partial<TaskDraft>) {
    for (const key of Object.keys(values) as (keyof TaskDraft)[]) touched.current.add(key);
    setDraft((current) => ({ ...current, ...values }));
  }
  /** What the save adds for a task made Standalone here, unless its time was taken out again. */
  const planning = original && standalone && draft.dueDatetime ? standaloneChanges(original) : undefined;
  const keeps = standalone || isSchedulable(original ?? task);
  return { original, draft, error, setError, patch, keeps, setStandalone, planning };
}

/** Date (typed or picked), deadline, priority and labels. */
function QuickEditChips({
  keeps,
  onStandalone,
  catalog,
  draft,
  patch,
  busy,
  open,
  change,
  close,
}: {
  /** Whether the task keeps a time; `onStandalone` makes it one that does. */
  keeps: boolean;
  onStandalone: () => void;
  catalog: Catalog;
  draft: TaskDraft;
  patch: Patch;
  busy: boolean;
  open: Property | null;
  change: OpenChange;
  close: () => void;
}) {
  const [dateText, setDateText] = useState('');
  const { typedTime, setDropped } = useTypedTime(draft.dueDate, keeps, (clock) => {
    patch(clock);
    onStandalone();
    setDateText('');
    close();
  });
  const zone = draft.dueTimezone || catalog.timeZone;
  return (
    <div className="quick-edit-chips">
      <SchedulePicker
        label="Date"
        open={open === 'date'}
        onOpenChange={change('date')}
        value={draft.dueDate}
        disabled={busy}
        timeZone={zone}
        onChange={async (date) => {
          const schedule = await scheduledDate(date, scheduledTime(draft.dueDatetime, zone), zone);
          patch({ ...schedule, ...(!date ? { recurrence: '' } : {}) });
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={async () => {
          const { values, dropped } = await typedSchedule(dateText, catalog.timeZone, keeps);
          patch(values);
          setDropped(dropped);
          // The picker stays while it says that the time is not kept.
          if (dropped) return;
          setDateText('');
          close();
        }}
        typedTime={typedTime}
        time={scheduledTime(draft.dueDatetime, zone)}
        recurrence={draft.recurrence}
      />
      <SchedulePicker
        label="Deadline"
        open={open === 'deadline'}
        onOpenChange={change('deadline')}
        value={draft.deadline}
        disabled={busy}
        timeZone={catalog.timeZone}
        onChange={(deadline) => patch({ deadline })}
      />
      <PriorityPicker
        value={draft.priority}
        disabled={busy}
        open={open === 'priority'}
        onOpenChange={change('priority')}
        onChange={(priority) => patch({ priority })}
      />
      <LabelPicker
        labels={catalog.labels}
        selectedIds={draft.labelIds}
        onChange={(labelIds) => patch({ labelIds })}
        disabled={busy}
        open={open === 'labels'}
        onOpenChange={change('labels')}
      />
    </div>
  );
}

/** The project (a move to another project leaves the parent), Details, Cancel and Save. */
function QuickEditFooter({
  catalog,
  draft,
  patch,
  busy,
  saving,
  open,
  change,
  onOpenDetails,
  onClose,
  onSave,
}: {
  catalog: Catalog;
  draft: TaskDraft;
  patch: Patch;
  busy: boolean;
  saving: boolean;
  open: Property | null;
  change: OpenChange;
  onOpenDetails: () => void;
  onClose: () => void;
  onSave: () => void;
}) {
  return (
    <footer className="quick-edit-footer">
      <ProjectPicker
        catalog={catalog}
        projectId={draft.projectId}
        sectionId={draft.sectionId}
        disabled={busy}
        open={open === 'project'}
        onOpenChange={change('project')}
        onChange={(projectId, sectionId) =>
          patch({
            projectId,
            sectionId,
            parentId: draft.projectId === projectId ? draft.parentId : '',
          })
        }
      />
      <span className="spacer" />
      <button type="button" className="text-button" onClick={onOpenDetails} title="Open task details">
        <Maximize2 size={13} />
        Details
      </button>
      <button type="button" className="secondary-button" onClick={onClose}>
        Cancel
      </button>
      <button type="button" className="primary-button" disabled={busy || !draft.title.trim()} onClick={onSave}>
        {saving ? 'Saving…' : 'Save'}
      </button>
    </footer>
  );
}

// feature: task.quick-edit
// ui: lists/row.quick-edit
/**
 * Todoist-style inline editing in the list (the row menu's Edit): name, description, date, deadline, priority,
 * labels and project, saved in one etag-checked write. The row is read once (GetTask) for the full description and
 * a fresh etag; until it arrives the description is disabled at its final height, so nothing jumps. Enter in the
 * name saves, Escape cancels, Ctrl/Cmd+Enter saves from the description. Everything else stays in task details.
 */
export function TaskQuickEdit({
  task,
  catalog,
  onSave,
  onClose,
  onOpenDetails,
}: {
  task: Task;
  catalog: Catalog;
  onSave: (draft: TaskDraft, original: Task, planning?: ReturnType<typeof planningChanges>) => Promise<unknown>;
  onClose: () => void;
  onOpenDetails: () => void;
}) {
  const { original, draft, error, setError, patch, keeps, setStandalone, planning } = useQuickEditDraft(task);
  const [open, setOpen] = useState<Property | null>(null);
  const [saving, setSaving] = useState(false);
  const title = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    title.current?.focus();
    title.current?.select();
  }, []);
  const busy = saving || !original;
  async function save() {
    if (!original || saving) return;
    if (!draft.title.trim()) {
      setError('Add a task name.');
      title.current?.focus();
      return;
    }
    setSaving(true);
    setError('');
    try {
      await onSave({ ...draft, title: draft.title.trim() }, original, planning);
      onClose();
    } catch (reason) {
      setError(describeError(reason));
      setSaving(false);
    }
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // A picker's own popup handles its keys; the editor only hears them when none is open.
    if (open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey || (event.target as HTMLElement).tagName === 'INPUT')
    ) {
      event.preventDefault();
      event.stopPropagation();
      void save();
    }
  }
  const change: OpenChange = (property) => (next) =>
    setOpen((current) => (next ? property : current === property ? null : current));
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape and Enter reach the editor from any of its fields and buttons; the group itself takes no focus.
    <div
      ref={root}
      className="task-quick-edit"
      role="group"
      aria-label={`Edit ${task.title}`}
      aria-busy={!original || saving}
      onKeyDown={onKeyDown}
    >
      <input
        ref={title}
        className="quick-edit-title"
        aria-label="Task name"
        placeholder="Task name"
        value={draft.title}
        maxLength={500}
        disabled={saving}
        onChange={(event) => patch({ title: event.target.value })}
      />
      <textarea
        className="quick-edit-description"
        aria-label="Description"
        placeholder={original ? 'Description' : 'Loading description…'}
        value={original ? draft.description : ''}
        rows={2}
        disabled={busy}
        onChange={(event) => patch({ description: event.target.value })}
      />
      <QuickEditChips
        keeps={keeps}
        onStandalone={() => setStandalone(true)}
        catalog={catalog}
        draft={draft}
        patch={patch}
        busy={busy}
        open={open}
        change={change}
        close={() => setOpen(null)}
      />
      {error && (
        <p className="quick-edit-error" role="alert">
          {error}
        </p>
      )}
      <QuickEditFooter
        catalog={catalog}
        draft={draft}
        patch={patch}
        busy={busy}
        saving={saving}
        open={open}
        change={change}
        onOpenDetails={onOpenDetails}
        onClose={onClose}
        onSave={() => void save()}
      />
    </div>
  );
}
