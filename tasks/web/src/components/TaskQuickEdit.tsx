import { useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import {
  api,
  describeError,
  type Catalog,
  type Task,
  type TaskDraft,
} from "../api";
import { scheduledDate, scheduledTime } from "../task-schedule";
import { taskScheduleFromText } from "../task-date-actions";
import { LabelPicker } from "./LabelPicker";
import { PriorityPicker } from "./PriorityPicker";
import { ProjectPicker } from "./ProjectPicker";
import { SchedulePicker } from "./SchedulePicker";
import "./task-quick-edit.css";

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

type Property = "date" | "deadline" | "priority" | "labels" | "project";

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
  onSave: (draft: TaskDraft, original: Task) => Promise<unknown>;
  onClose: () => void;
  onOpenDetails: () => void;
}) {
  const [original, setOriginal] = useState<Task>();
  const [draft, setDraft] = useState<TaskDraft>(() => draftOf(task));
  const [dateText, setDateText] = useState("");
  const [open, setOpen] = useState<Property | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const title = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const touched = useRef(new Set<keyof TaskDraft>());
  const zone = draft.dueTimezone || catalog.timeZone;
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
          for (const key of touched.current)
            (fresh as Record<string, unknown>)[key] = current[key];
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
  useEffect(() => {
    title.current?.focus();
    title.current?.select();
  }, []);
  function patch(values: Partial<TaskDraft>) {
    for (const key of Object.keys(values) as (keyof TaskDraft)[])
      touched.current.add(key);
    setDraft((current) => ({ ...current, ...values }));
  }
  const busy = saving || !original;
  async function save() {
    if (!original || saving) return;
    if (!draft.title.trim()) {
      setError("Add a task name.");
      title.current?.focus();
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave({ ...draft, title: draft.title.trim() }, original);
      onClose();
    } catch (reason) {
      setError(describeError(reason));
      setSaving(false);
    }
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return;
    // A picker's own popup handles its keys; the editor only hears them when none is open.
    if (open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (
      event.key === "Enter" &&
      (event.metaKey ||
        event.ctrlKey ||
        (event.target as HTMLElement).tagName === "INPUT")
    ) {
      event.preventDefault();
      event.stopPropagation();
      void save();
    }
  }
  const change = (property: Property) => (next: boolean) =>
    setOpen((current) =>
      next ? property : current === property ? null : current,
    );
  return (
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
        placeholder={original ? "Description" : "Loading description…"}
        value={original ? draft.description : ""}
        rows={2}
        disabled={busy}
        onChange={(event) => patch({ description: event.target.value })}
      />
      <div className="quick-edit-chips">
        <SchedulePicker
          label="Date"
          open={open === "date"}
          onOpenChange={change("date")}
          value={draft.dueDate}
          disabled={busy}
          timeZone={zone}
          onChange={async (date) => {
            const schedule = await scheduledDate(
              date,
              scheduledTime(draft.dueDatetime, zone),
              zone,
            );
            patch({ ...schedule, ...(!date ? { recurrence: "" } : {}) });
          }}
          text={dateText}
          onTextChange={setDateText}
          onParse={async () => {
            const result = await taskScheduleFromText(
              original ?? task,
              dateText,
              catalog.timeZone,
            );
            patch(result.values);
            setDateText("");
            setOpen(null);
          }}
          time={scheduledTime(draft.dueDatetime, zone)}
          recurrence={draft.recurrence}
        />
        <SchedulePicker
          label="Deadline"
          open={open === "deadline"}
          onOpenChange={change("deadline")}
          value={draft.deadline}
          disabled={busy}
          timeZone={catalog.timeZone}
          onChange={(deadline) => patch({ deadline })}
        />
        <PriorityPicker
          value={draft.priority}
          disabled={busy}
          open={open === "priority"}
          onOpenChange={change("priority")}
          onChange={(priority) => patch({ priority })}
        />
        <LabelPicker
          labels={catalog.labels}
          selectedIds={draft.labelIds}
          onChange={(labelIds) => patch({ labelIds })}
          disabled={busy}
          open={open === "labels"}
          onOpenChange={change("labels")}
        />
      </div>
      {error && (
        <p className="quick-edit-error" role="alert">
          {error}
        </p>
      )}
      <footer className="quick-edit-footer">
        <ProjectPicker
          catalog={catalog}
          projectId={draft.projectId}
          sectionId={draft.sectionId}
          disabled={busy}
          open={open === "project"}
          onOpenChange={change("project")}
          onChange={(projectId, sectionId) =>
            patch({
              projectId,
              sectionId,
              parentId: draft.projectId === projectId ? draft.parentId : "",
            })
          }
        />
        <span className="spacer" />
        <button
          type="button"
          className="text-button"
          onClick={onOpenDetails}
          title="Open task details"
        >
          <Maximize2 size={13} />
          Details
        </button>
        <button type="button" className="secondary-button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={busy || !draft.title.trim()}
          onClick={() => void save()}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </footer>
    </div>
  );
}
