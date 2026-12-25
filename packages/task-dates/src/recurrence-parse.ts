/**
 * Zero-dependency RFC 5545 RRULE and natural-language recurrence parsing + calendar day expansion.
 * Shared by @ziyixi/task-dates (Worker) and tasks/web (0ms local preview); mirrored by Mac TasksKit/Recurrence.swift.
 */
export type RepeatFrequency = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly';
export type RepeatMonthlyMode = 'day' | 'weekday';
export type RepeatWeekdayTarget = 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU' | 'weekday' | 'weekend';
export type RepeatOrdinal = 1 | 2 | 3 | 4 | -1;
export type RepeatEndMode = 'never' | 'until' | 'count';

export interface RepeatOptions {
  frequency: RepeatFrequency;
  interval: number;
  days: string[];
  monthlyMode: RepeatMonthlyMode;
  monthDay: number;
  monthDays: number[];
  weekdayOrdinal: RepeatOrdinal;
  weekdayTarget: RepeatWeekdayTarget;
  month: number;
  months: number[];
  afterCompletion: boolean;
  endMode: RepeatEndMode;
  until: string;
  count: number;
  preserved?: string;
}

export const REPEAT_DAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR'] as const;
export const WEEKEND_CODES = ['SA', 'SU'] as const;
export const MONTH_SHORT = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const MONTH_LOWER = MONTH_SHORT.map((m) => m.toLowerCase());
const DAY_MAP: Record<string, (typeof REPEAT_DAYS)[number]> = {
  mon: 'MO',
  monday: 'MO',
  tue: 'TU',
  tues: 'TU',
  tuesday: 'TU',
  wed: 'WE',
  wednesday: 'WE',
  thu: 'TH',
  thur: 'TH',
  thurs: 'TH',
  thursday: 'TH',
  fri: 'FR',
  friday: 'FR',
  sat: 'SA',
  saturday: 'SA',
  sun: 'SU',
  sunday: 'SU',
};
const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const ORD_MAP: Record<string, RepeatOrdinal> = {
  '1st': 1,
  first: 1,
  '2nd': 2,
  second: 2,
  '3rd': 3,
  third: 3,
  '4th': 4,
  fourth: 4,
  last: -1,
};

/** Whether YYYY-MM-DD is a real Gregorian calendar day. */
export function validCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** Days in a Gregorian calendar month (1-indexed). */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function formatCalendarDay(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Monday-first weekday index (0=MO .. 6=SU) for YYYY-MM-DD. */
export function mondayIndex(date: string): number {
  const ref = new Date(`${date}T12:00:00Z`);
  return (ref.getUTCDay() + 6) % 7;
}

/** Ordinal (1..4 or -1 for 5th/last) and weekday code for a YYYY-MM-DD date. */
export function ordinalWeekdayOf(date: string): { ordinal: RepeatOrdinal; target: (typeof REPEAT_DAYS)[number] } {
  const safe = validCalendarDay(date) ? date : '2026-01-01';
  const day = Number(safe.slice(8, 10));
  const nth = Math.ceil(day / 7);
  return {
    ordinal: (nth <= 4 ? nth : -1) as RepeatOrdinal,
    target: REPEAT_DAYS[mondayIndex(safe)] ?? 'MO',
  };
}

/** Sorted unique month days with positive days ascending and -1 (last day) at the end. */
export function sortMonthDays(days: readonly number[]): number[] {
  const unique = [...new Set(days)];
  const pos = unique.filter((d) => d >= 1 && d <= 31).sort((a, b) => a - b);
  return unique.includes(-1) ? [...pos, -1] : pos;
}

/** Sorted unique 1-indexed months (1..12). */
export function sortMonths(months: readonly number[]): number[] {
  return [...new Set(months.filter((m) => m >= 1 && m <= 12))].sort((a, b) => a - b);
}

/** All valid calendar days in (year, month) matching a monthly/yearly RepeatOptions pattern. */
export function daysForMonthRepeat(year: number, month: number, repeat: RepeatOptions): number[] {
  const last = daysInMonth(year, month);
  if (repeat.monthlyMode === 'weekday') {
    const allowed: readonly string[] =
      repeat.weekdayTarget === 'weekday'
        ? WEEKDAY_CODES
        : repeat.weekdayTarget === 'weekend'
          ? WEEKEND_CODES
          : [repeat.weekdayTarget];
    const matching: number[] = [];
    for (let day = 1; day <= last; day++) {
      const code = REPEAT_DAYS[mondayIndex(formatCalendarDay(year, month, day))] ?? 'MO';
      if (allowed.includes(code)) matching.push(day);
    }
    if (!matching.length) return [];
    const picked = repeat.weekdayOrdinal === -1 ? matching[matching.length - 1] : matching[repeat.weekdayOrdinal - 1];
    return picked === undefined ? [] : [picked];
  }
  const source = repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay];
  const out = new Set<number>();
  for (const d of source) {
    if (d === -1) out.add(last);
    else if (d >= 1 && d <= 31) out.add(Math.min(d, last));
  }
  return [...out].sort((a, b) => a - b);
}

const RULE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'];
const RULE_KEYS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'BYSETPOS', 'BYMONTH', 'UNTIL', 'COUNT']);

function parseEndFields(fields: Record<string, string | undefined>):
  | {
      endMode: RepeatEndMode;
      until: string;
      count: number;
    }
  | undefined {
  const hasUntil = fields.UNTIL !== undefined;
  const hasCount = fields.COUNT !== undefined;
  if (hasUntil && hasCount) return undefined;
  if (hasUntil) {
    const raw = fields.UNTIL ?? '';
    if (!/^\d{8}$/.test(raw)) return undefined;
    const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    if (!validCalendarDay(iso)) return undefined;
    return { endMode: 'until', until: iso, count: 5 };
  }
  if (hasCount) {
    const raw = fields.COUNT ?? '';
    if (!/^\d{1,3}$/.test(raw)) return undefined;
    const count = Number(raw);
    if (!Number.isInteger(count) || count < 1 || count > 999) return undefined;
    return { endMode: 'count', until: '', count };
  }
  return { endMode: 'never', until: '', count: 5 };
}

function parseRuleByDay(
  byDay: string,
  bySetPos: string | undefined,
): { ordinal: RepeatOrdinal; target: RepeatWeekdayTarget } | undefined {
  const parts = byDay.split(',');
  // Business day / weekend day via BYDAY + BYSETPOS
  if (parts.length > 1) {
    if (!bySetPos || !['1', '-1'].includes(bySetPos)) return undefined;
    const ord = Number(bySetPos) as RepeatOrdinal;
    const set = new Set(parts);
    if (parts.length === 5 && WEEKDAY_CODES.every((d) => set.has(d))) return { ordinal: ord, target: 'weekday' };
    if (parts.length === 2 && WEEKEND_CODES.every((d) => set.has(d))) return { ordinal: ord, target: 'weekend' };
    return undefined;
  }
  const single = parts[0] ?? '';
  const signed = /^([+-]?[1-4]|-1)(MO|TU|WE|TH|FR|SA|SU)$/.exec(single);
  if (signed) {
    if (bySetPos) return undefined;
    return {
      ordinal: Number(signed[1]) as RepeatOrdinal,
      target: signed[2] as (typeof REPEAT_DAYS)[number],
    };
  }
  if (
    (REPEAT_DAYS as readonly string[]).includes(single) &&
    bySetPos &&
    ['1', '2', '3', '4', '-1'].includes(bySetPos)
  ) {
    return {
      ordinal: Number(bySetPos) as RepeatOrdinal,
      target: single as (typeof REPEAT_DAYS)[number],
    };
  }
  return undefined;
}

function parseMonthDaysField(raw: string, bySetPos: string | undefined): { days: number[]; valid: boolean } {
  const nums = raw.split(',').map((token) => (/^-?\d+$/.test(token) ? Number(token) : NaN));
  if (nums.some((n) => Number.isNaN(n) || (n !== -1 && (n < 1 || n > 31)))) return { days: [], valid: false };
  // Month-end clamp form: BYMONTHDAY=30,-1;BYSETPOS=1 -> single clamped day [30]
  if (bySetPos !== undefined) {
    const first = nums[0];
    if (bySetPos !== '1' || nums.length !== 2 || nums[1] !== -1 || first === undefined || first < 1)
      return { days: [], valid: false };
    return { days: [first], valid: true };
  }
  // Multi-day list (including optional -1 for last day, e.g. BYMONTHDAY=1,15 or 15,-1).
  return { days: sortMonthDays(nums), valid: true };
}

function parseMonthlyOrYearlyRule(
  base: RepeatOptions,
  frequency: 'monthly' | 'yearly',
  fields: Record<string, string | undefined>,
  interval: number,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  let months = base.months;
  if (frequency === 'monthly') {
    if (fields.BYMONTH !== undefined) return undefined;
  } else if (fields.BYMONTH !== undefined) {
    const rawMonths = fields.BYMONTH.split(',').map((t) => (/^\d{1,2}$/.test(t) ? Number(t) : NaN));
    if (rawMonths.some((m) => Number.isNaN(m) || m < 1 || m > 12)) return undefined;
    months = sortMonths(rawMonths);
  } else if (fields.BYDAY !== undefined || fields.BYMONTHDAY !== undefined) {
    // Without BYMONTH these count through the whole year (RFC 5545), which RepeatOptions cannot say.
    return undefined;
  }
  if (fields.BYDAY !== undefined && fields.BYMONTHDAY !== undefined) return undefined;
  if (fields.BYDAY !== undefined) {
    const parsed = parseRuleByDay(fields.BYDAY, fields.BYSETPOS);
    if (!parsed) return undefined;
    return {
      ...base,
      ...end,
      frequency,
      interval,
      monthlyMode: 'weekday',
      weekdayOrdinal: parsed.ordinal,
      weekdayTarget: parsed.target,
      month: months[0] ?? base.month,
      months,
    };
  }
  if (fields.BYMONTHDAY !== undefined) {
    const parsed = parseMonthDaysField(fields.BYMONTHDAY, fields.BYSETPOS);
    const firstDay = parsed.days[0];
    if (!parsed.valid || firstDay === undefined) return undefined;
    return {
      ...base,
      ...end,
      frequency,
      interval,
      monthlyMode: 'day',
      monthDay: firstDay,
      monthDays: parsed.days,
      month: months[0] ?? base.month,
      months,
    };
  }
  if (fields.BYSETPOS !== undefined) return undefined;
  return {
    ...base,
    ...end,
    frequency,
    interval,
    monthlyMode: 'day',
    month: months[0] ?? base.month,
    months,
  };
}

function splitRruleFields(trimmed: string): Record<string, string | undefined> | undefined {
  const fields: Record<string, string | undefined> = {};
  for (const part of trimmed.slice(6).toUpperCase().split(';')) {
    if (!part) return undefined;
    const eq = part.indexOf('=');
    if (eq <= 0) return undefined;
    const key = part.slice(0, eq);
    if (fields[key] !== undefined || !RULE_KEYS.has(key)) return undefined;
    fields[key] = part.slice(eq + 1);
  }
  return fields;
}

function parseWeeklyRule(
  base: RepeatOptions,
  fields: Record<string, string | undefined>,
  interval: number,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  if (fields.BYMONTHDAY || fields.BYMONTH || fields.BYSETPOS) return undefined;
  const byDay = fields.BYDAY?.split(',');
  if (byDay && (!byDay.length || byDay.some((d) => !(REPEAT_DAYS as readonly string[]).includes(d)))) return undefined;
  const ordered = byDay ? REPEAT_DAYS.filter((d) => byDay.includes(d)) : base.days;
  return { ...base, ...end, frequency: 'weekly', interval, days: ordered };
}

/** Parses an RFC 5545 RRULE line into RepeatOptions; returns undefined if unsupported or invalid. */
export function parseRruleText(value: string, base: RepeatOptions): RepeatOptions | undefined {
  const trimmed = value.trim();
  if (!/^RRULE:/i.test(trimmed)) return undefined;
  const fields = splitRruleFields(trimmed);
  if (!fields) return undefined;
  const frequency = fields.FREQ?.toLowerCase() ?? '';
  if (!RULE_FREQUENCIES.includes(frequency)) return undefined;
  const intervalRaw = fields.INTERVAL ?? '1';
  if (!/^\d{1,3}$/.test(intervalRaw)) return undefined;
  const interval = Number(intervalRaw);
  if (interval < 1 || interval > 365) return undefined;
  const end = parseEndFields(fields);
  if (!end) return undefined;

  if (frequency === 'daily') {
    if (fields.BYDAY || fields.BYMONTHDAY || fields.BYMONTH || fields.BYSETPOS) return undefined;
    return { ...base, ...end, frequency: 'daily', interval };
  }
  if (frequency === 'weekly') return parseWeeklyRule(base, fields, interval, end);
  return parseMonthlyOrYearlyRule(base, frequency as 'monthly' | 'yearly', fields, interval, end);
}

/** Strips trailing `until YYYY-MM-DD` or `for N times/occurrences` / `N times` suffix. */
export function stripEndSuffix(text: string):
  | {
      core: string;
      endMode: RepeatEndMode;
      until: string;
      count: number;
    }
  | undefined {
  let core = text.trim().replace(/\s+/g, ' ');
  const untilMatch = /\s+until\s+(\S+)$/i.exec(core);
  const countMatch = /\s+(?:for\s+)?(\d+)\s+(?:times?|occurrences?)$/i.exec(core);
  if (untilMatch && countMatch) return undefined;
  if (untilMatch) {
    const iso = untilMatch[1] ?? '';
    if (!validCalendarDay(iso)) return undefined;
    core = core.slice(0, untilMatch.index).trim();
    if (/\s+(?:for\s+)?\d+\s+(?:times?|occurrences?)$/i.test(core)) return undefined;
    return { core, endMode: 'until', until: iso, count: 5 };
  }
  if (countMatch) {
    const count = Number(countMatch[1]);
    if (!Number.isInteger(count) || count < 1 || count > 999) return undefined;
    core = core.slice(0, countMatch.index).trim();
    if (/\s+until\s+\S+$/i.test(core)) return undefined;
    return { core, endMode: 'count', until: '', count };
  }
  return { core, endMode: 'never', until: '', count: 5 };
}

function parseWeekdayList(raw: string): string[] | undefined {
  const tokens = raw
    .split(/\s*(?:,\s*and\s+|,\s*|\s+and\s+)\s*/i)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return undefined;
  const codes: string[] = [];
  for (const token of tokens) {
    const code = DAY_MAP[token];
    if (!code) return undefined;
    if (!codes.includes(code)) codes.push(code);
  }
  return REPEAT_DAYS.filter((d) => codes.includes(d));
}

function parseMonthList(raw: string): number[] | undefined {
  const tokens = raw
    .split(/\s*(?:,\s*and\s+|,\s*|\s+and\s+)\s*/i)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return undefined;
  const nums: number[] = [];
  for (const token of tokens) {
    const m = MONTH_MAP[token];
    if (!m) return undefined;
    nums.push(m);
  }
  return sortMonths(nums);
}

function parseMonthDayList(raw: string): number[] | undefined {
  const tokens = raw
    .split(/\s*(?:,\s*and\s+|,\s*|\s+and\s+)\s*/i)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return undefined;
  const days: number[] = [];
  for (const token of tokens) {
    const clean = token.replace(/^the\s+/, '');
    if (clean === 'last day' || clean === 'last') {
      days.push(-1);
      continue;
    }
    const ord = /^(\d{1,2})(?:st|nd|rd|th)$/.exec(clean);
    if (!ord) return undefined;
    const d = Number(ord[1]);
    if (d < 1 || d > 31) return undefined;
    days.push(d);
  }
  return sortMonthDays(days);
}

function parseOrdinalTarget(raw: string): { ordinal: RepeatOrdinal; target: RepeatWeekdayTarget } | undefined {
  const match = /^(?:the\s+)?(1st|first|2nd|second|3rd|third|4th|fourth|last)\s+(.+)$/i.exec(raw.trim());
  if (!match) return undefined;
  const ordinal = ORD_MAP[(match[1] ?? '').toLowerCase()];
  if (!ordinal) return undefined;
  const rest = (match[2] ?? '').trim().toLowerCase();
  if (['weekday', 'workday', 'business day'].includes(rest)) {
    if (ordinal !== 1 && ordinal !== -1) return undefined;
    return { ordinal, target: 'weekday' };
  }
  if (['weekend', 'weekend day'].includes(rest)) {
    if (ordinal !== 1 && ordinal !== -1) return undefined;
    return { ordinal, target: 'weekend' };
  }
  const day = DAY_MAP[rest];
  if (!day) return undefined;
  return { ordinal, target: day };
}

const TEXT_ALIASES: Record<string, string> = {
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
const TEXT_UNITS = { day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly' } as const;

function parseSimpleOrWeekly(
  plain: string,
  base: RepeatOptions,
  afterCompletion: boolean,
  explicitBang: boolean,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  if (plain === 'every weekday' || plain === 'every workday') {
    if (explicitBang) return undefined;
    return {
      ...base,
      ...end,
      frequency: end.endMode === 'never' ? 'weekdays' : 'weekly',
      interval: 1,
      days: [...WEEKDAY_CODES],
    };
  }
  if (plain === 'every weekend') {
    if (explicitBang) return undefined;
    return { ...base, ...end, frequency: 'weekly', interval: 1, days: [...WEEKEND_CODES] };
  }
  const interval = /^every (?:(\d{1,3}) )?(day|week|month|year)s?$/.exec(plain);
  if (interval) {
    const n = Number(interval[1] ?? 1);
    if (n < 1 || n > 365) return undefined;
    return {
      ...base,
      ...end,
      frequency: TEXT_UNITS[interval[2] as keyof typeof TEXT_UNITS],
      interval: n,
      afterCompletion,
    };
  }
  const weekly = /^every (?:(\d{1,3}) weeks? (?:on )?|weeks? (?:on )?)?(.+)$/.exec(plain);
  if (weekly) {
    const n = Number(weekly[1] ?? 1);
    if (n < 1 || n > 365) return undefined;
    const days = parseWeekdayList(weekly[2] ?? '');
    if (days) {
      if (explicitBang) return undefined;
      return { ...base, ...end, frequency: 'weekly', interval: n, days };
    }
  }
  return undefined;
}

function parseMonthlyPhrase(
  plain: string,
  base: RepeatOptions,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  const prefix = /^every (?:(\d{1,3}) months? |months? )?(?:on )?(?:the )?(.+)$/.exec(plain);
  if (!prefix) return undefined;
  const interval = Number(prefix[1] ?? 1);
  if (interval < 1 || interval > 365) return undefined;
  const body = (prefix[2] ?? '').trim();
  const ordTarget = parseOrdinalTarget(body);
  if (ordTarget) {
    return {
      ...base,
      ...end,
      frequency: 'monthly',
      interval,
      monthlyMode: 'weekday',
      weekdayOrdinal: ordTarget.ordinal,
      weekdayTarget: ordTarget.target,
    };
  }
  const days = parseMonthDayList(body);
  const firstDay = days?.[0];
  if (days && firstDay !== undefined) {
    return {
      ...base,
      ...end,
      frequency: 'monthly',
      interval,
      monthlyMode: 'day',
      monthDay: firstDay,
      monthDays: days,
    };
  }
  return undefined;
}

function validAnnualDate(months: readonly number[], days: readonly number[]): boolean {
  const only = months[0];
  if (months.length !== 1 || only === undefined) return true;
  const max = daysInMonth(2000, only);
  return days.every((d) => d === -1 || (d >= 1 && d <= max));
}

function buildYearlyMatch(
  base: RepeatOptions,
  interval: number,
  months: number[],
  body: string,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  const firstMonth = months[0];
  if (firstMonth === undefined) return undefined;
  const ordTarget = parseOrdinalTarget(body);
  if (ordTarget) {
    return {
      ...base,
      ...end,
      frequency: 'yearly',
      interval,
      monthlyMode: 'weekday',
      weekdayOrdinal: ordTarget.ordinal,
      weekdayTarget: ordTarget.target,
      month: firstMonth,
      months,
    };
  }
  const days = parseMonthDayList(body);
  const firstDay = days?.[0];
  if (days && firstDay !== undefined && validAnnualDate(months, days)) {
    return {
      ...base,
      ...end,
      frequency: 'yearly',
      interval,
      monthlyMode: 'day',
      monthDay: firstDay,
      monthDays: days,
      month: firstMonth,
      months,
    };
  }
  return undefined;
}

function parseYearlyPhrase(
  plain: string,
  base: RepeatOptions,
  end: { endMode: RepeatEndMode; until: string; count: number },
): RepeatOptions | undefined {
  const withOf = /^every (?:(\d{1,3}) years? |years? )?(?:on )?(?:the )?(.+?)\s+(?:of|in)\s+(.+)$/.exec(plain);
  if (withOf) {
    const interval = Number(withOf[1] ?? 1);
    if (interval < 1 || interval > 365) return undefined;
    const months = parseMonthList(withOf[3] ?? '');
    return months ? buildYearlyMatch(base, interval, months, withOf[2] ?? '', end) : undefined;
  }
  const annual = /^every (\d{1,2})(?:st|nd|rd|th) ([a-z]+)$/.exec(plain);
  if (annual) {
    const word = annual[2] ?? '';
    const month = MONTH_LOWER.indexOf(word.slice(0, 3)) + 1;
    const day = Number(annual[1]);
    if (month >= 1 && MONTH_MAP[word] === month && validAnnualDate([month], [day])) {
      return {
        ...base,
        ...end,
        frequency: 'yearly',
        interval: 1,
        monthlyMode: 'day',
        monthDay: day,
        monthDays: [day],
        month,
        months: [month],
      };
    }
    return undefined;
  }
  const monthFirst = /^every (?:(\d{1,3}) years? (?:in |on )?)?(.+?)\s+on\s+(?:the\s+)?(.+)$/.exec(plain);
  if (monthFirst) {
    const interval = Number(monthFirst[1] ?? 1);
    if (interval < 1 || interval > 365) return undefined;
    const months = parseMonthList(monthFirst[2] ?? '');
    return months ? buildYearlyMatch(base, interval, months, monthFirst[3] ?? '', end) : undefined;
  }
  return undefined;
}

/** Parses an English recurrence phrase into RepeatOptions; returns undefined if unrecognized or invalid. */
export function parseNaturalRecurrence(value: string, base: RepeatOptions): RepeatOptions | undefined {
  const stripped = stripEndSuffix(value);
  if (!stripped) return undefined;
  const raw = stripped.core.toLowerCase();
  const normalized = TEXT_ALIASES[raw] ?? raw;
  const explicitBang = normalized.startsWith('every!');
  const afterCompletion = explicitBang || normalized === 'every day' || normalized === 'every week';
  const plain = normalized.replace(/^every!\s*/, 'every ');
  const end = { endMode: stripped.endMode, until: stripped.until, count: stripped.count };

  const simple = parseSimpleOrWeekly(plain, base, afterCompletion, explicitBang, end);
  if (simple) return simple;
  if (explicitBang) return undefined;
  return parseYearlyPhrase(plain, base, end) ?? parseMonthlyPhrase(plain, base, end);
}
