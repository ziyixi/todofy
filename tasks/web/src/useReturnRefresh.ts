import { useEffect, useEffectEvent } from 'react';
import { todayDate } from './dates';

/** As in Plan: a minute or more hidden is long enough for the list, its counts or the day to change. */
export const RETURN_REFRESH_MS = 60_000;

/** Read again after an absence, a failed start, restored connectivity or a change of account day. */
export function useReturnRefresh(
  refresh: () => void,
  { failed, timeZone, offlineStart }: { failed?: boolean; timeZone?: string; offlineStart?: boolean } = {},
) {
  const read = useEffectEvent((needed: boolean) => {
    if (needed || failed) refresh();
  });
  // A shell reopened offline can report online throughout. It then gets no online event.
  // Only while its first catalog read could not reach the server, check again on the ordinary return interval.
  useEffect(() => {
    if (!offlineStart) return;
    const check = window.setInterval(() => {
      if (navigator.onLine && document.visibilityState === 'visible') read(true);
    }, RETURN_REFRESH_MS);
    return () => window.clearInterval(check);
  }, [offlineStart]);
  useEffect(() => {
    const today = () => todayDate(new Date(), timeZone || undefined);
    let lastDay = today();
    let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : undefined;
    const online = () => {
      lastDay = today();
      read(true);
    };
    const dayChange = () => {
      // A pending visibility change already handles the return, including a day boundary.
      if (hiddenAt === undefined && document.visibilityState !== 'hidden' && lastDay !== today()) online();
    };
    // A window left open over midnight gets no event. A look each minute also holds after sleep and a clock change.
    const minute = window.setInterval(dayChange, RETURN_REFRESH_MS);
    const change = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt === undefined) return;
      const day = today();
      read(day !== lastDay || Date.now() - hiddenAt >= RETURN_REFRESH_MS);
      lastDay = day;
      hiddenAt = undefined;
    };
    document.addEventListener('visibilitychange', change);
    window.addEventListener('focus', dayChange);
    window.addEventListener('online', online);
    return () => {
      window.clearInterval(minute);
      document.removeEventListener('visibilitychange', change);
      window.removeEventListener('focus', dayChange);
      window.removeEventListener('online', online);
    };
  }, [timeZone]);
}
