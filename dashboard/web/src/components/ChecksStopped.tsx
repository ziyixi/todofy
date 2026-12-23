import type { EntryState } from '../../../worker/src/api-types.ts';
import { formatDayTime } from '../lib/format';
import { Notice } from './ui';

/** Said over a page of marks while Home's own checks do not run: every mark below is then as old as the last one. */
export function ChecksStopped({ states, now }: { states: readonly EntryState[] | undefined; now: Date }) {
  const last = states?.find((state) => state.reason === 'tick_stale')?.checked_at ?? null;
  if (last === null) return null;
  return <Notice tone="danger">定时检查从{formatDayTime(last, now)} 起没有运行，下面是那时的数据。</Notice>;
}
