import { ExecutionFields, type ExecutionMode } from '@ziyixi/planning-ui/ExecutionFields';
import { Folder, Target, X } from 'lucide-react';
import { Select } from '@ziyixi/ui-kit';
import type { PlanningDraft } from '../task-planning';
import type { ReactNode } from 'react';
import './task-planning.css';

const STAGES = [
  { value: 'none', label: 'Not planned' },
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

// feature: task.planning
export function TaskPlanningFields({
  value,
  onChange,
  onExecutionChange,
  disabled,
  goal,
}: {
  value: PlanningDraft;
  onChange: <K extends keyof PlanningDraft>(field: K, value: PlanningDraft[K]) => void;
  onExecutionChange: (mode: ExecutionMode) => void;
  disabled: boolean;
  goal?: ReactNode;
}) {
  const mode = value.quick ? 'quick' : value.singleAction ? 'standalone' : 'steps';
  // A Quick action goes straight to a day and is never planned by stage: Quick clears the stage and greys it out.
  return (
    <section className="task-planning-fields" aria-label="Task planning">
      <div className="task-planning-selects">
        <div
          className="task-planning-select"
          data-off={value.quick ? '' : undefined}
          title={value.quick ? 'A Quick action has no planning stage.' : undefined}
        >
          <span className="task-planning-label" aria-hidden="true">
            <Target size={16} />
            Planning
          </span>
          <span className="task-planning-select-control">
            <Select
              label="Planning stage"
              value={value.stage}
              disabled={disabled || value.quick}
              options={STAGES}
              onChange={(stage) => onChange('stage', stage)}
            />
          </span>
        </div>
        <div className="task-planning-select">
          <span className="task-planning-label" aria-hidden="true">
            <Folder size={16} />
            Context
          </span>
          <span className="task-planning-select-control">
            <Select
              label="Task context"
              value={value.area}
              disabled={disabled}
              options={AREAS}
              onChange={(area) => onChange('area', area)}
            />
          </span>
        </div>
      </div>
      <SavedPlanningFlags value={value} onClear={(field) => onChange(field, false)} disabled={disabled} />
      {goal && <div className="task-goal-field">{goal}</div>}
      <ExecutionFields
        mode={mode}
        routine={value.routine}
        onModeChange={onExecutionChange}
        onRoutineChange={(checked) => onChange('routine', checked)}
        disabled={disabled}
      />
    </section>
  );
}
