import { useState, type ReactNode } from 'react';
import {
  Briefcase,
  CalendarRange,
  ChevronDown,
  ChevronUp,
  CirclePause,
  CirclePlay,
  LayoutGrid,
  Repeat2,
  Target,
  X,
  Zap,
} from 'lucide-react';
import { Segmented, Select } from '@ziyixi/ui-kit';
import { stageChoice, type ExecutionMode, type PlanningDraft } from '../task-planning';
import './task-planning.css';

const STAGES = [
  { value: 'none', label: 'Not planned' },
  { value: 'parked', label: 'Parked' },
  { value: 'quarterly', label: 'Quarter' },
  { value: 'monthly', label: 'Month' },
  { value: 'weekly', label: 'Week' },
  { value: 'committed', label: 'Committed' },
];
const AREAS = [
  { value: 'unassigned', label: 'Not set' },
  { value: 'work', label: 'Work' },
  { value: 'personal', label: 'Personal' },
];
const EFFORTS = [
  { value: '', label: 'Not set' },
  { value: 'deep', label: 'Deep work' },
  { value: 'shallow', label: 'Shallow work' },
];
const MODES: readonly { value: ExecutionMode; label: string; hint: string }[] = [
  { value: 'steps', label: 'Steps', hint: 'Plan the steps beneath this task.' },
  { value: 'standalone', label: 'Standalone', hint: 'Schedule this task directly in Plan or Focus.' },
  { value: 'quick', label: 'Quick', hint: 'A short standalone action for the Quick tray.' },
];
/** The folded line's words for a stage (the Mac app's planningSummary). */
const STAGE_SUMMARY: Record<string, string> = {
  parked: 'Parked',
  quarterly: 'This quarter',
  monthly: 'This month',
  weekly: 'This week',
  committed: 'Committed',
};
/** Folding Planning is remembered until it is opened again (the Mac app's tasks.details.planning-folded). */
const FOLDED_KEY = 'tasks.details.planning-folded';

/** Flags that details offer no switch for: a saved one shows as a chip that can only clear it. */
const CLEARABLE = [
  ['waiting', 'Waiting'],
  ['onHold', 'On hold'],
] as const;

export function SavedPlanningFlags({
  value,
  onClear,
  disabled,
}: {
  value: PlanningDraft;
  onClear: (field: (typeof CLEARABLE)[number][0]) => void;
  disabled: boolean;
}) {
  const saved = CLEARABLE.filter(([field]) => value[field]);
  if (!saved.length) return null;
  return (
    <div className="selected-labels task-planning-flags">
      {saved.map(([field, label]) => (
        <span className="selected-label" key={field}>
          {label}
          <button
            type="button"
            aria-label={`Clear ${label}`}
            title={`Clear ${label}`}
            disabled={disabled}
            onClick={() => onClear(field)}
          >
            <X size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

/** One planning property (the Mac app's PropertyRow): its icon and name, then its control. */
function PlanningRow({
  icon,
  label,
  off,
  title,
  className = '',
  children,
}: {
  icon: ReactNode;
  label: string;
  /** Does not apply now: the name greys out like its disabled control. */
  off?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`task-planning-row ${className}`} data-off={off ? '' : undefined} title={title}>
      <span className="task-planning-row-label" aria-hidden="true">
        {icon}
        {label}
      </span>
      <span className="task-planning-row-value">{children}</span>
    </div>
  );
}

/** "Not planned · Work" or "Routine · Work": the folded line. */
export function planningSummary(value: PlanningDraft, recurring = false) {
  const area = AREAS.find((item) => item.value === value.area && item.value !== 'unassigned')?.label;
  return [recurring ? 'Routine' : (STAGE_SUMMARY[stageChoice(value)] ?? 'Not planned'), area]
    .filter(Boolean)
    .join(' · ');
}

function readFolded() {
  try {
    return localStorage.getItem(FOLDED_KEY) === '1';
  } catch {
    return false;
  }
}

function storeFolded(folded: boolean) {
  try {
    if (folded) localStorage.setItem(FOLDED_KEY, '1');
    else localStorage.removeItem(FOLDED_KEY);
  } catch {
    // A browser without storage folds for this dialog only.
  }
}

/** The fold line: Planning, what it holds, and a chevron. */
function PlanningFold({
  value,
  recurring,
  folded,
  onToggle,
}: {
  value: PlanningDraft;
  recurring: boolean;
  folded: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" className="task-planning-fold" aria-expanded={!folded} onClick={onToggle}>
      <span className="task-planning-row-label">
        <LayoutGrid size={14} aria-hidden="true" />
        Planning
      </span>
      <span className="task-planning-summary">{planningSummary(value, recurring)}</span>
      {folded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronUp size={12} aria-hidden="true" />}
    </button>
  );
}

// feature: task.planning
// ui: task.details/planning
/**
 * Planning in task details (the Mac app's planningSection): a line that folds it, then one row each for Stage (or a
 * one-line Routine note when the task repeats), Context, saved status flags, Goal, Effort and Execution. It shows open
 * unless the owner folded it.
 */
export function TaskPlanningFields({
  value,
  recurring = false,
  onChange,
  onExecutionChange,
  disabled,
  goal,
  effort,
  onEffortChange,
}: {
  value: PlanningDraft;
  recurring?: boolean;
  onChange: <K extends keyof PlanningDraft>(field: K, value: PlanningDraft[K]) => void;
  onExecutionChange: (mode: ExecutionMode) => void;
  disabled: boolean;
  goal?: ReactNode;
  effort?: string;
  onEffortChange?: (effort: string) => void;
}) {
  const [folded, setFolded] = useState(readFolded);
  const mode: ExecutionMode = value.quick ? 'quick' : value.singleAction ? 'standalone' : 'steps';
  const toggle = () => {
    storeFolded(!folded);
    setFolded(!folded);
  };
  // A Quick action goes straight to a day and is never planned by stage: Quick clears the stage and greys it out.
  // A recurring task is an automatic Routine and excluded from weekly/monthly planning, so Stage is hidden.
  return (
    <section className="task-planning-fields" aria-label="Task planning">
      <PlanningFold value={value} recurring={recurring} folded={folded} onToggle={toggle} />
      {!folded && (
        <div className="task-planning-rows">
          {recurring ? (
            <p className="task-planning-routine-note">
              <Repeat2 size={14} aria-hidden="true" />
              <span>Recurring task · automatic Routine, excluded from weekly/monthly planning.</span>
            </p>
          ) : (
            <PlanningRow
              icon={<CalendarRange size={14} />}
              label="Stage"
              off={value.quick}
              title={value.quick ? 'A Quick action has no planning stage.' : undefined}
            >
              <Select
                label="Planning stage"
                plain
                value={stageChoice(value)}
                disabled={disabled || value.quick}
                options={STAGES}
                onChange={(stage) => {
                  if (stage === 'parked') onChange('parked', true);
                  else onChange('stage', stage);
                }}
              />
            </PlanningRow>
          )}
          <PlanningRow icon={<Briefcase size={14} />} label="Context">
            <Select
              label="Task context"
              plain
              value={value.area}
              disabled={disabled}
              options={AREAS}
              onChange={(area) => onChange('area', area)}
            />
          </PlanningRow>
          {(value.waiting || value.onHold) && (
            <PlanningRow icon={<CirclePause size={14} />} label="Status">
              <SavedPlanningFlags value={value} onClear={(field) => onChange(field, false)} disabled={disabled} />
            </PlanningRow>
          )}
          {goal && (
            <PlanningRow icon={<Target size={14} />} label="Goal" className="task-goal-field">
              {goal}
            </PlanningRow>
          )}
          {onEffortChange && (
            <PlanningRow icon={<Zap size={14} />} label="Effort">
              <Select
                label="Effort"
                plain
                value={effort ?? ''}
                disabled={disabled}
                options={EFFORTS}
                onChange={onEffortChange}
              />
            </PlanningRow>
          )}
          <PlanningRow
            icon={<CirclePlay size={14} />}
            label="Execution"
            className="task-planning-execution"
            title={MODES.find((item) => item.value === mode)?.hint}
          >
            <Segmented
              label="Execution"
              options={MODES}
              value={mode}
              disabled={disabled}
              onChange={onExecutionChange}
            />
          </PlanningRow>
        </div>
      )}
    </section>
  );
}
