import { useRef, useState } from 'react';
import { Check, ExternalLink, Plus, X } from 'lucide-react';
import { DateField, KitLanguageScope, Select } from '@ziyixi/ui-kit';
import {
  DEFAULT_STEP_MINUTES,
  displayedTitle,
  formattedMinutes,
  hasPlanningFlag,
  isSchedulable,
  STEP_MINUTES,
  validMinutes,
} from './domain';
import { detailStatus } from './deadlines';
import { TaskDependencies } from './TaskDependencies';
import { ExecutionFields, executionFlags, type ExecutionMode } from './ExecutionFields';
import { words } from './i18n';
import { PARKED_LABEL } from './planning-outcomes';
import { PendingMark } from './StatusMarks';
import type {
  Area,
  Language,
  PlanningTask,
  PlusActions,
  RunOperation,
  Stage,
  StepDraft,
  TaskDependency,
} from './model';

/** The planning stages and areas the editor offers, in its order. */
const STAGES: readonly Stage[] = ['none', 'quarterly', 'monthly', 'weekly', 'committed'];
const AREAS: readonly Area[] = ['unassigned', 'work', 'personal'];

/** Start ahead in words: "3 days", or no lead. */
function leadText(days: number, language: Language) {
  if (!days) return words(language).noLead;
  return `${days} ${language === 'zh' ? '天' : days === 1 ? 'day' : 'days'}`;
}

/** Native start-ahead accepts a calendar-day count; legacy hosts retain their saved presets. */
export function LeadSelect({
  value,
  language,
  disabled,
  label,
  showLabel = false,
  size = 'm',
  onChange,
  customAllowed = false,
}: {
  value: number;
  language: Language;
  disabled: boolean;
  /** The field's name: shown above it with `showLabel`, otherwise its accessible name. */
  label: string;
  showLabel?: boolean;
  size?: 'm' | 's';
  onChange: (days: number) => void;
  customAllowed?: boolean;
}) {
  if (customAllowed) {
    const field = (
      <span className="plus-lead-custom">
        <input
          type="number"
          min={0}
          max={365}
          step={1}
          value={value || ''}
          placeholder={words(language).noLead}
          aria-label={showLabel ? undefined : label}
          disabled={disabled}
          onChange={(event) => {
            const days = Number(event.target.value);
            if (Number.isInteger(days) && days >= 0 && days <= 365) onChange(days);
          }}
        />
        <span>{language === 'zh' ? '天' : 'days'}</span>
      </span>
    );
    return showLabel ? (
      <label>
        {label}
        {field}
      </label>
    ) : (
      field
    );
  }
  // A legacy count that is no preset stays a choice, so the field shows it.
  const presets = [...new Set([0, 1, 3, 7, 14, 30, value])].sort((a, b) => a - b);
  return (
    <KitLanguageScope language={language}>
      <Select
        label={label}
        showLabel={showLabel}
        size={size}
        value={value}
        disabled={disabled}
        options={presets.map((days) => ({ value: days, label: leadText(days, language) }))}
        onChange={onChange}
      />
    </KitLanguageScope>
  );
}

export interface TaskEditorProps {
  task: PlanningTask;
  tasks: PlanningTask[];
  /** Every dependency, for the "Depends on" section. */
  dependencies: readonly TaskDependency[];
  language: Language;
  busy: boolean;
  /** The task's own drag is not yet confirmed. */
  pending?: boolean;
  run: RunOperation;
  actions: PlusActions;
  todayTaskIds: readonly string[];
  /** The account's today, for the deadline's status. */
  today: string;
  addFocus: (id: string) => void;
  onOpenTask: (id: string) => void;
  /** Opens a task the "Depends on" section names; its Todoist page (onOpenTask) when absent. */
  onOpenDependency?: (id: string) => void;
  onClose?: () => void;
  /** The heading's ID, which names the dialog. */
  titleId?: string;
}

export function TaskEditor({
  task,
  tasks,
  dependencies,
  language,
  busy,
  pending = false,
  run,
  actions,
  todayTaskIds,
  today,
  addFocus,
  onOpenTask,
  onOpenDependency,
  onClose,
  titleId,
}: TaskEditorProps) {
  const text = words(language);
  const planning = usePlanningDraft(task);
  const timing = useTimingDraft(task);
  const [announcement, setAnnouncement] = useState('');
  // From the fields as shown, so a date being chosen already says where it stands.
  const status = detailStatus(task, timing.deadline, timing.lead, today, language);
  // Choosing a stage takes it out of Parked, as a drag out of that lane does.
  const parked = hasPlanningFlag(task, PARKED_LABEL);

  async function savePlanning() {
    const { stage, savedStage, area } = planning;
    if (busy || !planning.changed || planning.conflict) return;
    if (
      await run(() =>
        actions.updateTask(task, {
          ...(stage !== savedStage ? { stage } : {}),
          ...(stage !== savedStage && stage !== 'none' && parked ? { parked: false } : {}),
          ...(area !== task.area ? { area } : {}),
        }),
      )
    )
      planning.discard();
  }
  async function saveTiming() {
    if (busy || !timing.changed || timing.conflict) return;
    if (await run(() => actions.updateLead(task, timing.deadline, timing.lead))) timing.discard();
  }

  return (
    <section className="plus-task-editor" aria-label={text.details}>
      <EditorHeader
        task={task}
        language={language}
        pending={pending}
        titleId={titleId}
        onOpenTask={onOpenTask}
        onClose={onClose}
      />
      <PlanningFields
        task={task}
        language={language}
        busy={busy}
        planning={planning}
        onEstimate={(minutes) => void run(() => actions.updateEstimate(task, minutes))}
        onSave={() => void savePlanning()}
      />
      {planning.conflict && (
        <ConflictAlert language={language} busy={busy} onKeep={planning.rebase} onLatest={planning.discard} />
      )}
      {task.planningFlags !== undefined && task.kind !== 'step' && (
        <TaskExecution task={task} language={language} busy={busy} run={run} actions={actions} />
      )}
      <ChildSteps
        task={task}
        tasks={tasks}
        language={language}
        busy={busy}
        todayTaskIds={todayTaskIds}
        addFocus={addFocus}
        onOpenTask={onOpenTask}
      />
      {task.kind !== 'step' && <NewSteps task={task} language={language} busy={busy} run={run} actions={actions} />}
      <DeadlineFields task={task} language={language} busy={busy} timing={timing} onSave={() => void saveTiming()} />
      {timing.conflict && (
        <ConflictAlert language={language} busy={busy} onKeep={timing.rebase} onLatest={timing.discard} />
      )}
      {status && (
        <p className="plus-muted">
          {status.text}
          {status.danger && <span className="planning-danger-text">{status.danger}</span>}
        </p>
      )}
      <TaskDependencies
        task={task}
        tasks={tasks}
        dependencies={dependencies}
        language={language}
        busy={busy}
        run={run}
        actions={actions}
        onOpen={onOpenDependency ?? onOpenTask}
        announce={setAnnouncement}
      />
      <p className="plus-sr-only" role="status">
        {announcement}
      </p>
    </section>
  );
}

/** The task's title, Close, and the note that other fields are in the task's own dialog. */
function EditorHeader({
  task,
  language,
  pending,
  titleId,
  onOpenTask,
  onClose,
}: Pick<TaskEditorProps, 'task' | 'language' | 'pending' | 'titleId' | 'onOpenTask' | 'onClose'>) {
  const text = words(language);
  return (
    <>
      <header className="plus-editor-header">
        <h2 id={titleId}>
          {displayedTitle(task.title)}
          {pending && <PendingMark language={language} />}
        </h2>
        {onClose && (
          <button className="plus-icon" aria-label={text.close} onClick={onClose}>
            <X size={18} />
          </button>
        )}
      </header>
      <p className="plus-muted plus-native-note">
        {text.native}{' '}
        <button className="plus-text-button" onClick={() => onOpenTask(task.id)}>
          {text.open}
          <ExternalLink size={12} />
        </button>
      </p>
    </>
  );
}

/**
 * Steps, Standalone or Quick, and Routine: each choice writes at once. Quick also clears the stage, since a Quick action
 * goes straight to a day and is never planned by stage (the task details do the same).
 */
function TaskExecution({
  task,
  language,
  busy,
  run,
  actions,
}: Pick<TaskEditorProps, 'task' | 'language' | 'busy' | 'run' | 'actions'>) {
  const execution: ExecutionMode = hasPlanningFlag(task, 'quick')
    ? 'quick'
    : hasPlanningFlag(task, 'task')
      ? 'standalone'
      : 'steps';
  return (
    <ExecutionFields
      mode={execution}
      routine={hasPlanningFlag(task, 'routine')}
      language={language}
      disabled={busy}
      onModeChange={(mode) => {
        if (mode === execution) return;
        const staged = mode === 'quick' && (task.explicitStage ?? task.stage) !== 'none';
        void run(() => actions.updateTask(task, { ...executionFlags(mode), ...(staged ? { stage: 'none' } : {}) }));
      }}
      onRoutineChange={(routine) => {
        void run(() => actions.updateTask(task, { routine }));
      }}
    />
  );
}

/** An edited stage or area, and the task as it was when the first of them was edited. */
interface PlanningDraft {
  base: PlanningTask;
  stage?: PlanningTask['stage'];
  area?: PlanningTask['area'];
}

/** A draft without the fields a read already shows as saved; none once nothing is left. */
function confirmedPlanning(current: PlanningDraft | undefined, task: PlanningTask, savedStage: PlanningTask['stage']) {
  if (!current || current.base.id !== task.id) return undefined;
  const stage = current.stage === savedStage ? undefined : current.stage;
  const area = current.area === task.area ? undefined : current.area;
  if (stage === current.stage && area === current.area) return current;
  return stage === undefined && area === undefined ? undefined : { ...current, stage, area };
}

/**
 * The stage and area as shown. Only edited fields have drafts; everything else follows the
 * refreshed task. A read may already contain the owner's choice: once confirmed, it is no longer a
 * draft. A field changed elsewhere since the edit started is a conflict the owner settles.
 */
function usePlanningDraft(task: PlanningTask) {
  const [planning, setPlanning] = useState<PlanningDraft>();
  const savedStage = task.explicitStage ?? task.stage;
  const [read, setRead] = useState({ id: task.id, stage: savedStage, area: task.area });
  if (read.id !== task.id || read.stage !== savedStage || read.area !== task.area) {
    setRead({ id: task.id, stage: savedStage, area: task.area });
    setPlanning((current) => confirmedPlanning(current, task, savedStage));
  }
  const stage = planning?.stage ?? savedStage;
  const area = planning?.area ?? task.area;
  return {
    savedStage,
    stage,
    area,
    changed: stage !== savedStage || area !== task.area,
    conflict: Boolean(
      planning &&
      ((stage !== savedStage && (planning.base.explicitStage ?? planning.base.stage) !== savedStage) ||
        (area !== task.area && planning.base.area !== task.area)),
    ),
    change: (change: { stage?: PlanningTask['stage']; area?: PlanningTask['area'] }) => {
      const next = {
        ...planning,
        base: {
          ...(planning?.base ?? task),
          // A field first edited after a refresh starts from what the owner now sees.
          ...(planning?.stage === undefined ? { stage: task.stage, explicitStage: task.explicitStage } : {}),
          ...(planning?.area === undefined ? { area: task.area } : {}),
        },
        ...change,
      };
      if (next.stage === savedStage) delete next.stage;
      if (next.area === task.area) delete next.area;
      setPlanning(next.stage === undefined && next.area === undefined ? undefined : next);
    },
    /** Keep my changes: they now replace what the task shows. */
    rebase: () => setPlanning((current) => current && { ...current, base: task }),
    discard: () => setPlanning(undefined),
  };
}

/** An edited deadline or start-ahead, and the task as it was when the first of them was edited. */
interface TimingDraft {
  base: PlanningTask;
  deadline?: string;
  leadDays?: number;
}

/** A draft without the fields a read already shows as saved; none once nothing is left. */
function confirmedTiming(current: TimingDraft | undefined, task: PlanningTask) {
  if (!current || current.base.id !== task.id) return undefined;
  const deadline = current.deadline === task.deadline ? undefined : current.deadline;
  const leadDays = current.leadDays === task.leadDays ? undefined : current.leadDays;
  if (deadline === current.deadline && leadDays === current.leadDays) return current;
  return deadline === undefined && leadDays === undefined ? undefined : { ...current, deadline, leadDays };
}

/** The deadline and start-ahead as shown, drafted as usePlanningDraft drafts the stage and area. */
function useTimingDraft(task: PlanningTask) {
  const [timing, setTiming] = useState<TimingDraft>();
  const [read, setRead] = useState({ id: task.id, deadline: task.deadline, leadDays: task.leadDays });
  if (read.id !== task.id || read.deadline !== task.deadline || read.leadDays !== task.leadDays) {
    setRead({ id: task.id, deadline: task.deadline, leadDays: task.leadDays });
    setTiming((current) => confirmedTiming(current, task));
  }
  const deadline = timing?.deadline ?? task.deadline;
  const lead = timing?.leadDays ?? task.leadDays;
  return {
    deadline,
    lead,
    changed: deadline !== task.deadline || lead !== task.leadDays,
    conflict: Boolean(
      timing &&
      ((deadline !== task.deadline && timing.base.deadline !== task.deadline) ||
        (lead !== task.leadDays && timing.base.leadDays !== task.leadDays)),
    ),
    change: (change: { deadline?: string; leadDays?: number }) => {
      const next = {
        ...timing,
        base: {
          ...(timing?.base ?? task),
          ...(timing?.deadline === undefined ? { deadline: task.deadline } : {}),
          ...(timing?.leadDays === undefined ? { leadDays: task.leadDays } : {}),
        },
        ...change,
      };
      if (next.deadline === task.deadline) delete next.deadline;
      if (next.leadDays === task.leadDays) delete next.leadDays;
      setTiming(next.deadline === undefined && next.leadDays === undefined ? undefined : next);
    },
    rebase: () => setTiming((current) => current && { ...current, base: task }),
    discard: () => setTiming(undefined),
  };
}

/** The task changed elsewhere since the edit started: keep the edit, or take the latest values. */
function ConflictAlert({
  language,
  busy,
  onKeep,
  onLatest,
}: {
  language: Language;
  busy: boolean;
  onKeep: () => void;
  onLatest: () => void;
}) {
  const text = words(language);
  return (
    <div role="alert" className="plus-muted">
      <p>{text.taskChanged}</p>
      <button className="plus-button" disabled={busy} onClick={onKeep}>
        {text.keepMyChanges}
      </button>{' '}
      <button className="plus-button" disabled={busy} onClick={onLatest}>
        {text.useLatestValues}
      </button>
    </div>
  );
}

/** Stage, area and estimate; the stage and area save together. */
function PlanningFields({
  task,
  language,
  busy,
  planning,
  onEstimate,
  onSave,
}: {
  task: PlanningTask;
  language: Language;
  busy: boolean;
  planning: ReturnType<typeof usePlanningDraft>;
  onEstimate: (minutes: number) => void;
  onSave: () => void;
}) {
  const text = words(language);
  const { stage, area } = planning;
  const estimateValues = [
    ...new Set([15, 30, 45, 60, 90, 120, ...(task.estimatedMinutes ? [task.estimatedMinutes] : [])]),
  ].sort((a, b) => a - b);
  return (
    <div className="plus-editor-planning">
      <KitLanguageScope language={language}>
        <Select
          label={text.mode}
          showLabel
          value={stage}
          // A Quick action has no stage.
          disabled={busy || hasPlanningFlag(task, 'quick')}
          options={STAGES.map((value) => ({ value, label: text[value] }))}
          onChange={(value) => planning.change({ stage: value })}
        />
        <Select
          label={`${text.work} / ${text.personal}`}
          showLabel
          value={area}
          disabled={busy}
          options={AREAS.map((value) => ({ value, label: text[value] }))}
          onChange={(value) => planning.change({ area: value })}
        />
        {isSchedulable(task) && (
          <Select
            label={text.estimate}
            showLabel
            value={task.estimatedMinutes ?? 0}
            disabled={busy}
            options={[
              { value: 0, label: text.unknown },
              ...estimateValues.map((value) => ({ value, label: formattedMinutes(value) })),
            ]}
            // Read now: a queued write runs after the field shows its saved value again.
            onChange={onEstimate}
          />
        )}
      </KitLanguageScope>
      <button className="plus-button" disabled={busy || !planning.changed || planning.conflict} onClick={onSave}>
        {text.save}
      </button>
    </div>
  );
}

/** The task's children, each opening its own editor; a schedulable one can join today's Focus. */
function ChildSteps({
  task,
  tasks,
  language,
  busy,
  todayTaskIds,
  addFocus,
  onOpenTask,
}: Pick<TaskEditorProps, 'task' | 'tasks' | 'language' | 'busy' | 'todayTaskIds' | 'addFocus' | 'onOpenTask'>) {
  const text = words(language);
  const children = tasks.filter((item) => item.parentId === task.id);
  const plannedToday = new Set(todayTaskIds);
  return (
    <>
      <div className="plus-section-title">
        <h3>{task.kind ? (language === 'zh' ? '子任务与步骤' : 'Subtasks & steps') : text.steps}</h3>
        <span>
          {children.length} {text.remaining}
        </span>
      </div>
      {children.length === 0 && <p className="plus-muted">{text.noChildren}</p>}
      <ul className="plus-steps">
        {children.map((child) => (
          <li key={child.id}>
            <button className="plus-child-title" onClick={() => onOpenTask(child.id)}>
              {displayedTitle(child.title)}
            </button>
            <span className="plus-muted">
              {!isSchedulable(child) && (language === 'zh' ? '子任务' : 'Subtask')}
              {isSchedulable(child) &&
                (child.estimatedMinutes ? `${child.estimatedMinutes} ${text.minutes}` : text.unknown)}
            </span>
            {isSchedulable(child) && (
              <button
                className="plus-icon"
                title={plannedToday.has(child.id) ? text.inToday : text.addFocus}
                aria-label={`${plannedToday.has(child.id) ? text.inToday : text.addFocus}: ${displayedTitle(child.title)}`}
                disabled={busy || plannedToday.has(child.id)}
                onClick={() => addFocus(child.id)}
              >
                {plannedToday.has(child.id) ? <Check size={16} /> : <Plus size={16} />}
              </button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** New steps, one per line, all with the time chosen (30 minutes unless another is). */
function NewSteps({
  task,
  language,
  busy,
  run,
  actions,
}: Pick<TaskEditorProps, 'task' | 'language' | 'busy' | 'run' | 'actions'>) {
  const text = words(language);
  const [lines, setLines] = useState('');
  const [minutes, setMinutes] = useState(String(DEFAULT_STEP_MINUTES));
  const requestId = useRef(crypto.randomUUID());
  const drafts: StepDraft[] = lines
    .split('\n')
    .map((title) => title.trim())
    .filter(Boolean)
    .map((title) => ({ title, estimatedMinutes: Number(minutes) }));
  async function addSteps() {
    if (!drafts.length) return;
    // Only App's re-read shows the new steps: the write confirms nothing to merge.
    const saved = await run(async () => {
      await actions.createSteps(task, drafts, requestId.current);
    });
    if (saved) {
      setLines('');
      requestId.current = crypto.randomUUID();
    }
  }
  return (
    <>
      <label className="plus-sr-only" htmlFor="plus-step-lines">
        {text.addSteps}
      </label>
      <textarea
        id="plus-step-lines"
        value={lines}
        onChange={(event) => setLines(event.target.value)}
        placeholder={text.stepPlaceholder}
        rows={3}
        disabled={busy}
      />
      <div className="plus-estimate-presets">
        <span>{text.estimate}</span>
        {STEP_MINUTES.map((value) => (
          <button
            key={value}
            className={minutes === String(value) ? 'selected' : ''}
            aria-pressed={minutes === String(value)}
            onClick={() => setMinutes(String(value))}
            disabled={busy}
          >
            {`${value} ${text.minutes}`}
          </button>
        ))}
        <input
          className="plus-custom-minutes"
          type="number"
          min="1"
          max="1440"
          value={minutes}
          onChange={(event) => setMinutes(event.target.value)}
          aria-label={text.estimate}
        />
      </div>
      {Number(minutes) >= 120 && <p className="plus-warning">{text.longStep}</p>}
      <div className="plus-editor-actions">
        <button
          className="plus-button plus-primary"
          disabled={busy || !drafts.length || !validMinutes(Number(minutes || NaN))}
          onClick={() => void addSteps()}
        >
          <Plus size={15} />
          {text.addSteps}
        </button>
      </div>
    </>
  );
}

/** The deadline and how many days ahead to start, which save together. */
function DeadlineFields({
  task,
  language,
  busy,
  timing,
  onSave,
}: {
  task: PlanningTask;
  language: Language;
  busy: boolean;
  timing: ReturnType<typeof useTimingDraft>;
  onSave: () => void;
}) {
  const text = words(language);
  return (
    <>
      <div className="plus-section-title">
        <h3>{text.deadline}</h3>
      </div>
      <div className="plus-deadline-fields">
        <KitLanguageScope language={language}>
          <DateField
            label={text.deadline}
            showLabel
            clearable
            value={timing.deadline}
            disabled={busy}
            onChange={(deadline) => timing.change({ deadline })}
          />
        </KitLanguageScope>
        <LeadSelect
          label={text.lead}
          showLabel
          value={timing.lead}
          customAllowed={Boolean(task.kind)}
          language={language}
          disabled={busy}
          onChange={(leadDays) => timing.change({ leadDays })}
        />
        <button className="plus-button" disabled={busy || !timing.changed || timing.conflict} onClick={onSave}>
          {text.save}
        </button>
      </div>
    </>
  );
}
