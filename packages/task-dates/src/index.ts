import { en, type ParsedComponents } from 'chrono-node';
import * as recurrenceLibrary from 'rrule';
import type { Options, RRule as RecurrenceRule } from 'rrule';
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
const weekdays = {
  mon: RRule.MO,
  tue: RRule.TU,
  wed: RRule.WE,
  thu: RRule.TH,
  fri: RRule.FR,
  sat: RRule.SA,
  sun: RRule.SU,
} as const;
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
/** A capture group the pattern always fills (not an optional one). */
function group(match: RegExpExecArray, index: number): string {
  const value = match[index];
  if (value === undefined) throw new TaskDateError('Unsupported recurrence');
  return value;
}

function calendar(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

interface RuleParts {
  options: Partial<Options>;
  /** The rule's first date: the start date, or the next named weekday for a weekday rule. */
  ruleStart: Date;
}

/** An RFC 5545 RRULE line, without the parts that would end or time the series. */
function rruleOptions(text: string): Partial<Options> {
  if (
    !/^RRULE:FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[A-Z0-9,+-]+)*$/i.test(text) ||
    /;(COUNT|UNTIL|BYHOUR|BYMINUTE|BYSECOND)=/i.test(text)
  )
    throw new TaskDateError('Unsupported recurrence rule');
  return RRule.parseString(text.toUpperCase());
}

/** `every N days`, `every week`, `every 3 months` and the like. */
function intervalOptions(interval: RegExpExecArray): Partial<Options> {
  const frequencies = {
    day: RRule.DAILY,
    week: RRule.WEEKLY,
    month: RRule.MONTHLY,
    year: RRule.YEARLY,
  };
  const unit = group(interval, 2).replace(/s$/, '') as keyof typeof frequencies;
  return { freq: frequencies[unit], interval: Number(interval[1] ?? 1) };
}

/** `every monday` or `every 2 weeks friday`. */
function weekdayParts(weekday: RegExpExecArray, afterCompletion: boolean, start: Date): RuleParts {
  if (afterCompletion) throw new TaskDateError('Completion-based weekday rules are not supported');
  const byweekday = weekdays[group(weekday, 2).slice(0, 3) as keyof typeof weekdays];
  // A newly entered biweekly rule starts on the next named weekday, then repeats every N weeks.
  const first = new RRule({ freq: RRule.WEEKLY, byweekday: [byweekday], dtstart: start }, true).after(start, true);
  if (!first) throw new TaskDateError('Recurrence has no next occurrence');
  return {
    options: { freq: RRule.WEEKLY, interval: Number(weekday[1] ?? 1), byweekday: [byweekday] },
    ruleStart: first,
  };
}

/** `every 14th march`: that day of that month each year. */
function annualOptions(annual: RegExpExecArray): Partial<Options> {
  const month = months.indexOf(group(annual, 2).slice(0, 3)) + 1;
  const day = Number(annual[1]);
  if (!validDate(`2000-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`))
    throw new TaskDateError('Invalid annual calendar date');
  return { freq: RRule.YEARLY, bymonth: month, bymonthday: day };
}

/** The rule for one of the supported English phrases (already lower case, `every!` written as `every`). */
function phraseParts(plain: string, afterCompletion: boolean, start: Date): RuleParts {
  if (/^every (weekday|workday)$/.test(plain)) {
    return {
      options: { freq: RRule.WEEKLY, byweekday: [RRule.MO, RRule.TU, RRule.WE, RRule.TH, RRule.FR] },
      ruleStart: start,
    };
  }
  const interval = /^every (?:(\d{1,3}) )?(day|days|week|weeks|month|months|year|years)$/.exec(plain);
  if (interval) return { options: intervalOptions(interval), ruleStart: start };
  const weekday =
    /^every (?:(\d{1,3}) weeks? )?(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)$/.exec(
      plain,
    );
  if (weekday) return weekdayParts(weekday, afterCompletion, start);
  if (plain === 'every 30th') {
    if (afterCompletion) throw new TaskDateError('Completion-based calendar dates are not supported');
    // Owner's monthly rule: the 30th, or February's last day, without changing the next month's target.
    return { options: { freq: RRule.MONTHLY, bymonthday: [30, -1], bysetpos: 1 }, ruleStart: start };
  }
  const annual =
    /^every (\d{1,2})(?:st|nd|rd|th) (jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/.exec(
      plain,
    );
  if (annual) {
    if (afterCompletion) throw new TaskDateError('Completion-based calendar dates are not supported');
    return { options: annualOptions(annual), ruleStart: start };
  }
  throw new TaskDateError('Unsupported recurrence; choose an explicit supported rule');
}

/** Keep the supported grammar explicit: an unrecognized Todoist expression blocks import acceptance. */
export function recurrenceRule(text: string, start: string): { rule: RecurrenceRule; afterCompletion: boolean } {
  if (!validDate(start) || text.length > 200) throw new TaskDateError('Invalid recurrence');
  const aliases: Record<string, string> = {
    daily: 'every day',
    everyday: 'every day',
    weekly: 'every week',
    monthly: 'every month',
    yearly: 'every year',
    quarterly: 'every 3 months',
  };
  const raw = text.trim().toLowerCase();
  const normalized = aliases[raw] ?? raw;
  const afterCompletion = normalized.startsWith('every!') || normalized === 'every day' || normalized === 'every week';
  const plain = normalized.replace(/^every!/, 'every');
  const { options, ruleStart } = /^rrule:/i.test(text)
    ? { options: rruleOptions(text), ruleStart: calendar(start) }
    : phraseParts(plain, afterCompletion, calendar(start));
  if ((options.interval ?? 1) < 1 || (options.interval ?? 1) > 365)
    throw new TaskDateError('Recurrence interval out of range');
  return {
    rule: new RRule({ ...options, dtstart: ruleStart }, true),
    afterCompletion,
  };
}

/**
 * A monthly or yearly interval rule anchored after the 28th would skip every month without that day (RFC 5545),
 * so it becomes the rule the Repeat picker writes: that day, or the month's last day when it has none. Every
 * other rule, including completion-based `every!` rules, is returned unchanged.
 */
export function clampMonthEnd(recurrence: string, dueDate: string): string {
  if (!validDate(dueDate) || Number(dueDate.slice(8)) <= 28) return recurrence;
  const aliases: Record<string, string> = { monthly: 'every month', quarterly: 'every 3 months', yearly: 'every year' };
  const text = recurrence.trim().toLowerCase();
  const interval = /^every (?:(\d{1,3}) )?(month|year)s?$/.exec(aliases[text] ?? text);
  if (!interval) return recurrence;
  const day = Number(dueDate.slice(8));
  const every = `INTERVAL=${interval[1] ?? '1'}`;
  return interval[2] === 'month'
    ? `RRULE:FREQ=MONTHLY;${every};BYMONTHDAY=${day},-1;BYSETPOS=1`
    : `RRULE:FREQ=YEARLY;${every};BYMONTH=${Number(dueDate.slice(5, 7))};BYMONTHDAY=${day},-1;BYSETPOS=1`;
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

/**
 * The date `text` names on `referenceDate`. Text that counts from this moment ("in 2 hours", "now") needs `now`, on
 * the reference day in `zone`; any other text reads the same at every hour of that day.
 */
export function previewDate(text: string, referenceDate: string, zone: string, now?: number): TaskDate {
  if (!validDate(referenceDate) || !validTimezone(zone) || !text.trim() || text.length > 200)
    throw new TaskDateError('Invalid date input');
  if (
    /^(every!?\s|rrule:)/i.test(text.trim()) ||
    /^(daily|everyday|weekly|monthly|yearly|quarterly)$/i.test(text.trim())
  ) {
    const { rule } = recurrenceRule(text, referenceDate);
    const first = rule.after(calendar(referenceDate), true);
    if (!first) throw new TaskDateError('Recurrence has no next occurrence');
    return {
      dueDate: first.toISOString().slice(0, 10),
      dueDatetime: '',
      dueTimezone: '',
      recurrence: text.trim(),
    };
  }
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

/** `anchor` is the date the rule's interval counts from: recurrenceAnchor's, or the due date when it gave none. */
export function nextOccurrence(
  current: TaskDate,
  completedAt: number,
  accountZone: string,
  anchor = current.dueDate,
): TaskDate {
  if (!current.recurrence) throw new TaskDateError('Task is not recurring');
  const today = localDate(completedAt, current.dueTimezone || accountZone);
  const anchored = recurrenceRule(current.recurrence, anchor);
  // From the 29th on, a rule that counts from completion takes a short month's last day too (clampMonthEnd).
  const rule = anchored.afterCompletion
    ? recurrenceRule(clampMonthEnd(current.recurrence.replace('!', ''), today), today).rule
    : anchored.rule;
  const reference = anchored.afterCompletion ? today : current.dueDate > today ? current.dueDate : today;
  const next = rule.after(calendar(reference), false);
  if (!next) throw new TaskDateError('Recurrence has no next occurrence');
  const dueDate = next.toISOString().slice(0, 10);
  let dueDatetime = '';
  if (current.dueDatetime) {
    const clock = wallParts(new Date(current.dueDatetime), current.dueTimezone).slice(11);
    dueDatetime = zonedInstant(`${dueDate}T${clock}`, current.dueTimezone);
  }
  return { ...current, dueDate, dueDatetime };
}
