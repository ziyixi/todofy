/**
 * What a picked block is watched as and when the owner is told, in the words of the page and as the trigger of a watch
 * (watch.proto). A stored trigger that these words do not cover is `null`, and stays as it is until one is chosen.
 */
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import {
  BlockSource_Kind,
  NumberTrigger_Direction,
  type Trigger,
  type TriggerSchema,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { findNumber } from '../../../worker/src/extract/number.ts';
import type { Kind } from './geometry.ts';

export type When =
  'any' | 'up' | 'down' | 'reach' | 'earlier' | 'before' | 'appears' | 'gone' | 'slight' | 'clear' | 'large';

export interface Condition {
  readonly kind: Kind;
  readonly when: When | null;
  /** The number, day (YYYY-MM-DD) or word of the condition that takes one. */
  readonly arg: string;
}

export const KIND_WORDS: Readonly<Record<Kind, string>> = {
  number: '数字',
  date: '日期',
  text: '文字',
  picture: '画面',
};

export const WHENS: Readonly<Record<Kind, readonly (readonly [When, string])[]>> = {
  number: [
    ['any', '变了就说'],
    ['up', '变大了'],
    ['down', '变小了'],
    ['reach', '到某个数'],
  ],
  date: [
    ['any', '变了就说'],
    ['earlier', '提前了'],
    ['before', '早于某天'],
  ],
  text: [
    ['any', '变了就说'],
    ['appears', '出现某个词'],
    ['gone', '某个词没了'],
  ],
  picture: [
    ['slight', '有一点变就说'],
    ['clear', '明显变了'],
    ['large', '大变样才说'],
  ],
};

/** The condition a kind starts with. */
export const firstWhen = (kind: Kind): When => WHENS[kind][0]?.[0] ?? 'any';

/** What a block can be watched as: a number is also a text, and everything is also a picture. */
export const KINDS_OF: Readonly<Record<Kind, readonly Kind[]>> = {
  number: ['number', 'text', 'picture'],
  date: ['date', 'text', 'picture'],
  text: ['text', 'picture'],
  picture: ['picture'],
};

export const SOURCE_KIND: Readonly<Record<Kind, BlockSource_Kind>> = {
  number: BlockSource_Kind.NUMBER,
  date: BlockSource_Kind.DATE,
  text: BlockSource_Kind.TEXT,
  picture: BlockSource_Kind.PICTURE,
};

/** How much of a picture has to look different, in percent. */
const PERCENT = { slight: 1, clear: 5, large: 20 } as const;

/** The first number of a text, by the Worker's own rule; it reads a line in this form of Unicode too. */
export const numberIn = (text: string): number | null => findNumber([text.normalize('NFKC')], '')?.value ?? null;

/** Whether both say the same: the stored trigger then stays, with the side its number is waited for from. */
function same(one: Condition, other: Condition | null): boolean {
  if (one.kind !== other?.kind || one.when !== other.when) return false;
  return one.arg.trim() === other.arg || (one.when === 'reach' && numberIn(one.arg) === numberIn(other.arg));
}

/** What is still missing for the condition of a block that says `text` now, in words; null: nothing. */
export function missing(condition: Condition, text: string, stored: Condition | null = null): string | null {
  if (same(condition, stored)) return null;
  const { when, arg } = condition;
  if (when === 'reach') {
    const value = numberIn(arg);
    if (value === null) return '填一个数字';
    return value === numberIn(text) ? '现在就是这个数，换一个' : null;
  }
  if (when === 'before' && arg === '') return '选一天';
  return (when === 'appears' || when === 'gone') && arg.trim() === '' ? '填一个词' : null;
}

/** The trigger of a condition on a block that says `text` now; undefined: the watch keeps the one it has stored. */
export function triggerOf(
  condition: Condition,
  text: string,
  stored: Condition | null = null,
): MessageInitShape<typeof TriggerSchema> | undefined {
  if (same(condition, stored)) return undefined;
  const { when, arg } = condition;
  switch (when) {
    case null:
      return undefined;
    case 'any':
      return { anyChange: { minChangedLines: 1 } };
    case 'up':
      return { number: { direction: NumberTrigger_Direction.UP } };
    case 'down':
      return { number: { direction: NumberTrigger_Direction.DOWN } };
    case 'reach': {
      const value = numberIn(arg) ?? 0;
      return { number: value >= (numberIn(text) ?? -Infinity) ? { upperThreshold: value } : { lowerThreshold: value } };
    }
    case 'earlier':
      return { date: { earlier: true } };
    case 'before':
      return { date: { beforeDate: arg } };
    case 'appears':
      return { textAppears: { text: arg.trim() } };
    case 'gone':
      return { textDisappears: { text: arg.trim() } };
    default:
      return { picture: { minChangedPercent: PERCENT[when] } };
  }
}

type Told = readonly [when: When | null, arg: string];

function numberWhen({
  upperThreshold,
  lowerThreshold,
  changePercent,
  direction,
}: NonNullable<Trigger['number']>): Told {
  const bounds = [upperThreshold, lowerThreshold].filter((bound) => bound !== undefined);
  const [bound] = bounds;
  if (changePercent > 0 || bounds.length > 1) return [null, ''];
  if (bound !== undefined) return direction === 0 ? ['reach', String(bound)] : [null, ''];
  return [direction === NumberTrigger_Direction.UP ? 'up' : 'down', ''];
}

function pictureWhen(percent: number): When | null {
  if (percent === 0) return 'slight';
  return (['slight', 'clear', 'large'] as const).find((when) => PERCENT[when] === percent) ?? null;
}

function dateWhen({ earlier, beforeDate }: NonNullable<Trigger['date']>): Told {
  if (earlier) return [beforeDate === '' ? 'earlier' : null, ''];
  return ['before', beforeDate];
}

/** 变了就说 has no words for a floor of lines or percent, such as the assistant sets. */
function anyWhen({ minChangedLines, minChangedPercent }: Partial<NonNullable<Trigger['anyChange']>> = {}): When | null {
  return (minChangedLines ?? 0) > 1 || (minChangedPercent ?? 0) > 0 ? null : 'any';
}

function whenOf(kind: Kind, trigger: Trigger | undefined): Told {
  if (kind === 'picture') return [pictureWhen(trigger?.picture?.minChangedPercent ?? 0), ''];
  if (trigger?.number !== undefined) return numberWhen(trigger.number);
  if (trigger?.date !== undefined) return dateWhen(trigger.date);
  if (trigger?.textAppears !== undefined) return ['appears', trigger.textAppears.text];
  if (trigger?.textDisappears !== undefined) return ['gone', trigger.textDisappears.text];
  return [
    trigger?.newItem === undefined && trigger?.availability === undefined ? anyWhen(trigger?.anyChange) : null,
    '',
  ];
}

/** The condition a stored trigger is. */
export function conditionOf(kind: Kind, trigger: Trigger | undefined): Condition {
  const [when, arg] = whenOf(kind, trigger);
  // A condition of another kind has no words here.
  return WHENS[kind].some(([each]) => each === when) ? { kind, when, arg } : { kind, when: null, arg: '' };
}

/** The condition in one line: 「提前了」, 「到某个数 3」. */
export function conditionText({ kind, when, arg }: Condition): string {
  const words = WHENS[kind].find(([each]) => each === when)?.[1] ?? '按原来的条件';
  return arg === '' ? words : `${words} ${arg}`;
}
