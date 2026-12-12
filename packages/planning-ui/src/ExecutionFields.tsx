import { Play, Repeat2 } from 'lucide-react';
import { Segmented, Switch } from '@ziyixi/ui-kit';
import { words } from './i18n';
import type { Language } from './model';
import './execution-fields.css';

export type ExecutionMode = 'steps' | 'standalone' | 'quick';

/** The planning flags a mode sets; routine and the task's other flags stay as they are. */
export function executionFlags(mode: ExecutionMode) {
  return { singleAction: mode !== 'steps', quick: mode === 'quick' };
}

export interface ExecutionFieldsProps {
  mode: ExecutionMode;
  routine: boolean;
  onModeChange: (mode: ExecutionMode) => void;
  onRoutineChange: (routine: boolean) => void;
  disabled: boolean;
  language?: Language;
}

export function ExecutionFields({
  mode,
  routine,
  onModeChange,
  onRoutineChange,
  disabled,
  language = 'en',
}: ExecutionFieldsProps) {
  const text = words(language);
  const modes = [
    ['steps', text.executionSteps, text.executionStepsHint],
    ['standalone', text.executionStandalone, text.executionStandaloneHint],
    ['quick', text.executionQuick, text.executionQuickHint],
  ] as const;
  return (
    <section className="task-execution">
      <div className="task-execution-mode">
        <div className="task-execution-title" aria-hidden="true">
          <Play size={18} aria-hidden="true" />
          {text.execution}
        </div>
        <div className="task-execution-options">
          <Segmented
            label={text.execution}
            options={modes.map(([value, label]) => ({ value, label }))}
            value={mode}
            disabled={disabled}
            onChange={onModeChange}
          />
        </div>
        <p className="task-execution-hint">{modes.find(([value]) => value === mode)?.[2]}</p>
      </div>
      <div className="task-execution-routine">
        <Switch checked={routine} disabled={disabled} onChange={onRoutineChange}>
          <Repeat2 size={17} aria-hidden="true" />
          {text.executionRoutine}
        </Switch>
      </div>
    </section>
  );
}
