import { useId, useRef, useState, type RefObject } from 'react';
import { Popover } from '@base-ui/react/popover';
import { TimeField } from '@ziyixi/ui-kit';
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
import { dateLabel, shiftDate, todayDate } from '../dates';
import { repeatLabel } from '../recurrence-controls';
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
  onParse?: () => Promise<void>;
  preview?: string;
  time?: string;
  onTimeChange?: (value: string) => Promise<void>;
  recurrence?: string;
  onRecurrenceChange?: (value: string) => void;
  anchor?: HTMLElement;
}

/** Today, Tomorrow, This weekend (Saturday) and Next week (Monday), from the zone's today. */
function dateChoices(today: string) {
  const weekday = new Date(`${today}T12:00:00`).getDay();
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
      date: shiftDate(today, (6 - weekday + 7) % 7),
      Icon: Sofa,
      color: 'var(--tasks-blue)',
    },
    {
      label: 'Next week',
      date: shiftDate(today, (7 - weekday) % 7 || 7),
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

/** The property button: the date (and time) in its colour, or Set deadline or No date. */
function ScheduleTrigger({
  label,
  value,
  time,
  today,
  recurrence,
  busy,
  triggerRef,
}: {
  label: Props['label'];
  value: string;
  time: string;
  today: string;
  recurrence: string | undefined;
  busy: boolean;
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
      {isDeadline ? <CalendarRange size={16} /> : <CalendarDays size={16} />}
      <span className="property-value">
        {value ? `${dateLabel(value, today)}${time ? ` · ${time}` : ''}` : isDeadline ? 'Set deadline' : 'No date'}
      </span>
      {recurrence && <Repeat2 size={13} aria-label="Repeating task" />}
      <ChevronDown size={12} className="property-chevron" />
    </Popover.Trigger>
  );
}

// ui: date.panel/input
/** The typed date with Apply (Enter applies too), its help line, the preview and any error. */
function ScheduleSearch({
  isDeadline,
  input,
  text,
  busy,
  preview,
  error,
  onText,
  onApply,
}: {
  isDeadline: boolean;
  input: RefObject<HTMLInputElement | null>;
  text: string;
  busy: boolean;
  preview: string | undefined;
  error: string;
  onText: (value: string) => void;
  onApply: () => void;
}) {
  const inputHelpId = useId();
  return (
    <>
      <div className="schedule-search">
        <input
          ref={input}
          aria-label={isDeadline ? 'Deadline text' : 'Schedule'}
          placeholder="YYYY-MM-DD or tomorrow"
          aria-describedby={inputHelpId}
          value={text}
          disabled={busy}
          onChange={(event) => onText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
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
        YYYY-MM-DD, e.g. 2030-04-15, or tomorrow.
      </p>
      {preview && (
        <p className="schedule-preview" role="status">
          {preview}
        </p>
      )}
      {error && (
        <p className="schedule-error" role="alert">
          {error}
        </p>
      )}
    </>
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

/** Add time: a disclosure with the time field and the zone it is in; it needs a date first. */
function TimeOptions({
  time,
  value,
  timeZone,
  busy,
  expanded,
  onExpanded,
  onTimeChange,
}: {
  time: string;
  value: string;
  timeZone: string;
  busy: boolean;
  expanded: boolean;
  onExpanded: (expanded: boolean) => void;
  onTimeChange: (value: string) => Promise<void>;
}) {
  const timePanelId = useId();
  return (
    <>
      <button
        type="button"
        className="schedule-disclosure"
        aria-label="Time options"
        aria-expanded={expanded}
        aria-controls={timePanelId}
        disabled={busy}
        onClick={() => onExpanded(!expanded)}
      >
        <Clock size={15} />
        <span>{time ? `Time · ${time}` : 'Add time'}</span>
        <ChevronDown size={13} />
      </button>
      {expanded && (
        <div className="schedule-time" id={timePanelId}>
          <TimeField label="Time" value={time} disabled={!value || busy} onChange={(next) => void onTimeChange(next)} />
          {timeZone && <span className="schedule-zone">{timeZone.replaceAll('_', ' ')}</span>}
        </div>
      )}
    </>
  );
}

/** The repeat summary as a disclosure with the recurrence editor. */
function RepeatOptions({
  recurrence,
  date,
  busy,
  expanded,
  onExpanded,
  onRecurrenceChange,
}: {
  recurrence: string;
  date: string;
  busy: boolean;
  expanded: boolean;
  onExpanded: (expanded: boolean) => void;
  onRecurrenceChange: (value: string) => void;
}) {
  const repeatPanelId = useId();
  const repeatText = repeatLabel(recurrence);
  return (
    <>
      <button
        type="button"
        className="schedule-disclosure"
        aria-label="Repeat options"
        aria-expanded={expanded}
        aria-controls={repeatPanelId}
        disabled={busy}
        onClick={() => onExpanded(!expanded)}
      >
        <Repeat2 size={15} />
        <span title={repeatText}>{repeatText}</span>
        <ChevronDown size={13} />
      </button>
      {expanded && (
        <div className="schedule-repeat" id={repeatPanelId}>
          <RecurrencePicker value={recurrence} date={date} disabled={busy} onChange={onRecurrenceChange} />
        </div>
      )}
    </>
  );
}

/** A task date's time and repeat disclosures, where the host offers them. */
function ScheduleExtra({
  value,
  today,
  time,
  timeZone,
  recurrence,
  busy,
  timeExpanded,
  setTimeExpanded,
  repeatExpanded,
  setRepeatExpanded,
  onTimeChange,
  onRecurrenceChange,
}: {
  value: string;
  today: string;
  time: string;
  timeZone: string;
  recurrence: string | undefined;
  busy: boolean;
  timeExpanded: boolean;
  setTimeExpanded: (expanded: boolean) => void;
  repeatExpanded: boolean;
  setRepeatExpanded: (expanded: boolean) => void;
  onTimeChange: Props['onTimeChange'];
  onRecurrenceChange: Props['onRecurrenceChange'];
}) {
  if (!onTimeChange && !onRecurrenceChange) return null;
  return (
    <div className="schedule-extra">
      {onTimeChange && (
        <TimeOptions
          time={time}
          value={value}
          timeZone={timeZone}
          busy={busy}
          expanded={timeExpanded}
          onExpanded={setTimeExpanded}
          onTimeChange={onTimeChange}
        />
      )}
      {onRecurrenceChange && (
        <RepeatOptions
          recurrence={recurrence || ''}
          date={value || today}
          busy={busy}
          expanded={repeatExpanded}
          onExpanded={setRepeatExpanded}
          onRecurrenceChange={onRecurrenceChange}
        />
      )}
    </div>
  );
}

/**
 * A typed deadline is previewed by the server and must be a single date; a typed task date goes to the host's own
 * parser (onParse).
 */
function useScheduleText({
  isDeadline,
  text,
  onTextChange,
  onParse,
  timeZone,
  choose,
  setError,
}: {
  isDeadline: boolean;
  text: string | undefined;
  onTextChange: Props['onTextChange'];
  onParse: Props['onParse'];
  timeZone: string;
  choose: (date: string) => Promise<void>;
  setError: (message: string) => void;
}) {
  const [deadlineText, setDeadlineText] = useState('');
  const [parsing, setParsing] = useState(false);
  const inputText = isDeadline ? deadlineText : text || '';
  function setText(value: string) {
    setError('');
    if (isDeadline) setDeadlineText(value);
    else onTextChange?.(value);
  }
  async function parseText() {
    if (!inputText.trim()) return;
    setError('');
    setParsing(true);
    try {
      if (onParse) {
        await onParse();
        return;
      }
      const result = await api.previewDate({ text: inputText, timeZone });
      if (result.recurrence || result.dueDatetime) {
        setError('A deadline uses a single date. Add a time or repeat rule under Date.');
        return;
      }
      await choose(result.dueDate);
    } catch (reason) {
      setError(describeError(reason));
    } finally {
      setParsing(false);
    }
  }
  return { inputText, parsing, setText, parseText };
}

// feature: task.field.schedule
// ui: date.panel/month
export function SchedulePicker({
  label,
  open,
  onOpenChange,
  value,
  disabled,
  timeZone,
  onChange,
  text,
  onTextChange,
  onParse,
  preview,
  time = '',
  onTimeChange,
  recurrence,
  onRecurrenceChange,
  anchor,
}: Props) {
  const [error, setError] = useState('');
  const [timeExpanded, setTimeExpanded] = useState(false);
  const [repeatExpanded, setRepeatExpanded] = useState(false);
  const portal = useRef<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const today = todayDate(new Date(), timeZone || undefined);
  const isDeadline = label === 'Deadline';
  async function choose(date: string) {
    setError('');
    try {
      await onChange(date);
      onOpenChange(false);
    } catch (reason) {
      setError(describeError(reason));
    }
  }
  const { inputText, parsing, setText, parseText } = useScheduleText({
    isDeadline,
    text,
    onTextChange,
    onParse,
    timeZone,
    choose,
    setError,
  });
  const busy = disabled || parsing;
  return (
    <div className="task-property">
      {!anchor && <span className="property-heading">{label}</span>}
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setTimeExpanded(false);
            setRepeatExpanded(false);
          }
          onOpenChange(next);
        }}
      >
        {!anchor && (
          <ScheduleTrigger
            label={label}
            value={value}
            time={time}
            today={today}
            recurrence={recurrence}
            busy={busy}
            triggerRef={(element) => {
              portal.current = element?.closest('dialog') ?? null;
            }}
          />
        )}
        <Popover.Portal container={anchor?.closest('dialog') ?? portal}>
          <Popover.Positioner anchor={anchor} align="start" sideOffset={5} className="property-positioner">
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
                preview={preview}
                error={error}
                onText={setText}
                onApply={() => void parseText()}
              />
              <ScheduleChoices today={today} isDeadline={isDeadline} busy={busy} choose={(date) => void choose(date)} />
              <DateCalendar
                key={value || today}
                value={value}
                today={today}
                disabled={busy}
                onChange={(date) => void choose(date)}
              />
              {!isDeadline && (
                <ScheduleExtra
                  value={value}
                  today={today}
                  time={time}
                  timeZone={timeZone}
                  recurrence={recurrence}
                  busy={busy}
                  timeExpanded={timeExpanded}
                  setTimeExpanded={setTimeExpanded}
                  repeatExpanded={repeatExpanded}
                  setRepeatExpanded={setRepeatExpanded}
                  onTimeChange={onTimeChange}
                  onRecurrenceChange={onRecurrenceChange}
                />
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
