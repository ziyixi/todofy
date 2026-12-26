import {
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { Check, Trash2 } from 'lucide-react';
import type { Task, TaskDraft } from '../api';
import { describeError, ReadAgain } from '../api';
import { Dialog } from './Dialog';
import { TaskDialogHeading, TaskDialogMore } from './TaskDialogHeader';
import { ConfirmCard } from './ConfirmCard';
import { TaskFields } from './TaskFields';
import { TaskChildren } from './TaskChildren';
import { TaskPlanningFields } from './TaskPlanningFields';
import { TaskDependencyFields } from './TaskDependencyFields';
import { useTaskPlanning } from '../useTaskPlanning';
import { draftTimezone, useTaskSave, type SaveProps, type Work } from '../useTaskSave';
import { useChildDraft } from '../useChildDraft';
import { planningChanges, planningDraft, type PlanningDraft } from '../task-planning';
import { newDraft, taskDraft, worthKeeping } from '../task-draft';
import { typedSchedule } from '../task-date-actions';
import { scheduledDate, scheduledTime } from '../task-schedule';
import { useFormState, useTypedDates } from '../useTypedDates';
import { useTypedTime } from '../useTypedTime';
import { useUnloadQuestion } from '../useUnsaved';
import { GoalPicker } from './GoalPicker';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { PASTE_MAX, pastedTitles } from '../pasted-tasks';
import './color-detail.css';
import './task-dialog.css';

/** Ctrl or Cmd+Enter in any field submits the form, as the Save button does. */
function submitOnModEnter(event: KeyboardEvent<HTMLFormElement>) {
  if (
    event.key === 'Enter' &&
    (event.metaKey || event.ctrlKey) &&
    !event.nativeEvent.isComposing &&
    event.keyCode !== 229
  ) {
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
}

type SetDraft = Dispatch<SetStateAction<TaskDraft>>;

interface TaskDialogProps extends SaveProps {
  defaults?: Partial<TaskDraft>;
  /** The title of `defaults.keyResultId`, which the goal picker shows. */
  goalTitle?: string;
  onDelete: (task: Task) => Promise<void>;
  onOpen: (id: string) => void;
  /** Back to the task this one was opened from, when there is one. */
  onBack?: () => void;
  /** More actions: a copy of the saved task, and its link on the clipboard. */
  onDuplicate?: (task: Task) => void;
  onCopyLink?: (task: Task) => void;
  /** What one of these or Plan for today said, over the dialog. */
  notice?: ReactNode;
  onComplete: (task: Task) => Promise<string | undefined>;
  /** Puts a step into today's Focus. */
  onDoToday: (task: Task) => void;
  /** A write the dialog sent itself (a child, a step, a dependency): the host reads again. */
  onChildAdded: () => void;
  /**
   * New tasks from pasted lines, each with this form's other values and its own stable request ID. Without it, a
   * paste of several lines is an ordinary paste.
   */
  onSaveMany?: (
    drafts: { draft: TaskDraft; requestId: string }[],
    planning: ReturnType<typeof planningChanges>,
  ) => Promise<void>;
}

/**
 * The draft's date and time. A typed date is previewed by the server and fills the date, the repeat and, for an
 * executable task, the time; a picked time is placed in the draft's zone.
 */
function useTaskSchedule({
  draft,
  setDraft,
  executable,
  onStandalone,
  timeZone,
  work,
}: {
  draft: TaskDraft;
  setDraft: SetDraft;
  executable: boolean;
  /** Makes the draft Standalone, so that it keeps a typed time. */
  onStandalone: () => void;
  timeZone: string;
  work: Work;
}) {
  const { setBusy, setError } = work;
  const [preview, setPreview] = useState('');
  const { typedTime, setDropped } = useTypedTime(draft.dueDate, executable, (clock) => {
    setDraft((current) => ({ ...current, ...clock }));
    onStandalone();
  });
  const [dateText, setText] = useState('');
  function setDateText(text: string) {
    setText(text);
    setPreview('');
  }
  async function previewDate() {
    setPreview('');
    const { values, dropped } = await typedSchedule(dateText, timeZone, executable);
    setDraft((current) => ({ ...current, ...values }));
    setDropped(dropped);
    setPreview(`Next: ${values.dueDate}`);
    return !dropped;
  }
  const placing = useRef(0);
  /** Hours and minutes can each send a time: the last one counts, whichever answer arrives last. */
  async function setSchedule(date: string, time: string) {
    const turn = ++placing.current;
    if (!date || !time || !executable) {
      setBusy(false);
      setDraft((current) => ({
        ...current,
        dueDate: date,
        dueDatetime: '',
        dueTimezone: '',
      }));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await scheduledDate(date, time, draft.dueTimezone || timeZone);
      if (turn !== placing.current) return;
      setDraft((current) => ({
        ...current,
        dueDate: result.dueDate,
        dueDatetime: result.dueDatetime,
        dueTimezone: result.dueTimezone,
      }));
    } catch (reason) {
      if (turn === placing.current) setError(describeError(reason));
    } finally {
      if (turn === placing.current) setBusy(false);
    }
  }
  const setDate = (value: string) =>
    setSchedule(value, executable ? scheduledTime(draft.dueDatetime, draft.dueTimezone || timeZone) : '');
  const setTime = (value: string) => setSchedule(draft.dueDate, value);
  return { preview, setPreview, dateText, setDateText, previewDate, typedTime, setDate, setTime };
}

/**
 * Lines pasted into a new task's name wait for the owner's choice: one task per line, after one for a name that was
 * typed before them, each with this form's other values and its own request ID kept for a retry, or the lines joined
 * into one name.
 */
function usePastedTitles({
  creating,
  onSaveMany,
  draft,
  planning,
  timeZone,
  work,
  patch,
  onClose,
}: {
  creating: boolean;
  onSaveMany: TaskDialogProps['onSaveMany'];
  draft: TaskDraft;
  planning: PlanningDraft;
  timeZone: string;
  work: Work;
  patch: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void;
  onClose: () => void;
}) {
  const { busy, setBusy, setError } = work;
  const [lines, setLines] = useState<{ title: string; requestId: string }[]>();
  const [nameId, setNameId] = useState('');
  const name = draft.title.trim();
  const pasted = lines && (name ? [{ title: name, requestId: nameId }, ...lines] : lines);
  function pasteTitles(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!creating || !onSaveMany) return;
    const titles = pastedTitles(event.clipboardData.getData('text/plain'));
    if (titles.length < 2) return;
    event.preventDefault();
    if (titles.length > PASTE_MAX) {
      setError(`Paste at most ${PASTE_MAX} lines at once.`);
      return;
    }
    setError('');
    setNameId(crypto.randomUUID());
    setLines(titles.map((title) => ({ title, requestId: crypto.randomUUID() })));
  }
  async function addPasted() {
    if (!pasted || !onSaveMany || busy) return;
    setBusy(true);
    setError('');
    try {
      await onSaveMany(
        pasted.map(({ title, requestId }) => ({
          requestId,
          draft: { ...draft, title, dueTimezone: draftTimezone(draft, timeZone) },
        })),
        planningChanges(planning, planningDraft(undefined)),
      );
      onClose();
    } catch (reason) {
      setError(describeError(reason));
      setBusy(false);
    }
  }
  function pasteAsOne() {
    if (!pasted) return;
    patch('title', pasted.map((line) => line.title).join(' '));
    setLines(undefined);
  }
  return { count: pasted?.length ?? 0, named: Boolean(name), pasteTitles, addPasted, pasteAsOne };
}

/** Complete (which saves the form's changes first) and Delete: each closes the dialog, or shows why it could not. */
function useTaskEnd({
  currentTask,
  saving,
  work,
  props,
}: {
  currentTask: Task | undefined;
  saving: Pick<ReturnType<typeof useTaskSave>, 'typed' | 'takeTyped' | 'unsaved' | 'write' | 'readAgain'>;
  work: Work;
  props: Pick<TaskDialogProps, 'onComplete' | 'onDelete' | 'onClose'>;
}) {
  const { busy, setBusy, setError } = work;
  const { onComplete, onDelete, onClose } = props;
  async function finish() {
    if (!currentTask || busy || (saving.typed() && !(await saving.takeTyped()))) return;
    const task = saving.unsaved() ? (await saving.write())?.saved : currentTask;
    if (!task) return;
    setBusy(true);
    setError('');
    try {
      const message = await onComplete(task);
      if (!message) return onClose();
      setError(message);
      // It may have changed elsewhere: the next try goes over what it is now.
      await saving.readAgain(task);
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!currentTask || busy) return;
    setBusy(true);
    setError('');
    try {
      await onDelete(currentTask);
      onClose();
    } catch (reason) {
      setError(reason instanceof ReadAgain ? await saving.readAgain(currentTask) : describeError(reason));
      setBusy(false);
    }
  }
  return { finish, remove };
}

/** The dialog's drafts and writes. */
function useTaskDialog(props: TaskDialogProps) {
  const { task, catalog, defaults, kept, onClose, onSaveMany } = props;
  const [currentTask, setCurrentTask] = useState(task);
  const [goalTitle, setGoalTitle] = useState(task?.keyResultTitle ?? props.goalTitle ?? kept?.goalTitle ?? '');
  const [draft, setDraft, latestDraft] = useFormState<TaskDraft>(() =>
    task ? taskDraft(task) : newDraft({ ...kept?.draft, ...defaults }),
  );
  const planning = useTaskPlanning(task, kept?.planning);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // A child was added, finished, moved or deleted here, so the opened task's child count is out of date.
  const [childrenChanged, setChildrenChanged] = useState(false);
  const work = { busy, setBusy, setError };
  const child = useChildDraft();
  const dates = useTypedDates();
  const patch = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const saving = useTaskSave({
    props,
    currentTask,
    setCurrentTask,
    goalTitle,
    setGoalTitle,
    draft,
    setDraft,
    latestDraft,
    planning,
    work,
    dates,
    child,
  });
  const isStep = draft.kind === 'step';
  const executable = isStep || planning.draft.singleAction;
  const schedule = useTaskSchedule({
    draft,
    setDraft,
    executable,
    onStandalone: () => planning.setExecution('standalone', currentTask),
    timeZone: catalog.timeZone,
    work,
  });
  const paste = usePastedTitles({
    creating: !task,
    onSaveMany,
    draft,
    planning: planning.draft,
    timeZone: catalog.timeZone,
    work,
    patch,
    onClose,
  });
  const { finish, remove } = useTaskEnd({ currentTask, saving, work, props });
  return {
    currentTask,
    setCurrentTask,
    // A create closes once saved; keep its form compact until then.
    displayTask: task ? currentTask : undefined,
    goalTitle,
    setGoalTitle,
    draft,
    setDraft,
    patch,
    planning,
    busy,
    setBusy,
    error,
    setError,
    isStep,
    executable,
    ...saving,
    schedule,
    dates,
    child,
    paste,
    finish,
    remove,
    childrenChanged,
    setChildrenChanged,
  };
}

type DialogState = ReturnType<typeof useTaskDialog>;

/** The planning fields with the goal picker, or for a Step the goal it inherits from its parent. */
function PlanningSection({ dialog, onClose }: { dialog: DialogState; onClose: () => void }) {
  const { isStep, currentTask, planning, draft, goalTitle, busy, patch, setGoalTitle } = dialog;
  if (!isStep)
    return (
      <TaskPlanningFields
        value={planning.draft}
        recurring={Boolean(draft.recurrence.trim())}
        onChange={planning.patch}
        onExecutionChange={(mode) => planning.setExecution(mode, currentTask)}
        disabled={busy || Boolean(currentTask?.completed)}
        effort={draft.effort}
        onEffortChange={(effort) => patch('effort', effort)}
        goal={
          <GoalPicker
            value={draft.keyResultId ?? ''}
            title={goalTitle}
            placeholder="None"
            onOpenGoal={onClose}
            disabled={busy || Boolean(currentTask?.completed)}
            onChange={(id, title) => {
              patch('keyResultId', id);
              setGoalTitle(title);
            }}
          />
        }
      />
    );
  if (!currentTask?.effectiveKeyResultId) return null;
  return (
    <p className="task-inherited-goal">
      Goal from parent:
      <a href={`#/goals/${encodeURIComponent(currentTask.effectiveKeyResultId)}`} onClick={onClose}>
        {currentTask.keyResultTitle || 'Linked goal'}
      </a>
    </p>
  );
}

/** A saved task's children (a Step has none) and its dependencies. */
function RelatedSections({ task, dialog, props }: { task: Task; dialog: DialogState; props: TaskDialogProps }) {
  const { isStep, child, busy, setBusy, setError, setCurrentTask, setChildrenChanged, readAgain } = dialog;
  const { catalog, onChildAdded, onOpen, onDelete, onComplete, onDoToday } = props;
  return (
    <>
      {!isStep && (
        <TaskChildren
          task={task}
          timeZone={catalog.timeZone}
          draft={child}
          busy={busy}
          onBusy={setBusy}
          onError={setError}
          onChanged={() => {
            setChildrenChanged(true);
            onChildAdded();
          }}
          onOpen={onOpen}
          onDelete={onDelete}
          onComplete={onComplete}
          onDoToday={onDoToday}
        />
      )}
      <TaskDependencyFields
        task={task}
        busy={busy}
        onOpen={onOpen}
        onSaved={(saved) => {
          // A dependency write is a write of this task: its etag changes, and the drafts stay.
          setCurrentTask(saved);
          onChildAdded();
        }}
        onChangedElsewhere={() => readAgain(task)}
      />
    </>
  );
}

// ui: task.details/step
/** The task's fields, with its planning, children and dependencies below them. */
function DialogFields({ dialog, props }: { dialog: DialogState; props: TaskDialogProps }) {
  const { displayTask, draft, busy, schedule, paste, planning } = dialog;
  return (
    <TaskFields
      task={displayTask}
      draft={draft}
      catalog={props.catalog}
      busy={busy}
      dateText={schedule.dateText}
      preview={schedule.preview}
      typedTime={schedule.typedTime}
      patch={dialog.patch}
      onDescriptionDone={dialog.save}
      onTitleEnter={() => void dialog.save()}
      setDraft={dialog.setDraft}
      setDateText={schedule.setDateText}
      setPreview={schedule.setPreview}
      previewDate={schedule.previewDate}
      dates={dialog.dates}
      setDate={schedule.setDate}
      setTime={schedule.setTime}
      finish={dialog.finish}
      onTitlePaste={paste.pasteTitles}
      isStep={dialog.isStep && Boolean(displayTask)}
      executable={dialog.executable}
      leadDays={planning.draft.leadDays}
      onLeadChange={(value) => planning.patch('leadDays', value)}
    >
      <PlanningSection dialog={dialog} onClose={props.onClose} />
      {displayTask && <RelatedSections task={displayTask} dialog={dialog} props={props} />}
    </TaskFields>
  );
}

/** The way out beside Save: a new task's Cancel and a changed one's Discard changes give up what the form holds. */
function closeLabel(dialog: DialogState, creating: boolean) {
  if (creating) return 'Cancel';
  return dialog.changed ? 'Discard changes' : 'Close';
}

function saveLabel(busy: boolean, saveComplete: boolean, existing: boolean): ReactNode {
  if (busy) return 'Saving…';
  if (saveComplete)
    return (
      <>
        <Check size={14} />
        Saved
      </>
    );
  return existing ? 'Save changes' : 'Add task';
}

/** Delete (for a saved task), the save status (for screen readers) or how many tasks were added, Close and Save. */
function DialogFooter({
  dialog,
  creating,
  onAskDelete,
  onClose,
}: {
  dialog: DialogState;
  creating: boolean;
  onAskDelete: () => void;
  onClose: () => void;
}) {
  const { displayTask, currentTask, busy, saveComplete, added, draft } = dialog;
  return (
    <footer className="dialog-footer">
      {displayTask && (
        <button type="button" className="text-button danger" disabled={busy} onClick={onAskDelete}>
          <Trash2 size={15} />
          Delete
        </button>
      )}
      <span className="spacer task-save-status" role="status" aria-live="polite">
        {added > 0 ? `${added} added` : <span className="visually-hidden">{saveComplete ? 'Saved' : ''}</span>}
      </span>
      <button type="button" className="secondary-button" onClick={onClose}>
        {closeLabel(dialog, creating)}
      </button>
      <button
        className="primary-button task-save-button"
        aria-label={currentTask ? 'Save changes' : undefined}
        disabled={busy || !draft.title.trim()}
      >
        {saveLabel(busy, saveComplete, Boolean(currentTask))}
      </button>
    </footer>
  );
}

/** Asks whether pasted lines become one task each or one name. */
function PasteConfirm({
  count,
  named,
  busy,
  onPasteAsOne,
  onAdd,
}: {
  count: number;
  /** The first of them is the name typed before the paste. */
  named: boolean;
  busy: boolean;
  onPasteAsOne: () => void;
  onAdd: () => void;
}) {
  return (
    <div className="paste-confirm" role="alert">
      <p>
        Add {count} tasks, one for {named && 'the name and '}each pasted line? Each gets this form&apos;s project, date,
        labels and priority.
      </p>
      <button type="button" className="secondary-button" disabled={busy} onClick={onPasteAsOne}>
        Paste as one
      </button>
      <button type="button" className="primary-button" disabled={busy} onClick={onAdd}>
        Add {count} tasks
      </button>
    </div>
  );
}

/** What goes with the task when it is deleted, which Undo would not all bring back, or more than its name says. */
function deletedWith(branch: boolean, changed: boolean) {
  if (branch) return ' and its subtasks will be deleted.';
  return changed ? ' will be deleted, with the changes you have not saved.' : ' will be deleted.';
}

/**
 * Asks before deleting, as a row's Delete and the Mac do: the small confirm card with the question, the task in its
 * body, then Cancel and Delete; the buttons carry the confirmation's keys.
 */
function DeleteConfirm({
  title,
  loss,
  isStep,
  busy,
  error,
  confirmButton,
  onKeyDown,
  onKeep,
  onRemove,
}: {
  title: string;
  loss: string;
  isStep: boolean;
  busy: boolean;
  error: string;
  confirmButton: RefObject<HTMLButtonElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onKeep: () => void;
  onRemove: () => void;
}) {
  return (
    // surface: confirm.delete-task
    <ConfirmCard
      title={isStep ? 'Delete step?' : 'Delete task?'}
      remove={isStep ? 'Delete step' : 'Delete task'}
      busy={busy}
      error={error}
      keys={{ confirmButton, onKeyDown }}
      onKeep={onKeep}
      onRemove={onRemove}
    >
      “{title}”{loss}
    </ConfirmCard>
  );
}

/** The dialog's look: a saved task's or step's details, or a new task in the same two columns. */
function dialogClass(saved: boolean, isStep: boolean) {
  if (!saved) return 'task-dialog task-detail-dialog new-task-dialog';
  return `task-dialog task-detail-dialog${isStep ? ' step-detail-dialog' : ''}`;
}

// feature: task.details
export function TaskDialog(host: TaskDialogProps) {
  const { task, onClose } = host;
  const dialog = useTaskDialog(host);
  // Closing, Back and opening another task save what this one's form holds first.
  const props: TaskDialogProps = {
    ...host,
    onClose: () => void dialog.leave(onClose),
    onBack: host.onBack && (() => void dialog.leave(() => host.onBack?.())),
    onOpen: (id) => void dialog.leave(() => host.onOpen(id)),
  };
  const { busy, error, displayTask, isStep, paste, draft } = dialog;
  useUnloadQuestion(() => dialog.changed || (!task && worthKeeping(draft)));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { confirmButton, onKeyDown: confirmKeys } = useDeleteConfirmation(confirmDelete, busy, () =>
    setConfirmDelete(false),
  );
  const branch = dialog.childrenChanged || Boolean(displayTask?.childCount);
  /** Asks first when children or unsaved changes would go too; anything else the notice's Undo brings back. */
  function askDelete() {
    if (branch || dialog.changed) setConfirmDelete(true);
    else void dialog.remove();
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    void dialog.saveAndClose();
  }
  return (
    // surface: task.details, step.details, new.task
    <Dialog
      title={displayTask ? (isStep ? 'Step details' : 'Task details') : 'Add task'}
      onClose={props.onClose}
      className={dialogClass(Boolean(displayTask), isStep)}
      heading={
        <TaskDialogHeading
          task={displayTask}
          draft={draft}
          catalog={props.catalog}
          onOpen={props.onOpen}
          onBack={props.onBack}
        />
      }
      actions={
        displayTask && (
          <TaskDialogMore
            isStep={isStep}
            onDuplicate={props.onDuplicate && (() => props.onDuplicate?.(displayTask))}
            onCopyLink={props.onCopyLink && (() => props.onCopyLink?.(displayTask))}
            onDelete={askDelete}
          />
        )
      }
    >
      {error && !confirmDelete && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Ctrl or Cmd+Enter in any of the form's fields submits it; the fields stay the interactive elements. */}
      <form onSubmit={submit} onKeyDown={submitOnModEnter}>
        <DialogFields dialog={dialog} props={props} />
        <DialogFooter dialog={dialog} creating={!task} onAskDelete={askDelete} onClose={onClose} />
      </form>
      {paste.count > 0 && (
        <PasteConfirm
          count={paste.count}
          named={paste.named}
          busy={busy}
          onPasteAsOne={paste.pasteAsOne}
          onAdd={() => void paste.addPasted()}
        />
      )}
      {confirmDelete && displayTask && (
        <DeleteConfirm
          title={displayTask.title}
          loss={deletedWith(branch, dialog.changed)}
          isStep={isStep}
          busy={busy}
          error={error}
          confirmButton={confirmButton}
          onKeyDown={confirmKeys}
          onKeep={() => setConfirmDelete(false)}
          onRemove={() => void dialog.remove()}
        />
      )}
      {host.notice}
    </Dialog>
  );
}
