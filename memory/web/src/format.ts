/** Days and times in the page's words. */
import type { Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { clock, monthDay } from '@ziyixi/ui-charts';
import { msOf, startOf } from './model.ts';

/** `12/21`, and with its year when that is another one. */
export function dayWord(day: string, now: number): string {
  const ms = startOf(day);
  const year = new Date(ms).getFullYear();
  return year === new Date(now).getFullYear() ? monthDay(ms) : `${String(year)}/${monthDay(ms)}`;
}

/** `今天 09:12`, `12/21 09:12`. */
export function timeWord(time: Timestamp | undefined, now: number): string {
  const ms = msOf(time);
  const day = new Date(ms).toDateString() === new Date(now).toDateString() ? '今天' : monthDay(ms);
  return `${day} ${clock(ms)}`;
}
