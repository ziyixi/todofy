import { useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { Check, Trash2 } from "lucide-react";
import type { Catalog, Task, TaskDraft } from "../api";
import { api, describeError } from "../api";
import { Dialog } from "./Dialog";
import { TaskFields } from "./TaskFields";
import { TaskChildren } from "./TaskChildren";
import { TaskPlanningFields } from "./TaskPlanningFields";
import { TaskDependencyFields } from "./TaskDependencyFields";
import { useTaskPlanning } from "../useTaskPlanning";
import { planningChanges, planningDraft } from "../task-planning";
import { scheduledDate, scheduledTime } from "../task-schedule";
import { GoalPicker } from "./GoalPicker";
import { useDeleteConfirmation } from "../useDeleteConfirmation";
import { PASTE_MAX, pastedTitles } from "../pasted-tasks";
import "./color-detail.css";
import "./task-dialog.css";

function taskDraft(task?: Task, defaults?: Partial<TaskDraft>): TaskDraft {
  return {
    title: task?.title ?? "",
    description: task?.description ?? "",
    projectId: task?.projectId ?? "",
    sectionId: task?.sectionId ?? "",
    parentId: task?.parentId ?? "",
    labelIds: task?.labelIds ?? [],
    priority: task?.priority ?? 4,
    dueDate: task?.dueDate ?? "",
    dueDatetime: task?.dueDatetime ?? "",
    dueTimezone: task?.dueTimezone || "",
    deadline: task?.deadline ?? "",
    durationMinutes: task?.durationMinutes ?? 0,
    recurrence: task?.recurrence ?? "",
    kind: task?.kind || "task",
    effort: task?.effort || "",
    ...(task?.kind !== "step" && { keyResultId: task?.keyResultId ?? "" }),
    ...defaults,
  };
}

export function TaskDialog({
  task,
  catalog,
  defaults,
  goalTitle: defaultGoalTitle = "",
  onClose,
  onSaveComplete = onClose,
  onSave,
  onDelete,
  onOpen,
  onComplete,
  onChildAdded,
  onSaveMany,
}: {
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
}) {
  const [currentTask, setCurrentTask] = useState(task);
  const [goalTitle, setGoalTitle] = useState(
    task?.keyResultTitle ?? defaultGoalTitle,
  );
  // A create closes once saved; keep its form compact until then.
  const displayTask = task ? currentTask : undefined;
  const [draft, setDraft] = useState<TaskDraft>(() =>
    taskDraft(task, defaults),
  );
  const planning = useTaskPlanning(task);
  const [busy, setBusy] = useState(false);
  const [savedDraft, setSavedDraft] = useState<{
    content: TaskDraft;
    planning: ReturnType<typeof planningDraft>;
  }>();
  // Track draft changes so viewing a property keeps the save confirmation.
  const saveComplete =
    savedDraft?.content === draft && savedDraft?.planning === planning.draft;
  const saveRequestId = useRef(crypto.randomUUID());
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deletion = useDeleteConfirmation(confirmDelete, busy, () =>
    setConfirmDelete(false),
  );
  const [preview, setPreview] = useState("");
  // Lines pasted into a new task's name, waiting for the owner's choice; each keeps its request ID for a retry.
  const [pasted, setPasted] =
    useState<{ title: string; requestId: string }[]>();
  const [dateText, setDateText] = useState("");
  const isStep = draft.kind === "step";
  const executable = isStep || planning.draft.singleAction;
  const patch = <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  async function save(closeAfterSave = false) {
    if (!draft.title.trim() || busy) return false;
    setBusy(true);
    setSavedDraft(undefined);
    setError("");
    try {
      if (closeAfterSave && saveComplete) {
        await onSaveComplete();
        return true;
      }
      // Content and planning are one write of the task, under its etag.
      const saved = await onSave(
        {
          ...draft,
          title: draft.title.trim(),
          dueTimezone: draft.dueDatetime
            ? draft.dueTimezone || catalog.timeZone
            : "",
        },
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
  function submit(event: FormEvent) {
    event.preventDefault();
    void save(true);
  }
  function pasteTitles(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (task || !onSaveMany) return;
    const titles = pastedTitles(event.clipboardData.getData("text/plain"));
    if (titles.length < 2) return;
    event.preventDefault();
    if (titles.length > PASTE_MAX) {
      setError(`Paste at most ${PASTE_MAX} lines at once.`);
      return;
    }
    setError("");
    setPasted(
      titles.map((title) => ({ title, requestId: crypto.randomUUID() })),
    );
  }
  async function addPasted() {
    if (!pasted || !onSaveMany || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSaveMany(
        pasted.map(({ title, requestId }) => ({
          requestId,
          draft: {
            ...draft,
            title,
            dueTimezone: draft.dueDatetime
              ? draft.dueTimezone || catalog.timeZone
              : "",
          },
        })),
        planningChanges(planning.draft, planningDraft(undefined)),
      );
      onClose();
    } catch (reason) {
      setError(describeError(reason));
      setBusy(false);
    }
  }
  function pasteAsOne() {
    if (!pasted) return;
    patch(
      "title",
      [draft.title.trim(), ...pasted.map((line) => line.title)]
        .filter(Boolean)
        .join(" ")
        .slice(0, 500),
    );
    setPasted(undefined);
  }
  async function previewDate() {
    if (!dateText.trim()) return;
    setBusy(true);
    setError("");
    try {
      const result = await api.previewDate({
        text: dateText,
        timeZone: catalog.timeZone,
      });
      setDraft((current) => ({
        ...current,
        dueDate: result.dueDate,
        dueDatetime: executable ? result.dueDatetime : "",
        dueTimezone: executable ? result.dueTimezone : "",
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
        dueDatetime: "",
        dueTimezone: "",
      }));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await scheduledDate(
        date,
        time,
        draft.dueTimezone || catalog.timeZone,
      );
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
    setSchedule(
      value,
      executable
        ? scheduledTime(
            draft.dueDatetime,
            draft.dueTimezone || catalog.timeZone,
          )
        : "",
    );
  const setTime = (value: string) => setSchedule(draft.dueDate, value);
  async function finish() {
    if (!currentTask) return;
    setBusy(true);
    setError("");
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
    setError("");
    try {
      await onDelete(currentTask);
      onClose();
    } catch (reason) {
      setError(describeError(reason));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={
        displayTask ? (isStep ? "Step details" : "Task details") : "Add task"
      }
      onClose={onClose}
      className={
        displayTask
          ? "task-dialog task-detail-dialog"
          : "task-dialog quick-add-dialog"
      }
    >
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      <form
        onSubmit={submit}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.currentTarget.requestSubmit();
          }
        }}
      >
        <TaskFields
          task={displayTask}
          draft={draft}
          catalog={catalog}
          busy={busy}
          dateText={dateText}
          preview={preview}
          patch={patch}
          onDescriptionDone={save}
          setDraft={setDraft}
          setDateText={setDateText}
          setPreview={setPreview}
          previewDate={previewDate}
          setDate={setDate}
          setTime={setTime}
          finish={finish}
          onOpen={onOpen}
          onTitlePaste={pasteTitles}
          executable={executable}
          leadDays={planning.draft.leadDays}
          onLeadChange={(value) => planning.patch("leadDays", value)}
        >
          {!isStep && (
            <TaskPlanningFields
              value={planning.draft}
              onChange={planning.patch}
              onExecutionChange={planning.setExecution}
              disabled={busy || Boolean(currentTask?.completed)}
              goal={
                <GoalPicker
                  value={draft.keyResultId ?? ""}
                  title={goalTitle}
                  onOpenGoal={onClose}
                  disabled={busy || Boolean(currentTask?.completed)}
                  onChange={(id, title) => {
                    patch("keyResultId", id);
                    setGoalTitle(title);
                  }}
                />
              }
            />
          )}
          {isStep && currentTask?.effectiveKeyResultId && (
            <p className="task-inherited-goal">
              Goal from parent:
              <a
                href={`#/goals/${encodeURIComponent(currentTask.effectiveKeyResultId)}`}
                onClick={onClose}
              >
                {currentTask.keyResultTitle || "Linked goal"}
              </a>
            </p>
          )}
          {displayTask && (
            <>
              {!isStep && (
                <TaskChildren
                  task={displayTask}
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
                task={displayTask}
                busy={busy}
                onOpen={onOpen}
                onSaved={(saved) => {
                  // A dependency write is a write of this task: its etag changes, and the drafts stay.
                  setCurrentTask(saved);
                  onChildAdded();
                }}
              />
            </>
          )}
        </TaskFields>
        <footer className="dialog-footer">
          {displayTask && (
            <button
              type="button"
              className="text-button danger"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={15} />
              Delete
            </button>
          )}
          <span
            className="spacer task-save-status"
            role="status"
            aria-live="polite"
          >
            <span className="visually-hidden">
              {saveComplete ? "Saved" : ""}
            </span>
          </span>
          <button type="button" className="secondary-button" onClick={onClose}>
            {task ? "Close" : "Cancel"}
          </button>
          <button
            className="primary-button task-save-button"
            aria-label={currentTask ? "Save changes" : undefined}
            disabled={busy || !draft.title.trim()}
          >
            {busy ? (
              "Saving…"
            ) : saveComplete ? (
              <>
                <Check size={14} />
                Saved
              </>
            ) : currentTask ? (
              "Save changes"
            ) : (
              "Add task"
            )}
          </button>
        </footer>
      </form>
      {pasted && (
        <div className="paste-confirm" role="alert">
          <p>
            Add {pasted.length} tasks, one for each pasted line? Each gets this
            form&apos;s project, date, labels and priority.
          </p>
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={pasteAsOne}
          >
            Paste as one
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={busy}
            onClick={() => void addPasted()}
          >
            Add {pasted.length} tasks
          </button>
        </div>
      )}
      {confirmDelete && (
        <div
          className="delete-confirm"
          role="alert"
          onKeyDown={deletion.onKeyDown}
        >
          <p>Delete this {isStep ? "step" : "task and its children"}?</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setConfirmDelete(false)}
          >
            Keep task
          </button>
          <button
            ref={deletion.confirmButton}
            type="button"
            className="danger-button"
            disabled={busy}
            onClick={() => void remove()}
          >
            Delete task
          </button>
        </div>
      )}
    </Dialog>
  );
}
