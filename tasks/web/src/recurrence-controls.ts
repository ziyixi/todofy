export type RepeatFrequency = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly';
export interface RepeatOptions {
  frequency: RepeatFrequency;
  interval: number;
  days: string[];
  monthDay: number;
  month: number;
  afterCompletion: boolean;
  preserved?: string;
}
export const REPEAT_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;

type RuleFields = Record<string, string | undefined>;
const RULE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];
const RULE_KEYS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'BYSETPOS', 'BYMONTH']);

/** An RRULE's parts by name; a part without a value has none. */
function ruleFields(value: string): RuleFields {
  return Object.fromEntries(
    value
      .slice(6)
      .toUpperCase()
      .split(';')
      .map((part): [string, string | undefined] => {
        const [key = '', field] = part.split('=');
        return [key, field];
      }),
  );
}

/** Parts the editor cannot show for this frequency, which keep the rule as it is. */
function ruleConflicts(frequency: string, fields: RuleFields, monthDays: number[] | undefined) {
  switch (frequency) {
    case 'daily':
      return Boolean(fields.BYDAY || fields.BYMONTHDAY || fields.BYMONTH);
    case 'weekly':
      return Boolean(fields.BYMONTHDAY || fields.BYMONTH);
    case 'monthly':
      return Boolean(fields.BYDAY || fields.BYMONTH);
    default:
      return Boolean(
        fields.BYDAY ||
        fields.BYMONTH?.includes(',') ||
        (monthDays && monthDays.length !== 1 && !(monthDays.length === 2 && monthDays[1] === -1 && fields.BYSETPOS)),
      );
  }
}

/** The editor's options for a rule it can show. */
function ruleOptions(base: RepeatOptions, frequency: string, fields: RuleFields): RepeatOptions {
  const days = fields.BYDAY?.split(',');
  const monthDays = fields.BYMONTHDAY?.split(',').map(Number);
  return {
    ...base,
    frequency: frequency as RepeatFrequency,
    interval: Number(fields.INTERVAL || 1),
    days: days || base.days,
    month: Number(fields.BYMONTH || base.month),
    monthDay: monthDays?.find((day) => day > 0) || (monthDays?.includes(-1) ? -1 : base.monthDay),
  };
}

/** An RRULE the editor can show becomes its options; any other keeps the rule as it is. */
function readRule(value: string, base: RepeatOptions): RepeatOptions {
  const preserved = { ...base, preserved: value };
  const fields = ruleFields(value);
  const frequency = fields.FREQ?.toLowerCase() || '';
  if (!RULE_FREQUENCIES.includes(frequency)) return preserved;
  if (Object.keys(fields).some((key) => !RULE_KEYS.has(key))) return preserved;
  const days = fields.BYDAY?.split(',');
  if (days?.some((day) => !REPEAT_DAYS.includes(day as (typeof REPEAT_DAYS)[number]))) return preserved;
  const monthDays = fields.BYMONTHDAY?.split(',').map(Number);
  if (ruleConflicts(frequency, fields, monthDays)) return preserved;
  if (fields.BYSETPOS && (fields.BYSETPOS !== '1' || !monthDays?.includes(-1))) return preserved;
  return ruleOptions(base, frequency, fields);
}

const TEXT_ALIASES: Record<string, string> = {
  daily: 'every day',
  weekly: 'every week',
  monthly: 'every month',
  yearly: 'every year',
  quarterly: 'every 3 months',
};
const TEXT_UNITS = {
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  year: 'yearly',
} as const;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "every 2 weeks" and the like; "every!" (and plain every day or week) counts from completion. */
function readInterval(text: string, base: RepeatOptions): RepeatOptions | undefined {
  const interval = /^every(!)? (?:(\d+) )?(day|week|month|year)s?$/.exec(text);
  if (!interval) return undefined;
  return {
    ...base,
    frequency: TEXT_UNITS[interval[3] as 'day' | 'week' | 'month' | 'year'],
    interval: Number(interval[2] || 1),
    afterCompletion: Boolean(interval[1]) || text === 'every day' || text === 'every week',
  };
}

/** "every monday" or "every 2 weeks friday". */
function readWeekday(text: string, base: RepeatOptions): RepeatOptions | undefined {
  const weekday = /^every (?:(\d+) weeks? )?(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/.exec(text);
  if (!weekday) return undefined;
  return {
    ...base,
    frequency: 'weekly',
    interval: Number(weekday[1] || 1),
    days: [weekday[2]!.slice(0, 2).toUpperCase()],
  };
}

/** "every 3rd march". */
function readAnnual(text: string, base: RepeatOptions): RepeatOptions | undefined {
  const annual = /^every (\d+)(?:st|nd|rd|th) ([a-z]+)$/.exec(text);
  if (!annual) return undefined;
  const month = MONTHS.indexOf(annual[2]!.slice(0, 3)) + 1;
  return { ...base, frequency: 'yearly', monthDay: Number(annual[1]), month };
}

/** A repeat written in words becomes the editor's options; words it does not know keep the text as it is. */
function readText(value: string, base: RepeatOptions): RepeatOptions {
  const normalized = value.trim().toLowerCase();
  if (['every weekday', 'every workday'].includes(normalized)) return { ...base, frequency: 'weekdays' };
  const text = TEXT_ALIASES[normalized] || normalized;
  const repeat = readInterval(text, base) ?? readWeekday(text, base);
  if (repeat) return repeat;
  if (text === 'every 30th') return { ...base, frequency: 'monthly', monthDay: 30 };
  return readAnnual(text, base) ?? { ...base, preserved: value };
}

/** The editor changes a calendar rule; date advancement remains the Worker's responsibility. */
export function readRepeat(value: string, date: string): RepeatOptions {
  const reference = new Date(`${date || '2026-01-01'}T12:00:00Z`);
  const base: RepeatOptions = {
    frequency: value ? 'daily' : 'none',
    interval: 1,
    days: [REPEAT_DAYS[(reference.getUTCDay() + 6) % 7]!],
    monthDay: reference.getUTCDate(),
    month: reference.getUTCMonth() + 1,
    afterCompletion: false,
  };
  if (!value) return base;
  if (/^rrule:/i.test(value)) return readRule(value, base);
  return readText(value, base);
}

export function writeRepeat(value: RepeatOptions): string {
  if (value.preserved) return value.preserved;
  if (value.frequency === 'none') return '';
  if (value.frequency === 'weekdays') return 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
  const unit = {
    daily: 'day',
    weekly: 'week',
    monthly: 'month',
    yearly: 'year',
  }[value.frequency];
  if (value.afterCompletion) return `every! ${value.interval} ${unit}${value.interval === 1 ? '' : 's'}`;
  let result = `RRULE:FREQ=${value.frequency.toUpperCase()};INTERVAL=${value.interval}`;
  if (value.frequency === 'weekly')
    result += `;BYDAY=${REPEAT_DAYS.filter((day) => value.days.includes(day)).join(',') || value.days[0] || 'MO'}`;
  if (value.frequency === 'monthly')
    result += value.monthDay === -1 ? ';BYMONTHDAY=-1' : `;BYMONTHDAY=${value.monthDay},-1;BYSETPOS=1`;
  // After the 28th, the month's last day stands in when the date does not exist (Feb 29), as monthly does.
  if (value.frequency === 'yearly')
    result += `;BYMONTH=${value.month};BYMONTHDAY=${value.monthDay}${value.monthDay > 28 ? ',-1;BYSETPOS=1' : ''}`;
  return result;
}

/** Days in a Gregorian calendar month (1-indexed). */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatCalendarDay(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The first calendar day on or after `from` (YYYY-MM-DD) that matches `rule` (Mac Recurrence.firstDate).
 * Used when the owner chooses Repeat before picking a date.
 */
export function firstOccurrence(rule: string, from: string): string {
  if (!rule || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return '';
  const repeat = readRepeat(rule, from);
  if (repeat.frequency === 'none') return '';
  if (repeat.preserved || repeat.afterCompletion || repeat.frequency === 'daily') return from;
  const year = Number(from.slice(0, 4));
  const month = Number(from.slice(5, 7));
  if (repeat.frequency === 'weekdays' || repeat.frequency === 'weekly') {
    const allowed: readonly string[] = repeat.frequency === 'weekdays' ? REPEAT_DAYS.slice(0, 5) : repeat.days;
    const base = new Date(`${from}T12:00:00Z`).getTime();
    for (let offset = 0; offset < 7; offset++) {
      const candidate = new Date(base + offset * 86_400_000);
      const code = REPEAT_DAYS[(candidate.getUTCDay() + 6) % 7]!;
      if (allowed.includes(code)) return candidate.toISOString().slice(0, 10);
    }
    return from;
  }
  if (repeat.frequency === 'monthly') {
    for (let offset = 0; offset < 2; offset++) {
      const total = year * 12 + (month - 1) + offset;
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      const last = daysInMonth(y, m);
      const d = repeat.monthDay === -1 ? last : Math.min(repeat.monthDay, last);
      const candidate = formatCalendarDay(y, m, d);
      if (candidate >= from) return candidate;
    }
    return from;
  }
  for (let offset = 0; offset < 2; offset++) {
    const y = year + offset;
    const last = daysInMonth(y, repeat.month);
    const d = repeat.monthDay === -1 ? last : Math.min(repeat.monthDay, last);
    const candidate = formatCalendarDay(y, repeat.month, d);
    if (candidate >= from) return candidate;
  }
  return from;
}

/** Whether `repeat` is the standard Mon–Fri weekday repeat (either frequency 'weekdays' or weekly MO..FR interval 1). */
export function isWeekdaysRepeat(repeat: RepeatOptions): boolean {
  if (repeat.preserved || repeat.afterCompletion || repeat.interval !== 1) return false;
  if (repeat.frequency === 'weekdays') return true;
  return (
    repeat.frequency === 'weekly' &&
    repeat.days.length === 5 &&
    REPEAT_DAYS.slice(0, 5).every((day) => repeat.days.includes(day))
  );
}

/** The short summary the date picker and task rows show; the rule itself stays in their title. */
export function repeatLabel(rule: string): string {
  if (!rule) return 'Repeat';
  const repeat = readRepeat(rule, '');
  if (repeat.preserved) return 'Custom repeat';
  if (isWeekdaysRepeat(repeat)) return 'Weekdays';
  const summary =
    repeat.interval === 1
      ? {
          none: 'Repeat',
          daily: 'Daily',
          weekdays: 'Weekdays',
          weekly: 'Weekly',
          monthly: 'Monthly',
          yearly: 'Yearly',
        }[repeat.frequency]
      : `Every ${repeat.interval} ${
          {
            none: 'days',
            daily: 'days',
            weekdays: 'weekdays',
            weekly: 'weeks',
            monthly: 'months',
            yearly: 'years',
          }[repeat.frequency]
        }`;
  // Only a rule that names its day says it: an interval rule takes the day from the task's date.
  const day =
    repeat.frequency !== 'monthly'
      ? ''
      : repeat.monthDay === -1
        ? ' on the last day'
        : repeat.monthDay > 28
          ? ` on the ${repeat.monthDay}${repeat.monthDay === 31 ? 'st' : 'th'} (or last day)`
          : '';
  return `${summary}${day}${repeat.afterCompletion ? ' · after completion' : ''}`;
}
