/**
 * Shared RFC 5545 recurrence model, serializer, human-readable label, deterministic calendar stepping, and 0ms local
 * schedule preview. Zero external dependencies so both Worker and Web browser use the exact same implementation;
 * mirrored 1:1 by tasks/mac/Sources/TasksKit/Recurrence.swift and verified by tasks/parity/fixtures/recurrence.json.
 */
import {
  MONTH_SHORT,
  REPEAT_DAYS,
  WEEKDAY_CODES,
  WEEKEND_CODES,
  daysForMonthRepeat,
  daysInMonth,
  formatCalendarDay,
  mondayIndex,
  ordinalWeekdayOf,
  parseNaturalRecurrence,
  parseRruleText,
  sortMonthDays,
  sortMonths,
  stripEndSuffix,
  validCalendarDay,
  type RepeatEndMode,
  type RepeatFrequency,
  type RepeatMonthlyMode,
  type RepeatOptions,
  type RepeatOrdinal,
  type RepeatWeekdayTarget,
} from './recurrence-parse.ts';

export {
  MONTH_SHORT,
  REPEAT_DAYS,
  WEEKDAY_CODES,
  WEEKEND_CODES,
  daysForMonthRepeat,
  daysInMonth,
  formatCalendarDay,
  mondayIndex,
  ordinalWeekdayOf,
  parseNaturalRecurrence,
  parseRruleText,
  sortMonthDays,
  sortMonths,
  validCalendarDay,
  type RepeatEndMode,
  type RepeatFrequency,
  type RepeatMonthlyMode,
  type RepeatOptions,
  type RepeatOrdinal,
  type RepeatWeekdayTarget,
};

export interface LocalSchedulePreview {
  dueDate: string;
  recurrence: string;
  label: string;
}

const DAY_MS = 86_400_000;
const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const ORD_LABEL: Record<RepeatOrdinal, string> = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', '-1': 'Last' };

function shiftDay(date: string, delta: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

function defaultOptions(value: string, date: string): RepeatOptions {
  const safe = validCalendarDay(date) ? date : '2026-01-01';
  const ref = new Date(`${safe}T12:00:00Z`);
  const day = ref.getUTCDate();
  const month = ref.getUTCMonth() + 1;
  const ord = ordinalWeekdayOf(safe);
  return {
    frequency: value ? 'daily' : 'none',
    interval: 1,
    days: [ord.target],
    monthlyMode: 'day',
    monthDay: day,
    monthDays: [day],
    weekdayOrdinal: ord.ordinal,
    weekdayTarget: ord.target,
    month,
    months: [month],
    afterCompletion: false,
    endMode: 'never',
    until: '',
    count: 5,
  };
}

/** Reads an RRULE or English phrase into RepeatOptions; truly unsupported rules are kept as `preserved`. */
export function readRepeat(value: string, date: string): RepeatOptions {
  const base = defaultOptions(value, date);
  const trimmed = value.trim();
  if (!trimmed) return base;
  const parsed = /^rrule:/i.test(trimmed) ? parseRruleText(trimmed, base) : parseNaturalRecurrence(trimmed, base);
  return parsed ?? { ...base, preserved: value };
}

function writeEndSuffix(value: RepeatOptions, rrule: boolean): string {
  if (value.endMode === 'until' && validCalendarDay(value.until)) {
    return rrule ? `;UNTIL=${value.until.replaceAll('-', '')}` : ` until ${value.until}`;
  }
  if (value.endMode === 'count' && Number.isInteger(value.count) && value.count >= 1 && value.count <= 999) {
    return rrule ? `;COUNT=${value.count}` : ` for ${value.count} ${value.count === 1 ? 'time' : 'times'}`;
  }
  return '';
}

function writeMonthlyClause(value: RepeatOptions, yearly: boolean): string {
  if (value.monthlyMode === 'weekday') {
    const ord = value.weekdayOrdinal;
    if (value.weekdayTarget === 'weekday') {
      const pos = ord === -1 ? -1 : 1;
      return `;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=${pos}`;
    }
    if (value.weekdayTarget === 'weekend') {
      const pos = ord === -1 ? -1 : 1;
      return `;BYDAY=SA,SU;BYSETPOS=${pos}`;
    }
    return `;BYDAY=${ord > 0 ? `+${ord}` : String(ord)}${value.weekdayTarget}`;
  }
  const days = sortMonthDays(value.monthDays.length ? value.monthDays : [value.monthDay]);
  if (days.length === 1) {
    const only = days[0] ?? 1;
    if (only === -1) return ';BYMONTHDAY=-1';
    if (!yearly) return `;BYMONTHDAY=${only},-1;BYSETPOS=1`;
    const singleMonth = (value.months.length ? value.months : [value.month]).length === 1;
    return `;BYMONTHDAY=${only}${singleMonth && only > 28 ? ',-1;BYSETPOS=1' : ''}`;
  }
  return `;BYMONTHDAY=${days.join(',')}`;
}

/** Serializes RepeatOptions to its canonical RFC 5545 RRULE (or `every! ...` when anchored to completion). */
export function writeRepeat(value: RepeatOptions): string {
  if (value.preserved) return value.preserved;
  if (value.frequency === 'none') return '';
  if (value.frequency === 'weekdays' && value.endMode === 'never') return 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
  const freq = value.frequency === 'weekdays' ? 'weekly' : value.frequency;
  const days = value.frequency === 'weekdays' ? [...WEEKDAY_CODES] : value.days;
  const interval = Math.max(1, Math.min(365, Math.trunc(value.interval) || 1));
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[freq];
  if (value.afterCompletion && supportsAfterCompletion(value)) {
    return `every! ${interval} ${unit}${interval === 1 ? '' : 's'}${writeEndSuffix(value, false)}`;
  }
  let result = `RRULE:FREQ=${freq.toUpperCase()};INTERVAL=${interval}`;
  if (freq === 'weekly') {
    const ordered = REPEAT_DAYS.filter((day) => days.includes(day));
    result += `;BYDAY=${ordered.join(',') || days[0] || 'MO'}`;
  } else if (freq === 'monthly') {
    result += writeMonthlyClause(value, false);
  } else if (freq === 'yearly') {
    const months = sortMonths(value.months.length ? value.months : [value.month]);
    result += `;BYMONTH=${months.join(',')}${writeMonthlyClause({ ...value, months }, true)}`;
  }
  return `${result}${writeEndSuffix(value, true)}`;
}

/** Whether `repeat` is the standard Mon–Fri weekday repeat (interval 1, no end condition). */
export function isWeekdaysRepeat(repeat: RepeatOptions): boolean {
  if (repeat.preserved || repeat.afterCompletion || repeat.interval !== 1 || repeat.endMode !== 'never') return false;
  if (repeat.frequency === 'weekdays') return true;
  return (
    repeat.frequency === 'weekly' && repeat.days.length === 5 && WEEKDAY_CODES.every((d) => repeat.days.includes(d))
  );
}

/** Whether `repeat` is Sat+Sun weekends (interval 1, no end condition). */
export function isWeekendsRepeat(repeat: RepeatOptions): boolean {
  if (repeat.preserved || repeat.afterCompletion || repeat.interval !== 1 || repeat.endMode !== 'never') return false;
  return (
    repeat.frequency === 'weekly' && repeat.days.length === 2 && WEEKEND_CODES.every((d) => repeat.days.includes(d))
  );
}

/** Fixed calendar-anchor patterns (nth weekday, multi-day, multi-month) cannot count from completion. */
export function supportsAfterCompletion(repeat: RepeatOptions): boolean {
  if (repeat.preserved || repeat.frequency === 'none' || repeat.frequency === 'weekdays') return false;
  if (repeat.frequency === 'monthly') {
    const days = repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay];
    return repeat.monthlyMode === 'day' && days.length === 1 && days[0] !== -1;
  }
  if (repeat.frequency === 'yearly') {
    const days = repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay];
    const months = repeat.months.length ? repeat.months : [repeat.month];
    return repeat.monthlyMode === 'day' && months.length === 1 && days.length === 1 && days[0] !== -1;
  }
  return true;
}

/** First calendar day on or after `from` (YYYY-MM-DD) matching `rule`, respecting `UNTIL`. Returns '' if none. */
export function firstOccurrence(rule: string, from: string): string {
  if (!rule || !validCalendarDay(from)) return '';
  const repeat = readRepeat(rule, from);
  if (repeat.frequency === 'none') return '';
  if (repeat.preserved) return from;
  const candidate = findMatchingDate(repeat, from, from, true);
  if (!candidate) return '';
  if (repeat.endMode === 'until' && repeat.until && candidate > repeat.until) return '';
  return candidate;
}

/** Next calendar day strictly after `afterDate` anchored at `anchor` for a calendar-anchored RepeatOptions. */
export function nextRuleDate(repeat: RepeatOptions, anchor: string, afterDate: string): string {
  if (!validCalendarDay(anchor) || !validCalendarDay(afterDate)) return '';
  const candidate = findMatchingDate(repeat, anchor, afterDate, false);
  if (!candidate) return '';
  if (repeat.endMode === 'until' && repeat.until && candidate > repeat.until) return '';
  return candidate;
}

function findWeeklyDate(repeat: RepeatOptions, anchor: string, from: string, inclusive: boolean): string {
  const allowed = repeat.frequency === 'weekdays' ? [...WEEKDAY_CODES] : repeat.days;
  const anchorMon = shiftDay(anchor, -mondayIndex(anchor));
  const start = inclusive ? from : shiftDay(from, 1);
  const startMon = shiftDay(start, -mondayIndex(start));
  const weekDiff = Math.floor(diffDays(anchorMon, startMon) / 7);
  const step = inclusive ? 1 : repeat.interval;
  const rem = ((weekDiff % step) + step) % step;
  let blockMon = rem === 0 ? startMon : shiftDay(startMon, (step - rem) * 7);
  for (let attempt = 0; attempt < 3; attempt++) {
    for (let offset = 0; offset < 7; offset++) {
      const candidate = shiftDay(blockMon, offset);
      const code = REPEAT_DAYS[offset] ?? 'MO';
      if (candidate >= start && allowed.includes(code)) return candidate;
    }
    blockMon = shiftDay(blockMon, step * 7);
  }
  return '';
}

function findMonthlyDate(repeat: RepeatOptions, anchor: string, from: string, inclusive: boolean): string {
  const start = inclusive ? from : shiftDay(from, 1);
  const anchorYM = Number(anchor.slice(0, 4)) * 12 + (Number(anchor.slice(5, 7)) - 1);
  const startYM = Number(start.slice(0, 4)) * 12 + (Number(start.slice(5, 7)) - 1);
  const step = inclusive ? 1 : repeat.interval;
  const diff = startYM - anchorYM;
  const rem = ((diff % step) + step) % step;
  let ym = rem === 0 ? startYM : startYM + (step - rem);
  for (let i = 0; i < 60; i++) {
    const y = Math.floor(ym / 12);
    const m = (ym % 12) + 1;
    for (const d of daysForMonthRepeat(y, m, repeat)) {
      const candidate = formatCalendarDay(y, m, d);
      if (candidate >= start) return candidate;
    }
    ym += step;
  }
  return '';
}

function findYearlyDate(repeat: RepeatOptions, anchor: string, from: string, inclusive: boolean): string {
  const start = inclusive ? from : shiftDay(from, 1);
  const anchorY = Number(anchor.slice(0, 4));
  const startY = Number(start.slice(0, 4));
  const step = inclusive ? 1 : repeat.interval;
  const diff = startY - anchorY;
  const rem = ((diff % step) + step) % step;
  let y = rem === 0 ? startY : startY + (step - rem);
  const months = sortMonths(repeat.months.length ? repeat.months : [repeat.month]);
  for (let i = 0; i < 40; i++) {
    for (const m of months) {
      for (const d of daysForMonthRepeat(y, m, repeat)) {
        const candidate = formatCalendarDay(y, m, d);
        if (candidate >= start) return candidate;
      }
    }
    y += step;
  }
  return '';
}

function findMatchingDate(repeat: RepeatOptions, anchor: string, from: string, inclusive: boolean): string {
  if (repeat.afterCompletion) {
    if (inclusive) return from;
    const interval = repeat.interval;
    if (repeat.frequency === 'daily') return shiftDay(from, interval);
    if (repeat.frequency === 'weekly') return shiftDay(from, interval * 7);
    if (repeat.frequency === 'monthly') {
      const total = Number(from.slice(0, 4)) * 12 + (Number(from.slice(5, 7)) - 1) + interval;
      const y = Math.floor(total / 12);
      const m = (total % 12) + 1;
      const d = Math.min(Number(from.slice(8, 10)), daysInMonth(y, m));
      return formatCalendarDay(y, m, d);
    }
    if (repeat.frequency === 'yearly') {
      const y = Number(from.slice(0, 4)) + interval;
      const m = Number(from.slice(5, 7));
      const d = Math.min(Number(from.slice(8, 10)), daysInMonth(y, m));
      return formatCalendarDay(y, m, d);
    }
  }
  if (repeat.frequency === 'daily') {
    if (inclusive) return from;
    const start = shiftDay(from, 1);
    const diff = diffDays(anchor, start);
    const rem = ((diff % repeat.interval) + repeat.interval) % repeat.interval;
    return rem === 0 ? start : shiftDay(start, repeat.interval - rem);
  }
  if (repeat.frequency === 'weekdays' || repeat.frequency === 'weekly') {
    return findWeeklyDate(repeat, anchor, from, inclusive);
  }
  if (repeat.frequency === 'monthly') return findMonthlyDate(repeat, anchor, from, inclusive);
  if (repeat.frequency === 'yearly') return findYearlyDate(repeat, anchor, from, inclusive);
  return '';
}

/** The rule without its end (`UNTIL`, `COUNT`, "until 2027-01-31", "for 5 times"): what it repeats on, and how often. */
export function withoutRepeatEnd(rule: string): string {
  const text = rule.trim();
  if (/^rrule:/i.test(text)) return text.replace(/;(?:UNTIL|COUNT)=[^;]*/gi, '');
  return stripEndSuffix(text)?.core ?? text;
}

/** Decrements COUNT by 1 in an RRULE or `for N times` phrase; returns null if COUNT <= 1 (series finished). */
export function decrementRuleCount(rule: string): { nextRule: string | null; hadCount: boolean } {
  const rruleCount = /(;COUNT=)(\d+)/i.exec(rule);
  if (rruleCount) {
    const current = Number(rruleCount[2]);
    if (current <= 1) return { nextRule: null, hadCount: true };
    const prefix = rruleCount[1] ?? ';COUNT=';
    return {
      nextRule: `${rule.slice(0, rruleCount.index)}${prefix}${current - 1}${rule.slice(rruleCount.index + rruleCount[0].length)}`,
      hadCount: true,
    };
  }
  const phraseCount = /(\s+(?:for\s+)?)(\d+)(\s+)(times?|occurrences?)$/i.exec(rule.trim());
  if (phraseCount) {
    const trimmed = rule.trim();
    const current = Number(phraseCount[2]);
    if (current <= 1) return { nextRule: null, hadCount: true };
    const next = current - 1;
    const rawUnit = phraseCount[4] ?? 'times';
    const unit = rawUnit.toLowerCase().startsWith('occ')
      ? next === 1
        ? 'occurrence'
        : 'occurrences'
      : next === 1
        ? 'time'
        : 'times';
    return {
      nextRule: `${trimmed.slice(0, phraseCount.index)}${phraseCount[1] ?? ' '}${next}${phraseCount[3] ?? ' '}${unit}`,
      hadCount: true,
    };
  }
  return { nextRule: rule, hadCount: false };
}

function ordinalNumber(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  return `${n}${mod10 === 1 ? 'st' : mod10 === 2 ? 'nd' : mod10 === 3 ? 'rd' : 'th'}`;
}

function weekdayPatternLabel(repeat: RepeatOptions): string {
  const ord = ORD_LABEL[repeat.weekdayOrdinal];
  if (repeat.weekdayTarget === 'weekday') return `${ord} weekday`;
  if (repeat.weekdayTarget === 'weekend') return `${ord} weekend day`;
  const idx = REPEAT_DAYS.indexOf(repeat.weekdayTarget);
  return `${ord} ${DAY_SHORT[idx] ?? repeat.weekdayTarget}`;
}

function monthDaysSummary(days: readonly number[]): string {
  return sortMonthDays(days)
    .map((d) => (d === -1 ? 'last day' : ordinalNumber(d)))
    .join(', ');
}

function monthsSummary(months: readonly number[]): string {
  return sortMonths(months)
    .map((m) => MONTH_SHORT[m - 1] ?? String(m))
    .join(', ');
}

function labelDetail(repeat: RepeatOptions): string {
  if (repeat.frequency === 'monthly') {
    if (repeat.monthlyMode === 'weekday') return ` · ${weekdayPatternLabel(repeat)}`;
    const days = sortMonthDays(repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay]);
    if (days.length > 1) return ` · ${monthDaysSummary(days)}`;
    const only = days[0] ?? 1;
    if (only === -1) return ' on the last day';
    if (only > 28) return ` on the ${ordinalNumber(only)} (or last day)`;
    return '';
  }
  if (repeat.frequency === 'yearly') {
    const months = sortMonths(repeat.months.length ? repeat.months : [repeat.month]);
    const monthText = monthsSummary(months);
    if (repeat.monthlyMode === 'weekday') return ` · ${weekdayPatternLabel(repeat)} of ${monthText}`;
    const days = sortMonthDays(repeat.monthDays.length ? repeat.monthDays : [repeat.monthDay]);
    if (months.length === 1 && days.length === 1 && days[0] !== -1) return '';
    if (days.length === 1 && days[0] === -1) return ` · Last day of ${monthText}`;
    return ` · ${monthText} (${monthDaysSummary(days)})`;
  }
  return '';
}

function endLabel(repeat: RepeatOptions): string {
  if (repeat.endMode === 'until' && repeat.until) return ` · until ${repeat.until}`;
  if (repeat.endMode === 'count') return ` · ${repeat.count} ${repeat.count === 1 ? 'time' : 'times'}`;
  return '';
}

/** Clear human-readable summary shown in task rows, picker trigger, and 0ms live preview. */
export function repeatLabel(rule: string): string {
  if (!rule) return 'Repeat';
  const repeat = readRepeat(rule, '');
  if (repeat.preserved) return 'Custom repeat';
  if (isWeekdaysRepeat(repeat)) return 'Weekdays';
  if (isWeekendsRepeat(repeat)) return 'Weekends';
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
          { none: 'days', daily: 'days', weekdays: 'weekdays', weekly: 'weeks', monthly: 'months', yearly: 'years' }[
            repeat.frequency
          ]
        }`;
  const detail = labelDetail(repeat);
  const completion = repeat.afterCompletion ? ' · after completion' : '';
  return `${summary}${detail}${completion}${endLabel(repeat)}`;
}

/** Formats YYYY-MM-DD as "Sat, Jan 2" (or "Sat, Jan 2, 2028" when more than ~300 days away). */
export function shortStartDate(date: string, today: string): string {
  if (!validCalendarDay(date)) return date;
  const weekday = DAY_SHORT[mondayIndex(date)] ?? '';
  const month = MONTH_SHORT[Number(date.slice(5, 7)) - 1] ?? '';
  const day = Number(date.slice(8, 10));
  const year = Number(date.slice(0, 4));
  const todayYear = validCalendarDay(today) ? Number(today.slice(0, 4)) : year;
  const includeYear = year !== todayYear && (!validCalendarDay(today) || Math.abs(diffDays(today, date)) >= 300);
  return includeYear ? `${weekday}, ${month} ${day}, ${year}` : `${weekday}, ${month} ${day}`;
}

/**
 * 0ms local live preview for typed recurrence phrases or RRULEs in ScheduleSearch (Web + Mac parity).
 * Returns undefined for non-recurrence text (such as "tomorrow at 9am") so the normal date parser handles it.
 */
export function localSchedulePreview(text: string, today: string): LocalSchedulePreview | undefined {
  const trimmed = text.trim();
  if (!trimmed || !validCalendarDay(today)) return undefined;
  const parsed = readRepeat(trimmed, today);
  if (parsed.preserved || parsed.frequency === 'none') return undefined;
  const recurrence = writeRepeat(parsed);
  if (!recurrence) return undefined;
  const dueDate = firstOccurrence(recurrence, today);
  if (!dueDate) return undefined;
  return {
    dueDate,
    recurrence,
    label: `${repeatLabel(recurrence)} · Starts ${shortStartDate(dueDate, today)}`,
  };
}

/** Compact live next-occurrence preview shown inside the Repeat editor ("Next: Sat, Jan 2"). */
export function nextOccurrencePreview(rule: string, anchorDate: string, today: string): string {
  if (!rule) return '';
  const ref = validCalendarDay(anchorDate) ? anchorDate : today;
  if (!validCalendarDay(ref)) return '';
  const repeat = readRepeat(rule, ref);
  if (repeat.preserved || repeat.frequency === 'none') return '';
  if (repeat.endMode === 'count' && repeat.count === 1) return 'Final occurrence';
  const base = validCalendarDay(anchorDate) ? anchorDate : firstOccurrence(rule, today);
  if (!base) return 'No upcoming occurrence';
  const day = validCalendarDay(today) ? today : base;
  const afterDate = repeat.afterCompletion || day > base ? day : base;
  const next = nextRuleDate(repeat, base, afterDate);
  const label = afterDate < base ? 'Next (if done today)' : 'Next';
  return next ? `${label}: ${shortStartDate(next, today)}` : 'No further occurrences';
}
