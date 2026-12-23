import { useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Select } from '@ziyixi/ui-kit';
import { CalendarDays, Check, Timer } from 'lucide-react';
import type { Catalog, Task, TaskDraft } from '../api';
import type { TypedTime } from '../task-date-actions';
import { estimateOptions, minutesLabel } from '../ui-spec';
import type { TypedDates } from '../useTypedDates';
import { LabelPicker } from './LabelPicker';
import { TaskDescription } from './TaskDescription';
import { ProjectPicker } from './ProjectPicker';
import { PriorityChips } from './PriorityPicker';
import { SchedulePicker } from './SchedulePicker';
import { StartAheadPicker } from './StartAheadPicker';

/** Focuses a field as it mounts, as autoFocus would, without the attribute. */
const focusOnMount = (node: HTMLElement | null) => node?.focus();
interface Props {
  children?: ReactNode;
  /** A Step: its date and estimate under the description, and none of its parent's properties. */
  isStep?: boolean;
  executable: boolean;
  leadDays: number;
  onLeadChange: (days: number) => void;
  task?: Task;
  draft: TaskDraft;
  catalog: Catalog;
  busy: boolean;
  dateText: string;
  preview: string;
  /** A typed time that the task does not keep. */
  typedTime?: TypedTime;
  patch: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void;
  onDescriptionDone: () => Promise<boolean>;
  setDraft: React.Dispatch<React.SetStateAction<TaskDraft>>;
  setDateText: (value: string) => void;
  setPreview: (value: string) => void;
  previewDate: () => Promise<boolean>;
  dates: TypedDates;
  setDate: (value: string) => Promise<void>;
  setTime: (value: string) => Promise<void>;
  finish: () => Promise<void>;
  /** A paste into the name, which a new task's dialog may turn into one task per line. */
  onTitlePaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** Enter in the name: saves and keeps the dialog. */
  onTitleEnter: () => void;
}
/** Enter in the name, which is one line: `act`, unless it picks an input method's candidate or a held key repeats. */
function enterActs(event: KeyboardEvent<HTMLTextAreaElement>, act: () => void) {
  if (event.key !== 'Enter' || event.metaKey || event.ctrlKey) return;
  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) act();
}
type OpenChange = (name: string) => (open: boolean) => void;
interface GroupProps {
  props: Props;
  openProperty: string | null;
  propertyOpenChange: OpenChange;
}

/**
 * The complete button, the name and the description, then the dialog's own sections. The parent link is in the
 * dialog's header (TaskDialogHeading).
 */
function TaskEditMain({
  task,
  draft,
  busy,
  patch,
  finish,
  onTitlePaste,
  onTitleEnter,
  onDescriptionDone,
  children,
}: Pick<
  Props,
  'task' | 'draft' | 'busy' | 'patch' | 'finish' | 'onTitlePaste' | 'onTitleEnter' | 'onDescriptionDone' | 'children'
>) {
  return (
    <div className="task-edit-main">
      <div className="task-title-row">
        {task && (
          <button
            type="button"
            className={`task-finish priority-${draft.priority}${task.completed ? ' is-completed' : ''}`}
            aria-label={task.completed ? 'Reopen task' : 'Complete task'}
            title={task.completed ? 'Reopen task' : 'Complete task'}
            disabled={busy}
            onClick={() => void finish()}
          >
            <Check size={13} />
          </button>
        )}
        <label className="visually-hidden" htmlFor="task-title">
          Task name
        </label>
        <textarea
          id="task-title"
          className="title-input"
          ref={focusOnMount}
          data-autofocus
          placeholder="Task name"
          enterKeyHint={task ? 'done' : 'send'}
          value={draft.title}
          // Read-only rather than disabled while saving: a disabled field loses focus, and the next name needs it.
          readOnly={busy}
          onChange={(event) => patch('title', event.target.value)}
          onKeyDown={(event) => enterActs(event, onTitleEnter)}
          onPaste={onTitlePaste}
          rows={1}
          maxLength={500}
          required
        />
      </div>
      {task ? (
        <TaskDescription
          value={draft.description}
          onChange={(value) => patch('description', value)}
          onDone={onDescriptionDone}
          busy={busy}
        />
      ) : (
        <>
          <label className="visually-hidden" htmlFor="task-description">
            Description
          </label>
          <textarea
            id="task-description"
            className="description-input"
            placeholder="Description (Markdown)"
            value={draft.description}
            readOnly={busy}
            onChange={(event) => patch('description', event.target.value)}
            rows={2}
          />
        </>
      )}
      {children}
    </div>
  );
}

/** The time in the draft's zone, as the time field shows it (HH:MM). */
function draftTime(draft: TaskDraft, timeZone: string) {
  if (!draft.dueDatetime) return '';
  return new Date(draft.dueDatetime).toLocaleTimeString('sv-SE', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: draft.dueTimezone || timeZone || undefined,
  });
}

/** Date (with time and repeat), deadline and, once there is a deadline, how far ahead of it to start. */
function DateGroup({ props, openProperty, propertyOpenChange }: GroupProps) {
  const { task, draft, catalog, busy, patch, dateText, preview, setDateText, setPreview, previewDate } = props;
  const { setDate, setTime, executable, leadDays, onLeadChange } = props;
  return (
    <div className="task-property-group">
      <SchedulePicker
        label="Date"
        open={openProperty === 'date'}
        onOpenChange={propertyOpenChange('date')}
        value={draft.dueDate}
        disabled={busy}
        timeZone={draft.dueTimezone || catalog.timeZone}
        onChange={(value) => {
          if (!value) patch('recurrence', '');
          return setDate(value);
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={previewDate}
        takeTyped={props.dates.date}
        preview={preview}
        typedTime={props.typedTime}
        time={draftTime(draft, catalog.timeZone)}
        onTimeChange={executable ? setTime : undefined}
        recurrence={draft.recurrence}
        onRecurrenceChange={(value) => {
          patch('recurrence', value);
          setPreview('');
        }}
      />
      <SchedulePicker
        label="Deadline"
        open={openProperty === 'deadline'}
        onOpenChange={propertyOpenChange('deadline')}
        value={draft.deadline}
        disabled={busy}
        timeZone={catalog.timeZone}
        takeTyped={props.dates.deadline}
        onChange={(value) => {
          patch('deadline', value);
          if (!value) onLeadChange(0);
        }}
      />
      {draft.deadline && (
        // ui: task.details/start-ahead
        <StartAheadPicker
          days={leadDays}
          deadline={draft.deadline}
          disabled={busy || Boolean(task?.completed)}
          onChange={onLeadChange}
        />
      )}
    </div>
  );
}

/** Priority, labels and, for an executable task, its estimate. Effort is a planning row. */
function PriorityGroup({ props, openProperty, propertyOpenChange }: GroupProps) {
  const { draft, catalog, busy, patch, executable } = props;
  return (
    <div className="task-property-group">
      <PriorityChips value={draft.priority} disabled={busy} onChange={(value) => patch('priority', value)} />
      <LabelPicker
        labels={catalog.labels}
        selectedIds={draft.labelIds}
        onChange={(ids) => patch('labelIds', ids)}
        disabled={busy}
        open={openProperty === 'labels'}
        onOpenChange={propertyOpenChange('labels')}
      />
      {executable && <EstimateField draft={draft} busy={busy} patch={patch} />}
    </div>
  );
}

// ui: task.details/properties
/** The properties column (the Mac app's sideProperties): project; date, deadline, start ahead; priority, labels. */
function TaskProperties({ props }: { props: Props }) {
  const { catalog, draft, busy, setDraft } = props;
  const [openProperty, setOpenProperty] = useState<string | null>(null);
  const propertyOpenChange: OpenChange = (name) => (open) =>
    setOpenProperty((current) => (open ? name : current === name ? null : current));
  return (
    <aside className="task-properties">
      <div className="task-property-group">
        <ProjectPicker
          catalog={catalog}
          projectId={draft.projectId}
          sectionId={draft.sectionId}
          disabled={busy}
          open={openProperty === 'project'}
          onOpenChange={propertyOpenChange('project')}
          onChange={(projectId, sectionId) =>
            setDraft((current) => ({
              ...current,
              projectId,
              sectionId,
              parentId: current.projectId === projectId ? current.parentId : '',
            }))
          }
        />
      </div>
      <DateGroup props={props} openProperty={openProperty} propertyOpenChange={propertyOpenChange} />
      <PriorityGroup props={props} openProperty={openProperty} propertyOpenChange={propertyOpenChange} />
    </aside>
  );
}

/** An estimate in whole minutes, for an executable task. */
// ui: task.details/estimate
/** An estimate, picked from the shared list (ui-spec estimateOptions: None, 15m … 4h), never typed. */
function EstimateField({ draft, busy, patch, icon }: Pick<Props, 'draft' | 'busy' | 'patch'> & { icon?: ReactNode }) {
  const minutes = draft.durationMinutes || 0;
  const options = estimateOptions(minutes).map((value) => ({ value, label: value ? minutesLabel(value) : 'None' }));
  return (
    <div className="task-property task-effort-field">
      <span className="property-heading">
        {icon}
        Estimate
      </span>
      <Select
        label="Estimate"
        plain
        value={minutes}
        options={options}
        disabled={busy}
        onChange={(value) => patch('durationMinutes', value)}
      />
    </div>
  );
}

/**
 * A Step's only properties, one row each under its description (the Mac app's PropertyRow): when to do it (a date with
 * its time) and how long it takes. It keeps its parent's project, deadline, priority and labels, so its details show
 * none of them.
 */
function StepProperties({ props }: { props: Props }) {
  const { draft, catalog, busy, patch, dateText, preview, setDateText, setPreview, previewDate, setDate, setTime } =
    props;
  const [open, setOpen] = useState(false);
  return (
    <div className="task-step-properties">
      <SchedulePicker
        label="Date"
        icon={<CalendarDays size={15} aria-hidden="true" />}
        open={open}
        onOpenChange={setOpen}
        value={draft.dueDate}
        disabled={busy}
        timeZone={draft.dueTimezone || catalog.timeZone}
        onChange={(value) => {
          if (!value) patch('recurrence', '');
          return setDate(value);
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={previewDate}
        takeTyped={props.dates.date}
        preview={preview}
        time={draftTime(draft, catalog.timeZone)}
        onTimeChange={setTime}
        recurrence={draft.recurrence}
        onRecurrenceChange={(value) => {
          patch('recurrence', value);
          setPreview('');
        }}
      />
      <EstimateField draft={draft} busy={busy} patch={patch} icon={<Timer size={15} aria-hidden="true" />} />
    </div>
  );
}

export function TaskFields(props: Props) {
  return (
    <div className="task-edit-body">
      <TaskEditMain
        task={props.task}
        draft={props.draft}
        busy={props.busy}
        patch={props.patch}
        finish={props.finish}
        onTitlePaste={props.onTitlePaste}
        onTitleEnter={props.onTitleEnter}
        onDescriptionDone={props.onDescriptionDone}
      >
        {props.isStep && <StepProperties props={props} />}
        {props.children}
      </TaskEditMain>
      {!props.isStep && <TaskProperties props={props} />}
    </div>
  );
}
