import { useState } from 'react';
import { CalendarDays, CalendarRange, Check, CheckCheck, Copy, Trash2, X } from 'lucide-react';
import { api, type Catalog } from '../api';
import type { BatchAction } from '../useTaskActions';
import { useDeleteConfirmation } from '../useDeleteConfirmation';
import { DeleteChoice } from './DeleteChoice';
import { Dialog } from './Dialog';
import { SchedulePicker } from './SchedulePicker';
import './task-selection.css';

type Batch = (action: BatchAction, value?: string | number) => Promise<void>;

/** Date and Deadline: each opens its chooser at its button; a typed date applies its day to every selected task. */
function DateButtons({
  catalog,
  busy,
  disabled,
  onBatch,
}: {
  catalog: Catalog;
  busy: boolean;
  disabled: boolean;
  onBatch: Batch;
}) {
  // The open date chooser: the task date or the deadline, at its button.
  const [picker, setPicker] = useState<{
    anchor: HTMLElement;
    kind: 'date' | 'deadline';
  }>();
  const [dateText, setDateText] = useState('');
  return (
    <>
      <button
        type="button"
        className="text-button"
        aria-haspopup="dialog"
        aria-expanded={picker?.kind === 'date'}
        disabled={disabled}
        onClick={(event) => {
          setDateText('');
          setPicker({ anchor: event.currentTarget, kind: 'date' });
        }}
      >
        <CalendarDays size={15} />
        Date
      </button>
      <button
        type="button"
        className="text-button"
        aria-haspopup="dialog"
        aria-expanded={picker?.kind === 'deadline'}
        disabled={disabled}
        onClick={(event) => setPicker({ anchor: event.currentTarget, kind: 'deadline' })}
      >
        <CalendarRange size={15} />
        Deadline
      </button>
      {picker?.kind === 'date' && (
        <SchedulePicker
          anchor={picker.anchor}
          label="Date"
          open
          onOpenChange={(open) => {
            if (!open) setPicker(undefined);
          }}
          value=""
          disabled={busy}
          timeZone={catalog.timeZone}
          onChange={(date) => onBatch('date', date)}
          text={dateText}
          onTextChange={setDateText}
          onParse={async () => {
            // A typed date applies its day to every selected task; a repeat or clock stays in task details.
            const result = await api.previewDate({
              text: dateText,
              timeZone: catalog.timeZone,
            });
            await onBatch('date', result.dueDate);
            setPicker(undefined);
          }}
        />
      )}
      {picker?.kind === 'deadline' && (
        <SchedulePicker
          anchor={picker.anchor}
          label="Deadline"
          open
          onOpenChange={(open) => {
            if (!open) setPicker(undefined);
          }}
          value=""
          disabled={busy}
          timeZone={catalog.timeZone}
          onChange={(date) => onBatch('deadline', date)}
        />
      )}
    </>
  );
}

/** Priority, label and project: each choice applies once to the whole selection. */
function BatchSelects({ catalog, disabled, onBatch }: { catalog: Catalog; disabled: boolean; onBatch: Batch }) {
  return (
    <>
      <select
        aria-label="Set priority of selected tasks"
        value=""
        disabled={disabled}
        onChange={(event) => {
          if (event.target.value) void onBatch('priority', Number(event.target.value));
        }}
      >
        <option value="">Priority…</option>
        {[1, 2, 3, 4].map((priority) => (
          <option key={priority} value={priority}>
            Priority {priority}
          </option>
        ))}
      </select>
      {catalog.labels.length > 0 && (
        <select
          aria-label="Add a label to selected tasks"
          value=""
          disabled={disabled}
          onChange={(event) => {
            if (event.target.value) void onBatch('label', event.target.value);
          }}
        >
          <option value="">Add label…</option>
          {catalog.labels.map((label) => (
            <option key={label.id} value={label.id}>
              {label.title}
            </option>
          ))}
        </select>
      )}
      <select
        aria-label="Move selected tasks"
        value=""
        disabled={disabled}
        onChange={(event) => {
          if (event.target.value) void onBatch('move', event.target.value === '__inbox' ? '' : event.target.value);
        }}
      >
        <option value="">Move to…</option>
        <option value="__inbox">Inbox</option>
        {catalog.projects
          .filter((item) => !item.archived && !item.inbox)
          .map((item) => (
            <option value={item.id} key={item.id}>
              {item.title}
            </option>
          ))}
      </select>
    </>
  );
}

// feature: task.select
// feature: task.bulk
/**
 * The bulk actions over the selected tasks: complete, date, deadline, priority, label, move, duplicate and delete.
 * Each runs once over the whole selection (see `useTaskActions.batch`); Select all takes every row the view shows,
 * expanded branches included. Done leaves selection mode.
 */
export function TaskSelectionBar({
  count,
  catalog,
  busy,
  onBatch,
  onSelectAll,
  onDone,
}: {
  count: number;
  catalog: Catalog;
  busy: boolean;
  onBatch: Batch;
  onSelectAll: () => void;
  onDone: () => void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { confirmButton, onKeyDown } = useDeleteConfirmation(confirmDelete, deleting, () => setConfirmDelete(false));
  const none = count === 0;
  const disabled = busy || none;
  async function remove() {
    setDeleting(true);
    try {
      await onBatch('delete');
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  }
  return (
    <div className="selection-bar" role="toolbar" aria-label="Selected tasks">
      <span className="selection-count" aria-live="polite">
        {none ? 'Select tasks' : `${count} selected`}
      </span>
      <button type="button" className="text-button" disabled={busy} onClick={onSelectAll}>
        <CheckCheck size={15} />
        Select all
      </button>
      <span className="selection-divider" aria-hidden />
      <button type="button" className="text-button" disabled={disabled} onClick={() => void onBatch('complete')}>
        <Check size={15} />
        Complete
      </button>
      <DateButtons catalog={catalog} busy={busy} disabled={disabled} onBatch={onBatch} />
      <BatchSelects catalog={catalog} disabled={disabled} onBatch={onBatch} />
      <button type="button" className="text-button" disabled={disabled} onClick={() => void onBatch('duplicate')}>
        <Copy size={15} />
        Duplicate
      </button>
      <button type="button" className="text-button danger" disabled={disabled} onClick={() => setConfirmDelete(true)}>
        <Trash2 size={15} />
        Delete
      </button>
      <span className="spacer" />
      <button type="button" className="icon-button" aria-label="Done selecting" title="Done (Esc)" onClick={onDone}>
        <X size={16} />
      </button>
      {confirmDelete && (
        <Dialog title="Delete tasks" onClose={() => setConfirmDelete(false)} className="catalog-dialog">
          <p className="task-delete-copy">
            Delete <strong>{count}</strong> selected {count === 1 ? 'task' : 'tasks'} and their subtasks?
          </p>
          <footer className="dialog-footer">
            <span className="spacer" />
            <DeleteChoice
              keep="Cancel"
              remove={`Delete ${count === 1 ? 'task' : 'tasks'}`}
              keepClass="secondary-button"
              removeClass="danger-button"
              disabled={deleting}
              confirmButton={confirmButton}
              onKeyDown={onKeyDown}
              onKeep={() => setConfirmDelete(false)}
              onRemove={() => void remove()}
            />
          </footer>
        </Dialog>
      )}
    </div>
  );
}
