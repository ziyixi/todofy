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
import { Dialog as KitDialog } from '@ziyixi/ui-kit';
import type { Catalog, Task, TaskDraft } from '../api';
import { api, describeError } from '../api';
import { Dialog } from './Dialog';
import { TaskDialogHeading, TaskDialogMore } from './TaskDialogHeader';
import { DeleteChoice } from './DeleteChoice';
import { TaskFields } from './TaskFields';
import { TaskChildren } from './TaskChildren';
import { TaskPlanningFields } from './TaskPlanningFields';
import { TaskDependencyFields } from './TaskDependencyFields';
import { useTaskPlanning } from '../useTaskPlanning';
import { planningChanges, planningDraft, type PlanningDraft } from '../task-planning';
import { scheduledDate, scheduledTime } from '../task-schedule';
import { GoalPicker } from './GoalPicker';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { PASTE_MAX, pastedTitles } from '../pasted-tasks';
import './color-detail.css';
import './task-dialog.css';

/** A new task's form before its defaults: no project, priority 4, no date. */
const BLANK_DRAFT: TaskDraft = {
  title: '',
  description: '',
  projectId: '',
  sectionId: '',
  parentId: '',
  labelIds: [],
  priority: 4,
  dueDate: '',
  dueDatetime: '',
  dueTimezone: '',
  deadline: '',
  durationMinutes: 0,
  recurrence: '',
  kind: 'task',
  effort: '',
};

function taskDraft(task?: Task, defaults?: Partial<TaskDraft>): TaskDraft {
  if (!task) return { ...BLANK_DRAFT, labelIds: [], keyResultId: '', ...defaults };
  return {
    title: task.title,
    description: task.description,
    projectId: task.projectId,
    sectionId: task.sectionId,
    parentId: task.parentId,
    labelIds: task.labelIds,
    priority: task.priority,
    dueDate: task.dueDate,
    dueDatetime: task.dueDatetime,
    dueTimezone: task.dueTimezone || '',
    deadline: task.deadline,
    durationMinutes: task.durationMinutes,
    recurrence: task.recurrence,
    kind: task.kind || 'task',
    effort: task.effort || '',
    ...(task.kind !== 'step' && { keyResultId: task.keyResultId }),
    ...defaults,
  };
}

/** The zone a timed draft is saved in: its own, or the catalog's; an all-day draft has none. */
function draftTimezone(draft: TaskDraft, timeZone: string) {
  return draft.dueDatetime ? draft.dueTimezone || timeZone : '';
}

/** Ctrl or Cmd+Enter in any field submits the form, as the Save button does. */
function submitOnModEnter(event: KeyboardEvent<HTMLFormElement>) {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
}

type SetDraft = Dispatch<SetStateAction<TaskDraft>>;
type Planning = ReturnType<typeof useTaskPlanning>;

/** The dialog's busy flag and error line, which every write shares. */
interface Work {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (message: string) => void;
}

interface TaskDialogProps {
  task?: Task;
  catalog: Catalog;
  defaults?: Partial<TaskDraft>;
  /** The title of `defaults.keyResultId`, which the goal picker shows. */
  goalTitle?: string;
  onClose: () => void;
  /** Return to the previous view after an explicit Save has succeeded. */
  onSaveComplete?: () => void | Promise<void>;
  /** One write of the task, after which the host reads the list, the catalog and Plan again. */
  onSave: (
    draft: TaskDraft,
    original?: Task,
    requestId?: string,
    planning?: ReturnType<typeof planningChanges>,
  ) => Promise<Task>;
  onDelete: (task: Task) => Promise<void>;
  onOpen: (id: string) => void;
  /** Back to the task this one was opened from, when there is one. */
  onBack?: () => void;
  /** More actions: a copy of the saved task, and its link on the clipboard. */
  onDuplicate?: (task: Task) => void;
  onCopyLink?: (task: Task) => void;
  onComplete: (task: Task) => Promise<string | undefined>;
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
  timeZone,
  work,
}: {
  draft: TaskDraft;
  setDraft: SetDraft;
  executable: boolean;
  timeZone: string;
  work: Work;
}) {
  const { setBusy, setError } = work;
  const [preview, setPreview] = useState('');
  const [dateText, setDateText] = useState('');
  async function previewDate() {
    if (!dateText.trim()) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.previewDate({
        text: dateText,
        timeZone,
      });
      setDraft((current) => ({
        ...current,
        dueDate: result.dueDate,
        dueDatetime: executable ? result.dueDatetime : '',
        dueTimezone: executable ? result.dueTimezone : '',
        recurrence: result.recurrence,
      }));
      setPreview(`Next: ${result.dueDate}`);
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  async function setSchedule(date: string, time: string) {
    if (!date || !time || !executable) {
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
      setDraft((current) => ({
        ...current,
        dueDate: result.dueDate,
        dueDatetime: result.dueDatetime,
        dueTimezone: result.dueTimezone,
      }));
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  const setDate = (value: string) =>
    setSchedule(value, executable ? scheduledTime(draft.dueDatetime, draft.dueTimezone || timeZone) : '');
  const setTime = (value: string) => setSchedule(draft.dueDate, value);
  return { preview, setPreview, dateText, setDateText, previewDate, setDate, setTime };
}

/**
 * Lines pasted into a new task's name wait for the owner's choice: one task per line, each with this form's other
 * values and its own request ID kept for a retry, or the lines joined into one name.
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
  const [pasted, setPasted] = useState<{ title: string; requestId: string }[]>();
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
    setPasted(titles.map((title) => ({ title, requestId: crypto.randomUUID() })));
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
    patch('title', [draft.title.trim(), ...pasted.map((line) => line.title)].filter(Boolean).join(' ').slice(0, 500));
    setPasted(undefined);
  }
  return { pasted, pasteTitles, addPasted, pasteAsOne };
}

/**
 * Save writes content and planning as one write of the task, under its etag and a request ID kept until it
 * succeeds. A create closes once saved; Save from the form closes after a save, or at once when nothing changed
 * since the last one; a save from a property keeps the dialog open and shows Saved until the draft changes.
 */
function useTaskSave({
  props,
  currentTask,
  setCurrentTask,
  setGoalTitle,
  draft,
  setDraft,
  planning,
  work,
}: {
  props: TaskDialogProps;
  currentTask: Task | undefined;
  setCurrentTask: (task: Task) => void;
  setGoalTitle: (title: string) => void;
  draft: TaskDraft;
  setDraft: SetDraft;
  planning: Planning;
  work: Work;
}) {
  const { task, catalog, onClose, onSave } = props;
  const onSaveComplete: () => void | Promise<void> = props.onSaveComplete ?? onClose;
  const { busy, setBusy, setError } = work;
  const [savedDraft, setSavedDraft] = useState<{
    content: TaskDraft;
    planning: ReturnType<typeof planningDraft>;
  }>();
  // Track draft changes so viewing a property keeps the save confirmation.
  const saveComplete = savedDraft?.content === draft && savedDraft?.planning === planning.draft;
  const saveRequestId = useRef(crypto.randomUUID());
  async function save(closeAfterSave = false) {
    if (!draft.title.trim() || busy) return false;
    setBusy(true);
    setSavedDraft(undefined);
    setError('');
    try {
      if (closeAfterSave && saveComplete) {
        await onSaveComplete();
        return true;
      }
      // Content and planning are one write of the task, under its etag.
      const saved = await onSave(
        { ...draft, title: draft.title.trim(), dueTimezone: draftTimezone(draft, catalog.timeZone) },
        currentTask,
        saveRequestId.current,
        planningChanges(planning.draft, planningDraft(currentTask)),
      );
      setCurrentTask(saved);
      setGoalTitle(saved.keyResultTitle);
      const content = taskDraft(saved);
      const nextPlanning = planningDraft(saved);
      setDraft(content);
      planning.setDraft(nextPlanning);
      saveRequestId.current = crypto.randomUUID();
      if (!task) onClose();
      else if (closeAfterSave) await onSaveComplete();
      else setSavedDraft({ content, planning: nextPlanning });
      return true;
    } catch (reason) {
      setError(describeError(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { save, saveComplete };
}

/** Complete and Delete: each closes the dialog once done, or shows why it could not. */
function useTaskEnd({
  currentTask,
  work,
  props,
}: {
  currentTask: Task | undefined;
  work: Work;
  props: Pick<TaskDialogProps, 'onComplete' | 'onDelete' | 'onClose'>;
}) {
  const { busy, setBusy, setError } = work;
  const { onComplete, onDelete, onClose } = props;
  async function finish() {
    if (!currentTask) return;
    setBusy(true);
    setError('');
    try {
      const message = await onComplete(currentTask);
      if (message) setError(message);
      else onClose();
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
      setError(describeError(reason));
      setBusy(false);
    }
  }
  return { finish, remove };
}

/** The dialog's drafts and writes. */
function useTaskDialog(props: TaskDialogProps) {
  const { task, catalog, defaults, goalTitle: defaultGoalTitle = '', onClose, onSaveMany } = props;
  const [currentTask, setCurrentTask] = useState(task);
  const [goalTitle, setGoalTitle] = useState(task?.keyResultTitle ?? defaultGoalTitle);
  const [draft, setDraft] = useState<TaskDraft>(() => taskDraft(task, defaults));
  const planning = useTaskPlanning(task);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const work = { busy, setBusy, setError };
  const patch = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const { save, saveComplete } = useTaskSave({
    props,
    currentTask,
    setCurrentTask,
    setGoalTitle,
    draft,
    setDraft,
    planning,
    work,
  });
  const isStep = draft.kind === 'step';
  const executable = isStep || planning.draft.singleAction;
  const schedule = useTaskSchedule({ draft, setDraft, executable, timeZone: catalog.timeZone, work });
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
  const { finish, remove } = useTaskEnd({ currentTask, work, props });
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
    save,
    saveComplete,
    schedule,
    paste,
    finish,
    remove,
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
  const { isStep, busy, setBusy, setError, setCurrentTask } = dialog;
  const { catalog, onChildAdded, onOpen, onDelete, onComplete } = props;
  return (
    <>
      {!isStep && (
        <TaskChildren
          task={task}
          timeZone={catalog.timeZone}
          busy={busy}
          onBusy={setBusy}
          onError={setError}
          onChanged={onChildAdded}
          onOpen={onOpen}
          onDelete={onDelete}
          onComplete={onComplete}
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
      patch={dialog.patch}
      onDescriptionDone={dialog.save}
      setDraft={dialog.setDraft}
      setDateText={schedule.setDateText}
      setPreview={schedule.setPreview}
      previewDate={schedule.previewDate}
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

/** Delete (for a saved task), the save status for screen readers, Close or Cancel, and Save. */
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
  const { displayTask, currentTask, busy, saveComplete, draft } = dialog;
  return (
    <footer className="dialog-footer">
      {displayTask && (
        <button type="button" className="text-button danger" disabled={busy} onClick={onAskDelete}>
          <Trash2 size={15} />
          Delete
        </button>
      )}
      <span className="spacer task-save-status" role="status" aria-live="polite">
        <span className="visually-hidden">{saveComplete ? 'Saved' : ''}</span>
      </span>
      <button type="button" className="secondary-button" onClick={onClose}>
        {creating ? 'Cancel' : 'Close'}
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
  busy,
  onPasteAsOne,
  onAdd,
}: {
  count: number;
  busy: boolean;
  onPasteAsOne: () => void;
  onAdd: () => void;
}) {
  return (
    <div className="paste-confirm" role="alert">
      <p>Add {count} tasks, one for each pasted line? Each gets this form&apos;s project, date, labels and priority.</p>
      <button type="button" className="secondary-button" disabled={busy} onClick={onPasteAsOne}>
        Paste as one
      </button>
      <button type="button" className="primary-button" disabled={busy} onClick={onAdd}>
        Add {count} tasks
      </button>
    </div>
  );
}

/**
 * Asks before deleting, as a row's Delete and the Mac do: the small confirm card with the question, the task in its
 * body, then Cancel and Delete; the buttons carry the confirmation's keys.
 */
function DeleteConfirm({
  title,
  isStep,
  busy,
  error,
  confirmButton,
  onKeyDown,
  onKeep,
  onRemove,
}: {
  title: string;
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
    <KitDialog
      open
      variant="confirm"
      hideClose
      title={isStep ? 'Delete step?' : 'Delete task?'}
      onClose={onKeep}
      footer={
        <DeleteChoice
          keep="Cancel"
          remove={isStep ? 'Delete step' : 'Delete task'}
          keepClass="secondary-button"
          removeClass="danger-button"
          disabled={busy}
          confirmButton={confirmButton}
          onKeyDown={onKeyDown}
          onKeep={onKeep}
          onRemove={onRemove}
        />
      }
    >
      <p className="task-delete-copy">
        “{title}”{isStep ? ' will be deleted.' : ' and its subtasks will be deleted.'}
      </p>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
    </KitDialog>
  );
}

/** The dialog's look: a saved task's or step's details, or a new task in the same two columns. */
function dialogClass(saved: boolean, isStep: boolean) {
  if (!saved) return 'task-dialog task-detail-dialog new-task-dialog';
  return `task-dialog task-detail-dialog${isStep ? ' step-detail-dialog' : ''}`;
}

// feature: task.details
export function TaskDialog(props: TaskDialogProps) {
  const { task, onClose } = props;
  const dialog = useTaskDialog(props);
  const { busy, error, displayTask, isStep, paste, draft } = dialog;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { confirmButton, onKeyDown: confirmKeys } = useDeleteConfirmation(confirmDelete, busy, () =>
    setConfirmDelete(false),
  );
  function submit(event: FormEvent) {
    event.preventDefault();
    void dialog.save(true);
  }
  return (
    // surface: task.details, step.details, new.task
    <Dialog
      title={displayTask ? (isStep ? 'Step details' : 'Task details') : 'Add task'}
      onClose={onClose}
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
            onDelete={() => setConfirmDelete(true)}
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
        <DialogFooter dialog={dialog} creating={!task} onAskDelete={() => setConfirmDelete(true)} onClose={onClose} />
      </form>
      {paste.pasted && (
        <PasteConfirm
          count={paste.pasted.length}
          busy={busy}
          onPasteAsOne={paste.pasteAsOne}
          onAdd={() => void paste.addPasted()}
        />
      )}
      {confirmDelete && displayTask && (
        <DeleteConfirm
          title={displayTask.title}
          isStep={isStep}
          busy={busy}
          error={error}
          confirmButton={confirmButton}
          onKeyDown={confirmKeys}
          onKeep={() => setConfirmDelete(false)}
          onRemove={() => void dialog.remove()}
        />
      )}
    </Dialog>
  );
}
