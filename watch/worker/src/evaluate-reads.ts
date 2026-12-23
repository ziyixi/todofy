/**
 * Stages 4 and 5 for a page watched for any change or for new items (../../docs/design.md §5): the texts read since the
 * last report against the texts of this change, judged by real-change.ts, as the Evaluation a change row is made from.
 * The other triggers and the structured sources (feeds, JSON) compare exact texts: triggers.ts `evaluate`.
 *
 * What a real change shows is the diff of the notified state against the newest read, only its real lines; a small one
 * keeps the whole diff, so the owner can see what was left out. Pure and deterministic.
 */
import type { ReadConfig, TriggerConfig } from './config.ts';
import type { Content } from './content.ts';
import { diffLines, type DiffResult } from './diff.ts';
import { isValue, judge, notLoaded, Reader, type SmallReason, type Verdict } from './real-change.ts';
import { compared, counts, type Evaluation, type Reason } from './triggers.ts';

type JudgedTrigger = Extract<TriggerConfig, { kind: 'any_change' | 'new_item' }>;

/** The trigger of a watch whose texts are judged, or null for the others. */
function judgedTrigger(config: Pick<ReadConfig, 'source' | 'trigger'>): JudgedTrigger | null {
  const { source, trigger } = config;
  return source.kind === 'html' && (trigger.kind === 'any_change' || trigger.kind === 'new_item') ? trigger : null;
}

/** Whether a watch's changes are judged by what they say (a page's text, watched for any change or new items). */
export function isJudged(config: Pick<ReadConfig, 'source' | 'trigger'>): boolean {
  return judgedTrigger(config) !== null;
}

const SMALL_SUMMARY: Readonly<Record<SmallReason, string>> = {
  SELF_CHANGING: '自己在变的部分，每次打开都不一样',
  WORDING_ONLY: '只换了说法，意思没变',
  FORMAT_ONLY: '只换了写法或排列，内容没变',
};

/** The diff without the lines a verdict leaves out. */
function realPart(diff: DiffResult, verdict: Extract<Verdict, { kind: 'real' }>, reader: Reader): DiffResult {
  const ops = diff.ops.filter((op) =>
    (op.kind === 'added' ? verdict.added : verdict.removed).has(reader.senseOf(op.text)),
  );
  const of = (kind: 'added' | 'removed') => ops.filter((op) => op.kind === kind).map((op) => op.text);
  return { added: of('added'), removed: of('removed'), ops, approximate: diff.approximate };
}

/** The longest text shown as one value, in characters. */
const VALUE_MAX = 80;

/** The two texts as values (`3,900 元`, then `3,700 元`), when each is one short line. */
function asValues(told: Content, newest: Content): Pick<Evaluation, 'previous' | 'current'> | null {
  const [previous, ...before] = told.lines;
  const [current, ...after] = newest.lines;
  if (previous === undefined || current === undefined || before.length > 0 || after.length > 0) return null;
  return previous.length > VALUE_MAX || current.length > VALUE_MAX ? null : { previous, current };
}

export interface Judged extends Evaluation {
  /** Small, real (and then `fired` when it reaches the trigger's floor), or two reads too far apart to say. */
  readonly verdict: Verdict['kind'];
}

/**
 * The verdict on `now` (the reads of this change, oldest first) against `before` (every read since the last report, the
 * notified state first). An unclear one fires as it stands, should nothing clearer come.
 */
export function evaluateReads(
  config: Pick<ReadConfig, 'source' | 'trigger' | 'normalize'>,
  before: readonly Content[],
  now: readonly Content[],
): Judged {
  const trigger = judgedTrigger(config);
  const [told, newest] = [before[0], now[now.length - 1]];
  if (trigger === null || told === undefined || newest === undefined) throw new Error('not_judged');
  const reader = new Reader(config.normalize.defaultMasks);
  const read = (content: Content) => reader.read(content.lines);
  const verdict = judge(before.map(read), now.map(read), trigger.kind === 'new_item');
  const whole = diffLines(told.lines, newest.lines);
  const diff = verdict.kind === 'real' ? realPart(whole, verdict, reader) : whole;
  const values = asValues(told, newest);
  const base = { ...compared(trigger.kind, told, newest, diff, 'notified'), ...values, verdict: verdict.kind };
  // The owner has just told Watch to ignore the lines that differed.
  if (whole.ops.length === 0) return { ...base, fired: false, reason: 'BELOW_THRESHOLD', summary: counts(0, 0) };
  if (verdict.kind === 'small')
    return { ...base, fired: false, reason: verdict.reason, summary: SMALL_SUMMARY[verdict.reason] };
  const [added, removed] = [diff.added.length, diff.removed.length];
  if (trigger.kind === 'new_item') {
    const items = new Set(diff.added).size;
    return {
      ...base,
      ...outcome(items >= trigger.minItems, 'TRIGGER_NOT_MET'),
      summary: items > 0 ? `新增 ${String(items)} 项` : counts(added, removed),
    };
  }
  const changed = added + removed;
  const share = told.lines.length === 0 ? 100 : (changed * 100) / told.lines.length;
  return {
    ...base,
    ...outcome(changed >= trigger.minLines && share >= trigger.minPercent, 'BELOW_THRESHOLD'),
    summary: values === null ? counts(added, removed) : '内容变了',
  };
}

function outcome(fired: boolean, reason: Reason): Pick<Evaluation, 'fired' | 'reason'> {
  return { fired, reason: fired ? null : reason };
}

/** Whether `read` only holds a loading page's placeholders, where the notified state had a text. */
export function stillLoading(config: Pick<ReadConfig, 'normalize'>, told: Content, read: Content): boolean {
  const reader = new Reader(config.normalize.defaultMasks);
  return notLoaded(reader.read(told.lines), reader.read(read.lines));
}

/**
 * The state the owner knows after a report: the newer read without what the older one, a minute before, did not have.
 * Nothing that was in one of them only was told, so it must count neither as known nor as gone later. A text that is
 * one value stays as read, and so does one the reads share nothing of.
 */
export function agreedText(config: Pick<ReadConfig, 'normalize'>, older: Content, newer: Content): Content {
  // The older read's snapshot kept its first lines only: what it did not have cannot be told.
  if (older.cut === true) return newer;
  const reader = new Reader(config.normalize.defaultMasks);
  const [a, b] = [reader.read(older.lines), reader.read(newer.lines)];
  if (isValue(b) || ![...b.senses].some((text) => a.senses.has(text))) return newer;
  const lines = newer.lines.filter((line) => {
    const text = reader.senseOf(line);
    return text === '' || a.senses.has(text);
  });
  return lines.length === newer.lines.length ? newer : { ...newer, lines, keys: lines };
}
