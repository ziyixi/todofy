import { useState } from 'react';
import { Clock3 } from 'lucide-react';
import { Select } from '@ziyixi/ui-kit';
import {
  START_AHEAD_MAX_DAYS,
  openStartAhead,
  pickStartAheadUnit,
  startAheadAmount,
  typeStartAhead,
  type StartAheadUnit,
} from '../start-ahead';

// feature: task.field.start-ahead
export function StartAheadPicker({
  days,
  disabled,
  deadline,
  onChange,
}: {
  days: number;
  deadline: string;
  disabled: boolean;
  onChange: (days: number) => void;
}) {
  // The unit the details open in; it changes only when picked (start-ahead.ts).
  const [unit, setUnit] = useState<StartAheadUnit>(() => openStartAhead(days).unit);
  const field = { days, unit };
  const amount = startAheadAmount(field);
  return (
    <div className="start-ahead-field">
      <span className="property-heading">Start ahead</span>
      <span className="start-ahead-controls">
        <Clock3 size={16} aria-hidden="true" />
        <input
          aria-label="Start ahead amount"
          type="number"
          min={0}
          max={startAheadAmount({ days: START_AHEAD_MAX_DAYS, unit })}
          step={1}
          value={amount || ''}
          placeholder="0"
          disabled={disabled}
          onChange={(event) => onChange(typeStartAhead(field, Number(event.target.value)).days)}
        />
        <Select
          label="Start ahead unit"
          size="s"
          value={unit}
          disabled={disabled}
          options={[
            { value: 'days', label: 'days' },
            { value: 'weeks', label: 'weeks' },
          ]}
          onChange={(next) => {
            const picked = pickStartAheadUnit(field, next);
            setUnit(picked.unit);
            onChange(picked.days);
          }}
        />
      </span>
      <small>
        {deadline ? 'Appears in Parked when the start window opens.' : 'Add a deadline to set its start window.'}
      </small>
    </div>
  );
}
