import { useState, type ClipboardEvent, type ReactNode } from 'react';
import { ChartNoAxesColumnIncreasing, Check, ChevronRight, Clock3 } from 'lucide-react';
import { Select } from '@ziyixi/ui-kit';
import type { Catalog, Task, TaskDraft } from '../api';
import { LabelPicker } from './LabelPicker';
import { TaskDescription } from './TaskDescription';
import { ProjectPicker } from './ProjectPicker';
import { PriorityPicker } from './PriorityPicker';
import { SchedulePicker } from './SchedulePicker';
import { StartAheadPicker } from './StartAheadPicker';

const EFFORTS = [
  { value: '', label: 'Not set' },
  { value: 'deep', label: 'Deep work' },
  { value: 'shallow', label: 'Shallow work' },
];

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
  patch: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void;
  onDescriptionDone: () => Promise<boolean>;
  setDraft: React.Dispatch<React.SetStateAction<TaskDraft>>;
  setDateText: (value: string) => void;
  setPreview: (value: string) => void;
  previewDate: () => Promise<void>;
  setDate: (value: string) => Promise<void>;
  setTime: (value: string) => Promise<void>;
  finish: () => Promise<void>;
  onOpen: (id: string) => void;
  /** A paste into the name, which a new task's dialog may turn into one task per line. */
  onTitlePaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}
type OpenChange = (name: string) => (open: boolean) => void;
interface GroupProps {
  props: Props;
  openProperty: string | null;
  propertyOpenChange: OpenChange;
}

/** The parent link, the complete button, the name and the description, then the dialog's own sections. */
function TaskEditMain({
  task,
  draft,
  busy,
  patch,
  finish,
  onOpen,
  onTitlePaste,
  onDescriptionDone,
  children,
}: Pick<
  Props,
  'task' | 'draft' | 'busy' | 'patch' | 'finish' | 'onOpen' | 'onTitlePaste' | 'onDescriptionDone' | 'children'
>) {
  return (
    <div className="task-edit-main">
      {task?.parentId && (
        <button
          type="button"
          className="text-button parent-link"
          aria-label="Open parent task"
          onClick={() => onOpen(task.parentId)}
        >
          {task.parentTitle || 'Parent task'}
          <ChevronRight size={14} />
        </button>
      )}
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
          value={draft.title}
          disabled={busy}
          onChange={(event) => patch('title', event.target.value)}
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
            placeholder="Description"
            value={draft.description}
            disabled={busy}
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

/** Date (with time and repeat), deadline and how far ahead of it to start. */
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
          if (!value) {
            patch('recurrence', '');
            setDateText('');
            setPreview('');
          }
          return setDate(value);
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={previewDate}
        preview={preview}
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
        onChange={(value) => {
          patch('deadline', value);
          if (!value) onLeadChange(0);
        }}
      />
      <StartAheadPicker
        days={leadDays}
        deadline={draft.deadline}
        disabled={busy || Boolean(task?.completed) || !draft.deadline}
        onChange={onLeadChange}
      />
    </div>
  );
}

/** Priority, labels, effort and, for an executable task, its estimate. */
function PriorityGroup({ props, openProperty, propertyOpenChange }: GroupProps) {
  const { draft, catalog, busy, patch, executable } = props;
  return (
    <div className="task-property-group">
      <PriorityPicker
        value={draft.priority}
        disabled={busy}
        open={openProperty === 'priority'}
        onOpenChange={propertyOpenChange('priority')}
        onChange={(value) => patch('priority', value)}
      />
      <LabelPicker
        labels={catalog.labels}
        selectedIds={draft.labelIds}
        onChange={(ids) => patch('labelIds', ids)}
        disabled={busy}
        open={openProperty === 'labels'}
        onOpenChange={propertyOpenChange('labels')}
      />
      <div className="task-effort-field">
        <span className="property-heading" aria-hidden="true">
          Effort
        </span>
        <Select
          label="Effort"
          icon={<ChartNoAxesColumnIncreasing size={16} aria-hidden="true" />}
          value={draft.effort}
          disabled={busy}
          options={EFFORTS}
          onChange={(effort) => patch('effort', effort)}
        />
      </div>
      {executable && <EstimateField draft={draft} busy={busy} patch={patch} />}
    </div>
  );
}

/** The properties column: project, the date group and the priority group. */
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
function EstimateField({ draft, busy, patch }: Pick<Props, 'draft' | 'busy' | 'patch'>) {
  return (
    <label className="task-effort-field">
      <span className="property-heading">Estimate</span>
      <span className="task-select-control task-estimate-control">
        <Clock3 size={16} aria-hidden="true" />
        <input
          aria-label="Duration (minutes)"
          type="number"
          min={0}
          max={1440}
          step={1}
          value={draft.durationMinutes || ''}
          placeholder="Minutes"
          disabled={busy}
          onChange={(event) => patch('durationMinutes', Number(event.target.value))}
        />
      </span>
    </label>
  );
}

/**
 * A Step's only properties, in a row under its description: when to do it (a date with its time) and how long it
 * takes. It keeps its parent's project, deadline, priority and labels, so its details show none of them.
 */
function StepProperties({ props }: { props: Props }) {
  const { draft, catalog, busy, patch, dateText, preview, setDateText, setPreview, previewDate, setDate, setTime } =
    props;
  const [open, setOpen] = useState(false);
  return (
    <div className="task-step-properties">
      <SchedulePicker
        label="Date"
        open={open}
        onOpenChange={setOpen}
        value={draft.dueDate}
        disabled={busy}
        timeZone={draft.dueTimezone || catalog.timeZone}
        onChange={(value) => {
          if (!value) {
            patch('recurrence', '');
            setDateText('');
            setPreview('');
          }
          return setDate(value);
        }}
        text={dateText}
        onTextChange={setDateText}
        onParse={previewDate}
        preview={preview}
        time={draftTime(draft, catalog.timeZone)}
        onTimeChange={setTime}
        recurrence={draft.recurrence}
        onRecurrenceChange={(value) => {
          patch('recurrence', value);
          setPreview('');
        }}
      />
      <EstimateField draft={draft} busy={busy} patch={patch} />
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
        onOpen={props.onOpen}
        onTitlePaste={props.onTitlePaste}
        onDescriptionDone={props.onDescriptionDone}
      >
        {props.isStep && <StepProperties props={props} />}
        {props.children}
      </TaskEditMain>
      {!props.isStep && <TaskProperties props={props} />}
    </div>
  );
}
