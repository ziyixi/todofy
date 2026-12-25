import { api, type TaskDraft } from './api';
import { todayDate } from './dates';
import { localSchedulePreview } from './recurrence-controls';
import { scheduledTime } from './task-schedule';

type Clock = Pick<TaskDraft, 'dueDatetime' | 'dueTimezone'>;
/** A typed time that the task does not keep, with the day it was typed for. */
export interface DroppedTime extends Clock {
  dueDate: string;
  /** On 24 hours. */
  time: string;
}
/** A typed date as one task takes it. */
export interface TypedSchedule {
  values: Clock & Pick<TaskDraft, 'dueDate' | 'recurrence'>;
  dropped?: DroppedTime;
}
/** What the date picker offers under its text for a typed time that is not kept. */
export interface TypedTime {
  time: string;
  /** Makes the task Standalone, which keeps the time; absent for several tasks. */
  onKeep?: () => Promise<void> | void;
  /** Applies the date alone; absent where the date is applied already. */
  onDateOnly?: () => Promise<void> | void;
}

/** Reads the text; `keeps` says whether the task keeps a time (isSchedulable). Nothing is written. */
export async function typedSchedule(text: string, timeZone: string, keeps: boolean): Promise<TypedSchedule> {
  const local = localSchedulePreview(text, todayDate(new Date(), timeZone || undefined));
  if (local) {
    return { values: { dueDate: local.dueDate, dueDatetime: '', dueTimezone: '', recurrence: local.recurrence } };
  }
  const { dueDate, dueDatetime, dueTimezone, recurrence } = await api.previewDate({ text, timeZone });
  if (keeps || !dueDatetime) return { values: { dueDate, dueDatetime, dueTimezone, recurrence } };
  return {
    values: { dueDate, dueDatetime: '', dueTimezone: '', recurrence },
    dropped: { dueDate, dueDatetime, dueTimezone, time: scheduledTime(dueDatetime, dueTimezone || timeZone) },
  };
}

/** What the date picker says under the text about a time that is not kept, and its buttons (the shared fixture). */
export function typedTimeNote(time: string, several = false): string {
  return `${time} is not kept: ${several ? 'several tasks share only the date' : 'only a step or a Standalone action has a time'}.`;
}
export const keepTimeLabel = (time: string) => `Make it Standalone and keep ${time}`;
export const DATE_ONLY = 'Use the date only';
