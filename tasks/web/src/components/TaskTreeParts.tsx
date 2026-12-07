import { useEffect, useRef, useState } from "react";
import { CalendarDays, Check, Circle, Plus, Timer, Trash2 } from "lucide-react";
import { api, describeError, type Task } from "../api";
import { dateLabel } from "../dates";
import { useDeleteConfirmation } from "../useDeleteConfirmation";

/**
 * A Step in a main-list branch: a compact row under the Subtasks, with completion, its date and estimate, and a
 * hover delete with an inline confirmation. Steps are not dragged in main lists; the task's editor orders them.
 */
export function TaskStepRow({
  step,
  today,
  busy,
  selected,
  selecting = selected.size > 0,
  onSelect,
  onOpen,
  onComplete,
  onDelete,
}: {
  step: Task;
  today: string;
  busy: boolean;
  selected: ReadonlySet<string>;
  selecting?: boolean;
  onSelect: (id: string, range?: boolean) => void;
  onOpen: () => void;
  onComplete: () => void;
  onDelete?: (requestId: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const request = useRef("");
  const deletion = useDeleteConfirmation(confirming, deleting, () =>
    setConfirming(false),
  );
  const date = step.dueDate || step.dueDatetime.slice(0, 10);
  async function remove() {
    if (!onDelete || deleting) return;
    setDeleting(true);
    setError("");
    try {
      await onDelete(request.current);
    } catch (reason) {
      setError(describeError(reason));
      setDeleting(false);
    }
  }
  return (
    <li className="task-branch">
      <div
        data-task-id={step.id}
        className={`task-row task-step-row${step.completed ? " is-completed" : ""}${selected.has(step.id) ? " is-selected" : ""}`}
      >
        <span className="task-expand-space" aria-hidden />
        {selecting ? (
          <span className="task-selection-slot">
            <input
              className="task-select"
              type="checkbox"
              aria-label={`Select ${step.title}`}
              checked={selected.has(step.id)}
              onChange={(event) =>
                onSelect(step.id, (event.nativeEvent as MouseEvent).shiftKey)
              }
            />
          </span>
        ) : (
          <button
            className={`complete-button priority-${step.priority}`}
            aria-label={`${step.completed ? "Reopen" : "Complete"} ${step.title}`}
            disabled={busy}
            onClick={onComplete}
          >
            {step.completed ? (
              <Check size={12} />
            ) : (
              <>
                <Circle size={16} />
                <Check size={10} className="complete-hover-check" aria-hidden />
              </>
            )}
          </button>
        )}
        <button
          className="task-open"
          onClick={(event) => {
            if (event.shiftKey) onSelect(step.id, true);
            else if (selecting || event.metaKey || event.ctrlKey)
              onSelect(step.id);
            else onOpen();
          }}
        >
          <span className="task-title">{step.title}</span>
        </button>
        <span className="task-step-meta">
          {date && (
            <span className={date < today && !step.completed ? "overdue" : ""}>
              <CalendarDays size={11} />
              {dateLabel(date, today)}
            </span>
          )}
          <span title="Step estimate">
            <Timer size={11} />
            {step.durationMinutes ? `${step.durationMinutes}m` : "—"}
          </span>
          <span className="task-step-kind">Step</span>
        </span>
        {onDelete && (
          <button
            className="icon-button task-step-delete"
            aria-label={`Delete step ${step.title}`}
            disabled={busy || deleting}
            onClick={() => {
              request.current = crypto.randomUUID();
              setError("");
              setConfirming(true);
            }}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {confirming && (
        <div
          className="task-step-confirm"
          role="alert"
          onKeyDown={deletion.onKeyDown}
        >
          <span>{error || "Delete this step?"}</span>
          <button
            type="button"
            className="text-button"
            onClick={() => setConfirming(false)}
          >
            Keep
          </button>
          <button
            ref={deletion.confirmButton}
            type="button"
            className="text-button danger"
            disabled={deleting}
            onClick={() => void remove()}
          >
            Delete step
          </button>
        </div>
      )}
    </li>
  );
}

/**
 * The end of an expanded branch: "Add subtask" opens a one-line composer under the children (Enter adds and keeps it
 * open for the next one, Escape closes it). A Step needs an estimate, chosen beside the title.
 */
export function TaskTreeAdd({
  parent,
  onAdded,
  onError,
}: {
  parent: Task;
  onAdded: (child: Task) => void;
  onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"task" | "step">("task");
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (open && !busy) input.current?.focus();
  }, [open, busy, requestId]);
  // Closing returns focus to "Add subtask", which renders only once the composer is gone.
  useEffect(() => {
    if (open || !returnFocus.current) return;
    returnFocus.current = false;
    trigger.current?.focus();
  }, [open]);
  function close() {
    returnFocus.current = true;
    setOpen(false);
    setTitle("");
  }
  async function add() {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const child = await api.createTask({
        requestId,
        taskId: requestId,
        task: {
          title: title.trim(),
          parentId: parent.id,
          projectId: parent.projectId,
          sectionId: parent.sectionId,
          priority: 4,
          kind,
          durationMinutes: kind === "step" ? minutes : 0,
        },
      });
      setTitle("");
      setRequestId(crypto.randomUUID());
      onAdded(child);
    } catch (reason) {
      onError(describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  if (!open)
    return (
      <li className="task-tree-add">
        <button
          ref={trigger}
          type="button"
          className="task-tree-add-trigger"
          onClick={() => setOpen(true)}
        >
          <Plus size={14} />
          Add subtask
        </button>
      </li>
    );
  return (
    <li className="task-tree-add">
      <div className="task-tree-composer">
        <Plus size={14} aria-hidden />
        <input
          ref={input}
          aria-label={`New ${kind === "step" ? "step" : "subtask"} of ${parent.title}`}
          placeholder={kind === "step" ? "Step name" : "Subtask name"}
          value={title}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              void add();
            }
          }}
        />
        <select
          aria-label="Child type"
          value={kind}
          disabled={busy}
          onChange={(event) => setKind(event.target.value as "task" | "step")}
        >
          <option value="task">Subtask</option>
          <option value="step">Step</option>
        </select>
        {kind === "step" && (
          <select
            aria-label="Step estimate"
            value={minutes}
            disabled={busy}
            onChange={(event) => setMinutes(Number(event.target.value))}
          >
            {[15, 30, 45, 60, 90, 120].map((value) => (
              <option value={value} key={value}>
                {value}m
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="secondary-button"
          disabled={busy}
          onClick={close}
        >
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={busy || !title.trim()}
          onClick={() => void add()}
        >
          Add
        </button>
      </div>
    </li>
  );
}
