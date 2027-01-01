import { useId, useImperativeHandle, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Popover } from '@base-ui/react/popover';
import { LinkButton, Segmented, TimeField } from '@ziyixi/ui-kit';
import {
  CalendarDays,
  CalendarRange,
  ChevronDown,
  Clock,
  Repeat2,
  Sun,
  Sunrise,
  Sofa,
  CalendarArrowUp,
  X,
} from 'lucide-react';
import { api, describeError } from '../api';
import { dateLabel, nextWeek, shiftDate, thisWeekend, todayDate } from '../dates';
import { firstOccurrence, localSchedulePreview, repeatLabel } from '../recurrence-controls';
import { DATE_ONLY, keepTimeLabel, typedTimeNote, type TypedTime } from '../task-date-actions';
import { DATE_PANEL_TIMES } from '../ui-spec';
import type { TakeTyped } from '../useTypedDates';
import { DateCalendar } from './DateCalendar';
import { RecurrencePicker } from './RecurrencePicker';
import './property-pickers.css';

interface Props {
  label: 'Date' | 'Deadline';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  disabled: boolean;
  timeZone: string;
  onChange: (value: string) => Promise<void> | void;
  text?: string;
  onTextChange?: (value: string) => void;
  /** Takes the typed text; false when the panel stays to ask about a time that is not kept. */
  onParse?: () => Promise<boolean>;
  /** A form's: a typed date that was not applied is taken when the panel closes (Escape gives it up) or the form asks. */
  takeTyped?: TakeTyped;
  preview?: string;
  /** The typed text has a time that is not kept: shown under the text, with what to do about it. */
  typedTime?: TypedTime;
  time?: string;
  /** Called again before the last call has settled when more is typed: the host keeps the last one. */
  onTimeChange?: (value: string) => Promise<void>;
  recurrence?: string;
  onRecurrenceChange?: (value: string) => void;
  anchor?: HTMLElement;
  /** An icon before the heading (a step's property row); the trigger then shows none. */
  icon?: ReactNode;
}

/** Today, Tomorrow, This weekend and Next week, from the zone's today. */
function dateChoices(today: string) {
  return [
    { label: 'Today', date: today, Icon: Sun, color: 'var(--tasks-green)' },
    {
      label: 'Tomorrow',
      date: shiftDate(today, 1),
      Icon: Sunrise,
      color: 'var(--tasks-violet)',
    },
    {
      label: 'This weekend',
      date: thisWeekend(today),
      Icon: Sofa,
      color: 'var(--tasks-blue)',
    },
    {
      label: 'Next week',
      date: nextWeek(today),
      Icon: CalendarArrowUp,
      color: 'var(--tasks-purple)',
    },
  ];
}

// ui: date.panel/tones
/**
 * Overdue in red, today in green, tomorrow in violet, later in purple: days ahead take cool colours, so none of them
 * looks like an overdue one (the Mac app's DateField does the same).
 */
function dateColor(value: string, today: string) {
  if (value < today) return 'var(--tasks-red)';
  if (value === today) return 'var(--tasks-green)';
  return value === shiftDate(today, 1) ? 'var(--tasks-violet)' : 'var(--tasks-purple)';
}

/**
 * The property button: the date (and time) in its colour and its repeat rule after it, or Add date or Add deadline.
 * The next date matters most: it is never cut, and a rule that has no room beside it goes under it.
 */
function ScheduleTrigger({
  label,
  value,
  time,
  today,
  recurrence,
  busy,
  bare,
  triggerRef,
}: {
  label: Props['label'];
  value: string;
  time: string;
  today: string;
  recurrence: string | undefined;
  busy: boolean;
  /** No icon of its own: the heading carries it (a step's property row). */
  bare: boolean;
  triggerRef: (element: HTMLButtonElement | null) => void;
}) {
  const isDeadline = label === 'Deadline';
  return (
    <Popover.Trigger
      className={`property-trigger${value ? ' has-date' : ''}`}
      aria-label={label}
      disabled={busy}
      style={value ? { color: dateColor(value, today) } : undefined}
      ref={triggerRef}
    >
      {!bare && (isDeadline ? <CalendarRange size={16} /> : <CalendarDays size={16} />)}
      {/* ui: date.panel/field */}
      <span className="property-date">
        <span className="property-value">
          {value ? `${dateLabel(value, today)}${time ? ` · ${time}` : ''}` : isDeadline ? 'Add deadline' : 'Add date'}
        </span>
        {value && recurrence && (
          <span className="property-repeat" title={recurrence}>
            <Repeat2 size={12} aria-hidden="true" />
            <span>{repeatLabel(recurrence)}</span>
          </span>
        )}
      </span>
      <ChevronDown size={12} className="property-chevron" />
    </Popover.Trigger>
  );
}

// ui: date.panel/input
/** The typed date with Apply (Enter applies too), its help line, the preview, a time not kept and any error. */
function ScheduleSearch({
  isDeadline,
  input,
  text,
  busy,
  preview,
  typedTime,
  error,
  onText,
  onApply,
  onChoose,
}: {
  isDeadline: boolean;
  input: RefObject<HTMLInputElement | null>;
  text: string;
  busy: boolean;
  preview: string | undefined;
  typedTime: TypedTime | undefined;
  error: string;
  onText: (value: string) => void;
  onApply: () => void;
  onChoose: (choice: () => Promise<void> | void) => void;
}) {
  const inputHelpId = useId();
  return (
    <>
      <div className="schedule-search">
        <input
          ref={input}
          aria-label={isDeadline ? 'Deadline text' : 'Schedule'}
          placeholder="tomorrow, fri, jan 5"
          aria-describedby={inputHelpId}
          value={text}
          disabled={busy}
          onChange={(event) => onText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              onApply();
            }
          }}
        />
        {text.trim() && (
          <button type="button" className="schedule-parse" disabled={busy} onClick={onApply}>
            Apply
          </button>
        )}
      </div>
      <p className="schedule-input-help" id={inputHelpId}>
        {isDeadline ? 'Also in 3 days or 2030-04-15.' : 'Also in 3 days, every day or 2030-04-15.'}
      </p>
      {preview && (
        <p className="schedule-preview" role="status">
          {preview}
        </p>
      )}
      {typedTime && <TypedTimeNote typed={typedTime} busy={busy} onChoose={onChoose} />}
      {error && (
        <p className="schedule-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

// feature: task.field.typed-time
// ui: date.panel/typed-time
/** Why the typed time is not kept, and the ways on: keep it on a Standalone task, or use the date alone. */
function TypedTimeNote({
  typed: { time, onKeep, onDateOnly },
  busy,
  onChoose,
}: {
  typed: TypedTime;
  busy: boolean;
  onChoose: (choice: () => Promise<void> | void) => void;
}) {
  return (
    <div className="schedule-typed-time">
      <p role="status">{typedTimeNote(time, !onKeep)}</p>
      {onKeep && (
        <LinkButton disabled={busy} onClick={() => onChoose(onKeep)}>
          {keepTimeLabel(time)}
        </LinkButton>
      )}
      {onDateOnly && (
        <LinkButton disabled={busy} onClick={() => onChoose(onDateOnly)}>
          {DATE_ONLY}
        </LinkButton>
      )}
    </div>
  );
}

// ui: date.panel/shortcuts
/** The quick dates, each with its weekday, and No date (or No deadline). */
function ScheduleChoices({
  today,
  isDeadline,
  busy,
  choose,
}: {
  today: string;
  isDeadline: boolean;
  busy: boolean;
  choose: (date: string) => void;
}) {
  return (
    <div className="schedule-choices">
      {dateChoices(today).map(({ label: title, date, Icon, color }) => (
        <button type="button" className="property-option" key={title} disabled={busy} onClick={() => choose(date)}>
          <Icon size={17} style={{ color }} />
          <span className="property-value">{title}</span>
          <small>
            {new Date(`${date}T12:00:00`).toLocaleDateString('en', {
              weekday: 'short',
            })}
          </small>
        </button>
      ))}
      <button type="button" className="property-option" disabled={busy} onClick={() => choose('')}>
        <X size={17} />
        <span>No {isDeadline ? 'deadline' : 'date'}</span>
      </button>
    </div>
  );
}

// ui: date.panel/time
/**
 * Time under the month, as on the Mac: the shared times (fixtures/ui.json datePanel.times) and Other, which opens a
 * time field with its zone; Clear time once there is one. It needs a date first.
 */
function TimeSection({
  time,
  value,
  timeZone,
  busy,
  onTimeChange,
}: {
  time: string;
  value: string;
  timeZone: string;
  busy: boolean;
  onTimeChange: (value: string) => Promise<void>;
}) {
  const [other, setOther] = useState(() => time !== '' && !(DATE_PANEL_TIMES as readonly string[]).includes(time));
  // The host is busy while it places a time that is being typed: the section stays on, for the minutes after the hours.
  const [placing, setPlacing] = useState(0);
  const off = !value || (busy && !placing);
  async function place(next: string) {
    setPlacing((count) => count + 1);
    try {
      await onTimeChange(next);
    } finally {
      setPlacing((count) => count - 1);
    }
  }
  return (
    <div className="schedule-section schedule-time" data-off={value ? undefined : ''}>
      <div className="schedule-section-head">
        <Clock size={13} aria-hidden="true" />
        <span className="schedule-section-title">Time</span>
        <span className="schedule-section-value" data-none={time ? undefined : ''}>
          {time || 'No time'}
        </span>
      </div>
      <div className="schedule-time-chips">
        <Segmented<string>
          plain
          label="Preset times"
          value={other ? 'other' : time}
          disabled={off}
          options={[
            ...DATE_PANEL_TIMES.map((preset) => ({ value: preset, label: preset })),
            { value: 'other', label: 'Other' },
          ]}
          onChange={(next) => {
            if (next === 'other') {
              setOther(!other);
              return;
            }
            setOther(false);
            void place(next);
          }}
        />
      </div>
      {other && (
        <div className="schedule-time-other">
          <TimeField label="Time" value={time} disabled={off} onChange={(next) => void place(next)} />
          {timeZone && <span className="schedule-zone">{timeZone.replaceAll('_', ' ')}</span>}
        </div>
      )}
      {time && (
        <LinkButton
          className="schedule-clear-time"
          disabled={off}
          onClick={() => {
            setOther(false);
            void place('');
          }}
        >
          Clear time
        </LinkButton>
      )}
    </div>
  );
}

/** A task date's time, open under the month where the host offers it (the Mac's DatePanel). */
function ScheduleExtra({
  value,
  time,
  timeZone,
  busy,
  onTimeChange,
}: {
  value: string;
  time: string;
  timeZone: string;
  busy: boolean;
  onTimeChange: Props['onTimeChange'];
}) {
  if (!onTimeChange) return null;
  return (
    <div className="schedule-extra">
      <TimeSection time={time} value={value} timeZone={timeZone} busy={busy} onTimeChange={onTimeChange} />
    </div>
  );
}

/** Manages the typed-date input state and async preview/parse flow for SchedulePicker. */
function useTypedDate(
  { label, text, timeZone, onOpenChange, onTextChange, onParse, onRecurrenceChange, takeTyped }: Props,
  today: string,
  onDate: (date: string) => Promise<void>,
  setError: (error: string) => void,
) {
  const [deadlineText, setDeadlineText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [applied, setApplied] = useState(false);
  const reading = useRef<Promise<boolean>>(undefined);
  const isDeadline = label === 'Deadline';
  const inputText = isDeadline ? deadlineText : text || '';
  const pending = Boolean(inputText.trim()) && !applied;
  const localPreview = !isDeadline && onRecurrenceChange ? localSchedulePreview(inputText, today) : undefined;
  function setText(next: string) {
    setError('');
    setApplied(false);
    if (isDeadline) setDeadlineText(next);
    else onTextChange?.(next);
  }
  async function read() {
    setError('');
    setParsing(true);
    try {
      if (onParse) {
        const taken = await onParse();
        setApplied(true);
        return taken;
      }
      if (localPreview) {
        onRecurrenceChange?.(localPreview.recurrence);
        await onDate(localPreview.dueDate);
        setText('');
        setApplied(true);
        return true;
      }
      const result = await api.previewDate({ text: inputText, timeZone });
      if (result.recurrence || result.dueDatetime) {
        setError('A deadline uses a single date. Add a time or repeat rule under Date.');
        return false;
      }
      await onDate(result.dueDate);
      setText('');
      return true;
    } catch (reason) {
      setError(describeError(reason));
      return false;
    } finally {
      reading.current = undefined;
      setParsing(false);
    }
  }
  /** Reads the text and takes its date, once for all who ask meanwhile; false when it is not taken as it was typed. */
  function parseText() {
    if (!inputText.trim()) return Promise.resolve(true);
    reading.current ??= read();
    return reading.current;
  }
  async function takePending() {
    const taken = await parseText();
    if (!taken) onOpenChange(true);
    return taken;
  }
  useImperativeHandle<TakeTyped['current'], TakeTyped['current']>(takeTyped, () => (pending ? takePending : null));
  return { inputText, parsing, pending, localPreview, setText, parseText, takePending };
}

/**
 * What the panel does with a typed and a chosen date, and why it could not. A typed deadline is previewed by the server
 * and must be a single date; a typed task date goes to the host's own parser (onParse). Choosing a repeat rule when no
 * date is set automatically fills the first matching occurrence, and clicking a date while Repeat is active or Time was
 * adjusted keeps the panel open so the owner never re-opens the popover.
 */
function useSchedulePanel(props: Props, today: string) {
  const { value, recurrence, onChange, onOpenChange, takeTyped, onTimeChange, onRecurrenceChange } = props;
  const [error, setError] = useState('');
  const [adjusted, setAdjusted] = useState(false);
  const [autoDate, setAutoDate] = useState(false);
  async function attempt(action: () => Promise<void> | void) {
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(describeError(reason));
    }
  }
  async function applyDate(date: string, stayOpen = false) {
    setAutoDate(false);
    await onChange(date);
    if (!date) onRecurrenceChange?.('');
    if (!stayOpen) {
      setAdjusted(false);
      onOpenChange(false);
    }
  }
  const typed = useTypedDate(props, today, applyDate, setError);
  function closePanel(next: boolean) {
    if (!next) {
      setAdjusted(false);
      setAutoDate(false);
    }
    onOpenChange(next);
  }
  function changeOpen(next: boolean, { reason }: Popover.Root.ChangeEventDetails) {
    if (next || !takeTyped || !typed.pending) closePanel(next);
    else if (reason === 'escape-key') {
      typed.setText('');
      closePanel(false);
    } else void typed.takePending().then((taken) => taken && closePanel(false));
  }
  const choose = (date: string) => {
    const stayOpen = Boolean(date) && (Boolean(recurrence) || adjusted);
    void attempt(async () => {
      await applyDate(date, stayOpen);
      // The chosen date counts, not what was typed before it.
      typed.setText('');
    });
  };
  const changeRecurrence = onRecurrenceChange
    ? (rule: string) => {
        setAdjusted(true);
        onRecurrenceChange(rule);
        if (rule && (!value || autoDate)) {
          const first = firstOccurrence(rule, today);
          if (first) {
            setAutoDate(true);
            void attempt(() => onChange(first));
          }
        } else if (!rule) {
          setAutoDate(false);
        }
      }
    : undefined;
  const changeTime = onTimeChange
    ? (next: string) => {
        setAdjusted(true);
        return onTimeChange(next);
      }
    : undefined;
  return {
    error,
    inputText: typed.inputText,
    parsing: typed.parsing,
    localPreview: typed.localPreview,
    setText: typed.setText,
    parseText: typed.parseText,
    attempt,
    choose,
    changeOpen,
    changeRecurrence,
    changeTime,
  };
}

// feature: task.field.schedule
// ui: date.panel/month
export function SchedulePicker(props: Props) {
  const { label, open, value, disabled, timeZone, preview, typedTime, anchor, icon } = props;
  const { time = '', recurrence } = props;
  const today = todayDate(new Date(), timeZone || undefined);
  const {
    error,
    inputText,
    parsing,
    localPreview,
    setText,
    parseText,
    attempt,
    choose,
    changeOpen,
    changeRecurrence,
    changeTime,
  } = useSchedulePanel(props, today);
  const portal = useRef<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const isDeadline = label === 'Deadline';
  const busy = disabled || parsing;
  return (
    <div className="task-property">
      {!anchor && (
        <span className="property-heading">
          {icon}
          {label}
        </span>
      )}
      {/* surface: date.panel */}
      <Popover.Root open={open} onOpenChange={changeOpen}>
        {!anchor && (
          <ScheduleTrigger
            label={label}
            value={value}
            time={time}
            today={today}
            recurrence={recurrence}
            busy={busy}
            bare={Boolean(icon)}
            triggerRef={(element) => {
              portal.current = element?.closest('dialog') ?? null;
            }}
          />
        )}
        <Popover.Portal container={anchor?.closest('dialog') ?? portal}>
          <Popover.Positioner
            anchor={anchor}
            align="start"
            sideOffset={5}
            positionMethod="fixed"
            className="property-positioner"
          >
            <Popover.Popup
              className="property-popup schedule-popup"
              initialFocus={input}
              finalFocus={anchor ? () => anchor : true}
              aria-label={`${label} picker`}
            >
              <ScheduleSearch
                isDeadline={isDeadline}
                input={input}
                text={inputText}
                busy={busy}
                preview={preview || localPreview?.label}
                typedTime={typedTime}
                error={error}
                onText={setText}
                onApply={() => void parseText()}
                onChoose={(choice) => void attempt(choice)}
              />
              <ScheduleChoices today={today} isDeadline={isDeadline} busy={busy} choose={choose} />
              {!isDeadline && changeRecurrence && (
                <div className="schedule-section schedule-repeat">
                  <RecurrencePicker
                    value={recurrence || ''}
                    date={value || today}
                    today={today}
                    disabled={busy}
                    onChange={changeRecurrence}
                  />
                </div>
              )}
              <DateCalendar key={value || today} value={value} today={today} disabled={busy} onChange={choose} />
              {!isDeadline && (
                <ScheduleExtra value={value} time={time} timeZone={timeZone} busy={busy} onTimeChange={changeTime} />
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
