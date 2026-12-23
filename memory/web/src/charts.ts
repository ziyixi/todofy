/** What the big chart and a memory's own window draw alike: a bar for each wording, from its first day on. */
import { Memory_Kind as Kind, type Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import { monthDay, type Colour, type TimelineRun } from '@ziyixi/ui-charts';
import { shiftDay } from '@ziyixi/ui-kit';
import { DAY_MS, startOf, termsOf, today, writerWord, type Changes, type Term } from './model.ts';

/** A wording ends just before the next one begins, so two bars never read as one. */
const SEAM_MS = DAY_MS / 4;
const LEAST_DAYS = 14;
const MOST_DAYS = 90;

export const KIND_COLOURS: Readonly<Record<Kind, Colour>> = {
  [Kind.UNSPECIFIED]: 2,
  [Kind.FACT]: 2,
  [Kind.PREFERENCE]: 1,
  [Kind.DECISION]: 5,
  [Kind.ONGOING]: 3,
};

/** Where a chart of these memories starts: at the first wording, two weeks to three months ago. */
export function chartStart(memories: readonly Memory[], changes: Changes, now: number): number {
  const back = (days: number) => startOf(shiftDay(today(now), -days));
  const first = Math.min(now, ...memories.flatMap((memory) => termsOf(memory, changes, now).map(({ from }) => from)));
  return Math.max(back(MOST_DAYS), Math.min(back(LEAST_DAYS), first));
}

export function runOf({ wording, from, to, current }: Term, now: number, pick?: () => void): TimelineRun {
  const since = `${monthDay(from)} 起`;
  return {
    from,
    to: current ? now : Math.max(from, to - SEAM_MS),
    colour: current ? KIND_COLOURS[wording.kind] : 'neutral',
    tip: {
      title: wording.summary,
      rows: [{ name: '记的人', value: writerWord(wording.writer) }],
      note: current ? `${since}，现在算数` : `${since}，到 ${monthDay(to)}`,
    },
    ...(pick === undefined ? {} : { pick }),
  };
}
