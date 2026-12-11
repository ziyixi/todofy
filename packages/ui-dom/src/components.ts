/**
 * The components every framework-free UI draws the same way (each app's styles.css draws them): a card, a KPI number,
 * a meter, a segmented control and an empty state. Text only ever as text.
 */
import { button, el, type Child } from './dom.ts';

/** A card: one section of a page, its title and an optional figure or note on the right. */
export function card(title: string, meta: string, ...children: Child[]): HTMLElement {
  return el(
    'section',
    { class: 'card' },
    el('div', { class: 'card-head' }, el('h2', {}, title), meta === '' ? null : el('span', { class: 'meta' }, meta)),
    ...children,
  );
}

/** One KPI: a short label over its number, and an optional quiet line under it (the last 7 days). */
export function kpi(label: string, value: number | string, sub = ''): HTMLElement {
  return el(
    'div',
    { class: 'kpi' },
    el('span', { class: 'kpi-label' }, label),
    el('span', { class: 'kpi-value' }, String(value)),
    sub === '' ? null : el('span', { class: 'kpi-sub' }, sub),
  );
}

/** The share of `value` in `max` as a CSS width, within 0-100 %. */
function width(value: number, max: number): string {
  return `${String(max <= 0 ? 0 : Math.round(Math.min(1, Math.max(0, value / max)) * 100))}%`;
}

/** A thin meter of `value` out of `max`, named for assistive technology (`now`: the value it announces). */
export function meter(
  value: number,
  max: number,
  label: string,
  tone: '' | 'warn' | 'danger' = '',
  now = String(value),
): HTMLElement {
  const fill = el('span');
  fill.style.width = width(value, max);
  return el(
    'span',
    {
      class: tone === '' ? 'meter' : `meter ${tone}`,
      role: 'meter',
      'aria-label': label,
      'aria-valuemin': '0',
      'aria-valuemax': String(max),
      'aria-valuenow': now,
    },
    fill,
  );
}

/** One choice of a few: buttons in a group, the current one (if any) pressed. */
export function segmented<T>(
  label: string,
  options: readonly (readonly [T, string])[],
  current: T | null,
  choose: (value: T) => void,
): HTMLElement {
  return el(
    'div',
    { class: 'segmented', role: 'group', 'aria-label': label },
    ...options.map(([value, text]) =>
      button(text, () => choose(value), { 'aria-pressed': value === current ? 'true' : 'false' }),
    ),
  );
}

/** The empty state: one line, an optional hint under it, and what follows (its actions). */
export function emptyState(title: string, hint = '', ...children: Child[]): HTMLElement {
  return el('div', { class: 'empty' }, el('strong', {}, title), hint === '' ? null : el('span', {}, hint), ...children);
}
