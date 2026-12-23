import { useState } from 'react';
import { Pills, Select, Switch } from '@ziyixi/ui-kit';
import { Repeat2 } from 'lucide-react';
import { REPEAT_DAYS, readRepeat, writeRepeat, type RepeatOptions, type RepeatFrequency } from '../recurrence-controls';
import './recurrence-picker.css';

const FREQUENCIES: { value: RepeatFrequency; label: string }[] = [
  { value: 'none', label: 'Does not repeat' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

type Update = (change: Partial<RepeatOptions>) => void;

/** A weekly repeat's days; the last chosen day cannot be cleared. */
function RepeatDays({ repeat, disabled, update }: { repeat: RepeatOptions; disabled: boolean; update: Update }) {
  return (
    <div className="repeat-row">
      <Pills
        label="On"
        options={REPEAT_DAYS.map((day, index) => ({
          value: day,
          short: ['M', 'T', 'W', 'T', 'F', 'S', 'S'][index] ?? day,
          label: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][index] ?? day,
        }))}
        values={repeat.days}
        disabled={disabled}
        keepOne
        onChange={(days) => update({ days })}
      />
    </div>
  );
}

/** A yearly repeat's month; a day past the month's end moves to its last day. */
function RepeatMonth({ repeat, disabled, update }: { repeat: RepeatOptions; disabled: boolean; update: Update }) {
  return (
    <div className="repeat-row">
      <Select
        label="Repeat month"
        size="s"
        value={repeat.month}
        disabled={disabled}
        options={MONTHS.map((label, index) => ({ value: index + 1, label }))}
        onChange={(month) =>
          update({
            month,
            monthDay: Math.min(repeat.monthDay, new Date(Date.UTC(2000, month, 0)).getUTCDate()),
          })
        }
      />
    </div>
  );
}

// feature: task.field.recurrence
// ui: date.panel/repeat
/**
 * Repeat, open under the time as on the Mac: the frequency on its own line, then every N days, weeks, months or
 * years, the weekdays, the month and day, and counting from completion, indented under it.
 */
export function RecurrencePicker({
  value,
  date,
  disabled,
  onChange,
}: {
  value: string;
  date: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const repeat = readRepeat(value, date);
  const update: Update = (change) => onChange(writeRepeat({ ...repeat, ...change, preserved: undefined }));
  const custom = Boolean(repeat.preserved);
  return (
    <div className="repeat-controls">
      <div className="schedule-section-head">
        <Repeat2 size={13} aria-hidden="true" />
        <span className="schedule-section-title" aria-hidden="true">
          Repeat
        </span>
        <Select<RepeatFrequency | 'custom'>
          label="Repeat"
          plain
          value={custom ? 'custom' : repeat.frequency}
          disabled={disabled}
          options={[
            ...FREQUENCIES,
            ...(custom ? [{ value: 'custom' as const, label: 'Existing custom schedule' }] : []),
          ]}
          onChange={(frequency) => {
            if (frequency !== 'custom') update({ frequency });
          }}
        />
      </div>
      {custom && (
        <p className="repeat-details muted">Your existing schedule is unchanged. Choose a frequency to replace it.</p>
      )}
      {!custom && !['none', 'weekdays'].includes(repeat.frequency) && (
        <RepeatDetails repeat={repeat} disabled={disabled} update={update} />
      )}
    </div>
  );
}

/** Every N, the weekdays, the month and day, and Count from completion, indented under the frequency. */
function RepeatDetails({ repeat, disabled, update }: { repeat: RepeatOptions; disabled: boolean; update: Update }) {
  const [draft, setDraft] = useState<string>();
  return (
    <div className="repeat-details">
      <label className="repeat-interval">
        <span>Every</span>
        <input
          aria-label="Repeat interval"
          type="number"
          min={1}
          max={365}
          value={draft ?? repeat.interval}
          disabled={disabled}
          onChange={(event) => {
            const { value, valueAsNumber: interval } = event.currentTarget;
            setDraft(value);
            if (Number.isInteger(interval) && interval >= 1 && interval <= 365) update({ interval });
          }}
          onBlur={() => {
            if (draft === undefined) return;
            const interval = Math.max(1, Math.min(365, Math.trunc(Number(draft)) || 1));
            if (interval !== repeat.interval) update({ interval });
            setDraft(undefined);
          }}
        />
        <span>
          {
            {
              daily: 'days',
              weekly: 'weeks',
              monthly: 'months',
              yearly: 'years',
            }[repeat.frequency as 'daily' | 'weekly' | 'monthly' | 'yearly']
          }
        </span>
      </label>
      {!repeat.afterCompletion && repeat.frequency === 'weekly' && (
        <RepeatDays repeat={repeat} disabled={disabled} update={update} />
      )}
      {!repeat.afterCompletion && repeat.frequency === 'yearly' && (
        <RepeatMonth repeat={repeat} disabled={disabled} update={update} />
      )}
      {!repeat.afterCompletion && ['monthly', 'yearly'].includes(repeat.frequency) && (
        <div className="repeat-row">
          <Select
            label="Day of month"
            size="s"
            value={repeat.monthDay}
            disabled={disabled}
            options={[
              ...Array.from(
                {
                  length: repeat.frequency === 'yearly' ? new Date(Date.UTC(2000, repeat.month, 0)).getUTCDate() : 31,
                },
                (_, index) => ({ value: index + 1, label: `Day ${String(index + 1)}` }),
              ),
              ...(repeat.frequency === 'monthly' ? [{ value: -1, label: 'Last day' }] : []),
            ]}
            onChange={(monthDay) => update({ monthDay })}
          />
        </div>
      )}
      <div className="repeat-anchor">
        <Switch
          checked={repeat.afterCompletion}
          disabled={disabled}
          onChange={(afterCompletion) => update({ afterCompletion })}
        >
          Count from completion
        </Switch>
      </div>
    </div>
  );
}
