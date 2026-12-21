import { useState } from 'react';
import { api } from '../api';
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
      onTextChange={setText}
      onParse={async () => {
        // A typed date applies its day to every task; a repeat or clock stays in task details.
        const result = await api.previewDate({ text, timeZone });
        await onChoose(result.dueDate);
        onClose();
      }}
    />
  );
}
