/** What a detail window can show; opening another one inside it adds to the way back. */
import type { Target } from './flow.ts';

export type View =
  | Target
  | { readonly view: 'merchant'; readonly name: string }
  /** One month of a category, or of one of its parts. */
  | { readonly view: 'spent'; readonly month: number; readonly group: string; readonly category?: string }
  /** One month's change of the net worth. */
  | { readonly view: 'worth'; readonly month: number }
  /** Why a category cost more or less; null for the one-off large payments. */
  | { readonly view: 'change'; readonly group: string | null };

export type Open = (view: View) => void;
