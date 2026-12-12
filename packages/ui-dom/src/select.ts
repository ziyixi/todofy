/**
 * The kit's select for plain DOM, the same markup and keys as the React kit's Select (never the browser's pop-up):
 * a field-like trigger and a frosted list with the chosen option ticked. Arrow keys, Home/End and typed letters move;
 * Enter or a click picks; Escape closes.
 */
import { KIT_WORDS, moveIndex, typeahead, type KitLanguage, type KitWords } from '@ziyixi/ui-kit/plain';
import { kitIcon, openPopover, type CloseReason, type Popover } from './popover.ts';

let nextId = 0;

/** A fresh id for the labels a control points at. */
export function kitId(): string {
  nextId += 1;
  return `pc-dom-${String(nextId)}`;
}

export interface Trigger {
  /** What to put on the page: the trigger, or the labelled row around it. */
  readonly element: HTMLElement;
  readonly button: HTMLButtonElement;
  /** Shows `text` (`empty`: a placeholder) and keeps the hidden form value, if any, at `value`. */
  readonly show: (text: string, empty: boolean, value: string) => void;
}

export interface TriggerOptions {
  readonly label: string;
  readonly showLabel?: boolean | undefined;
  readonly size?: 'm' | 's' | undefined;
  readonly disabled?: boolean | undefined;
  readonly name?: string | undefined;
  readonly popup: 'listbox' | 'dialog';
  readonly words: KitWords;
}

/** The kit's field-like trigger (`.pc-select`) with its value, chevron and, for a form, a hidden input. */
export function kitTrigger(options: TriggerOptions): Trigger {
  const id = kitId();
  const button = document.createElement('button');
  button.type = 'button';
  button.id = id;
  button.className = 'pc-select';
  if (options.size === 's') button.dataset['size'] = 's';
  button.setAttribute('aria-haspopup', options.popup);
  button.setAttribute('aria-expanded', 'false');
  button.disabled = options.disabled === true;
  const value = document.createElement('span');
  value.className = 'pc-select-value';
  const chevron = document.createElement('span');
  chevron.className = 'pc-select-chevron';
  chevron.append(kitIcon('chevronDown'));
  button.append(value, chevron);
  // A hidden input is no interactive content, so it may sit inside the button; forms find it there.
  const hidden = options.name === undefined ? null : document.createElement('input');
  if (hidden !== null && options.name !== undefined) {
    hidden.type = 'hidden';
    hidden.name = options.name;
    button.append(hidden);
  }
  let element: HTMLElement = button;
  if (options.showLabel === true) {
    const caption = document.createElement('span');
    caption.className = 'pc-label';
    caption.id = `${id}-label`;
    caption.textContent = options.label;
    button.setAttribute('aria-labelledby', `${id}-label ${id}`);
    element = document.createElement('div');
    element.className = 'pc-form-row';
    element.append(caption, button);
  }
  const show = (text: string, empty: boolean, current: string) => {
    value.textContent = text;
    value.toggleAttribute('data-empty', empty);
    if (options.showLabel !== true) button.setAttribute('aria-label', `${options.label}${options.words.colon}${text}`);
    if (hidden !== null) hidden.value = current;
  };
  return { element, button, show };
}

export interface DomOption<T extends string> {
  readonly value: T;
  readonly label: string;
  /** Quiet text on the right of the option. */
  readonly detail?: string;
  readonly disabled?: boolean;
}

export interface SelectFieldOptions<T extends string> {
  /** What is being chosen: the trigger's name, and its visible label with `showLabel`. */
  readonly label: string;
  readonly options: readonly DomOption<T>[];
  readonly value: T | null;
  readonly onChange?: (value: T) => void;
  /** A form field's name: a hidden input carries the value, so FormData and form.elements read it. */
  readonly name?: string;
  /** Shown when nothing is chosen. */
  readonly placeholder?: string;
  readonly showLabel?: boolean;
  readonly size?: 'm' | 's';
  readonly disabled?: boolean;
  readonly language?: KitLanguage;
}

/** One value from a list, drawn by the kit. Returns what to put on the page. */
export function selectField<T extends string>(options: SelectFieldOptions<T>): HTMLElement {
  const words = KIT_WORDS[options.language ?? 'zh'];
  const trigger = kitTrigger({ ...options, popup: 'listbox', words });
  let value = options.value;
  let popover: Popover | null = null;
  const show = () => {
    const current = options.options.find((option) => option.value === value);
    trigger.show(current?.label ?? options.placeholder ?? words.unselected, current === undefined, value ?? '');
  };
  const pick = (next: T) => {
    popover?.close('pick');
    if (next === value) return;
    value = next;
    show();
    options.onChange?.(next);
  };
  const open = (keyboard: boolean) => {
    const chosen = options.options.findIndex((option) => option.value === value);
    const list = optionList(options, chosen, pick, () => popover?.close('blur'));
    popover = openPopover(trigger.button, list.element, {
      onClose: (reason: CloseReason) => {
        popover = null;
        trigger.button.setAttribute('aria-expanded', 'false');
        if (reason === 'escape' || reason === 'pick') trigger.button.focus({ preventScroll: true });
      },
    });
    trigger.button.setAttribute('aria-expanded', 'true');
    list.activate(keyboard ? Math.max(chosen, 0) : -1);
  };
  trigger.button.addEventListener('click', (event) => {
    if (popover !== null) popover.close('outside');
    else open(event.detail === 0);
  });
  trigger.button.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (popover === null) open(true);
  });
  show();
  return trigger.element;
}

interface OptionList {
  readonly element: HTMLElement;
  /** Moves the active row (-1: none, the list itself holds the focus). */
  readonly activate: (index: number) => void;
}

/** The listbox of a select: each option a real button with roving focus, the chosen one ticked. */
function optionList<T extends string>(
  options: SelectFieldOptions<T>,
  chosen: number,
  pick: (value: T) => void,
  leave: () => void,
): OptionList {
  const list = document.createElement('div');
  list.className = 'pc-menu';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', options.label);
  list.tabIndex = -1;
  let active = -1;
  const rows = options.options.map((option, index) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'pc-menu-row';
    row.setAttribute('role', 'option');
    row.tabIndex = -1;
    row.setAttribute('aria-selected', String(index === chosen));
    if (option.disabled === true) row.setAttribute('aria-disabled', 'true');
    const text = document.createElement('span');
    text.className = 'pc-menu-label';
    text.textContent = option.label;
    row.append(text);
    if (option.detail !== undefined) {
      const detail = document.createElement('span');
      detail.className = 'pc-menu-detail';
      detail.textContent = option.detail;
      row.append(detail);
    }
    if (index === chosen) {
      const check = document.createElement('span');
      check.className = 'pc-menu-check';
      check.append(kitIcon('check', 2.4));
      row.append(check);
    }
    row.addEventListener('pointermove', () => {
      if (index !== active && option.disabled !== true) activate(index);
    });
    row.addEventListener('click', () => {
      if (option.disabled !== true) pick(option.value);
    });
    return row;
  });
  list.append(...rows);
  function activate(index: number): void {
    rows[active]?.removeAttribute('data-active');
    active = index;
    const row = rows[index];
    row?.setAttribute('data-active', '');
    (row ?? list).focus({ preventScroll: row === undefined });
  }
  list.addEventListener('keydown', (event) => {
    const next = moveIndex(event.key, active, rows.length);
    if (next !== null) {
      event.preventDefault();
      activate(next);
    } else if (event.key === 'Tab') {
      // Tab leaves the list: it closes without picking.
      leave();
    } else if (event.key.length === 1 && /\S/u.test(event.key)) {
      activate(typeahead(options.options, active, event.key));
    }
  });
  return { element: list, activate };
}
