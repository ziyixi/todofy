/**
 * The UI's components (styles.css draws them): the shared ones (@ziyixi/ui-dom: a card, a KPI number, a meter, a
 * segmented control, an empty state), and its own chip and searchable priority picker. Plain DOM, text only ever as
 * text.
 */
import { el } from '@ziyixi/ui-dom';

export { card, emptyState, kpi, meter, segmented } from '@ziyixi/ui-dom';

export type Tone = 'accent' | 'warn' | 'muted' | '';

/** A chip: a label, a kind or a mode. */
export function chip(text: string, tone: Tone = ''): HTMLElement {
  return el('span', { class: tone === '' ? 'chip' : `chip ${tone}` }, text);
}

export interface PickerOption {
  /** The value chosen (a label's resource name). */
  readonly value: string;
  readonly text: string;
}

let pickers = 0;

/**
 * The searchable picker: a search box over a list of options. Typing filters by name; ↑ ↓ move, Enter or a click
 * chooses, Escape cancels. `initial` is highlighted first (待审's 其他…: the first label its buttons do not offer).
 */
export function picker(
  options: readonly PickerOption[],
  initial: string,
  pick: (value: string) => void,
  cancel: () => void,
): HTMLElement {
  pickers += 1;
  const id = `picker-${String(pickers)}`;
  const input = el('input', {
    type: 'search',
    placeholder: '搜索分级',
    'aria-label': '搜索分级',
    role: 'combobox',
    'aria-expanded': 'true',
    'aria-controls': id,
    'aria-autocomplete': 'list',
    autocomplete: 'off',
  });
  const list = el('ul', { id, role: 'listbox', 'aria-label': '分级' });
  let shown: readonly PickerOption[] = options;
  let active = Math.max(
    0,
    options.findIndex((option) => option.value === initial),
  );
  const render = () => {
    const query = input.value.trim().toLowerCase();
    shown = options.filter((option) => option.text.toLowerCase().includes(query));
    active = Math.min(active, Math.max(0, shown.length - 1));
    list.replaceChildren(
      ...shown.map((option, index) => {
        const item = el(
          'li',
          { id: `${id}-${String(index)}`, role: 'option', 'aria-selected': index === active ? 'true' : 'false' },
          option.text,
        );
        item.addEventListener('click', () => {
          pick(option.value);
        });
        return item;
      }),
    );
    if (shown.length === 0) {
      list.append(el('li', { class: 'none' }, '没有这个分级'));
      input.removeAttribute('aria-activedescendant');
    } else {
      input.setAttribute('aria-activedescendant', `${id}-${String(active)}`);
    }
    list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  };
  input.addEventListener('input', () => {
    active = 0;
    render();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (shown.length > 0) active = (active + (event.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
      render();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = shown[active];
      if (chosen !== undefined) pick(chosen.value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  });
  render();
  return el('div', { class: 'picker' }, input, list);
}
