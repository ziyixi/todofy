/**
 * Whether a page really changed (../../docs/design.md §5, stage 5), from what was read and never from its code: the
 * reads since the owner was last told (the state they know first), against the reads of this change (two, a minute
 * apart; one before the second is made).
 *
 * - What moves by itself is small: a line counts only when every new read has it and no read since the last report did.
 *   A sentence whose number differs between two reads is a counter, and a part of the page that showed two other texts
 *   since the last report takes turns (recommendations, a quote of the day).
 * - What only reads differently is small: the same senses (sense.ts) in another order, another writing, another
 *   splitting into lines, or with other words that carry no fact.
 * - Everything else is real, also when it is not sure. And nothing that stays is dropped for good: a line first taken
 *   for noise is real once it has stayed SETTLED_READS reads in a row (a site whose servers answered the old and the new
 *   page in turn, a notice that did not load the second time), every read we keep when it came and went often. One gap
 *   is left on purpose: a line that goes soon after a report, on a page whose parts take turns all the time.
 *
 * A text that is one value (a price, a date, a count) is compared as the value instead: a number that keeps moving a
 * little is small until it leaves its usual range, counted from the value the owner was told, so a slow drift is told
 * too. Pure and deterministic.
 */
import { isMaskOnly, isPlaceholder, likeness, moldOf, numbersOf, onlyHollow, sense } from './sense.ts';

/** Why a difference is small: what a suppressed change keeps (watch.ui.v1.Change.SuppressionReason's names). */
export type SmallReason = 'SELF_CHANGING' | 'WORDING_ONLY' | 'FORMAT_ONLY';

export type Verdict =
  /** Real: the senses that came and went (a value: every line of the text). */
  | { readonly kind: 'real'; readonly added: ReadonlySet<string>; readonly removed: ReadonlySet<string> }
  | { readonly kind: 'small'; readonly reason: SmallReason }
  /** Two reads of a value too far apart to say which one holds: read once more. */
  | { readonly kind: 'unclear' };

/** One read of a page: its senses, and the whole text without its line breaks. */
export interface Read {
  readonly senses: ReadonlySet<string>;
  readonly glued: string;
}

/** Reads in a row that must agree before what was first taken for noise is real. */
export const SETTLED_READS = 3;
/** A line that came and went more often than this must have stayed in every read we keep. */
const SETTLED_FLIPS_MAX = 2;
/** Pairing reworded lines and looking for merged ones is quadratic: past this many lines the page is a new page. */
const PAIRED_LINES_MAX = 60;
/** A shorter line may stand inside a longer one by chance. */
const MERGED_LINE_MIN = 9;
/** A text of at most this many characters with one number or date in it is a value. */
const VALUE_TEXT_MAX = 40;
/** A moving number is told past this share of the told one, or past this many times its usual step. */
const DRIFT_SHARE = 0.01;
const DRIFT_STEPS = 5;

/** Reads lines into senses, each distinct line once (the reads of a page share most of them). */
export class Reader {
  private readonly known = new Map<string, string>();
  private readonly masks: boolean;

  /** `masks`: the watch's default masks (relative times count for nothing). */
  constructor(masks: boolean) {
    this.masks = masks;
  }

  senseOf(line: string): string {
    let text = this.known.get(line);
    if (text === undefined) {
      text = isPlaceholder(line) ? '' : sense(line, this.masks);
      if (isMaskOnly(text)) text = '';
      this.known.set(line, text);
    }
    return text;
  }

  read(lines: readonly string[]): Read {
    const senses = new Set<string>();
    for (const line of lines) {
      const text = this.senseOf(line);
      if (text !== '') senses.add(text);
    }
    return { senses, glued: [...senses].join('').replaceAll(' ', '') };
  }
}

/** The senses of `a` that `b` does not have. */
function missing(a: Read, b: Read): string[] {
  return [...a.senses].filter((text) => !b.senses.has(text));
}

/**
 * The sentences whose number differs between two neighboring reads: counters. The told sentence itself is no evidence:
 * a page seen new once and old again (its servers disagree for a while) may be about to change for good.
 */
function counters(told: Read, ...sequences: readonly (readonly Read[])[]): Set<string> {
  const molds = new Set<string>();
  const untold = (a: Read, b: Read) =>
    new Set(
      missing(a, b)
        .filter((text) => !told.senses.has(text))
        .map(moldOf),
    );
  for (const reads of sequences) {
    for (let i = 1; i < reads.length; i++) {
      const [a, b] = [reads[i - 1], reads[i]];
      if (a === undefined || b === undefined) continue;
      const gone = untold(a, b);
      for (const mold of untold(b, a)) if (mold.includes('#') && gone.has(mold)) molds.add(mold);
    }
  }
  return molds;
}

/** Whether reads show the same sentences, whatever their numbers: the page stands still between them. */
function standsStill(reads: readonly Read[]): boolean {
  const [first, ...rest] = reads.map((read) => new Set([...read.senses].map(moldOf)));
  return (
    first !== undefined && rest.every((molds) => molds.size === first.size && [...molds].every((m) => first.has(m)))
  );
}

/** How the reads since the last report bear on a line that is now in another state (there, or gone) than told. */
interface History {
  /** The newest reads in a row already in the new state. */
  readonly run: number;
  /** The reads before them, and how many of these showed the told state. */
  readonly earlier: number;
  readonly asTold: number;
  /** How often the line changed state in those. */
  readonly flips: number;
}

function historyOf(text: string, before: readonly Read[], there: boolean): History {
  const states = before.map((read) => read.senses.has(text));
  let run = 0;
  while (run < states.length && states[states.length - 1 - run] === there) run += 1;
  const earlier = states.slice(0, states.length - run);
  return {
    run,
    earlier: earlier.length,
    asTold: earlier.filter((state) => state !== there).length,
    flips: earlier.filter((state, i) => i > 0 && state !== earlier[i - 1]).length,
  };
}

/** What came and what went for good, and what of it is only now settled (first taken for noise, but there to stay). */
interface Movement {
  readonly added: Set<string>;
  readonly removed: Set<string>;
  readonly settled: Set<string>;
}

function movement(told: Read, before: readonly Read[], now: readonly Read[], turning: (text: string) => boolean) {
  const moved: Movement = { added: new Set(), removed: new Set(), settled: new Set() };
  const still = standsStill([...before.slice(-1), ...now]);
  const settledStill = still && standsStill(before.slice(-SETTLED_READS));
  const place = (text: string, there: boolean) => {
    const { run, earlier, asTold, flips } = historyOf(text, before, there);
    if (run >= (flips > SETTLED_FLIPS_MAX ? before.length - 1 : SETTLED_READS)) {
      // A line that goes must have been a steady one, unless the whole page stands still: lines taking turns go too.
      if (there || settledStill || (asTold > 1 && asTold > earlier / 2)) moved.settled.add(text);
      return;
    }
    // New since the last report; or a change that fell between the two reads of it, and so was in the second one only.
    const unseen = flips === 0 && (run === 0 || (run === 1 && (earlier >= SETTLED_READS || still)));
    if (unseen && !turning(text)) (there ? moved.added : moved.removed).add(text);
  };
  for (const text of now[0]?.senses ?? [])
    if (!told.senses.has(text) && now.every((read) => read.senses.has(text))) place(text, true);
  for (const text of told.senses) if (!now.some((read) => read.senses.has(text))) place(text, false);
  return moved;
}

/** Whether neither of two texts holds the other: one took the other's place, it did not grow. */
function replaced(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return [...a].some((text) => !b.has(text)) && [...b].some((text) => !a.has(text));
}

/**
 * Tells the lines that stand in a part of the page whose texts take turns: between two lines every read has, the reads
 * since the told one showed two texts of which neither is the told one or a longer form of the other. Such a line may
 * be in both reads of this change by chance.
 */
function turningParts(told: Read, before: readonly Read[], now: readonly Read[]): (text: string) => boolean {
  const reads = [told, ...before.slice(1), ...now];
  const steady = new Set([...told.senses].filter((text) => reads.every((read) => read.senses.has(text))));
  const partOf = new Map<string, string>();
  /** What every read has after each steady line, up to the next one (sentences without their numbers). */
  const parts = reads.map((read) => {
    const texts = new Map<string, Set<string>>();
    let part = '';
    for (const text of read.senses) {
      if (steady.has(text)) {
        part = text;
        continue;
      }
      const inPart = texts.get(part) ?? new Set();
      texts.set(part, inPart.add(moldOf(text)));
      if (!partOf.has(text) || read === told || read === now[0]) partOf.set(text, part);
    }
    return texts;
  });
  const none: ReadonlySet<string> = new Set();
  const known = new Map<string, boolean>();
  const turns = (part: string): boolean => {
    const [asTold = none, ...others] = parts.map((texts) => texts.get(part) ?? none);
    const news = others.filter((texts) => replaced(texts, asTold) || (asTold.size === 0 && texts.size > 0));
    return news.some((a, i) => news.slice(i + 1).some((b) => replaced(a, b)));
  };
  return (text) => {
    const part = partOf.get(text) ?? '';
    const turning = known.get(part) ?? turns(part);
    known.set(part, turning);
    return turning;
  };
}

/** Takes the pairs of a removed and an added sentence that say the same with other hollow words out of both. */
function dropReworded(added: Set<string>, removed: Set<string>): boolean {
  if (added.size > PAIRED_LINES_MAX || removed.size > PAIRED_LINES_MAX) return false;
  let found = false;
  for (const old of [...removed]) {
    let best = '';
    let most = 0.5;
    for (const text of added) {
      const like = likeness(text, old);
      if (like >= most) [best, most] = [text, like];
    }
    if (best === '' || numbersOf(best).join(' ') !== numbersOf(old).join(' ') || !onlyHollow(best, old)) continue;
    added.delete(best);
    removed.delete(old);
    found = true;
  }
  return found;
}

/**
 * Drops the sentences that stand inside a longer line of `reads`: a line split in two, or two merged into one. A line
 * of `apart` does not count: what it holds, it took the place of.
 */
function dropMerged(texts: Set<string>, reads: readonly Read[], apart: ReadonlySet<string> = new Set()): void {
  if (texts.size === 0 || texts.size > PAIRED_LINES_MAX) return;
  const all = reads.map((read) => [...read.senses].filter((line) => !apart.has(line)).join('\n'));
  for (const text of [...texts])
    if (text.length >= MERGED_LINE_MIN && all.some((lines) => lines.includes(text))) texts.delete(text);
}

/** Why a text whose lines all count as known still reads differently from the told one. */
function smallReason(told: Read, now: readonly Read[], reworded: boolean): SmallReason {
  if (reworded) return 'WORDING_ONLY';
  const same = now.every(
    (read) => read.glued === told.glued || (missing(read, told).length === 0 && missing(told, read).length === 0),
  );
  return same ? 'FORMAT_ONLY' : 'SELF_CHANGING';
}

function judgeText(told: Read, before: readonly Read[], now: readonly Read[], list: boolean): Verdict {
  if (now.some((read) => read.glued === told.glued)) return { kind: 'small', reason: smallReason(told, now, false) };
  const turning = list ? () => false : turningParts(told, before, now);
  const { added, removed, settled } = movement(told, before, now, turning);
  const jumping = counters(told, before, now);
  for (const set of [added, removed]) for (const text of [...set]) if (jumping.has(moldOf(text))) set.delete(text);
  // A settled line stands in reads that were not told, so only the told state can hold it in a longer line.
  dropMerged(added, before.length > 1 ? before.slice(0, -1) : before);
  for (const text of settled) (told.senses.has(text) ? removed : added).add(text);
  const reworded = dropReworded(added, removed);
  dropMerged(added, [told]);
  dropMerged(removed, now, added);
  if (added.size + removed.size > 0) return { kind: 'real', added, removed };
  return { kind: 'small', reason: smallReason(told, now, reworded) };
}

/** The value a text is (its numbers and dates, or its words when it has none now). */
function valueOf(read: Read): string {
  const text = [...read.senses].join(' ');
  return numbersOf(text).join(' ') || text;
}

function wordsAround(read: Read): string {
  return moldOf([...read.senses].join(' '));
}

/** Whether every value is one plain number. */
function areNumbers(values: readonly string[]): boolean {
  return values.every((value) => /^-?\d+(?:\.\d+)?$/.test(value));
}

/** Whether a number that keeps moving is still in its usual range around the told one. */
function inUsualRange(before: readonly string[], now: readonly string[]): boolean {
  if (!areNumbers([...before, ...now])) return false;
  const [reads, news] = [before.map(Number), now.map(Number)];
  const told = reads[0] ?? 0;
  const unit = Math.abs(told) || 1;
  const step = Math.max(0, ...reads.slice(1).map((value, i) => Math.abs(value - (reads[i] ?? value)))) / unit;
  const far = Math.min(...news.map((value) => Math.abs(value - told))) / unit;
  return step > 0 && far < Math.max(DRIFT_SHARE, DRIFT_STEPS * step);
}

/** Whether two reads of a number differ too much for the smaller move to be sure. */
function tooFarApart(told: string, [first = '', second = first]: readonly string[]): boolean {
  if (first === second) return false;
  if (!areNumbers([told, first, second])) return true;
  const [t, a, b] = [Number(told), Number(first), Number(second)];
  return Math.abs(a - b) >= 0.2 * Math.min(Math.abs(a - t), Math.abs(b - t));
}

/** Whether the newest reads are all `value` already: what was first taken for noise has settled. */
function hasSettled(before: readonly string[], value: string): boolean {
  return before.length > SETTLED_READS && before.slice(-SETTLED_READS).every((one) => one === value);
}

/** Whether the number may stay but its unit or the words around it changed: 3 days and 3 weeks are not the same. */
function saysOtherwise(told: string, before: readonly string[], now: readonly string[]): boolean {
  if (now.some((words) => words === told || onlyHollow(words, told))) return false;
  return before.every((words) => words === told) || hasSettled(before, now[0] ?? told);
}

function judgeValue(told: Read, before: readonly Read[], now: readonly Read[]): Verdict {
  const real: Verdict = { kind: 'real', added: new Set(now.flatMap((read) => [...read.senses])), removed: told.senses };
  const words = now.map(wordsAround);
  if (saysOtherwise(wordsAround(told), before.map(wordsAround), words)) return real;
  const news = now.map(valueOf);
  const known = before.map(valueOf);
  const fresh = news[0] ?? '';
  if (news.every((value) => value === fresh)) {
    // A change that fell between the two reads of the last report was not told: the newest read is not yet known.
    if (known.length > 1 && known.indexOf(fresh) === known.length - 1) known.pop();
    if (fresh === known[0])
      return { kind: 'small', reason: smallReason(told, now, !words.includes(wordsAround(told))) };
    if (hasSettled(known, fresh)) return real;
    if (known.includes(fresh)) return { kind: 'small', reason: 'SELF_CHANGING' };
  }
  if (inUsualRange(known, news)) return { kind: 'small', reason: 'SELF_CHANGING' };
  return tooFarApart(known[0] ?? '', news) ? { kind: 'unclear' } : real;
}

/** Whether a text is one value: short, with exactly one number or date. */
export function isValue(read: Read): boolean {
  const text = [...read.senses].join(' ');
  return text.length <= VALUE_TEXT_MAX && numbersOf(text).length === 1;
}

/** Whether a read holds nothing but placeholders where the told state had a text: the page had not loaded. */
export function notLoaded(told: Read, read: Read): boolean {
  return read.senses.size === 0 && told.senses.size > 0;
}

/**
 * The verdict on a difference. `before`: every read since the owner was last told, in order, the state they were told
 * first. `now`: the reads of this change, of one moment. `list`: the owner asked for new items, so lines that replace
 * each other are what they want to hear about, not a part that takes turns.
 */
export function judge(before: readonly Read[], now: readonly Read[], list = false): Verdict {
  const told = before[0];
  if (told === undefined) return { kind: 'small', reason: 'FORMAT_ONLY' };
  return isValue(told) ? judgeValue(told, before, now) : judgeText(told, before, now, list);
}
