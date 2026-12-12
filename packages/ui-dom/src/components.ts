/**
 * The kit's display components for the framework-free UIs, with the markup of @ziyixi/ui-kit's React ones (kit.css
 * draws them): a card, a number (KPI), a thin meter, a segmented control and an empty state. Text only ever as text.
 */
import { button, el, type Child } from './dom.ts';

/**
 * A card (the kit's `.pc-card`): one section of a page, its title and an optional quiet note on the right. It stacks
 * what it holds with one gap (`data-stack`); with neither a title nor a note it has no head.
 */
export function card(title: string, meta: string, ...children: Child[]): HTMLElement {
  const head =
    title === '' && meta === ''
      ? null
      : el(
          'div',
          { class: 'pc-card-head' },
          title === '' ? null : el('h2', { class: 'pc-card-title' }, title),
          meta === '' ? null : el('span', { class: 'pc-card-meta' }, meta),
        );
  return el('section', { class: 'pc-card', 'data-pad': true, 'data-stack': true }, head, ...children);
}

/** One number (the kit's `.pc-stat`): a short label over it and an optional quiet line under it (the last 7 days). */
export function kpi(label: string, value: number | string, sub = ''): HTMLElement {
  return el(
    'div',
    { class: 'pc-stat' },
    el('span', { class: 'pc-stat-label' }, label),
    el('span', { class: 'pc-stat-value' }, String(value)),
    sub === '' ? null : el('span', { class: 'pc-stat-sub' }, sub),
  );
}

/** The share of `value` in `max` as a CSS width, within 0-100 %. */
function width(value: number, max: number): string {
  return `${String(max <= 0 ? 0 : Math.round(Math.min(1, Math.max(0, value / max)) * 100))}%`;
}

/**
 * A thin meter of `value` out of `max` (the kit's `.pc-progress`, a status tone when it runs high), named for
 * assistive technology (`now`: the value it announces).
 */
export function meter(
  value: number,
  max: number,
  label: string,
  tone: '' | 'warn' | 'danger' = '',
  now = String(value),
): HTMLElement {
  const fill = el('span', { class: 'pc-progress-fill' });
  fill.style.width = width(value, max);
  return el(
    'span',
    {
      class: 'pc-progress',
      'data-tone': tone === '' ? false : tone,
      role: 'meter',
      'aria-label': label,
      'aria-valuemin': '0',
      'aria-valuemax': String(max),
      'aria-valuenow': now,
    },
    fill,
  );
}

/** One choice of a few (the kit's `.pc-seg`): buttons in a group, the current one (if any) pressed. */
export function segmented<T>(
  label: string,
  options: readonly (readonly [T, string])[],
  current: T | null,
  choose: (value: T) => void,
): HTMLElement {
  return el(
    'div',
    { class: 'pc-seg', role: 'group', 'aria-label': label },
    ...options.map(([value, text]) =>
      button(text, () => choose(value), {
        class: 'pc-seg-option',
        'aria-pressed': value === current ? 'true' : 'false',
      }),
    ),
  );
}

/** The empty state (the kit's `.pc-empty`): one line, an optional hint under it, and what follows (its actions). */
export function emptyState(title: string, hint = '', ...children: Child[]): HTMLElement {
  return el(
    'div',
    { class: 'pc-empty' },
    el('span', { class: 'pc-empty-title' }, title),
    hint === '' ? null : el('span', {}, hint),
    ...children,
  );
}
