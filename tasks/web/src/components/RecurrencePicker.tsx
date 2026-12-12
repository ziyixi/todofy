import { Checkbox, Pills, Select } from '@ziyixi/ui-kit';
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

type Update = (change: Partial<RepeatOptions>) => void;

/** A weekly repeat's days; the last chosen day cannot be cleared. */
function RepeatDays({ repeat, disabled, update }: { repeat: RepeatOptions; disabled: boolean; update: Update }) {
  return (
    <div className="repeat-row">
      <span aria-hidden="true">On</span>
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
      <span aria-hidden="true">Month</span>
      <Select
        label="Repeat month"
        size="s"
        value={repeat.month}
        disabled={disabled}
        options={['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map(
          (label, index) => ({ value: index + 1, label }),
        )}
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
      <div className="repeat-row">
        <span aria-hidden="true">Repeat</span>
        <Select<RepeatFrequency | 'custom'>
          label="Repeat"
          size="s"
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
      {custom && <p className="muted">Your existing schedule is unchanged. Choose a frequency to replace it.</p>}
      {!custom && !['none', 'weekdays'].includes(repeat.frequency) && (
        <>
          <label className="repeat-interval">
            <span>Every</span>
            <input
              aria-label="Repeat interval"
              type="number"
              min={1}
              max={365}
              value={repeat.interval}
              disabled={disabled}
              onChange={(event) =>
                update({
                  interval: Math.max(1, Math.min(365, Number(event.target.value) || 1)),
                })
              }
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
              <span aria-hidden="true">Day</span>
              <Select
                label="Day of month"
                size="s"
                value={repeat.monthDay}
                disabled={disabled}
                options={[
                  ...Array.from(
                    {
                      length:
                        repeat.frequency === 'yearly' ? new Date(Date.UTC(2000, repeat.month, 0)).getUTCDate() : 31,
                    },
                    (_, index) => ({ value: index + 1, label: String(index + 1) }),
                  ),
                  ...(repeat.frequency === 'monthly' ? [{ value: -1, label: 'Last day' }] : []),
                ]}
                onChange={(monthDay) => update({ monthDay })}
              />
            </div>
          )}
          <div className="repeat-anchor">
            <Checkbox
              checked={repeat.afterCompletion}
              disabled={disabled}
              onChange={(afterCompletion) => update({ afterCompletion })}
            >
              Count from completion
            </Checkbox>
          </div>
        </>
      )}
    </div>
  );
}
