/**
 * What a line says, apart from how it is written (../../docs/design.md §5, stage 5): `sense` gives two lines the same
 * text when they differ only in punctuation, case, spacing, the spelling of a number (`3,299.00`, `3299`) or of a date
 * (`2027年3月18日`, `March 18, 2027`, `2027-03-18`) or a relative time. Numbers, dates, units and words stay: they are
 * what the owner hears about.
 *
 * Pure and deterministic, on lines already normalized (normalize.ts). Page text is untrusted: every repetition is
 * bounded or cannot start inside its own run, so a line costs linear time.
 */
import { MASK } from './normalize.ts';

/** Dashes and the minus sign, written in several ways (NFKC, stage 3, already folded the full-width marks). */
const DASHES = /[\u2010-\u2015\u2212]/g;

const EN_AGO = '(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|months?|years?)';
/**
 * Relative times stage 3's masks leave: one glued to the word before it (`Storm hits14 hours ago`), `yesterday at`.
 * No word boundary before the digits, only no digit: that is the difference.
 */
const RELATIVE = new RegExp(
  `(?:(?<![\\d.,])\\d{1,4}|\\ban?|\\ba few)\\s?${EN_AGO}\\.?\\sago\\b|\\bjust now\\b|\\b(?:yesterday|today)\\b(?: at\\b)?`,
  'g',
);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = `(${MONTHS.join('|')})[a-z]{0,6}\\.?`;
const DATE_ZH = /(?<!\d)(\d{4}) ?年 ?(\d{1,2}) ?月 ?(\d{1,2}) ?日?/g;
const DATE_ISO = /(?<![\d@])(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g;
const DATE_MDY = new RegExp(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, 'g');
const DATE_DMY = new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)? ${MONTH},? (\\d{4})\\b`, 'g');

function dateOf(year: string, month: string | number, day: string): string {
  return ` @${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')} `;
}

function monthOf(name: string): number {
  return MONTHS.indexOf(name) + 1;
}

/** Every date with a year, spelled one way (`@2027-03-18`). */
function withDates(text: string): string {
  return text
    .replace(DATE_ZH, (_, y: string, m: string, d: string) => dateOf(y, m, d))
    .replace(DATE_ISO, (_, y: string, m: string, d: string) => dateOf(y, m, d))
    .replace(DATE_MDY, (_, m: string, d: string, y: string) => dateOf(y, monthOf(m), d))
    .replace(DATE_DMY, (_, d: string, m: string, y: string) => dateOf(y, monthOf(m), d));
}

/** The sense of a normalized line. `masks`: whether relative times count for nothing (the watch's default masks). */
export function sense(line: string, masks = true): string {
  let text = line.replace(DASHES, '-').toLowerCase();
  if (masks) text = text.replace(RELATIVE, ` ${MASK.relativeTime} `);
  text = withDates(text)
    // 3,299 is 3299, and ¥3299.00 is ¥3299.
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
    .replace(/([$¥€£]) ?(\d{1,15})(?:\.0{1,2}(?!\d))?/g, '$1$2')
    // A range (3 - 5, 3~5) is written one way.
    .replace(/(?<=\d) ?[-~] ?(?=\d)/g, '-')
    // Every other mark is a pause; what joins the parts of a number, a ratio or a range stays, and so does a sign.
    .replace(/[^\p{L}\p{N}\s@$¥€£%⟨⟩.:+\-/]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([:/]) /g, '$1')
    .replace(/(?<!\d)[.:/]|[.:/](?!\d)|-(?![\d$¥€£.])|(?<=[^\s\d$¥€£])-/g, ' ')
    .replace(/\s+/g, ' ');
  // Chinese is written with and without spaces around a number or a Latin word.
  return text.replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '').trim();
}

const NUMBERS = /@\d{4}-\d\d-\d\d|(?:(?<!\d)-)?\d+(?:[.:]\d+)*/g;

/** The numbers and dates of a sense, in order. */
export function numbersOf(text: string): string[] {
  return text.match(NUMBERS) ?? [];
}

/** A sense with every number and date as `#`: what stays of a line whose number changes. */
export function moldOf(text: string): string {
  return text.replace(NUMBERS, '#');
}

/** Whether a sense says nothing by itself: only masks (a relative time, a clock). */
export function isMaskOnly(text: string): boolean {
  return text.replace(/⟨[^⟨⟩]{0,20}⟩/g, '').trim() === '';
}

const PLACEHOLDER =
  /^(?:loading|please wait|updating|calculating|n\/a|[-.…·\s]*|加载中|正在加载|更新中|稍候|请稍候)[-.…\s]*$/i;

/** Whether a line only holds a value's place while the page loads (`Loading...`, `--`). */
export function isPlaceholder(line: string): boolean {
  return line.length <= 40 && PLACEHOLDER.test(line.trim());
}

/** Words that carry no fact of their own: a sentence with others of them still says the same. */
const HOLLOW_WORDS = new Set(
  (
    'a an the and & of to in on at for with by is are was be been will your you our we this that it its please s ll ' +
    're ve now 的 了 呢 吧 啊 请 您 你 我 们 将 会 已 就 也 都 在 于 是 把 被'
  ).split(' '),
);

function wordsOf(text: string): string[] {
  return text.match(/[-+]?[a-z$¥€£%@\d][a-z\d$¥€£%.:@+-]*|⟨[^⟨⟩]{0,20}⟩|\p{L}/gu) ?? [];
}

/** The words of `a` that `b` does not have, each as often as it is missing. */
function onlyIn(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const word of b) left.set(word, (left.get(word) ?? 0) + 1);
  return a.filter((word) => {
    const count = left.get(word) ?? 0;
    if (count > 0) left.set(word, count - 1);
    return count === 0;
  });
}

/** Whether two senses differ only in words that carry no fact (`the`, `请`). */
export function onlyHollow(a: string, b: string): boolean {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  return [...onlyIn(x, y), ...onlyIn(y, x)].every((word) => HOLLOW_WORDS.has(word));
}

function pairsOf(text: string): Set<string> {
  const pairs = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) pairs.add(text.slice(i, i + 2));
  return pairs;
}

/** How alike two senses are, 0 to 1: the share of their pairs of characters they have in common (Dice). */
export function likeness(a: string, b: string): number {
  if (a === b) return 1;
  const [x, y] = [pairsOf(a), pairsOf(b)];
  let shared = 0;
  for (const pair of x) if (y.has(pair)) shared += 1;
  return (2 * shared) / Math.max(1, x.size + y.size);
}
