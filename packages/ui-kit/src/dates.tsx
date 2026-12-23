import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { KitIcon } from './icons.tsx';
import { Popover, type CloseReason } from './Popover.tsx';
import { dayOf, dayWords, monthDays, shiftMonth, stepDay } from './days.ts';
import { useKitWords } from './words.ts';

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
  const days = monthDays(month);
  const allowed = (day: string) => (min === undefined || day >= min) && (max === undefined || day <= max);
  const move = (next: string) => {
    follow.current = true;
    setFocused(next);
  };
  const outside = (day: string) => day.slice(0, 7) !== month;
  const choose = (day: string) => {
    if (!allowed(day)) return;
    // The month of a day outside the shown one is turned to by its click, never by its press: a grid redrawn under
    // the pointer takes the pressed day away before the click.
    if (outside(day)) move(day);
    onChange(day);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, day: string) => {
    const next = stepDay(event.key, day);
    if (next === null) return;
    event.preventDefault();
    move(next);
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
                data-outside={outside(day) ? '' : undefined}
                aria-label={dayWords(words, day, '')}
                aria-selected={day === value}
                aria-current={day === today ? 'date' : undefined}
                aria-disabled={allowed(day) ? undefined : true}
                tabIndex={day === focused ? 0 : -1}
                onFocus={() => {
                  if (!outside(day)) setFocused(day);
                }}
                onKeyDown={(event) => onKeyDown(event, day)}
                onClick={() => choose(day)}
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
  const text = value ? dayWords(words, value, today) : (placeholder ?? words.chooseDate);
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

/** The HH:MM two typed parts make, '' when both are empty, or null while they make no time. */
function typedTime(parts: { hours: string; minutes: string }): string | null {
  if (parts.hours === '' && parts.minutes === '') return '';
  const h = Number(parts.hours);
  const m = Number(parts.minutes);
  const valid = /^\d{1,2}$/.test(parts.hours) && /^\d{1,2}$/.test(parts.minutes) && h < 24 && m < 60;
  return valid ? `${two(h)}:${two(m)}` : null;
}

/**
 * A time of day in 24-hour HH:MM, typed into the kit's field (never the browser's time picker): hours and minutes are
 * two small boxes; ArrowUp/ArrowDown step them. A box marks its number when the focus or a press reaches it, and a
 * whole hour goes on to the minutes, so 1430 is typed straight over a set time. A value only reaches `onChange` once
 * both parts are valid and the one being typed is finished: it has two digits, or Enter or leaving the field ends it
 * (9 is 09), so the 3 of 30 is never taken for 03.
 */
export function TimeField({ label, value, onChange, disabled }: TimeFieldProps) {
  const words = useKitWords();
  const id = useId();
  const [hours = '', minutes = ''] = value ? value.split(':') : [];
  /** What is typed; `half` while its last part has one digit and `onChange` has not heard of it. */
  const [draft, setDraft] = useState<{ hours: string; minutes: string; half: boolean } | null>(null);
  const shown = { hours: draft?.hours ?? hours, minutes: draft?.minutes ?? minutes };
  const minutesBox = useRef<HTMLInputElement>(null);
  /** The field itself went on to the minutes and no key came since: a Tab typed by habit after the hour stays there. */
  const wentOn = useRef(false);
  const commit = (next: { hours: string; minutes: string }, half: boolean) => {
    setDraft({ ...next, half });
    const time = half ? null : typedTime(next);
    if (time !== null) onChange(time);
  };
  const type = (part: 'hours' | 'minutes', text: string) => {
    const digits = text.replace(/\D/g, '');
    commit({ ...shown, [part]: digits }, digits.length === 1);
    if (part === 'minutes' || digits.length < 2 || Number(digits) >= 24) return;
    minutesBox.current?.focus();
    wentOn.current = true;
  };
  /** Enter, or the focus leaving both boxes, ends a part of one digit. */
  const finish = () => {
    if (!draft?.half) return;
    const time = typedTime(draft);
    setDraft({ ...draft, half: false });
    if (time !== null && time !== value) onChange(time);
  };
  const step = (part: 'hours' | 'minutes', by: number) => {
    const limit = part === 'hours' ? 24 : 60;
    const current = Number(shown[part] || 0);
    commit({ ...shown, [part]: two((current + by + limit) % limit) }, false);
  };
  const box = (part: 'hours' | 'minutes', name: string) => (
    <input
      ref={part === 'minutes' ? minutesBox : undefined}
      id={part === 'hours' ? id : undefined}
      className="pc-time-part"
      type="text"
      inputMode="numeric"
      maxLength={2}
      placeholder="--"
      aria-label={`${label}${words.colon}${name}`}
      value={shown[part]}
      disabled={disabled}
      onChange={(event) => type(part, event.currentTarget.value)}
      onFocus={(event) => {
        wentOn.current = false;
        event.currentTarget.select();
      }}
      // The press puts its caret after the focus came, so the number is marked once more.
      onClick={(event) => event.currentTarget.select()}
      onKeyDown={(event) => {
        if (event.key === 'Tab' && !event.shiftKey && wentOn.current) event.preventDefault();
        wentOn.current = false;
        if (event.key === 'Enter') finish();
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
          // Once the focus leaves both boxes (not when it moves from hours to minutes), parts that make no time go.
          if (event.currentTarget.contains(event.relatedTarget)) return;
          finish();
          setDraft(null);
        }}
      >
        {box('hours', words.hours)}
        <span aria-hidden="true">:</span>
        {box('minutes', words.minutes)}
      </div>
    </div>
  );
}
