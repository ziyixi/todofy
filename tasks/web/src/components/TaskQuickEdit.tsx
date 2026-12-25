import { useEffect, useRef, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import { api, describeError, type Catalog, type Task, type TaskDraft } from '../api';
import { scheduledDate, scheduledTime } from '../task-schedule';
import { typedSchedule } from '../task-date-actions';
import { taskDraft } from '../task-draft';
import { writeMerged } from '../task-merge';
import { isSchedulable, standaloneChanges, type planningChanges } from '../task-planning';
import { useFormState, useTypedDates, type TypedDates } from '../useTypedDates';
import { useTypedTime } from '../useTypedTime';
import { useOnLeave, useUnloadQuestion } from '../useUnsaved';
import { LabelPicker } from './LabelPicker';
import { PriorityPicker } from './PriorityPicker';
import { ProjectPicker } from './ProjectPicker';
import { SchedulePicker } from './SchedulePicker';
import './task-quick-edit.css';

type Property = 'date' | 'deadline' | 'priority' | 'labels' | 'project';
/** One write of the edited task, after which the list is read again. */
type SaveQuickEdit = (draft: TaskDraft, original: Task, planning?: ReturnType<typeof planningChanges>) => Promise<Task>;
interface Props {
  task: Task;
  catalog: Catalog;
  onSave: SaveQuickEdit;
  onClose: () => void;
  onOpenDetails: () => void;
  /** The row went before its changes could be saved: says why. */
  onLost: (message: string) => void;
}
type Patch = (values: Partial<TaskDraft>) => void;
type OpenChange = (property: Property) => (next: boolean) => void;

/** The task as it was read, with the fields that were changed here over it. */
function withEdits(read: Task, draft: TaskDraft, touched: ReadonlySet<keyof TaskDraft>): TaskDraft {
  const fresh = taskDraft(read);
  for (const key of touched) (fresh as Record<string, unknown>)[key] = draft[key];
  return fresh;
}

/**
 * The quick editor's draft and its save. The row is read once (GetTask) for the full description and a fresh etag; what
 * the owner already changed stays, and everything else comes from the fresh read. Cancel gives the changes up; Details
 * saves them first, and so does the editor when it goes with its row, as on a change of page.
 */
function useQuickEditDraft(props: Props) {
  const { task, onSave, onLost } = props;
  const [original, setOriginal] = useState<Task>();
  const [draft, setDraft, latestDraft] = useFormState<TaskDraft>(() => taskDraft(task));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  /** Made Standalone to keep a typed time. */
  const [standalone, setStandalone] = useState(false);
  const dates = useTypedDates();
  const touched = useRef(new Set<keyof TaskDraft>());
  /** Saved or given up. */
  const done = useRef(false);
  useEffect(() => {
    let active = true;
    void api
      .getTask({ name: task.name })
      .then((full) => {
        if (!active) return;
        setOriginal(full);
        setDraft((current) => withEdits(full, current, touched.current));
      })
      .catch((reason: unknown) => {
        if (active) setError(describeError(reason));
      });
    return () => {
      active = false;
    };
  }, [task.name, setDraft]);
  function patch(values: Partial<TaskDraft>) {
    for (const key of Object.keys(values) as (keyof TaskDraft)[]) touched.current.add(key);
    setDraft((current) => ({ ...current, ...values }));
  }
  /** One save over the task as it was read, or as it is now when it changed elsewhere since. */
  async function write() {
    if (!touched.current.size) return;
    const base = original ?? (await api.getTask({ name: task.name }));
    const edited = withEdits(base, latestDraft(), touched.current);
    await writeMerged(
      { draft: { ...edited, title: edited.title.trim() || base.title } },
      base,
      // A task made Standalone here is saved so, unless its time was taken out again.
      (form, over) =>
        onSave(form.draft, over, standalone && form.draft.dueDatetime ? standaloneChanges(over) : undefined),
      (now, form) => {
        setOriginal(now);
        setDraft(form.draft);
      },
    );
  }
  const lost = (why: string) => onLost(`“${task.title}” was not saved: ${why}`);
  async function leave() {
    if (done.current || saving) return;
    const taken = !dates.typed() || (await dates.take());
    await write().then(
      () => {
        if (!taken) lost('its typed date could not be read.');
      },
      (reason: unknown) => lost(describeError(reason)),
    );
  }
  const gone = useOnLeave(() => void leave());
  async function save(proceed: () => void) {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      if (dates.typed() && !(await dates.take())) return;
      await write();
      done.current = true;
      proceed();
    } catch (reason) {
      if (gone.current) lost(describeError(reason));
      else setError(describeError(reason));
    } finally {
      setSaving(false);
    }
  }
  useUnloadQuestion(() => !done.current && touched.current.size > 0);
  function giveUp() {
    done.current = true;
    props.onClose();
  }
  return {
    ready: Boolean(original),
    draft,
    error,
    setError,
    patch,
    keeps: standalone || isSchedulable(original ?? task),
    onStandalone: () => setStandalone(true),
    dates,
    saving,
    save,
    giveUp,
  };
}

/** Date (typed or picked), deadline, priority and labels. */
function QuickEditChips({
  keeps,
  onStandalone,
  catalog,
  draft,
  patch,
  dates,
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
  dates: TypedDates;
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
          if (dropped) return false;
          setDateText('');
          close();
          return true;
        }}
        takeTyped={dates.date}
        typedTime={typedTime}
        time={scheduledTime(draft.dueDatetime, zone)}
        recurrence={draft.recurrence}
        onRecurrenceChange={(recurrence) => patch({ recurrence })}
      />
      <SchedulePicker
        label="Deadline"
        open={open === 'deadline'}
        onOpenChange={change('deadline')}
        value={draft.deadline}
        disabled={busy}
        timeZone={catalog.timeZone}
        takeTyped={dates.deadline}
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
export function TaskQuickEdit(props: Props) {
  const { task, catalog } = props;
  const editor = useQuickEditDraft(props);
  const { ready, draft, error, setError, patch, saving, save, giveUp } = editor;
  const [open, setOpen] = useState<Property | null>(null);
  const title = useRef<HTMLInputElement>(null);
  useEffect(() => {
    title.current?.focus();
    title.current?.select();
  }, []);
  const busy = saving || !ready;
  function submit() {
    if (draft.title.trim()) return void save(props.onClose);
    setError('Add a task name.');
    title.current?.focus();
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // A picker's own popup handles its keys; the editor only hears them when none is open.
    if (open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      giveUp();
    } else if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey || (event.target as HTMLElement).tagName === 'INPUT')
    ) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  }
  const change: OpenChange = (property) => (next) =>
    setOpen((current) => (next ? property : current === property ? null : current));
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape and Enter reach the editor from any of its fields and buttons; the group itself takes no focus.
    <div
      className="task-quick-edit"
      role="group"
      aria-label={`Edit ${task.title}`}
      aria-busy={busy}
      onKeyDown={onKeyDown}
    >
      <input
        ref={title}
        className="quick-edit-title"
        aria-label="Task name"
        placeholder="Task name"
        value={draft.title}
        disabled={saving}
        onChange={(event) => patch({ title: event.target.value })}
      />
      <textarea
        className="quick-edit-description"
        aria-label="Description"
        placeholder={ready ? 'Description' : 'Loading description…'}
        value={ready ? draft.description : ''}
        rows={2}
        disabled={busy}
        onChange={(event) => patch({ description: event.target.value })}
      />
      <QuickEditChips
        keeps={editor.keeps}
        onStandalone={editor.onStandalone}
        catalog={catalog}
        draft={draft}
        patch={patch}
        dates={editor.dates}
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
        onOpenDetails={() => void save(props.onOpenDetails)}
        onClose={giveUp}
        onSave={submit}
      />
    </div>
  );
}
