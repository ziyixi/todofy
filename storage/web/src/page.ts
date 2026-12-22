/** What every view is given, and the pieces they share. */
import type { Child } from '@ziyixi/ui-dom';
import { el } from '@ziyixi/ui-dom';
import type { State } from '@ziyixi/ui-charts';
import { stateMark } from '@ziyixi/ui-charts';
import type { DayRecord, Model } from './model.ts';

export interface Page {
  readonly model: Model;
  /** What a namespace's app is called. */
  readonly name: (namespace: string) => string;
  /** Goes to `#hash`: a page, or a detail window over the page. */
  readonly open: (hash: string) => void;
  /** Runs one change of the owner's, reads the overview again and says `done`; a failure is said instead. */
  readonly act: (change: () => Promise<unknown>, done: string) => Promise<boolean>;
  /** A namespace's last 90 days: null while they are read, then kept until the next refresh. */
  readonly longHistory: (namespace: string) => ReadonlyMap<string, DayRecord> | null;
}

/** A detail window's content: its title, then what it shows, its chart first. */
export interface Detail {
  readonly title: string;
  readonly body: readonly Child[];
}

/** A quiet sentence. */
export const note = (text: string): HTMLElement => el('p', { class: 'pc-detail-lead' }, text);

export const heading = (text: string): HTMLElement => el('h3', {}, text);

/** A name and its values; a null value is left out. */
export type Line = readonly [name: Child, ...values: Child[]];

export function rows(items: readonly Line[]): HTMLElement {
  return el(
    'ul',
    { class: 'pc-detail-rows' },
    ...items.map(([name, ...values]) =>
      el('li', {}, el('span', {}, name), ...values.flatMap((value) => (value === null ? [] : [el('span', {}, value)]))),
    ),
  );
}

/** A state's shape with its words beside it. */
export const marked = (state: State, text: string): HTMLElement =>
  el('span', { class: 'marked' }, stateMark(state), ` ${text}`);

/** Something the owner should know before the rest: one bold line and what to do about it. */
export const notice = (state: State, title: string, hint: string): HTMLElement =>
  el('div', { class: 'notice', 'data-state': state }, el('b', {}, title), hint === '' ? null : el('p', {}, hint));
