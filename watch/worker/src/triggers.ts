/**
 * Stages 4 and 5 of the noise pipeline (../../docs/design.md §5): the diff of a new text against the notified state,
 * and the watch's trigger on it.
 *
 * - AnyChangeTrigger and NewItemTrigger compare with the notified state: differences below the floor add up until they
 *   reach it (the notified state moves only with a confirmed change).
 * - The other triggers are edges between the previous check's text and this one: they fire when their condition
 *   becomes true, never again while it stays true, and again after it was false in between (a restock after a
 *   sell-out). NumberTrigger.change_percent is the exception: a share of the notified value.
 * - PictureTrigger's difference was measured as the picture was read (picture-read.ts), with its own floor.
 *
 * Pure and deterministic. A change's summary is one Chinese line made from counts and the trigger kind, never from
 * the page (its values travel in previous_value and current_value, its lines in the diff).
 */
import type { TriggerConfig, TriggerKind } from './config.ts';
import { sameLines, type Content } from './content.ts';
import { diffLines, type DiffResult } from './diff.ts';
import { AVAILABLE } from './extract/structured.ts';
import {
  CONTEXT_JSON_MAX,
  CONTEXT_LINES_MAX,
  CONTEXT_NEIGHBORS,
  DIFF_JSON_MAX,
  DIFF_LINE_MAX,
  DIFF_LINES_KEPT,
} from './limits.ts';
import type { SmallReason } from './real-change.ts';

export type SuppressionCode = 'BELOW_THRESHOLD' | 'TRIGGER_NOT_MET' | 'FLICKER';
/** Why a change was dropped: by the trigger, or as a small one (a judged page, evaluate-reads.ts). */
export type Reason = SuppressionCode | SmallReason;

/** A text a change is shown against: the notified one, or the previous check's. */
type Since = 'notified' | 'previous';

/** What a trigger on one value says: whether it fired, in words (null: the value did not move), and the value before and now. */
interface Verdict {
  readonly fired: boolean;
  readonly summary: string | null;
  readonly values: { readonly previous: string; readonly current: string };
  /** Where the value before comes from. */
  readonly since: Since;
}

export interface Evaluation {
  readonly beforeContext: readonly string[];
  readonly afterContext: readonly string[];
  readonly contextTruncated: boolean;
  readonly kind: TriggerKind;
  readonly fired: boolean;
  /** Why it did not fire (null when it fired). */
  readonly reason: Reason | null;
  readonly added: number;
  readonly removed: number;
  readonly diff: DiffResult;
  /** The text the diff starts at. */
  readonly since: Since;
  /** The number, the date or the availability: the value compared with and the new one ('' when none). */
  readonly previous: string;
  readonly current: string;
  readonly summary: string;
}

export interface KeptDiff {
  readonly lines: readonly { readonly kind: 'added' | 'removed'; readonly text: string }[];
  readonly truncated: boolean;
}

/**
 * The diff lines a change keeps: at most DIFF_LINES_KEPT of at most DIFF_LINE_MAX characters, and no more lines than
 * fit DIFF_JSON_MAX bytes of stored JSON.
 */
export function keptDiff(diff: DiffResult): KeptDiff {
  const encoder = new TextEncoder();
  const lines: { kind: 'added' | 'removed'; text: string }[] = [];
  let bytes = 2;
  let cut = diff.ops.length > DIFF_LINES_KEPT;
  for (const op of diff.ops.slice(0, DIFF_LINES_KEPT)) {
    const line = {
      kind: op.kind,
      text: op.text.length > DIFF_LINE_MAX ? `${op.text.slice(0, DIFF_LINE_MAX - 1)}…` : op.text,
    };
    if (line.text !== op.text) cut = true;
    const size = encoder.encode(JSON.stringify(line)).byteLength + 1;
    if (bytes + size > DIFF_JSON_MAX) {
      cut = true;
      break;
    }
    bytes += size;
    lines.push(line);
  }
  return { lines, truncated: cut };
}

function contains(lines: readonly string[], text: string): boolean {
  const needle = text.toLowerCase();
  return lines.some((line) => line.toLowerCase().includes(needle));
}

/** The summary of a diff: how many lines came and went. */
export function counts(added: number, removed: number): string {
  if (added > 0 && removed > 0) return `新增 ${String(added)} 行，删除 ${String(removed)} 行`;
  if (added > 0) return `新增 ${String(added)} 行`;
  if (removed > 0) return `删除 ${String(removed)} 行`;
  return '内容有变化';
}

/** Freeze changed lines and their neighbors while the original compared texts still exist. */
function contextLines(
  lines: readonly string[],
  changed: readonly string[],
  anchors: ReadonlySet<string>,
): { lines: string[]; truncated: boolean } {
  const changedLines = new Set(changed);
  const wanted = new Set<number>();
  for (let index = 0; index < lines.length; index++) {
    if (!changedLines.has(lines[index] ?? '') && !anchors.has(lines[index] ?? '')) continue;
    for (
      let neighbor = Math.max(0, index - CONTEXT_NEIGHBORS);
      neighbor <= Math.min(lines.length - 1, index + CONTEXT_NEIGHBORS);
      neighbor++
    )
      wanted.add(neighbor);
  }
  // Insertions/deletions still need context on the side without changed lines.
  if (wanted.size === 0) for (let index = 0; index < Math.min(lines.length, 5); index++) wanted.add(index);
  const kept: string[] = [];
  let bytes = 2;
  let truncated = false;
  const encoder = new TextEncoder();
  for (const index of [...wanted].sort((a, b) => a - b)) {
    const source = lines[index] ?? '';
    const line = source.length > DIFF_LINE_MAX ? `${source.slice(0, DIFF_LINE_MAX - 1)}…` : source;
    const size = encoder.encode(JSON.stringify(line)).byteLength + 1;
    if (kept.length >= CONTEXT_LINES_MAX || bytes + size > CONTEXT_JSON_MAX) {
      truncated = true;
      break;
    }
    kept.push(line);
    bytes += size;
    if (line !== source) truncated = true;
  }
  return { lines: kept, truncated };
}

function changeContext(before: Content, after: Content, diff: DiffResult) {
  const anchors = (lines: readonly string[], changed: readonly string[]): Set<string> => {
    const target = new Set(changed);
    const around = new Set<string>();
    for (let index = 0; index < lines.length; index++) {
      if (!target.has(lines[index] ?? '')) continue;
      for (const line of lines.slice(Math.max(0, index - CONTEXT_NEIGHBORS), index + CONTEXT_NEIGHBORS + 1)) {
        if (!target.has(line)) around.add(line);
      }
    }
    return around;
  };
  const previous = contextLines(
    before.lines,
    diff.removed,
    diff.removed.length ? new Set() : anchors(after.lines, diff.added),
  );
  const current = contextLines(
    after.lines,
    diff.added,
    diff.added.length ? new Set() : anchors(before.lines, diff.removed),
  );
  return {
    beforeContext: previous.lines,
    afterContext: current.lines,
    contextTruncated: previous.truncated || current.truncated || before.truncated === true || after.truncated === true,
  };
}

/** What every evaluation of two texts holds, whatever its trigger decides. */
export function compared(kind: TriggerKind, before: Content, after: Content, diff: DiffResult, since: Since) {
  return {
    kind,
    added: diff.added.length,
    removed: diff.removed.length,
    diff,
    since,
    previous: '',
    current: '',
    ...changeContext(before, after, diff),
  };
}

interface NumberMoves {
  /** It reached the upper bound, or the lower one. */
  readonly rose: boolean;
  readonly fell: boolean;
  /** It moved the trigger's percentage from the notified value. */
  readonly moved: boolean;
  /** It moved the trigger's way at all, since the previous check. */
  readonly went: boolean;
}

/** What `value` did since the `before` value (the previous check's) and the `notified` one. */
function numberMoves(
  trigger: Extract<TriggerConfig, { kind: 'number' }>,
  value: number,
  before: number | null,
  notified: number | null,
): NumberMoves {
  const { upper, lower, changePercent, direction } = trigger;
  const right = (from: number) => direction === undefined || (direction === 'up' ? value > from : value < from);
  return {
    rose: upper !== null && value >= upper && (before === null || before < upper),
    fell: lower !== null && value <= lower && (before === null || before > lower),
    moved:
      changePercent > 0 &&
      notified !== null &&
      notified !== 0 &&
      right(notified) &&
      (Math.abs(value - notified) * 100) / Math.abs(notified) >= changePercent,
    went: direction !== undefined && changePercent === 0 && before !== null && right(before),
  };
}

function numberSummary(
  trigger: Extract<TriggerConfig, { kind: 'number' }>,
  { rose, fell, moved, went }: NumberMoves,
): string | null {
  if (rose) return '数值升到上限以上';
  if (fell) return '数值降到下限以下';
  if (went) return trigger.direction === 'up' ? '数值变大了' : '数值变小了';
  return moved ? `数值变动超过 ${String(trigger.changePercent)}%` : null;
}

/** The number trigger on `current`: its verdict, summary and compared values. */
function numberVerdict(
  trigger: Extract<TriggerConfig, { kind: 'number' }>,
  baseline: Content,
  previous: Content,
  current: Content,
): Verdict {
  if (current.number === null) {
    const values = { previous: previous.number ?? '', current: '' };
    return { fired: false, summary: '没有读到数值', values, since: 'previous' };
  }
  const value = Number(current.number);
  const before = previous.number === null ? null : Number(previous.number);
  const notified = baseline.number === null ? null : Number(baseline.number);
  const moves = numberMoves(trigger, value, before, notified);
  const summary = numberSummary(trigger, moves);
  const sincePrevious = moves.rose || moves.fell || moves.went || !moves.moved;
  return {
    fired: summary !== null,
    summary: summary ?? (before !== value ? '数值有变化，未达条件' : null),
    values: { previous: (sincePrevious ? previous.number : baseline.number) ?? '', current: current.number },
    since: sincePrevious ? 'previous' : 'notified',
  };
}

/** The date trigger on the previous check's day and this one's (YYYY-MM-DD, so text order is time order). */
function dateVerdict(trigger: Extract<TriggerConfig, { kind: 'date' }>, previous: Content, current: Content): Verdict {
  const [before, day] = [previous.date, current.date];
  const compare = { values: { previous: before ?? '', current: day ?? '' }, since: 'previous' } as const;
  if (day === undefined) return { fired: false, summary: '没有读到日期', ...compare };
  const passed = trigger.before !== null && day < trigger.before && (before === undefined || before >= trigger.before);
  if (passed) return { fired: true, summary: `日期早于 ${trigger.before} 了`, ...compare };
  if (trigger.earlier && before !== undefined && day < before)
    return { fired: true, summary: '日期提前了', ...compare };
  return { fired: false, summary: before === day ? null : '日期有变化，未达条件', ...compare };
}

const NO_DIFF: DiffResult = { added: [], removed: [], ops: [], approximate: false };
export const SELF_CHANGING_PICTURE = '画面每次打开都不一样，是它自己在变';

/** A watched picture against the notified one: its lines are only marks of the pictures (picture-read.ts). */
function evaluatePicture(baseline: Content, current: Content): Evaluation {
  const none = { ...baseline, lines: [] };
  const comparison = compared('picture', none, none, NO_DIFF, 'notified');
  if (current.changed === 'moving')
    return { ...comparison, fired: false, reason: 'SELF_CHANGING', summary: SELF_CHANGING_PICTURE };
  const same = sameLines(baseline.lines, current.lines);
  const share = current.changed === undefined ? '' : `（约 ${String(Math.max(1, Math.round(current.changed)))}%）`;
  return {
    ...comparison,
    fired: !same,
    reason: same ? 'BELOW_THRESHOLD' : null,
    summary: same ? '画面没有变化' : `画面变了${share}`,
  };
}

function availabilityVerdict(
  { onlyWhenAvailable }: Extract<TriggerConfig, { kind: 'availability' }>,
  previous: Content,
  current: Content,
): Verdict {
  const before = previous.availability ?? '';
  const now = current.availability ?? '';
  const compare = { values: { previous: before, current: now }, since: 'previous' } as const;
  if (before === now) return { fired: false, summary: null, ...compare };
  const available = AVAILABLE.has(now);
  if (onlyWhenAvailable && !(available && !AVAILABLE.has(before)))
    return { fired: false, summary: '供货状态变了，未达条件', ...compare };
  return { fired: true, summary: available ? '可以购买了' : '供货状态变了', ...compare };
}

type ValueTrigger = Extract<TriggerConfig, { kind: 'number' | 'date' | 'availability' }>;

const readsValue = (trigger: TriggerConfig): trigger is ValueTrigger =>
  trigger.kind === 'number' || trigger.kind === 'date' || trigger.kind === 'availability';

function valueVerdict(trigger: ValueTrigger, baseline: Content, previous: Content, current: Content): Verdict {
  switch (trigger.kind) {
    case 'number':
      return numberVerdict(trigger, baseline, previous, current);
    case 'date':
      return dateVerdict(trigger, previous, current);
    case 'availability':
      return availabilityVerdict(trigger, previous, current);
  }
}

/**
 * A trigger on one value. The lines it shows start where its value does, or the two would tell two stories; but at the
 * notified text where the previous check read this very one (only the settings changed since).
 */
function evaluateValue(trigger: ValueTrigger, baseline: Content, previous: Content, current: Content): Evaluation {
  const { fired, summary, values, since: from } = valueVerdict(trigger, baseline, previous, current);
  const since = sameLines(previous.lines, current.lines) ? 'notified' : from;
  const before = since === 'previous' ? previous : baseline;
  const base = compared(trigger.kind, before, current, diffLines(before.lines, current.lines), since);
  return {
    ...base,
    ...values,
    fired,
    reason: fired ? null : 'TRIGGER_NOT_MET',
    summary: summary ?? counts(base.added, base.removed),
  };
}

/** The trigger on `current`, against the notified `baseline` and the `previous` check's text. */
export function evaluate(trigger: TriggerConfig, baseline: Content, previous: Content, current: Content): Evaluation {
  if (trigger.kind === 'picture') return evaluatePicture(baseline, current);
  if (readsValue(trigger)) return evaluateValue(trigger, baseline, previous, current);
  // A word that is back at the very text told before starts at the previous check's, or it would show nothing.
  const edge = trigger.kind === 'text_appears' || trigger.kind === 'text_disappears';
  const since = edge && sameLines(baseline.lines, current.lines) ? 'previous' : 'notified';
  const before = since === 'previous' ? previous : baseline;
  const diff = diffLines(before.lines, current.lines);
  const added = diff.added.length;
  const removed = diff.removed.length;
  const base = compared(trigger.kind, before, current, diff, since);
  const result = (fired: boolean, reason: SuppressionCode, summary: string): Evaluation => ({
    ...base,
    fired,
    reason: fired ? null : reason,
    summary,
  });
  switch (trigger.kind) {
    case 'any_change': {
      const changed = added + removed;
      const share = baseline.lines.length === 0 ? 100 : (changed * 100) / baseline.lines.length;
      const fired = changed >= trigger.minLines && share >= trigger.minPercent;
      return result(fired, 'BELOW_THRESHOLD', counts(added, removed));
    }
    case 'text_appears':
    case 'text_disappears': {
      // Appearing: in the text now and not in the previous one; disappearing: the other way round.
      const appears = trigger.kind === 'text_appears';
      const fired =
        contains(current.lines, trigger.text) === appears && contains(previous.lines, trigger.text) !== appears;
      return result(
        fired,
        'TRIGGER_NOT_MET',
        fired ? (appears ? '关注的文字出现了' : '关注的文字消失了') : counts(added, removed),
      );
    }
    case 'new_item': {
      const known = new Set(baseline.keys);
      const fresh = new Set(current.keys.filter((key) => !known.has(key)));
      const fired = fresh.size >= trigger.minItems;
      return result(
        fired,
        'TRIGGER_NOT_MET',
        fresh.size > 0 ? `新增 ${String(fresh.size)} 项` : counts(added, removed),
      );
    }
  }
}

/** The summary of a flicker or a revert (the page went back to the notified state within the window). */
export const REVERTED_SUMMARY = '变化在确认前又恢复了原样';
/** The summary of a change whose confirmation could not be fetched within its window, seen back at the notified state later. */
export const LATE_REVERT_SUMMARY = '变化未能及时确认，之后又恢复了原样';
/** Added to the summary of a change confirmed as it was seen: its confirmation fetch kept failing past the window. */
export const NOTE_UNCONFIRMED = '（二次确认未能抓取，按所见确认）';
/** Added to the summary of a change confirmed as it was seen: the owner changed what is read before its confirmation. */
export const NOTE_SETTINGS_CHANGED = '（设置已更改，未经二次确认）';
