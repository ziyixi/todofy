import { useEffect, useRef, useState } from 'react';
import { CalendarDays, Check, Circle, Plus, Timer, Trash2 } from 'lucide-react';
import { Checkbox, Select } from '@ziyixi/ui-kit';
import { describeError, type Task } from '../api';
import { dateLabel } from '../dates';
import { minutesLabel } from '../ui-spec';
import { writeChild, type ChildForm, type ChildKind } from '../useChildDraft';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { useRetriedWrite } from '../useRetriedWrite';
import { useOnLeave, useUnloadQuestion } from '../useUnsaved';
import { DeleteChoice } from './DeleteChoice';
import { PlanTodayButton } from './PlanTodayButton';

/** In selection mode a checkbox; otherwise the step's complete (or reopen) button. */
function StepToggle({
  step,
  selecting,
  selected,
  busy,
  onSelect,
  onComplete,
}: {
  step: Task;
  selecting: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: (id: string, range?: boolean) => void;
  onComplete: () => void;
}) {
  if (selecting)
    return (
      <span className="task-selection-slot">
        <Checkbox
          label={`Select ${step.title}`}
          checked={selected}
          onChange={(_checked, event) => onSelect(step.id, (event.nativeEvent as MouseEvent).shiftKey)}
        />
      </span>
    );
  return (
    <button
      className={`complete-button priority-${step.priority}`}
      aria-label={`${step.completed ? 'Reopen' : 'Complete'} ${step.title}`}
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
  );
}

/** The step's date (overdue when past and open), its estimate and its kind. */
function StepMeta({ step, today }: { step: Task; today: string }) {
  const date = step.dueDate || step.dueDatetime.slice(0, 10);
  return (
    <span className="task-step-meta">
      {date && (
        <span className={date < today && !step.completed ? 'overdue' : ''}>
          <CalendarDays size={11} />
          {dateLabel(date, today)}
        </span>
      )}
      <span title="Step estimate">
        <Timer size={11} />
        {step.durationMinutes ? minutesLabel(step.durationMinutes) : '—'}
      </span>
      <span className="task-step-kind">Step</span>
    </span>
  );
}

/** The composer's child type, and a Step's estimate beside it. */
function ChildKindFields({
  kind,
  setKind,
  minutes,
  setMinutes,
  busy,
}: {
  kind: ChildKind;
  setKind: (kind: ChildKind) => void;
  minutes: number;
  setMinutes: (minutes: number) => void;
  busy: boolean;
}) {
  return (
    <>
      <Select<ChildKind>
        label="Child type"
        size="s"
        value={kind}
        disabled={busy}
        options={[
          { value: 'task', label: 'Subtask' },
          { value: 'step', label: 'Step' },
        ]}
        onChange={setKind}
      />
      {kind === 'step' && (
        <Select
          label="Step estimate"
          size="s"
          value={minutes}
          disabled={busy}
          options={[15, 30, 45, 60, 90, 120].map((value) => ({ value, label: `${value}m` }))}
          onChange={setMinutes}
        />
      )}
    </>
  );
}

/**
 * A Step in a main-list branch: a compact row under the Subtasks, with completion, its date and estimate, and on
 * hover Plan for today and a delete that asks only when it failed (the notice offers Undo). Steps are not dragged in main lists; the
 * task's editor orders them.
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
  onDoToday,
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
  onDoToday?: () => void;
  onDelete?: (requestId: string) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const request = useRef('');
  const { confirmButton, onKeyDown } = useDeleteConfirmation(confirming, deleting, () => setConfirming(false));
  async function remove() {
    if (!onDelete || deleting) return;
    setDeleting(true);
    setError('');
    try {
      await onDelete(request.current);
    } catch (reason) {
      // The question shows why, with Delete to try again.
      setError(describeError(reason));
      setConfirming(true);
      setDeleting(false);
    }
  }
  return (
    <li className="task-branch">
      <div
        data-task-id={step.id}
        className={`task-row task-step-row${step.completed ? ' is-completed' : ''}${selected.has(step.id) ? ' is-selected' : ''}`}
      >
        <span className="task-expand-space" aria-hidden />
        <StepToggle
          step={step}
          selecting={selecting}
          selected={selected.has(step.id)}
          busy={busy}
          onSelect={onSelect}
          onComplete={onComplete}
        />
        <button
          className="task-open"
          onClick={(event) => {
            if (event.shiftKey) onSelect(step.id, true);
            else if (selecting || event.metaKey || event.ctrlKey) onSelect(step.id);
            else onOpen();
          }}
        >
          <span className="task-title">{step.title}</span>
        </button>
        <StepMeta step={step} today={today} />
        {onDoToday && !step.completed && (
          <PlanTodayButton className="task-step-today" title={step.title} disabled={busy} onClick={onDoToday} />
        )}
        {onDelete && (
          <button
            className="icon-button task-step-delete"
            aria-label={`Delete step ${step.title}`}
            disabled={busy || deleting}
            onClick={() => {
              request.current = crypto.randomUUID();
              void remove();
            }}
          >
            <Trash2 size={14} />
          </button>
        )}
      </div>
      {confirming && (
        <div className="task-step-confirm" role="alert">
          <span>{error || 'Delete this step?'}</span>
          <DeleteChoice
            keep="Keep"
            remove="Delete step"
            keepClass="text-button"
            removeClass="text-button danger"
            disabled={deleting}
            confirmButton={confirmButton}
            onKeyDown={onKeyDown}
            onKeep={() => setConfirming(false)}
            onRemove={() => void remove()}
          />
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
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ChildKind>('task');
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(0);
  const retried = useRetriedWrite<ChildForm, Task>();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (open && !busy) input.current?.focus();
  }, [open, busy, added]);
  // Closing returns focus to "Add subtask", which renders only once the composer is gone.
  useEffect(() => {
    if (open || !returnFocus.current) return;
    returnFocus.current = false;
    trigger.current?.focus();
  }, [open]);
  function close() {
    returnFocus.current = true;
    setOpen(false);
    setTitle('');
    retried.forget();
  }
  async function add() {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const child = await retried.write({ title, kind, minutes }, undefined, (form, landed, requestId) =>
        writeChild(parent, form, landed, requestId),
      );
      setTitle('');
      setAdded((count) => count + 1);
      onAdded(child);
    } catch (reason) {
      onError(gone.current ? `“${title.trim()}” was not added: ${describeError(reason)}` : describeError(reason));
    } finally {
      setBusy(false);
    }
  }
  // A name typed here is added when the line goes with its page or its branch.
  const gone = useOnLeave(() => {
    if (open) void add();
  });
  useUnloadQuestion(() => open && Boolean(title.trim()));
  if (!open)
    return (
      <li className="task-tree-add">
        <button ref={trigger} type="button" className="task-tree-add-trigger" onClick={() => setOpen(true)}>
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
          aria-label={`New ${kind === 'step' ? 'step' : 'subtask'} of ${parent.title}`}
          placeholder={kind === 'step' ? 'Step name' : 'Subtask name'}
          value={title}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              close();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              void add();
            }
          }}
        />
        <ChildKindFields kind={kind} setKind={setKind} minutes={minutes} setMinutes={setMinutes} busy={busy} />
        <button type="button" className="secondary-button" disabled={busy} onClick={close}>
          Cancel
        </button>
        <button type="button" className="primary-button" disabled={busy || !title.trim()} onClick={() => void add()}>
          Add
        </button>
      </div>
    </li>
  );
}
