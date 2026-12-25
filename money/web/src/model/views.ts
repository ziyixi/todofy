/** What a detail window can show; opening another one inside it adds to the way back. */
import type { Target } from './flow.ts';
import { within, type MonthRange } from './months.ts';

export type View =
  | Target
  | { readonly view: 'merchant'; readonly name: string }
  /** One month of a category, or of one of its parts. */
  | { readonly view: 'spent'; readonly month: number; readonly group: string; readonly category?: string }
  /** One month's change of the net worth. */
  | { readonly view: 'worth'; readonly month: number }
  /** Why a category cost more or less; null for the one-off large payments. */
  | { readonly view: 'change'; readonly group: string | null }
  /** Items needing review (待查), excluded from both income and spending totals. */
  | { readonly view: 'review' };

export type Open = (view: View) => void;

/** Browser history may outlive this page. It holds no names, amounts or positions in a list. */
export function detailKey(view: View) {
  if (view.view === 'all' || view.view === 'saved' || view.view === 'review') return view.view;
  if (view.view === 'worth') return view.month;
  return view.view === 'change' && view.group === null ? 'one-off' : null;
}

/** Rebuild the one aggregate named by a history entry, never any private path leading to it. */
export function restoredDetail(state: unknown, months: MonthRange): readonly View[] {
  if (!state || typeof state !== 'object' || !('moneyDetail' in state)) return [];
  const key = state.moneyDetail;
  if (key === 'all' || key === 'saved' || key === 'review') return [{ view: key }];
  if (key === 'one-off') return [{ view: 'change', group: null }];
  if (typeof key === 'number' && Number.isInteger(key) && within(key, months)) return [{ view: 'worth', month: key }];
  return [];
}
