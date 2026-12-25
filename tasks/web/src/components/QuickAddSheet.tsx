import { useRef, useState } from 'react';
import { ArrowUp, Maximize2 } from 'lucide-react';
import { describeError, type Catalog, type Task, type TaskDraft } from '../api';
import { useKeyboardInset } from '../phone';
import { typedSchedule } from '../task-date-actions';
import { newDraft, worthKeeping, type KeptDraft, type TaskForm } from '../task-draft';
import { standaloneDraft } from '../task-planning';
import { scheduledDate, scheduledTime } from '../task-schedule';
import { useRetriedWrite } from '../useRetriedWrite';
import { formPlanning, type SaveProps } from '../useTaskSave';
import { useFormState, useTypedDates, type TypedDates } from '../useTypedDates';
import { useTypedTime } from '../useTypedTime';
import { useUnloadQuestion } from '../useUnsaved';
import { Dialog } from './Dialog';
import { LabelPicker } from './LabelPicker';
import { PriorityPicker } from './PriorityPicker';
import { ProjectPicker } from './ProjectPicker';
import { SchedulePicker } from './SchedulePicker';
import './quick-add-sheet.css';

type Property = 'date' | 'priority' | 'labels' | 'project';

// feature: phone.quick-add-sheet
interface QuickAddProps {
  catalog: Catalog;
  defaults?: Partial<TaskDraft>;
  /** The add of this draft whose answer was lost before the sheet was closed. */
  lost?: KeptDraft['lost'];
  onSave: SaveProps['onSave'];
  /** Continue in the details dialog with this draft. */
  onMore: (draft: KeptDraft) => void;
  /** The sheet closed with this in it, for the next Add task. */
  onKeep: (draft: KeptDraft) => void;
  onClose: () => void;
}

/**
 * Quick add on a phone: a sheet above the keyboard with the name, a description and the everyday properties as
 * chips (date, priority, labels, project), as phone task apps capture. Add saves and keeps the sheet open, with its
 * project, date, priority and labels, for the next task; More opens the details dialog with what was typed. The name
 * is plain text: nothing in it is read as a date, project or label. Closing it with something typed keeps the draft.
 */
export function QuickAddSheet({ catalog, defaults, lost, onSave, onMore, onKeep, onClose }: QuickAddProps) {
  const [draft, setDraft, latestDraft] = useFormState(() => newDraft(defaults));
  const dates = useTypedDates();
  // Made Standalone to keep a typed time; without the time it is an ordinary task again.
  const [standalone, setStandalone] = useState(false);
  const planning = standalone && draft.dueDatetime ? standaloneDraft() : undefined;
  const [open, setOpen] = useState<Property | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [added, setAdded] = useState(0);
  const title = useRef<HTMLInputElement>(null);
  // Closed while an add was on its way: the sheet goes once the task is added.
  const closing = useRef(false);
  const write = useQuickAdd(onSave, lost);
  useKeyboardInset(true);
  useUnloadQuestion(() => worthKeeping(draft));
  const patch = (values: Partial<TaskDraft>) => setDraft((current) => ({ ...current, ...values }));
  const change = (property: Property) => (next: boolean) =>
    setOpen((current) => (next ? property : current === property ? null : current));
  async function add() {
    if (saving || !draft.title.trim()) return;
    setSaving(true);
    setError('');
    try {
      if (dates.typed() && !(await dates.take())) return;
      await write.add({ draft: { ...latestDraft(), title: draft.title.trim() }, planning });
      // The next task keeps where and when this one went; only its words start over.
      patch({ title: '', description: '' });
      setAdded((count) => count + 1);
      title.current?.focus();
      if (closing.current) onClose();
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      closing.current = false;
      setSaving(false);
    }
  }
  async function close() {
    closing.current = saving;
    if (saving || (dates.typed() && !(await dates.take()))) return;
    onKeep({ draft: latestDraft(), planning, lost: write.lost() });
    onClose();
  }
  async function more() {
    if (dates.typed() && !(await dates.take())) return;
    onMore({ draft: latestDraft(), planning, lost: write.lost() });
  }
  return (
    // surface: quick.add
    <Dialog title="Add task" onClose={() => void close()} className="quick-add-sheet">
      <form
        className="quick-add-form"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <input
          ref={title}
          data-autofocus
          className="quick-add-title"
          aria-label="Task name"
          placeholder="Task name"
          enterKeyHint="send"
          autoComplete="off"
          value={draft.title}
          // Read-only rather than disabled while saving: a disabled field loses focus, and the phone its keyboard.
          readOnly={saving}
          onChange={(event) => patch({ title: event.target.value })}
        />
        <textarea
          className="quick-add-description"
          aria-label="Description"
          placeholder="Description"
          rows={1}
          value={draft.description}
          readOnly={saving}
          onChange={(event) => patch({ description: event.target.value })}
        />
        <QuickAddChips
          draft={draft}
          catalog={catalog}
          saving={saving}
          open={open}
          change={change}
          patch={patch}
          dates={dates}
          standalone={Boolean(planning)}
          onStandalone={() => setStandalone(true)}
        />
        {error && (
          <p className="quick-add-error" role="alert">
            {error}
          </p>
        )}
        <footer className="quick-add-footer">
          <ProjectPicker
            catalog={catalog}
            projectId={draft.projectId}
            sectionId={draft.sectionId}
            disabled={saving}
            open={open === 'project'}
            onOpenChange={change('project')}
            onChange={(projectId, sectionId) => patch({ projectId, sectionId, parentId: '' })}
          />
          <span className="spacer" role="status" aria-live="polite">
            {added > 0 && !draft.title ? `${added} added` : ''}
          </span>
          <QuickAddSend ready={!saving && Boolean(draft.title.trim())} onMore={() => void more()} />
        </footer>
      </form>
    </Dialog>
  );
}

/** Adds what was typed; an add whose answer was lost, also before the sheet was closed (`lost`), is not done twice. */
function useQuickAdd(onSave: SaveProps['onSave'], lost: KeptDraft['lost']) {
  const retried = useRetriedWrite<TaskForm, Task>(lost);
  return {
    lost: retried.lost,
    add: (typed: TaskForm) =>
      retried.write(typed, undefined, (form, original, requestId) =>
        onSave(form.draft, original, requestId, formPlanning(form, original)),
      ),
  };
}

/** More options, then the round Add button. */
function QuickAddSend({ ready, onMore }: { ready: boolean; onMore: () => void }) {
  return (
    <>
      <button type="button" className="icon-button quick-add-more" aria-label="More options" onClick={onMore}>
        <Maximize2 size={17} />
      </button>
      <button className="quick-add-send" aria-label="Add task" disabled={!ready}>
        <ArrowUp size={20} strokeWidth={2.4} />
      </button>
    </>
  );
}

/** The everyday properties as a row of chips: date (with its text field), priority and labels. */
function QuickAddChips({
  draft,
  catalog,
  saving,
  open,
  change,
  patch,
  dates,
  standalone,
  onStandalone,
}: {
  draft: TaskDraft;
  catalog: Catalog;
  saving: boolean;
  open: Property | null;
  change: (property: Property) => (next: boolean) => void;
  patch: (values: Partial<TaskDraft>) => void;
  dates: TypedDates;
  /** Whether the task keeps a time; `onStandalone` makes it one that does. */
  standalone: boolean;
  onStandalone: () => void;
}) {
  const [dateText, setDateText] = useState('');
  const zone = draft.dueTimezone || catalog.timeZone;
  const time = scheduledTime(draft.dueDatetime, zone);
  function close() {
    setDateText('');
    change('date')(false);
  }
  const { typedTime, setDropped } = useTypedTime(draft.dueDate, standalone, (clock) => {
    patch(clock);
    onStandalone();
    close();
  });
  return (
    <div className="quick-add-chips">
      <SchedulePicker
        label="Date"
        open={open === 'date'}
        onOpenChange={change('date')}
        value={draft.dueDate}
        disabled={saving}
        timeZone={catalog.timeZone}
        onChange={async (dueDate) => {
          const schedule = await scheduledDate(dueDate, time, zone);
          patch({ ...schedule, ...(!dueDate && { recurrence: '' }) });
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={async () => {
          const { values, dropped } = await typedSchedule(dateText, catalog.timeZone, standalone);
          patch(values);
          setDropped(dropped);
          // The picker stays while it says that the time is not kept.
          if (!dropped) close();
          return !dropped;
        }}
        takeTyped={dates.date}
        typedTime={typedTime}
        time={time}
        recurrence={draft.recurrence}
        onRecurrenceChange={(recurrence) => patch({ recurrence })}
      />
      <PriorityPicker
        value={draft.priority}
        disabled={saving}
        open={open === 'priority'}
        onOpenChange={change('priority')}
        onChange={(priority) => patch({ priority })}
      />
      <LabelPicker
        labels={catalog.labels}
        selectedIds={draft.labelIds}
        onChange={(labelIds) => patch({ labelIds })}
        disabled={saving}
        open={open === 'labels'}
        onOpenChange={change('labels')}
      />
    </div>
  );
}
