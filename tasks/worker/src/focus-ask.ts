/**
 * A count-up session somebody forgot to stop: after twice the task's estimate its clients ask whether the owner is
 * still at it, and one that ends without an answer is saved with the time it probably was, not with every minute the
 * clock went on (proto/tasks/ui/v1/focus.proto, FocusTimer.ask_after_seconds). Both times are counted seconds, so a
 * pause moves neither. task-write.ts applies the same rule in SQL when a completion ends the session.
 */
import { invalid } from './errors.ts';

/** Count up's limit, also a pomodoro's longest target. */
export const COUNT_UP_SECONDS = 14_400;
/** The estimate of a task without one, in minutes. */
const DEFAULT_MINUTES = 45;
/** The least time between the estimate, or the last answer, and the question, in minutes. */
const LEAST_MINUTES = 30;
/** What an answer rounds to: "still at it" after 88 minutes suggests 90. */
const ROUND_SECONDS = 300;

export interface AskTimes {
  ask_after_seconds: number | null;
  suggested_seconds: number | null;
}
const atMostLimit = (seconds: number) => Math.min(seconds, COUNT_UP_SECONDS);
const minutesOf = (estimate: number | null) => (estimate !== null && estimate > 0 ? estimate : DEFAULT_MINUTES);

/** What a new count-up session of a task with this estimate (minutes, 0 or null without one) asks and suggests. */
export function askAtStart(estimate: number | null): AskTimes {
  const minutes = minutesOf(estimate);
  return {
    ask_after_seconds: atMostLimit(Math.max(2 * minutes, minutes + LEAST_MINUTES) * 60),
    suggested_seconds: atMostLimit(minutes * 60),
  };
}
/** The same after the owner says, at `counted` seconds, that they are still at it. */
export function askAfterKeep(old: AskTimes, counted: number, estimate: number | null): AskTimes {
  const next = (Math.floor(counted / 60) + Math.max(minutesOf(estimate), LEAST_MINUTES)) * 60;
  const reached = Math.max(Math.round(counted / ROUND_SECONDS), 1) * ROUND_SECONDS;
  return {
    ask_after_seconds: atMostLimit(Math.max(old.ask_after_seconds ?? 0, next)),
    suggested_seconds: atMostLimit(Math.max(old.suggested_seconds ?? 0, reached)),
  };
}
/** What a session of `counted` seconds is saved with: the time given, else the suggestion once it asks, else all. */
export function savedSeconds(ask: AskTimes, counted: number, recorded: number | undefined): number {
  const asks = ask.ask_after_seconds !== null && counted >= ask.ask_after_seconds;
  return Math.min(counted, recorded ?? (asks ? (ask.suggested_seconds ?? counted) : counted));
}
/** A command's recorded_seconds: whole minutes, 1 to 240. */
export function checkedRecorded(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > COUNT_UP_SECONDS || seconds % 60 !== 0)
    invalid('A session is recorded as 1 to 240 whole minutes');
  return seconds;
}
