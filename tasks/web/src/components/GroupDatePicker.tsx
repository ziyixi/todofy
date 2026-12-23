import { useState } from 'react';
import { typedSchedule, type TypedSchedule } from '../task-date-actions';
import { SchedulePicker } from './SchedulePicker';

/** One date for several tasks, chosen at a button: the selection's Date, and an overdue group's Reschedule. */
export function GroupDatePicker({
  anchor,
  timeZone,
  busy,
  onChoose,
  onClose,
}: {
  anchor: HTMLElement;
  timeZone: string;
  busy: boolean;
  /** "" clears the date. */
  onChoose: (date: string) => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [typed, setTyped] = useState<TypedSchedule>();
  const choose = async ({ values }: TypedSchedule) => {
    await onChoose(values.dueDate);
    onClose();
  };
  return (
    <SchedulePicker
      anchor={anchor}
      label="Date"
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      value=""
      disabled={busy}
      timeZone={timeZone}
      onChange={onChoose}
      text={text}
      onTextChange={(value) => {
        setText(value);
        setTyped(undefined);
      }}
      onParse={async () => {
        // A typed date applies its day to every task: a repeat stays in task details, and a time is asked about.
        const schedule = await typedSchedule(text, timeZone, false);
        if (schedule.dropped) setTyped(schedule);
        else await choose(schedule);
        return !schedule.dropped;
      }}
      typedTime={typed?.dropped && { time: typed.dropped.time, onDateOnly: () => choose(typed) }}
    />
  );
}
