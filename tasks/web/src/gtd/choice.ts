import { useState } from 'react';
import { reportRange, type GtdPeriod } from './model';

/** What GTD shows: a week or month, one day of it (empty follows today) and the area (empty for all). */
interface GtdChoice {
  period: GtdPeriod;
  anchor: string;
  area: string;
}
const FIRST: GtdChoice = { period: 'week', anchor: '', area: '' };

// A day opens in Focus and leaves GTD. Kept in this window's memory, as the Mac app keeps it: a reload starts again.
let last = FIRST;

export function forgetGtdChoice(): void {
  last = FIRST;
}

/** The day to keep for a period moved to: none for the period that holds today, which goes on with the days. */
export function periodAnchor(period: GtdPeriod, day: string, today: string): string {
  return reportRange(period, day)[0] === reportRange(period, today)[0] ? '' : day;
}

/** The choice, as it was left on the last visit. */
export function useGtdChoice() {
  const [choice, setChoice] = useState(last);
  function choose(change: Partial<GtdChoice>) {
    last = { ...choice, ...change };
    setChoice(last);
  }
  return [choice, choose] as const;
}
