import { en, type ParsedComponents } from 'chrono-node';
import * as recurrenceLibrary from 'rrule';
import type { Options, RRule as RecurrenceRule } from 'rrule';
import {
  decrementRuleCount,
  firstOccurrence,
  nextRuleDate,
  readRepeat,
  withoutRepeatEnd,
  writeRepeat,
  type RepeatOptions,
} from './recurrence.ts';

export * from './recurrence.ts';

// rrule publishes ESM for Worker bundlers and a CommonJS default for Node import tools.
const recurrenceModule = recurrenceLibrary as unknown as {
  RRule?: typeof RecurrenceRule;
  default?: { RRule: typeof RecurrenceRule };
};
const RRule: typeof RecurrenceRule = (() => {
  const constructor = recurrenceModule.RRule ?? recurrenceModule.default?.RRule;
  if (!constructor) throw new Error('rrule constructor is unavailable');
  return constructor;
})();

export class TaskDateError extends Error {}
export interface TaskDate {
  dueDate: string;
  dueDatetime: string;
  dueTimezone: string;
  recurrence: string;
}
const DAY = 86_400_000;
const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** UTC midnight of a YYYY-MM-DD calendar day in milliseconds, parsed once; NaN when it is not a real day. */
function dayTime(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}
export function validDate(value: string): boolean {
  return !Number.isNaN(dayTime(value));
}
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let value = formatters.get(zone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(zone, value);
  }
  return value;
}
export function validTimezone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}
export function localDate(now: number, zone: string): string {
  try {
    return wallParts(new Date(now), zone).slice(0, 10);
  } catch {
    throw new TaskDateError('Unsupported timezone');
  }
}
export function addDays(date: string, days: number): string {
  const time = dayTime(date);
  if (Number.isNaN(time)) throw new TaskDateError('Invalid date');
  return new Date(time + days * DAY).toISOString().slice(0, 10);
}
/** Calendar days from `from` to `to`, negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const start = dayTime(from);
  const end = dayTime(to);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new TaskDateError('Invalid date');
  return Math.round((end - start) / DAY);
}

function calendar(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function validateEndParts(text: string): { stripped: string; until: string; count: number | null } {
  const parts = text.slice(6).toUpperCase().split(';');
  const kept: string[] = [];
  let until = '';
  let count: number | null = null;
  for (const part of parts) {
    const eq = part.indexOf('=');
    const key = eq > 0 ? part.slice(0, eq) : '';
    const val = eq > 0 ? part.slice(eq + 1) : '';
    if (key === 'UNTIL') {
      if (until || !/^\d{8}$/.test(val)) throw new TaskDateError('Unsupported recurrence rule');
      const iso = `${val.slice(0, 4)}-${val.slice(4, 6)}-${val.slice(6, 8)}`;
      if (!validDate(iso)) throw new TaskDateError('Unsupported recurrence rule');
      until = iso;
      continue;
    }
    if (key === 'COUNT') {
      if (count !== null || !/^\d{1,3}$/.test(val)) throw new TaskDateError('Unsupported recurrence rule');
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1 || n > 999) throw new TaskDateError('Unsupported recurrence rule');
      count = n;
      continue;
    }
    kept.push(part);
  }
  if (until && count !== null) throw new TaskDateError('Unsupported recurrence rule');
  return { stripped: `RRULE:${kept.join(';')}`, until, count };
}

/** An RFC 5545 RRULE line, supporting date-only UNTIL and COUNT (1..999) and refusing sub-day time parts. */
function rruleOptions(text: string): Partial<Options> {
  if (
    !/^RRULE:FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[A-Z0-9,+-]+)*$/i.test(text) ||
    /;(BYHOUR|BYMINUTE|BYSECOND)=/i.test(text)
  )
    throw new TaskDateError('Unsupported recurrence rule');
  const { stripped } = validateEndParts(text);
  // If structured syntax looks invalid (e.g. bad BYDAY/BYMONTHDAY values), parseRruleText rejects or RRule throws.
  const parsed = RRule.parseString(stripped);
  if ((parsed.interval ?? 1) < 1 || (parsed.interval ?? 1) > 365)
    throw new TaskDateError('Recurrence interval out of range');
  return parsed;
}

/** Gives specific errors for common invalid English phrases before general rejection. */
function diagnosePhraseError(plain: string, afterCompletion: boolean): never {
  const interval = /^every (\d+) (day|days|week|weeks|month|months|year|years)$/.exec(plain);
  if (interval) {
    const n = Number(interval[1]);
    if (n < 1 || n > 365) throw new TaskDateError('Recurrence interval out of range');
  }
  const annual = /^every (\d{1,2})(?:st|nd|rd|th) ([a-z]+)$/.exec(plain);
  if (annual) {
    const month = months.indexOf((annual[2] ?? '').slice(0, 3)) + 1;
    if (month >= 1) {
      if (afterCompletion) throw new TaskDateError('Completion-based calendar dates are not supported');
      throw new TaskDateError('Invalid annual calendar date');
    }
  }
  if (afterCompletion) {
    if (/^every (?:(\d{1,3}) weeks? )?(mon|tue|wed|thu|fri|sat|sun)/.test(plain))
      throw new TaskDateError('Completion-based weekday rules are not supported');
    throw new TaskDateError('Completion-based calendar dates are not supported');
  }
  throw new TaskDateError('Unsupported recurrence; choose an explicit supported rule');
}

function phraseRrule(
  parsed: RepeatOptions,
  rawPlain: string,
  start: string,
): { options: Partial<Options>; ruleStart: Date } {
  // Plain interval phrases ("every 2 weeks", "every month", "every year") do not name specific days.
  const plainInterval =
    /^every (?:(\d{1,3}) )?(day|week|month|year)s?(?:\s+until\s+\S+|\s+(?:for\s+)?\d+\s+(?:times?|occurrences?))?$/i.exec(
      rawPlain,
    );
  if (plainInterval) {
    const freqMap = { day: RRule.DAILY, week: RRule.WEEKLY, month: RRule.MONTHLY, year: RRule.YEARLY };
    const unit = (plainInterval[2] ?? 'day').toLowerCase() as keyof typeof freqMap;
    return {
      options: { freq: freqMap[unit], interval: parsed.interval },
      ruleStart: calendar(start),
    };
  }
  const canonical = writeRepeat({ ...parsed, afterCompletion: false, endMode: 'never', until: '', count: 5 });
  const options = rruleOptions(canonical);
  const first = firstOccurrence(canonical, start) || start;
  return { options, ruleStart: calendar(first) };
}

/** Keep the supported grammar explicit: an expression it does not know is refused. */
export function recurrenceRule(text: string, start: string): { rule: RecurrenceRule; afterCompletion: boolean } {
  if (!validDate(start) || text.length > 200) throw new TaskDateError('Invalid recurrence');
  const trimmed = text.trim();
  if (/^rrule:/i.test(trimmed)) {
    const options = rruleOptions(trimmed);
    return { rule: new RRule({ ...options, dtstart: calendar(start) }, true), afterCompletion: false };
  }
  const aliases: Record<string, string> = {
    daily: 'every day',
    everyday: 'every day',
    weekly: 'every week',
    monthly: 'every month',
    yearly: 'every year',
    annually: 'every year',
    quarterly: 'every 3 months',
    weekdays: 'every weekday',
    weekends: 'every weekend',
  };
  const raw = trimmed.toLowerCase();
  const normalized = aliases[raw] ?? raw;
  const afterCompletion = normalized.startsWith('every!') || normalized === 'every day' || normalized === 'every week';
  const plain = normalized.replace(/^every!\s*/, 'every ');
  const parsed = readRepeat(trimmed, start);
  if (parsed.preserved || parsed.frequency === 'none') diagnosePhraseError(plain, afterCompletion);
  const { options, ruleStart } = phraseRrule(parsed, plain, start);
  if ((options.interval ?? 1) < 1 || (options.interval ?? 1) > 365)
    throw new TaskDateError('Recurrence interval out of range');
  return {
    rule: new RRule({ ...options, dtstart: ruleStart }, true),
    afterCompletion: parsed.afterCompletion,
  };
}

/** A monthly or yearly rule that only counts months or years: `every 3 months for 4 times`, `RRULE:FREQ=MONTHLY`. */
function namesNoDay(recurrence: string): boolean {
  const rule = withoutRepeatEnd(recurrence);
  if (/^rrule:/i.test(rule)) return !/;BY(?:MONTH)?DAY=/i.test(rule);
  return /^(?:every (?:\d{1,3} )?(?:month|year)s?|monthly|quarterly|yearly|annually)$/i.test(rule);
}

/**
 * A monthly or yearly interval rule anchored after the 28th would lose that day in the first shorter month, so it
 * becomes the rule the Repeat picker writes, with its end: that day, or the month's last day when it has none. Every
 * other rule, including completion-based `every!` rules, is returned unchanged.
 */
export function clampMonthEnd(recurrence: string, dueDate: string): string {
  if (!validDate(dueDate) || Number(dueDate.slice(8)) <= 28 || !namesNoDay(recurrence)) return recurrence;
  const repeat = readRepeat(recurrence, dueDate);
  const counts = repeat.frequency === 'monthly' || repeat.frequency === 'yearly';
  return counts && !repeat.preserved ? writeRepeat(repeat) : recurrence;
}

/** Whether the rule names the days it falls on, so its interval counts whole weeks, months or years between them. */
function namesDays({ origOptions: options }: RecurrenceRule): boolean {
  return [options.byweekday, options.bymonthday, options.bymonth].some((days) => days !== undefined && days !== null);
}

/**
 * The date a repeating task's interval counts from once its due date moved from `from` to `dueDate`, or '' when it is
 * the due date. A rule that names its days ("every 2 weeks on Friday") keeps its rhythm when one occurrence moves to
 * another day, such as an overdue one to today; a move to a day the rule names starts the interval there. Any other
 * rule ("every 2 weeks") counts from the new date. An interval of one has no rhythm to lose.
 */
export function recurrenceAnchor(recurrence: string, from: string, dueDate: string): string {
  if (!recurrence || !from || !dueDate) return '';
  const { rule, afterCompletion } = recurrenceRule(recurrence, dueDate);
  if (afterCompletion || (rule.origOptions.interval ?? 1) === 1 || !namesDays(rule)) return '';
  const parsed = readRepeat(recurrence, dueDate);
  if (!parsed.preserved && parsed.frequency !== 'none') {
    return firstOccurrence(recurrence, dueDate) === dueDate ? '' : from;
  }
  return rule.after(calendar(dueDate), true)?.getTime() === dayTime(dueDate) ? '' : from;
}

function wallParts(instant: Date, zone: string): string {
  const parts = formatter(zone).formatToParts(instant);
  const part = (key: string) => parts.find((p) => p.type === key)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}
/** Resolve a local clock in an IANA zone. Reject nonexistent DST times instead of silently changing them. */
export function zonedInstant(wall: string, zone: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(wall) || !validDate(wall.slice(0, 10)) || !validTimezone(zone))
    throw new TaskDateError('Invalid local date-time');
  const desired = Date.parse(`${wall}Z`);
  let candidate = desired;
  for (let attempt = 0; attempt < 4; attempt++) {
    const observed = Date.parse(`${wallParts(new Date(candidate), zone)}Z`);
    const correction = desired - observed;
    if (correction === 0) return new Date(candidate).toISOString();
    candidate += correction;
  }
  throw new TaskDateError('This local time does not exist in the selected timezone');
}

/** English text as one complete date, read at `instant`, a local wall clock written as UTC. */
function parseDate(text: string, instant: Date): ParsedComponents {
  const result = en.casual.parse(text, { instant, timezone: 0 }, { forwardDate: true });
  const [only] = result;
  if (result.length !== 1 || !only || only.index !== 0 || only.text.trim() !== text.trim() || only.end)
    throw new TaskDateError('Enter one complete date');
  return only.start;
}

const RECURRENCE_PREFIX =
  /^(?:every!?\s|rrule:|(?:daily|everyday|weekly|monthly|yearly|annually|quarterly|weekdays|weekends)(?:\s|$))/i;

function previewRecurrence(trimmed: string, referenceDate: string): TaskDate {
  const { rule } = recurrenceRule(trimmed, referenceDate);
  const parsed = readRepeat(trimmed, referenceDate);
  let firstDay: string;
  if (!parsed.preserved && parsed.frequency !== 'none') {
    firstDay = firstOccurrence(trimmed, referenceDate);
  } else {
    const first = rule.after(calendar(referenceDate), true);
    firstDay = first ? first.toISOString().slice(0, 10) : '';
    if (firstDay && /^rrule:/i.test(trimmed)) {
      const { until } = validateEndParts(trimmed);
      if (until && firstDay > until) firstDay = '';
    }
  }
  if (!firstDay) throw new TaskDateError('Recurrence has no next occurrence');
  return {
    dueDate: firstDay,
    dueDatetime: '',
    dueTimezone: '',
    recurrence: trimmed,
  };
}

/**
 * The date `text` names on `referenceDate`. Text that counts from this moment ("in 2 hours", "now") needs `now`, on
 * the reference day in `zone`; any other text reads the same at every hour of that day.
 */
export function previewDate(text: string, referenceDate: string, zone: string, now?: number): TaskDate {
  if (!validDate(referenceDate) || !validTimezone(zone) || !text.trim() || text.length > 200)
    throw new TaskDateError('Invalid date input');
  const trimmed = text.trim();
  if (RECURRENCE_PREFIX.test(trimmed)) return previewRecurrence(trimmed, referenceDate);
  let parsed = parseDate(text, calendar(referenceDate));
  const tags = parsed.tags();
  if (tags.has('result/relativeDateAndTime') || tags.has('casualReference/now')) {
    const clock = now === undefined ? '' : wallParts(new Date(now), zone);
    if (!clock.startsWith(referenceDate)) throw new TaskDateError('This text counts from the current time');
    parsed = parseDate(text, new Date(`${clock}Z`));
  }
  const dueDate = `${String(parsed.get('year'))}-${String(parsed.get('month')).padStart(2, '0')}-${String(parsed.get('day')).padStart(2, '0')}`;
  if (!validDate(dueDate)) throw new TaskDateError('Invalid date');
  if (!parsed.isCertain('hour')) return { dueDate, dueDatetime: '', dueTimezone: '', recurrence: '' };
  const wall = `${dueDate}T${String(parsed.get('hour')).padStart(2, '0')}:${String(parsed.get('minute') ?? 0).padStart(2, '0')}:00`;
  return {
    dueDate,
    dueDatetime: zonedInstant(wall, zone),
    dueTimezone: zone,
    recurrence: '',
  };
}

function nextFallbackDate(
  current: TaskDate,
  anchored: { rule: RecurrenceRule; afterCompletion: boolean },
  today: string,
): string {
  const rule = anchored.afterCompletion
    ? recurrenceRule(clampMonthEnd(current.recurrence.replace('!', ''), today), today).rule
    : anchored.rule;
  const reference = anchored.afterCompletion ? today : current.dueDate > today ? current.dueDate : today;
  const next = rule.after(calendar(reference), false);
  const dueDate = next ? next.toISOString().slice(0, 10) : '';
  if (dueDate && /^rrule:/i.test(current.recurrence)) {
    const { until } = validateEndParts(current.recurrence);
    if (until && dueDate > until) return '';
  }
  return dueDate;
}

/**
 * Advances a recurring task after completion, decrementing `COUNT` when > 1, or returns `null` when the series has
 * ended (`COUNT === 1` or next occurrence passes `UNTIL`). Invalid or unsupported rules throw `TaskDateError`.
 */
export function advanceOccurrence(
  current: TaskDate,
  completedAt: number,
  accountZone: string,
  anchor = current.dueDate,
): TaskDate | null {
  if (!current.recurrence) throw new TaskDateError('Task is not recurring');
  const today = localDate(completedAt, current.dueTimezone || accountZone);
  const anchored = recurrenceRule(current.recurrence, anchor);
  const { nextRule, hadCount } = decrementRuleCount(current.recurrence);
  if (hadCount && nextRule === null) return null;

  const parsed = readRepeat(current.recurrence, anchor);
  let dueDate: string;
  if (!parsed.preserved && parsed.frequency !== 'none') {
    const base = anchored.afterCompletion ? today : anchor;
    const after = anchored.afterCompletion ? today : current.dueDate > today ? current.dueDate : today;
    dueDate = nextRuleDate({ ...parsed, afterCompletion: anchored.afterCompletion }, base, after);
  } else {
    dueDate = nextFallbackDate(current, anchored, today);
  }
  if (!dueDate) {
    const hasEnd =
      parsed.endMode === 'until' || (/^rrule:/i.test(current.recurrence) && /;UNTIL=/i.test(current.recurrence));
    if (hasEnd) return null;
    throw new TaskDateError('Recurrence has no next occurrence');
  }
  let dueDatetime = '';
  if (current.dueDatetime) {
    const clock = wallParts(new Date(current.dueDatetime), current.dueTimezone).slice(11);
    dueDatetime = zonedInstant(`${dueDate}T${clock}`, current.dueTimezone);
  }
  return { ...current, recurrence: nextRule ?? current.recurrence, dueDate, dueDatetime };
}

/** `anchor` is the date the rule's interval counts from: recurrenceAnchor's, or the due date when it gave none. */
export function nextOccurrence(
  current: TaskDate,
  completedAt: number,
  accountZone: string,
  anchor = current.dueDate,
): TaskDate {
  const next = advanceOccurrence(current, completedAt, accountZone, anchor);
  if (!next) throw new TaskDateError('Recurrence has no next occurrence');
  return next;
}
