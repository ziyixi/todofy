import { useState } from 'react';
import { DateField, LinkButton, Pills, Segmented, Select, Switch } from '@ziyixi/ui-kit';
import { Repeat2 } from 'lucide-react';
import {
  MONTH_SHORT,
  REPEAT_DAYS,
  WEEKDAY_CODES,
  WEEKEND_CODES,
  daysInMonth,
  isWeekdaysRepeat,
  nextOccurrencePreview,
  ordinalWeekdayOf,
  readRepeat,
  sortMonthDays,
  sortMonths,
  supportsAfterCompletion,
  validCalendarDay,
  writeRepeat,
  type RepeatEndMode,
  type RepeatFrequency,
  type RepeatMonthlyMode,
  type RepeatOptions,
  type RepeatOrdinal,
  type RepeatWeekdayTarget,
} from '../recurrence-controls';
import './recurrence-picker.css';

type RepeatPreset = 'daily' | 'weekdays' | 'weekly' | 'monthly';

const PRESETS: { value: RepeatPreset; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

const FREQUENCIES: { value: RepeatFrequency; label: string }[] = [
  { value: 'none', label: 'Does not repeat' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly', label: 'Yearly' },
];

const PATTERN_MODES: { value: RepeatMonthlyMode; label: string }[] = [
  { value: 'day', label: 'On day' },
  { value: 'weekday', label: 'On weekday' },
];

const ALL_ORDINALS: { value: RepeatOrdinal; label: string }[] = [
  { value: 1, label: '1st' },
  { value: 2, label: '2nd' },
  { value: 3, label: '3rd' },
  { value: 4, label: '4th' },
  { value: -1, label: 'Last' },
];

const EDGE_ORDINALS: { value: RepeatOrdinal; label: string }[] = [
  { value: 1, label: '1st' },
  { value: -1, label: 'Last' },
];

const WEEKDAY_TARGETS: { value: RepeatWeekdayTarget; label: string }[] = [
  { value: 'MO', label: 'Monday' },
  { value: 'TU', label: 'Tuesday' },
  { value: 'WE', label: 'Wednesday' },
  { value: 'TH', label: 'Thursday' },
  { value: 'FR', label: 'Friday' },
  { value: 'SA', label: 'Saturday' },
  { value: 'SU', label: 'Sunday' },
  { value: 'weekday', label: 'Weekday' },
  { value: 'weekend', label: 'Weekend day' },
];

const END_MODES: { value: RepeatEndMode; label: string }[] = [
  { value: 'never', label: 'Never' },
  { value: 'until', label: 'On date' },
  { value: 'count', label: 'After' },
];

type Update = (change: Partial<RepeatOptions>) => void;

function defaultUntilDate(date: string): string {
  const safe = validCalendarDay(date) ? date : '2026-01-01';
  const y = Number(safe.slice(0, 4)) + 1;
  const m = Number(safe.slice(5, 7));
  const d = Math.min(Number(safe.slice(8, 10)), daysInMonth(y, m));
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A weekly repeat's days with 1-click Weekdays / Weekends shortcuts; the last chosen day cannot be cleared. */
function RepeatDays({
  repeat,
  disabled,
  update,
  onKeepWeekly,
}: {
  repeat: RepeatOptions;
  disabled: boolean;
  update: Update;
  onKeepWeekly: () => void;
}) {
  return (
    <div className="repeat-weekly-block">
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
          onChange={(days) => {
            onKeepWeekly();
            update({ days });
          }}
        />
      </div>
      <div className="repeat-shortcuts">
        <LinkButton
          disabled={disabled}
          onClick={() => {
            onKeepWeekly();
            update({ days: [...WEEKDAY_CODES] });
          }}
        >
          Weekdays
        </LinkButton>
        <LinkButton
          disabled={disabled}
          onClick={() => {
            onKeepWeekly();
            update({ days: [...WEEKEND_CODES] });
          }}
        >
          Weekends
        </LinkButton>
      </div>
    </div>
  );
}

/** A yearly repeat's months (multi-select pills); at least one month stays selected. */
function RepeatMonths({ repeat, disabled, update }: { repeat: RepeatOptions; disabled: boolean; update: Update }) {
  const selected = repeat.months.length ? repeat.months : [repeat.month];
  return (
    <div className="repeat-months">
      <Pills
        label="Repeat months"
        options={MONTH_SHORT.map((label, index) => ({
          value: String(index + 1),
          short: label,
          label,
        }))}
        values={selected.map(String)}
        disabled={disabled}
        keepOne
        onChange={(raw) => {
          const months = sortMonths(raw.map(Number));
          const first = months[0] ?? 1;
          const maxDay = months.length === 1 ? daysInMonth(2000, first) : 31;
          const nextDays = sortMonthDays(
            (repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay]).map((d) =>
              d === -1 ? -1 : Math.min(d, maxDay),
            ),
          );
          update({
            month: first,
            months,
            monthDay: nextDays[0] ?? 1,
            monthDays: nextDays,
            afterCompletion: months.length > 1 ? false : repeat.afterCompletion,
          });
        }}
      />
    </div>
  );
}

/** Compact 7-column multi-day grid (1..31 + Last) for picking multiple days of a month. */
function RepeatDayGrid({
  days,
  maxDay,
  disabled,
  onToggle,
}: {
  days: readonly number[];
  maxDay: number;
  disabled: boolean;
  onToggle: (day: number) => void;
}) {
  return (
    <div className="repeat-day-grid" role="group" aria-label="Days of month">
      {Array.from({ length: maxDay }, (_, i) => i + 1).map((day) => {
        const active = days.includes(day);
        return (
          <button
            key={day}
            type="button"
            className="repeat-day-cell"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onToggle(day)}
          >
            {day}
          </button>
        );
      })}
      <button
        type="button"
        className="repeat-day-cell repeat-day-last"
        aria-pressed={days.includes(-1)}
        disabled={disabled}
        onClick={() => onToggle(-1)}
      >
        Last
      </button>
    </div>
  );
}

/** Monthly & Yearly pattern controls: On day(s) (with optional multi-day grid) vs On weekday (nth/last). */
function RepeatPattern({
  repeat,
  date,
  disabled,
  update,
}: {
  repeat: RepeatOptions;
  date: string;
  disabled: boolean;
  update: Update;
}) {
  const days = sortMonthDays(repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay]);
  const [multiOpen, setMultiOpen] = useState(days.length > 1);
  const maxDay =
    repeat.frequency === 'yearly' && (repeat.months.length ? repeat.months : [repeat.month]).length === 1
      ? daysInMonth(2000, repeat.months[0] ?? repeat.month)
      : 31;
  const isEdgeTarget = repeat.weekdayTarget === 'weekday' || repeat.weekdayTarget === 'weekend';
  const toggleDay = (day: number) => {
    const next = days.includes(day) ? days.filter((d) => d !== day) : sortMonthDays([...days, day]);
    if (!next.length) return;
    update({
      monthDay: next[0] ?? 1,
      monthDays: next,
      afterCompletion: next.length > 1 || next[0] === -1 ? false : repeat.afterCompletion,
    });
  };
  return (
    <>
      <div className="repeat-mode">
        <Segmented<RepeatMonthlyMode>
          plain
          label="Repeat by"
          value={repeat.monthlyMode}
          disabled={disabled}
          options={PATTERN_MODES}
          onChange={(monthlyMode) => {
            if (monthlyMode === 'weekday') {
              const prefill = ordinalWeekdayOf(date);
              update({
                monthlyMode: 'weekday',
                weekdayOrdinal: prefill.ordinal,
                weekdayTarget: prefill.target,
                afterCompletion: false,
              });
            } else {
              update({ monthlyMode: 'day' });
            }
          }}
        />
      </div>
      {repeat.monthlyMode === 'day' ? (
        <>
          <div className="repeat-row">
            <Select
              label="Day of month"
              size="s"
              value={days.length > 1 ? 0 : (days[0] ?? 1)}
              disabled={disabled}
              options={[
                ...(days.length > 1
                  ? [{ value: 0, label: days.map((d) => (d === -1 ? 'Last' : String(d))).join(', ') }]
                  : []),
                ...Array.from({ length: maxDay }, (_, index) => ({
                  value: index + 1,
                  label: `Day ${String(index + 1)}`,
                })),
                { value: -1, label: 'Last day' },
              ]}
              onChange={(monthDay) => {
                if (monthDay === 0) return;
                setMultiOpen(false);
                update({
                  monthDay,
                  monthDays: [monthDay],
                  afterCompletion: monthDay === -1 ? false : repeat.afterCompletion,
                });
              }}
            />
            <LinkButton disabled={disabled} onClick={() => setMultiOpen((open) => !open)}>
              {multiOpen ? 'Done' : days.length > 1 ? 'Edit days' : 'Multiple days'}
            </LinkButton>
          </div>
          {multiOpen && <RepeatDayGrid days={days} maxDay={maxDay} disabled={disabled} onToggle={toggleDay} />}
        </>
      ) : (
        <div className="repeat-row repeat-weekday-row">
          <Select<RepeatOrdinal>
            label="Weekday position"
            size="s"
            value={isEdgeTarget && repeat.weekdayOrdinal !== -1 ? 1 : repeat.weekdayOrdinal}
            disabled={disabled}
            options={isEdgeTarget ? EDGE_ORDINALS : ALL_ORDINALS}
            onChange={(weekdayOrdinal) => update({ weekdayOrdinal, afterCompletion: false })}
          />
          <Select<RepeatWeekdayTarget>
            label="Weekday"
            size="s"
            value={repeat.weekdayTarget}
            disabled={disabled}
            options={WEEKDAY_TARGETS}
            onChange={(weekdayTarget) => {
              const edge = weekdayTarget === 'weekday' || weekdayTarget === 'weekend';
              const weekdayOrdinal: RepeatOrdinal = edge && repeat.weekdayOrdinal !== -1 ? 1 : repeat.weekdayOrdinal;
              update({ weekdayTarget, weekdayOrdinal, afterCompletion: false });
            }}
          />
        </div>
      )}
    </>
  );
}

/** Collapsible/compact Ends row: Never (1 line, zero clutter) / On date / After N times. */
function RepeatEnds({
  repeat,
  date,
  disabled,
  update,
}: {
  repeat: RepeatOptions;
  date: string;
  disabled: boolean;
  update: Update;
}) {
  const [countDraft, setCountDraft] = useState<string>();
  return (
    <div className="repeat-ends">
      <div className="repeat-ends-head">
        <span>Ends</span>
        <Select<RepeatEndMode>
          label="Ends"
          plain
          value={repeat.endMode}
          disabled={disabled}
          options={END_MODES}
          onChange={(endMode) => {
            if (endMode === 'until') {
              update({ endMode: 'until', until: repeat.until || defaultUntilDate(date) });
            } else if (endMode === 'count') {
              update({ endMode: 'count', count: Math.max(1, Math.min(999, repeat.count || 5)) });
            } else {
              update({ endMode: 'never', until: '' });
            }
          }}
        />
      </div>
      {repeat.endMode === 'until' && (
        <div className="repeat-row">
          <DateField
            label="End date"
            value={repeat.until}
            min={validCalendarDay(date) ? date : undefined}
            disabled={disabled}
            onChange={(until) => {
              if (validCalendarDay(until)) update({ endMode: 'until', until });
            }}
          />
        </div>
      )}
      {repeat.endMode === 'count' && (
        <label className="repeat-interval">
          <input
            aria-label="Repeat count"
            type="number"
            min={1}
            max={999}
            value={countDraft ?? repeat.count}
            disabled={disabled}
            onChange={(event) => {
              const { value, valueAsNumber: count } = event.currentTarget;
              setCountDraft(value);
              if (Number.isInteger(count) && count >= 1 && count <= 999) update({ endMode: 'count', count });
            }}
            onBlur={() => {
              if (countDraft === undefined) return;
              const count = Math.max(1, Math.min(999, Math.trunc(Number(countDraft)) || 1));
              if (count !== repeat.count) update({ endMode: 'count', count });
              setCountDraft(undefined);
            }}
          />
          <span>{repeat.count === 1 ? 'time' : 'times'}</span>
        </label>
      )}
    </div>
  );
}

function activeRepeatPreset(repeat: RepeatOptions, custom: boolean, weekdays: boolean): RepeatPreset | '' {
  if (custom) return '';
  if (weekdays) return 'weekdays';
  if (repeat.interval !== 1 || repeat.afterCompletion || repeat.endMode !== 'never') return '';
  if (repeat.frequency === 'daily') return 'daily';
  if (repeat.frequency === 'weekly' && repeat.days.length === 1) return 'weekly';
  const singleNumberedMonthDay =
    repeat.frequency === 'monthly' &&
    repeat.monthlyMode === 'day' &&
    repeat.monthDays.length === 1 &&
    repeat.monthDays[0] !== -1;
  return singleNumberedMonthDay ? 'monthly' : '';
}

function visibleFrequency(repeat: RepeatOptions, weekdays: boolean, keepWeeklyOpen: boolean): RepeatFrequency {
  const weeklyOpen = keepWeeklyOpen && (repeat.frequency === 'weekly' || repeat.frequency === 'weekdays');
  return weekdays && !weeklyOpen ? 'weekdays' : repeat.frequency;
}

// feature: task.field.recurrence
// ui: date.panel/repeat
/**
 * Repeat, open above the month as on the Mac: the frequency on its own line, quick one-click presets, then every N
 * days/weeks/months/years, weekday/month/day patterns, compatible completion anchor, collapsible Ends, and live preview.
 */
export function RecurrencePicker({
  value,
  date,
  today,
  disabled,
  onChange,
}: {
  value: string;
  date: string;
  today?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [keepWeeklyOpen, setKeepWeeklyOpen] = useState(false);
  const repeat = readRepeat(value, date);
  const update: Update = (change) => onChange(writeRepeat({ ...repeat, ...change, preserved: undefined }));
  const custom = Boolean(repeat.preserved);
  const weekdays = isWeekdaysRepeat(repeat);
  const shownFrequency = visibleFrequency(repeat, weekdays, keepWeeklyOpen);
  const activePreset = activeRepeatPreset(repeat, custom, weekdays);
  const effectiveToday = today ?? date;
  const pickPreset = (preset: RepeatPreset) => {
    setKeepWeeklyOpen(false);
    const fresh = readRepeat('', date);
    onChange(writeRepeat({ ...fresh, frequency: preset, interval: 1, afterCompletion: false, endMode: 'never' }));
  };
  const selectFrequency = (frequency: RepeatFrequency | 'custom') => {
    if (frequency === 'custom') return;
    setKeepWeeklyOpen(frequency === 'weekly');
    if (frequency === 'weekly' && weekdays) {
      const fresh = readRepeat('', date);
      onChange(writeRepeat({ ...fresh, frequency: 'weekly', interval: 1, afterCompletion: false }));
    } else {
      update({ frequency });
    }
  };
  const weekdayPreview = shownFrequency === 'weekdays' ? nextOccurrencePreview(value, date, effectiveToday) : '';
  const frequencyOptions = custom
    ? [...FREQUENCIES, { value: 'custom' as const, label: 'Existing custom schedule' }]
    : FREQUENCIES;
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
          value={custom ? 'custom' : shownFrequency}
          disabled={disabled}
          options={frequencyOptions}
          onChange={selectFrequency}
        />
      </div>
      <div className="repeat-presets">
        <Segmented<RepeatPreset | ''>
          plain
          label="Repeat presets"
          value={activePreset}
          disabled={disabled}
          options={PRESETS}
          onChange={(preset) => {
            if (preset) pickPreset(preset);
          }}
        />
      </div>
      {custom && (
        <p className="repeat-details muted">Your existing schedule is unchanged. Choose a frequency to replace it.</p>
      )}
      {!custom && shownFrequency === 'weekdays' && (
        <div className="repeat-details">
          <RepeatEnds repeat={repeat} date={date} disabled={disabled} update={update} />
          {weekdayPreview && <p className="repeat-next-preview">{weekdayPreview}</p>}
        </div>
      )}
      {!custom && !['none', 'weekdays'].includes(shownFrequency) && (
        <RepeatDetails
          value={value}
          repeat={repeat}
          date={date}
          today={effectiveToday}
          disabled={disabled}
          update={update}
          onKeepWeekly={() => setKeepWeeklyOpen(true)}
        />
      )}
    </div>
  );
}

/** Every N, weekdays/months/pattern, compatible Count from completion, Ends, and next occurrence preview. */
function RepeatDetails({
  value,
  repeat,
  date,
  today,
  disabled,
  update,
  onKeepWeekly,
}: {
  value: string;
  repeat: RepeatOptions;
  date: string;
  today: string;
  disabled: boolean;
  update: Update;
  onKeepWeekly: () => void;
}) {
  const [draft, setDraft] = useState<string>();
  const preview = nextOccurrencePreview(value, date, today);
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
            const { value: text, valueAsNumber: interval } = event.currentTarget;
            setDraft(text);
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
        <RepeatDays repeat={repeat} disabled={disabled} update={update} onKeepWeekly={onKeepWeekly} />
      )}
      {!repeat.afterCompletion && repeat.frequency === 'yearly' && (
        <RepeatMonths repeat={repeat} disabled={disabled} update={update} />
      )}
      {!repeat.afterCompletion && (repeat.frequency === 'monthly' || repeat.frequency === 'yearly') && (
        <RepeatPattern repeat={repeat} date={date} disabled={disabled} update={update} />
      )}
      {supportsAfterCompletion(repeat) && (
        <div className="repeat-anchor">
          <Switch
            checked={repeat.afterCompletion}
            disabled={disabled}
            onChange={(afterCompletion) => update({ afterCompletion })}
          >
            Count from completion
          </Switch>
        </div>
      )}
      <RepeatEnds repeat={repeat} date={date} disabled={disabled} update={update} />
      {preview && <p className="repeat-next-preview">{preview}</p>}
    </div>
  );
}
