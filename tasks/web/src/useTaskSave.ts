import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { describeError, type Catalog, type Task, type TaskDraft } from './api';
import type { ChildDraft } from './useChildDraft';
import type { TypedDates } from './useTypedDates';
import { planningChanges, planningDraft, type PlanningDraft } from './task-planning';
import { sameContent, taskDraft, type KeptDraft, type TaskForm } from './task-draft';
import { readMerged, writeMerged } from './task-merge';
import { useRetriedWrite } from './useRetriedWrite';

/** The dialog's busy flag and error line, which every write shares. */
export interface Work {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setError: (message: string) => void;
}

/** What the task dialog's host gives its saves. */
export interface SaveProps {
  task?: Task;
  catalog: Catalog;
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
  /** A new task's form from when it was closed before it was added; the host's `defaults` go over it. */
  kept?: KeptDraft;
  /** A new task's form closed before it was added, for the next Add task. */
  onKeep?: (kept: KeptDraft) => void;
}

/** The zone a timed draft is saved in: its own, or the catalog's; an all-day draft has none. */
export function draftTimezone(draft: TaskDraft, timeZone: string) {
  return draft.dueDatetime ? draft.dueTimezone || timeZone : '';
}

/** The planning a form's write changes of `original`, or of a new task's; none for a form without planning. */
export function formPlanning(form: TaskForm, original: Task | undefined) {
  return form.planning && planningChanges(form.planning, planningDraft(original));
}

interface SaveState {
  props: SaveProps;
  currentTask: Task | undefined;
  setCurrentTask: (task: Task) => void;
  goalTitle: string;
  setGoalTitle: (title: string) => void;
  draft: TaskDraft;
  setDraft: Dispatch<SetStateAction<TaskDraft>>;
  /** The draft as it was set last, for a save that waited for a typed date. */
  latestDraft: () => TaskDraft;
  planning: { draft: PlanningDraft; setDraft: (draft: PlanningDraft) => void };
  work: Work;
  /** The dates typed in the dialog's pickers. */
  dates: TypedDates;
  /** The subtask or step being typed in the dialog. */
  child: ChildDraft;
}
/** What a write saved, and the form it leaves. */
interface Written {
  saved: Task;
  content: TaskDraft;
  planning: PlanningDraft;
}

/** One write of the form's content and planning, under the task's etag; a lost answer is asked for again. */
function useTaskWrite(state: SaveState) {
  const { props, currentTask, latestDraft, planning, work } = state;
  const { task, catalog } = props;
  const retried = useRetriedWrite<TaskForm, Task>(props.kept?.lost);
  /** The write that is on its way. */
  const writing = useRef<Promise<Written | undefined>>(undefined);
  const changes = planningChanges(planning.draft, planningDraft(currentTask));
  // A saved task's name that was cleared stays as it was saved.
  const contentOf = (draft: TaskDraft) => ({
    ...draft,
    title: draft.title.trim() || (task && currentTask?.title) || '',
  });
  /** Whether the form holds something a saved task does not. */
  const differs = (draft: TaskDraft) =>
    Boolean(task && currentTask && (changes.paths.length || !sameContent(contentOf(draft), taskDraft(currentTask))));
  const form = (draft = latestDraft()): TaskForm => ({
    draft: { ...contentOf(draft), dueTimezone: draftTimezone(draft, catalog.timeZone) },
    planning: planning.draft,
  });
  /** The task as it was read again, which the next write goes over, with the form that goes over it. */
  function hold(now: Task, merged: TaskForm) {
    retried.forget();
    state.setCurrentTask(now);
    state.setDraft(merged.draft);
    planning.setDraft(merged.planning ?? planningDraft(now));
    if (merged.draft.keyResultId !== latestDraft().keyResultId) state.setGoalTitle(now.keyResultTitle);
  }
  const put = (values: TaskForm, over: Task | undefined) =>
    retried.write(values, over, (sent, original, requestId) =>
      props.onSave(sent.draft, original, requestId, formPlanning(sent, original)),
    );
  async function send(): Promise<Written | undefined> {
    work.setBusy(true);
    work.setError('');
    try {
      const saved = await (currentTask ? writeMerged(form(), currentTask, put, hold) : put(form(), undefined));
      const next = { saved, content: taskDraft(saved), planning: planningDraft(saved) };
      if (task) {
        // What was saved is the form's new baseline.
        state.setCurrentTask(saved);
        state.setGoalTitle(saved.keyResultTitle);
        state.setDraft(next.content);
        planning.setDraft(next.planning);
      }
      return next;
    } catch (reason) {
      work.setError(describeError(reason));
      return undefined;
    } finally {
      writing.current = undefined;
      work.setBusy(false);
    }
  }
  /** Sends the form; answers what was saved, or nothing when it could not (the error line says why). */
  function write(): Promise<Written | undefined> {
    if (writing.current) return writing.current;
    if (!contentOf(latestDraft()).title) return Promise.resolve(undefined);
    writing.current = send();
    return writing.current;
  }
  return {
    write,
    /** The write that is on its way, if there is one. */
    pending: () => writing.current,
    changed: differs(state.draft),
    unsaved: () => differs(latestDraft()),
    /** After a refusal of something else than a save, since `base` changed elsewhere: answers what to tell the owner. */
    readAgain: (base: Task) => readMerged(form(), base, hold).then(({ refusal }) => refusal.message, describeError),
    /** A new task's form as it stands, for the next Add task. */
    kept: (): KeptDraft => ({
      draft: latestDraft(),
      planning: changes.paths.length ? planning.draft : undefined,
      goalTitle: latestDraft().keyResultId ? state.goalTitle : undefined,
      lost: retried.lost(),
    }),
  };
}

// feature: task.save-on-close
// feature: task.add-next
/**
 * How the dialog saves. Save closes it (or returns to the task it came from). Enter in the name and Done under the
 * description save and stay: a saved task shows Saved until the form changes, a new one leaves its project, date and
 * the rest for the next. Every other way out (`leave`) saves a saved task's changes first and keeps a new one's form;
 * only the footer's Cancel and Discard changes give the form up. Each first takes a date that is typed and not applied
 * yet, and Save and `leave` add the subtask or step whose name is typed and not entered yet.
 */
export function useTaskSave(state: SaveState) {
  const { props, draft, setDraft, latestDraft, planning, work, dates, child } = state;
  const { task, onClose } = props;
  const onSaveComplete: () => void | Promise<void> = props.onSaveComplete ?? onClose;
  const { write, pending, changed, unsaved, readAgain, kept } = useTaskWrite(state);
  const [savedDraft, setSavedDraft] = useState<{ content: TaskDraft; planning: PlanningDraft }>();
  const [added, setAdded] = useState(0);
  const leaving = useRef(false);
  // Track draft changes so viewing a property keeps the save confirmation.
  const savedAs = (content: TaskDraft) => savedDraft?.content === content && savedDraft.planning === planning.draft;
  /** Takes the dates typed in the pickers into the draft; false when one could not, which its panel says. */
  async function takeDates() {
    work.setBusy(true);
    try {
      return await dates.take();
    } finally {
      work.setBusy(false);
    }
  }
  /** Something is typed beside the form's fields: a date, or a child. */
  const typed = () => dates.typed() || child.typed;
  /** Takes the typed dates and adds the typed child; false when one of them could not. */
  const takeTyped = async () => (!dates.typed() || (await takeDates())) && (!child.typed || (await child.addTyped()));
  async function returnFrom() {
    work.setBusy(true);
    try {
      await onSaveComplete();
    } catch (reason) {
      work.setError(describeError(reason));
    } finally {
      work.setBusy(false);
    }
  }
  /** Saves and keeps the dialog: a new task's form is ready for the next one. */
  async function save() {
    if (work.busy || (dates.typed() && !(await takeDates()))) return false;
    setSavedDraft(undefined);
    const next = await write();
    if (!next) return false;
    if (task) setSavedDraft({ content: next.content, planning: next.planning });
    else {
      setDraft((current) => ({ ...current, title: '', description: '' }));
      setAdded((count) => count + 1);
    }
    return true;
  }
  /** Saves and closes; at once when nothing changed since the last save. */
  async function saveAndClose() {
    if (work.busy || (typed() && !(await takeTyped()))) return;
    if (!savedAs(latestDraft())) {
      setSavedDraft(undefined);
      if (!(await write())) return;
    }
    if (task) await returnFrom();
    else onClose();
  }
  /** Any other way out, then `proceed`; the dialog stays when what it holds could not be saved. */
  async function leave(proceed: () => void) {
    if (leaving.current) return;
    leaving.current = true;
    try {
      // A write that is on its way carries the form, a new task's too.
      const written = pending();
      if (!written && dates.typed() && !(await takeDates())) return;
      if (written || unsaved()) {
        if (!(await (written ?? write()))) return;
      } else if (!task) props.onKeep?.(kept());
      if (child.typed && !(await child.addTyped())) return;
      proceed();
    } finally {
      leaving.current = false;
    }
  }
  return {
    save,
    saveAndClose,
    leave,
    write,
    typed,
    takeTyped,
    unsaved,
    readAgain,
    saveComplete: savedAs(draft),
    changed: changed || child.typed,
    added,
  };
}
