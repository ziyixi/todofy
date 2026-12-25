/**
 * What the page reads out of the memories, their changes and the reading counts: from which day each wording held and
 * until when, what changed in a week, what is about to end. Plain values, no charts; days are the browser's.
 */
import {
  DreamChange_Kind as DreamChangeKind,
  DreamRollbackConflict_Reason as ConflictReason,
} from '@ziyixi/proto/memory/ui/v1/dream_pb';
import {
  Memory_Change as Change,
  Memory_Kind as Kind,
  Memory_State as State,
  type Memory,
} from '@ziyixi/proto/memory/ui/v1/memory_pb';
import type { MemoryUse } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { dayOf, shiftDay } from '@ziyixi/ui-kit';

export const DAY_MS = 86_400_000;
export const WEEKS_SHOWN = 8;
export const DAYS_SHOWN = 28;

export const KINDS = [Kind.PREFERENCE, Kind.DECISION, Kind.ONGOING, Kind.FACT] as const;
const KIND_WORDS: Readonly<Partial<Record<Kind, string>>> = {
  [Kind.PREFERENCE]: '偏好',
  [Kind.DECISION]: '决定',
  [Kind.ONGOING]: '在办的事',
};
export const kindWord = (kind: Kind): string => KIND_WORDS[kind] ?? '事实';

const WRITERS: Readonly<Record<string, string>> = {
  owner: '你自己',
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
  schedule: '定时任务',
  unnamed: '没报名字的助理',
};
export const writerWord = (writer: string): string => WRITERS[writer] ?? writer;

const DREAM_KIND_WORDS: Readonly<Partial<Record<DreamChangeKind, string>>> = {
  [DreamChangeKind.ENRICHED]: '补充线索/关联',
  [DreamChangeKind.RETIRED_EXPIRED]: '停用已过期',
  [DreamChangeKind.MERGED_SOURCE]: '合并来源（已停用）',
  [DreamChangeKind.MERGED_TARGET]: '合并目标',
  [DreamChangeKind.LINK_REDIRECTED]: '关联自动重指',
};
export const dreamChangeKindWord = (kind: DreamChangeKind): string => DREAM_KIND_WORDS[kind] ?? '自动整理';

const CONFLICT_WORDS: Readonly<Partial<Record<ConflictReason, string>>> = {
  [ConflictReason.MODIFIED_AFTER_DREAM]: '整理后被修改',
  [ConflictReason.DELETED_AFTER_DREAM]: '整理后已删除',
  [ConflictReason.MERGE_PEER_MODIFIED]: '同合并组有条目已改动',
};
export const conflictReasonWord = (reason: ConflictReason): string => CONFLICT_WORDS[reason] ?? '已改动';

export const RELATED_MAX = 20;

/** 1-hop incoming backlinks pointing to `targetId`: active first, then by id. */
export function backlinksOf(memories: readonly Memory[], targetId: string): Memory[] {
  return memories
    .filter((item) => item.related.includes(targetId))
    .sort((a, b) => Number(!holds(a)) - Number(!holds(b)) || idOf(a).localeCompare(idOf(b)));
}

export const idOf = ({ name }: Pick<Memory, 'name'>): string => name.replace(/^memories\//, '');
export const holds = (memory: Memory): boolean => memory.state === State.ACTIVE;
export const msOf = (time: Timestamp | undefined): number => (time === undefined ? 0 : timestampMs(time));

/** Midnight of a calendar day in the browser's zone. */
export function startOf(day: string): number {
  const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date).getTime();
}

export const today = (now: number): string => dayOf(new Date(now));

/** The items under each key, in their order. */
export function grouped<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group === undefined) groups.set(keyOf(item), [item]);
    else group.push(item);
  }
  return groups;
}

/** The changes of each memory, oldest first. */
export type Changes = ReadonlyMap<string, readonly Memory[]>;

export const changesOf = (revisions: readonly Memory[]): Changes =>
  grouped([...revisions].reverse(), ({ name }) => name);

/** One wording and the time it held. */
export interface Term {
  readonly wording: Memory;
  readonly from: number;
  readonly to: number;
  /** Whether it still holds. */
  readonly current: boolean;
}

/** The revisions that say something else than the one before, or say it again after it had been retired. */
function wordings(changes: readonly Memory[]): Memory[] {
  return changes.filter((change, at) => {
    const before = changes[at - 1];
    return (
      change.change !== Change.RETIRED &&
      (before === undefined || before.change === Change.RETIRED || before.summary !== change.summary)
    );
  });
}

/** When a wording stopped: the next one's first day, the day it was retired, or its last day. */
function endOf(changes: readonly Memory[], wording: Memory, next: Memory | undefined, now: number): number {
  const at = changes.indexOf(wording);
  const retired = changes.slice(at + 1).find(({ change }) => change === Change.RETIRED);
  const until = next === undefined ? changes.length : changes.indexOf(next);
  if (retired !== undefined && changes.indexOf(retired) < until) return msOf(retired.updateTime);
  if (next !== undefined) return startOf(next.firstDay);
  const last = changes.at(-1)?.lastDay ?? '';
  return last === '' ? now : Math.min(now, startOf(shiftDay(last, 1)));
}

/** Each wording from its first day to the day it stopped. A memory without a kept change has its present one. */
export function termsOf(memory: Memory, changes: Changes, now: number): Term[] {
  const kept = changes.get(memory.name) ?? [memory];
  const said = wordings(kept);
  return said.map((wording, at) => {
    const next = said[at + 1];
    const from = Math.min(startOf(wording.firstDay), now);
    const to = Math.max(from, endOf(kept, wording, next, now));
    return { wording, from, to, current: next === undefined && holds(memory) };
  });
}

/** The memories that hold, the last changed first. */
export const holding = (memories: readonly Memory[]): Memory[] =>
  memories.filter(holds).sort((a, b) => msOf(b.updateTime) - msOf(a.updateTime));

export interface Topic {
  readonly name: string;
  readonly memories: readonly Memory[];
}

/** What memories are about, the largest topic first. */
export function topicsOf(memories: readonly Memory[]): Topic[] {
  return [...grouped(memories, ({ topic }) => topic)]
    .map(([name, held]) => ({ name, memories: held }))
    .sort((a, b) => b.memories.length - a.memories.length || a.name.localeCompare(b.name, 'zh-CN'));
}

export interface Week {
  readonly from: number;
  readonly added: number;
  readonly changed: number;
}

/** How many memories were added and changed in each of the last weeks (from Sunday), this one last. */
export function weeksOf(revisions: readonly Memory[], now: number): Week[] {
  const sunday = shiftDay(today(now), -new Date(now).getDay());
  return Array.from({ length: WEEKS_SHOWN }, (_, at) => {
    const day = shiftDay(sunday, -7 * (WEEKS_SHOWN - 1 - at));
    const [from, to] = [startOf(day), startOf(shiftDay(day, 7))];
    const within = revisions.filter(({ updateTime }) => msOf(updateTime) >= from && msOf(updateTime) < to);
    const added = within.filter(({ change }) => change === Change.ADDED).length;
    return { from, added, changed: within.length - added };
  });
}

export interface Reads {
  readonly day: string;
  readonly lists: number;
  readonly searches: number;
}

/** How often anyone but the owner read on each of the last days, today last. */
export function readsOf(uses: readonly MemoryUse[], now: number): Reads[] {
  const others = uses.filter(({ reader }) => reader !== 'owner');
  return Array.from({ length: DAYS_SHOWN }, (_, at) => {
    const day = shiftDay(today(now), at + 1 - DAYS_SHOWN);
    const of = others.filter((use) => use.day === day);
    return {
      day,
      lists: of.reduce((sum, use) => sum + use.listCount, 0),
      searches: of.reduce((sum, use) => sum + use.searchCount, 0),
    };
  });
}

export interface Ending {
  readonly memory: Memory;
  /** Days left, the last one included. */
  readonly days: number;
}

/** Those that end, the next one first. */
export function endingsOf(memories: readonly Memory[], now: number): Ending[] {
  const start = startOf(today(now));
  return memories
    .filter((memory) => holds(memory) && memory.lastDay !== '')
    .map((memory) => ({ memory, days: Math.round((startOf(memory.lastDay) - start) / DAY_MS) + 1 }))
    .sort((a, b) => a.days - b.days);
}

/** Whether a memory has every word of `query` somewhere. */
export function says(memory: Memory, query: string): boolean {
  const text = [memory.name, memory.summary, memory.topic, memory.detail, memory.quote, ...memory.cues]
    .join('\n')
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

const SMALL_WORDS = new Set(['a', 'an', 'the', 'of', 'to', 'my', 'is']);

/** A name for a new memory that no other has: from the Latin words of its text, else from the day. */
export function newId(summary: string, taken: ReadonlySet<string>, now: number): string {
  const latin = (summary.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => !SMALL_WORDS.has(word)).slice(0, 5);
  const words = latin.join('-').replace(/^[^a-z]+/, '');
  const base = words.length >= 3 ? words.slice(0, 50) : `note-${today(now)}`;
  if (!taken.has(base)) return base;
  let count = 2;
  while (taken.has(`${base}-${String(count)}`)) count += 1;
  return `${base}-${String(count)}`;
}
