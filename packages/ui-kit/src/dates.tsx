import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { KitIcon } from './icons.tsx';
import { Popover, type CloseReason } from './Popover.tsx';
import { KIT_WORDS, useKitWords, type KitLanguage, type KitWords } from './words.ts';

/** A calendar day as YYYY-MM-DD in the browser's zone (what the kit's date controls read and write). */
export function dayOf(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${String(date.getFullYear())}-${month}-${String(date.getDate()).padStart(2, '0')}`;
}

/** Noon of a day, so adding days never trips over a daylight-saving change. */
function noon(day: string): Date {
  return new Date(`${day}T12:00:00`);
}

/** `day` moved by `days` calendar days. */
export function shiftDay(day: string, days: number): string {
  const date = noon(day);
  date.setDate(date.getDate() + days);
  return dayOf(date);
}

/** `day` moved by `months`, kept inside the target month (31 March − 1 month = 28/29 February). */
function shiftMonth(day: string, months: number): string {
  const date = noon(`${day.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + months);
  const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(Number(day.slice(8)), last));
  return dayOf(date);
}

function wordsOf(words: KitWords, day: string, today: string): string {
  return words.day(noon(day), day.slice(0, 4) !== today.slice(0, 4));
}

/** 12月12日 周六 (Sat, Dec 12 in English), with the year when it is not this year's. */
export function dayLabel(day: string, today = dayOf(new Date()), language: KitLanguage = 'zh'): string {
  return wordsOf(KIT_WORDS[language], day, today);
}

export interface CalendarProps {
  /** The chosen day (YYYY-MM-DD), or '' for none. */
  value: string;
  onChange: (day: string) => void;
  /** The first and last days that may be chosen (YYYY-MM-DD). */
  min?: string;
  max?: string;
  /** The day marked as today; the browser's today by default. */
  today?: string;
  /** The grid's name for assistive technology. */
  label?: string;
}

/**
 * One month of days (Sunday first) with the chosen day filled and today ringed. Arrows move a day or a week, Home/End
 * to the week's ends, PageUp/PageDown a month; Enter or a click chooses. Days outside min/max cannot be chosen.
 */
export function Calendar({ value, onChange, min, max, today = dayOf(new Date()), label }: CalendarProps) {
  const words = useKitWords();
  const [focused, setFocused] = useState(value || today);
  const grid = useRef<HTMLDivElement>(null);
  // Set by the keyboard: the focus follows `focused` once the (maybe new) month is drawn.
  const follow = useRef(false);
  useEffect(() => {
    if (!follow.current) return;
    follow.current = false;
    grid.current?.querySelector<HTMLElement>(`[data-day="${focused}"]`)?.focus();
  }, [focused]);
  const month = focused.slice(0, 7);
  const first = `${month}-01`;
  const start = shiftDay(first, -noon(first).getDay());
  const days = Array.from({ length: 42 }, (_, index) => shiftDay(start, index));
  const allowed = (day: string) => (min === undefined || day >= min) && (max === undefined || day <= max);
  const move = (next: string) => {
    follow.current = true;
    setFocused(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, day: string) => {
    const weekday = noon(day).getDay();
    const steps: Record<string, () => string> = {
      ArrowLeft: () => shiftDay(day, -1),
      ArrowRight: () => shiftDay(day, 1),
      ArrowUp: () => shiftDay(day, -7),
      ArrowDown: () => shiftDay(day, 7),
      Home: () => shiftDay(day, -weekday),
      End: () => shiftDay(day, 6 - weekday),
      PageUp: () => shiftMonth(day, -1),
      PageDown: () => shiftMonth(day, 1),
    };
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    move(step());
  };
  return (
    <div className="pc-calendar" data-month={month}>
      <div className="pc-calendar-head">
        <span className="pc-calendar-title" aria-live="polite">
          {words.month(Number(month.slice(0, 4)), Number(month.slice(5)))}
        </span>
        <button
          type="button"
          className="pc-icon-btn"
          data-size="s"
          data-turn="previous"
          aria-label={words.previousMonth}
          onClick={() => setFocused(shiftMonth(focused, -1))}
        >
          <KitIcon name="chevronLeft" />
        </button>
        <button
          type="button"
          className="pc-icon-btn"
          data-size="s"
          data-turn="next"
          aria-label={words.nextMonth}
          onClick={() => setFocused(shiftMonth(focused, 1))}
        >
          <KitIcon name="chevronRight" />
        </button>
      </div>
      <div className="pc-calendar-grid" role="grid" aria-label={label ?? words.chooseDate} ref={grid}>
        <div role="row" className="pc-calendar-week">
          {words.weekdays.map((weekday, index) => (
            <span
              role="columnheader"
              className="pc-calendar-weekday"
              key={words.weekdayNames[index]}
              aria-label={words.weekdayNames[index]}
            >
              {weekday}
            </span>
          ))}
        </div>
        {Array.from({ length: 6 }, (_, week) => (
          <div role="row" className="pc-calendar-week" key={week}>
            {days.slice(week * 7, week * 7 + 7).map((day) => (
              <button
                type="button"
                role="gridcell"
                key={day}
                className="pc-calendar-day"
                data-day={day}
                data-outside={day.slice(0, 7) === month ? undefined : ''}
                aria-label={wordsOf(words, day, '')}
                aria-selected={day === value}
                aria-current={day === today ? 'date' : undefined}
                aria-disabled={allowed(day) ? undefined : true}
                tabIndex={day === focused ? 0 : -1}
                onFocus={() => setFocused(day)}
                onKeyDown={(event) => onKeyDown(event, day)}
                onClick={() => {
                  if (allowed(day)) onChange(day);
                }}
              >
                {Number(day.slice(8))}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export interface DateFieldProps {
  /** What the day is for: the trigger's name, and its visible label with `showLabel`. */
  label: string;
  showLabel?: boolean;
  /** YYYY-MM-DD, or '' for none. */
  value: string;
  onChange: (day: string) => void;
  min?: string;
  max?: string;
  /** Shown when no day is chosen. */
  placeholder?: string;
  /** Offer 清除 in the panel (the value may be ''). */
  clearable?: boolean;
  disabled?: boolean;
  /** Take the focus when a dialog opens (a dialog focuses the first element marked `data-autofocus`). */
  firstFocus?: boolean;
}

/**
 * A day, chosen from the kit's own calendar panel (never the browser's date picker): a field-like trigger showing
 * the day in words, and a frosted panel with the month, 今天 and, when allowed, 清除.
 */
export function DateField(props: DateFieldProps) {
  const { label, showLabel, value, onChange, min, max, placeholder, clearable, disabled, firstFocus } = props;
  const words = useKitWords();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const today = dayOf(new Date());
  const close = (reason: CloseReason | 'pick') => {
    setOpen(false);
    if (reason !== 'outside' && reason !== 'blur') trigger.current?.focus({ preventScroll: true });
  };
  const pick = (day: string) => {
    close('pick');
    if (day !== value) onChange(day);
  };
  const todayAllowed = (min === undefined || today >= min) && (max === undefined || today <= max);
  const text = value ? wordsOf(words, value, today) : (placeholder ?? words.chooseDate);
  const button = (
    <button
      ref={trigger}
      type="button"
      id={id}
      className="pc-select"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={showLabel ? undefined : `${label}${words.colon}${text}`}
      aria-labelledby={showLabel ? `${id}-label ${id}` : undefined}
      disabled={disabled}
      data-autofocus={firstFocus ? '' : undefined}
      onClick={() => setOpen(!open)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        setOpen(true);
      }}
    >
      <span className="pc-select-value" data-empty={value ? undefined : ''}>
        {text}
      </span>
      <span className="pc-select-chevron">
        <KitIcon name="chevronDown" />
      </span>
    </button>
  );
  return (
    <>
      {showLabel ? (
        <div className="pc-form-row">
          <span className="pc-label" id={`${id}-label`}>
            {label}
          </span>
          {button}
        </div>
      ) : (
        button
      )}
      <Popover open={open} anchor={trigger} onClose={close} role="dialog" aria-label={label}>
        <DatePanelBody
          value={value}
          today={today}
          min={min}
          max={max}
          label={label}
          onPick={pick}
          todayAllowed={todayAllowed}
          clearable={clearable === true}
        />
      </Popover>
    </>
  );
}

function DatePanelBody({
  value,
  today,
  min,
  max,
  label,
  onPick,
  todayAllowed,
  clearable,
}: {
  value: string;
  today: string;
  min: string | undefined;
  max: string | undefined;
  label: string;
  onPick: (day: string) => void;
  todayAllowed: boolean;
  clearable: boolean;
}) {
  const words = useKitWords();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The chosen day (or today) takes the focus as the panel opens, so the arrows work at once.
    panel.current?.querySelector<HTMLElement>('.pc-calendar-day[tabindex="0"]')?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="pc-date-panel" ref={panel}>
      <Calendar value={value} onChange={onPick} min={min} max={max} today={today} label={label} />
      <div className="pc-date-panel-foot">
        <button type="button" className="pc-link" disabled={!todayAllowed} onClick={() => onPick(today)}>
          {words.today}
        </button>
        {clearable && value ? (
          <button type="button" className="pc-link" onClick={() => onPick('')}>
            {words.clear}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface TimeFieldProps {
  /** The visible label above the box (also its name). */
  label: string;
  /** HH:MM (24-hour), or '' for none. */
  value: string;
  onChange: (time: string) => void;
  disabled?: boolean;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * A time of day in 24-hour HH:MM, typed into the kit's field (never the browser's time picker): hours and minutes are
 * two small boxes; ArrowUp/ArrowDown step them, and a value only reaches `onChange` once both parts are valid.
 */
export function TimeField({ label, value, onChange, disabled }: TimeFieldProps) {
  const words = useKitWords();
  const id = useId();
  const [hours = '', minutes = ''] = value ? value.split(':') : [];
  const [draft, setDraft] = useState<{ hours: string; minutes: string } | null>(null);
  const shown = draft ?? { hours, minutes };
  const commit = (next: { hours: string; minutes: string }) => {
    setDraft(next);
    const h = Number(next.hours);
    const m = Number(next.minutes);
    const valid = /^\d{1,2}$/.test(next.hours) && /^\d{1,2}$/.test(next.minutes) && h < 24 && m < 60;
    if (valid) onChange(`${two(h)}:${two(m)}`);
    if (next.hours === '' && next.minutes === '') onChange('');
  };
  const step = (part: 'hours' | 'minutes', by: number) => {
    const limit = part === 'hours' ? 24 : 60;
    const current = Number(shown[part] || 0);
    commit({ ...shown, [part]: two((current + by + limit) % limit) });
  };
  const box = (part: 'hours' | 'minutes', name: string) => (
    <input
      id={part === 'hours' ? id : undefined}
      className="pc-time-part"
      type="text"
      inputMode="numeric"
      maxLength={2}
      placeholder="--"
      aria-label={`${label}${words.colon}${name}`}
      value={shown[part]}
      disabled={disabled}
      onChange={(event) => commit({ ...shown, [part]: event.currentTarget.value.replace(/\D/g, '') })}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        step(part, event.key === 'ArrowUp' ? 1 : -1);
      }}
    />
  );
  return (
    <div className="pc-form-row">
      <label className="pc-label" htmlFor={id}>
        {label}
      </label>
      <div
        className="pc-field pc-time"
        role="group"
        aria-label={label}
        onBlur={(event) => {
          // Half-typed parts are dropped once the focus leaves both boxes (not when it moves from hours to minutes).
          if (!event.currentTarget.contains(event.relatedTarget)) setDraft(null);
        }}
      >
        {box('hours', words.hours)}
        <span aria-hidden="true">:</span>
        {box('minutes', words.minutes)}
      </div>
    </div>
  );
}
