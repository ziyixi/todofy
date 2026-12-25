/**
 * "Still going?", the rules alone: a count-up somebody may have forgotten asks once it has counted the time Tasks says
 * (FocusTimer.ask_after_seconds), and the owner says how long it really was before it is saved. Tasks suggests the
 * first choice (suggested_seconds); the last one, ALL, keeps every whole minute counted.
 *
 * Pure and clock-free: the counted seconds go in (domain.ts elapsed), so nothing here reads the server or the time.
 * tasks/parity/fixtures/timer-ask.json pins it for the web and the Mac app (TasksKit TimerAsk.swift).
 */
import { addDays, clockTime, COUNT_UP_SECONDS } from './domain';
import { words } from './i18n';
import type { FocusEntry, FocusState, Language } from './model';

type Timer = NonNullable<FocusState['timer']>;
/** When a session asks and what it then suggests, in counted seconds; a pomodoro has neither. */
export type AskTimes = Pick<Timer, 'askAfterSeconds' | 'suggestedSeconds'>;

/** The choice that keeps all of the clock's whole minutes. */
export const ALL = 0;
/** What the choices add to the suggestion, in minutes. */
const LONGER = [0, 15, 30] as const;

const wholeMinutes = (seconds: number) => Math.floor(seconds / 60);

/** Whether the session asks: it counted long enough, running or paused. */
export function asks({ askAfterSeconds }: AskTimes, counted: number): boolean {
  return askAfterSeconds !== undefined && counted >= askAfterSeconds;
}

/** Whether "Still going" can be the answer: not once the clock reached its limit and ended. */
export function canKeep(timer: AskTimes, counted: number): boolean {
  return asks(timer, counted) && counted < COUNT_UP_SECONDS;
}

/**
 * How long it may have been, in minutes: the suggestion, 15 and 30 more, as far as the clock got, then ALL. At its
 * limit ALL says the same as a choice of 4 hours, so only ALL shows.
 */
export function choices(suggestedSeconds: number, counted: number): number[] {
  const most = wholeMinutes(counted);
  const suggested = wholeMinutes(suggestedSeconds);
  const shorter = LONGER.map((more) => suggested + more).filter(
    (minutes) => minutes <= most && minutes * 60 < COUNT_UP_SECONDS,
  );
  return [...shorter, ALL];
}

/** What a choice saves: whole minutes, as seconds, and never more than the clock's. */
export function recordedSeconds(minutes: number, counted: number): number {
  const most = wholeMinutes(counted) * 60;
  return minutes === ALL ? most : Math.min(minutes * 60, most);
}

/**
 * The session's part of a logged total (a card's, the day's): what the clock says until it asks, then what Tasks
 * suggests, so a forgotten timer adds no hours to a day.
 */
export function loggedSeconds(timer: AskTimes, counted: number): number {
  return asks(timer, counted) ? Math.min(counted, timer.suggestedSeconds ?? counted) : counted;
}

/**
 * The clock's whole minutes when a record is shorter than its clock ran; undefined when there is nothing to say. One
 * minute says nothing: All pressed as a minute passes is saved without it.
 */
export function clockMinutes({ seconds, clockSeconds }: Pick<FocusEntry, 'seconds' | 'clockSeconds'>) {
  const minutes = wholeMinutes(clockSeconds ?? 0);
  return minutes * 60 - seconds > 60 ? minutes : undefined;
}

const dates = new Map<Language, Intl.DateTimeFormat>();
/** "Apr 11" or "4月11日", without a year: a session is days old at most. */
function shortDate(day: string, language: Language): string {
  let format = dates.get(language);
  if (!format) {
    format = new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
    dates.set(language, format);
  }
  return format.format(new Date(`${day}T12:00:00Z`));
}

/** The question: "Started 13:46. Still going?", with yesterday or the date when the session's day is not today. */
export function askQuestion(
  session: { startedAt: string; day: string },
  today: string,
  timezone: string,
  language: Language,
): string {
  const text = words(language);
  const time = clockTime(session.startedAt, timezone, language);
  if (session.day === today) return text.askStarted(time);
  const date = session.day === addDays(today, -1) ? text.askYesterday : shortDate(session.day, language);
  return text.askStarted(`${date} ${time}`);
}
