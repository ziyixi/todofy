/**
 * The date DateTrigger reads (../../../docs/design.md §5): the first calendar day of the text, as YYYY-MM-DD. Pure. Read
 * from the extracted lines after the cleanup of stage 3 but before any mask, as NumberTrigger's number is.
 *
 * A day is written with its year (`2027-03-18`, `2027年3月18日`, `March 18, 2027`, `18 Mar 2027`) or without (`3月18日`,
 * `Mar 18`): then it is the nearest such day to today. `03/18/2027` is month first, unless only the other way is a day.
 */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export const MONTH =
  '\\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\b\\.?';

interface Parts {
  readonly year: number | null;
  readonly month: number;
  readonly day: number;
}

const monthOf = (name: string | undefined) => MONTHS.indexOf(name?.slice(0, 3) ?? '') + 1;
const yearOf = (text: string | undefined) => (text === undefined ? null : Number(text));

/** How a day is written, and its parts. At the same place the first of these is it. */
const FORMS: readonly { readonly pattern: RegExp; readonly read: (match: RegExpExecArray) => Parts }[] = [
  {
    pattern: /(?<!\d)(\d{4}) ?年 ?(\d{1,2}) ?月 ?(\d{1,2})(?!\d)/g,
    read: ([, y, m, d]) => ({ year: Number(y), month: Number(m), day: Number(d) }),
  },
  {
    pattern: /(?<![\d.])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g,
    read: ([, y, m, d]) => ({ year: Number(y), month: Number(m), day: Number(d) }),
  },
  {
    pattern: /(?<![\d/.-])(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?!\d)/g,
    read: ([, a, b, y]) => {
      const [first, second] = [Number(a), Number(b)];
      const year = Number(y) < 100 ? 2000 + Number(y) : Number(y);
      return first > 12 ? { year, month: second, day: first } : { year, month: first, day: second };
    },
  },
  {
    pattern: new RegExp(`${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:,? (\\d{4})(?!\\d))?`, 'g'),
    read: ([, m, d, y]) => ({ year: yearOf(y), month: monthOf(m), day: Number(d) }),
  },
  {
    pattern: new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)? ${MONTH}(?:,? (\\d{4})(?!\\d))?`, 'g'),
    read: ([, d, m, y]) => ({ year: yearOf(y), month: monthOf(m), day: Number(d) }),
  },
  {
    pattern: /(?<!\d)(\d{1,2}) ?月 ?(\d{1,2})(?!\d)/g,
    read: ([, m, d]) => ({ year: null, month: Number(m), day: Number(d) }),
  },
];

/** The time of a calendar day at 00:00 UTC, or null when there is no such day. */
function dayTime(year: number, month: number, day: number): number | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() : null;
}

function timeOf({ year, month, day }: Parts, now: number): number | null {
  if (year !== null) return dayTime(year, month, day);
  const thisYear = new Date(now).getUTCFullYear();
  const near = [thisYear - 1, thisYear, thisYear + 1]
    .map((candidate) => dayTime(candidate, month, day))
    .filter((time) => time !== null);
  return near.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0] ?? null;
}

/** The first day written in `lines`, as YYYY-MM-DD, or null. */
export function findDate(lines: readonly string[], now: number): string | null {
  for (const line of lines) {
    const text = line.toLowerCase();
    let first: { readonly at: number; readonly time: number } | null = null;
    for (const { pattern, read } of FORMS)
      for (const match of text.matchAll(pattern)) {
        const time = timeOf(read(match), now);
        if (time === null) continue;
        if (first === null || match.index < first.at) first = { at: match.index, time };
        break;
      }
    if (first !== null) return new Date(first.time).toISOString().slice(0, 10);
  }
  return null;
}

/** Whether `text` is a calendar day as DateTrigger.before_date has it: YYYY-MM-DD. */
export function isDay(text: string): boolean {
  const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text) ?? [];
  return year !== undefined && dayTime(Number(year), Number(month), Number(day)) !== null;
}
