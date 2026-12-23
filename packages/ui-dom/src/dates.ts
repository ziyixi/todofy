/**
 * The kit's date and time fields for plain DOM, the React kit's markup and keys (never the browser's pickers): a
 * trigger with the day in words and a frosted panel with the month, 今天 and 清除; a time as two small HH and MM boxes.
 */
import {
  KIT_WORDS,
  dayOf,
  dayWords,
  monthDays,
  shiftMonth,
  stepDay,
  type KitLanguage,
  type KitWords,
} from '@ziyixi/ui-kit/plain';
import { kitIcon, openPopover, type CloseReason, type Popover } from './popover.ts';
import { kitId, kitTrigger } from './select.ts';

export interface DateFieldOptions {
  /** What the day is for: the trigger's name, and its visible label with `showLabel`. */
  readonly label: string;
  /** YYYY-MM-DD, or '' for none. */
  readonly value: string;
  readonly onChange?: (day: string) => void;
  /** A form field's name: a hidden input carries the day (YYYY-MM-DD or ''). */
  readonly name?: string;
  /** The first and last days that may be chosen (YYYY-MM-DD). */
  readonly min?: string;
  readonly max?: string;
  /** Shown when no day is chosen. */
  readonly placeholder?: string;
  /** Offer 清除 in the panel (the value may be ''). */
  readonly clearable?: boolean;
  readonly showLabel?: boolean;
  readonly disabled?: boolean;
  readonly language?: KitLanguage;
}

/** A day, chosen from the kit's calendar panel. Returns what to put on the page. */
export function dateField(options: DateFieldOptions): HTMLElement {
  const words = KIT_WORDS[options.language ?? 'zh'];
  const trigger = kitTrigger({ ...options, popup: 'dialog', words });
  let value = options.value;
  let popover: Popover | null = null;
  const show = () => {
    const today = dayOf(new Date());
    const text = value === '' ? (options.placeholder ?? words.chooseDate) : dayWords(words, value, today);
    trigger.show(text, value === '', value);
  };
  const pick = (day: string) => {
    if (day === value) return;
    value = day;
    show();
    options.onChange?.(day);
  };
  const open = () => {
    popover = openDatePanel(trigger.button, {
      ...options,
      value,
      onPick: pick,
      onClose: (reason: CloseReason) => {
        popover = null;
        trigger.button.setAttribute('aria-expanded', 'false');
        if (reason !== 'outside' && reason !== 'blur') trigger.button.focus({ preventScroll: true });
      },
    });
    trigger.button.setAttribute('aria-expanded', 'true');
  };
  trigger.button.addEventListener('click', () => {
    if (popover !== null) popover.close('outside');
    else open();
  });
  trigger.button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' || popover !== null) return;
    event.preventDefault();
    open();
  });
  show();
  return trigger.element;
}

export interface DatePanelOptions {
  /** The chosen day (YYYY-MM-DD), or '' for none. */
  readonly value: string;
  /** The panel's and the grid's name. */
  readonly label: string;
  readonly min?: string | undefined;
  readonly max?: string | undefined;
  /** Offer 清除 (when a day is chosen). */
  readonly clearable?: boolean | undefined;
  readonly language?: KitLanguage | undefined;
  /** A day was pressed (or 今天, or '' for 清除); the panel closes itself first. */
  readonly onPick: (day: string) => void;
  readonly onClose?: (reason: CloseReason) => void;
}

/**
 * The kit's date panel hung from `anchor` (a field's trigger, or a page's own button such as a day's title), with the
 * chosen day (or today) focused so the arrows work at once.
 */
export function openDatePanel(anchor: HTMLElement, options: DatePanelOptions): Popover {
  let popover: Popover | null = null;
  const panel = datePanel({
    ...options,
    words: KIT_WORDS[options.language ?? 'zh'],
    onPick: (day) => {
      popover?.close('pick');
      options.onPick(day);
    },
  });
  popover = openPopover(anchor, panel, {
    role: 'dialog',
    label: options.label,
    onClose: (reason) => options.onClose?.(reason),
  });
  panel.querySelector<HTMLElement>('.pc-calendar-day[tabindex="0"]')?.focus({ preventScroll: true });
  return popover;
}

interface PanelOptions extends Omit<DatePanelOptions, 'language' | 'onClose'> {
  readonly words: KitWords;
}

function linkButton(text: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pc-link';
  button.textContent = text;
  button.disabled = disabled;
  button.addEventListener('click', onClick);
  return button;
}

/** The panel: one month (Sunday first) with the chosen day filled and today ringed, then 今天 and 清除. */
function datePanel(options: PanelOptions): HTMLElement {
  const today = dayOf(new Date());
  const allowed = (day: string) =>
    (options.min === undefined || day >= options.min) && (options.max === undefined || day <= options.max);
  const panel = document.createElement('div');
  panel.className = 'pc-date-panel';
  const calendar = document.createElement('div');
  calendar.className = 'pc-calendar';
  const foot = document.createElement('div');
  foot.className = 'pc-date-panel-foot';
  foot.append(linkButton(options.words.today, () => options.onPick(today), !allowed(today)));
  if (options.clearable === true && options.value !== '')
    foot.append(linkButton(options.words.clear, () => options.onPick('')));
  panel.append(calendar, foot);
  // The head stays (its buttons keep the focus); the title and the grid follow the focused day's month.
  let focused = options.value === '' ? today : options.value;
  const title = document.createElement('span');
  title.className = 'pc-calendar-title';
  title.setAttribute('aria-live', 'polite');
  const head = document.createElement('div');
  head.className = 'pc-calendar-head';
  head.append(
    title,
    turnButton('previous', options.words.previousMonth, () => draw(shiftMonth(focused, -1), false)),
    turnButton('next', options.words.nextMonth, () => draw(shiftMonth(focused, 1), false)),
  );
  const grid = document.createElement('div');
  grid.className = 'pc-calendar-grid';
  grid.setAttribute('role', 'grid');
  grid.setAttribute('aria-label', options.label);
  calendar.append(head, grid);
  const draw = (day: string, follow: boolean) => {
    focused = day;
    const month = day.slice(0, 7);
    calendar.dataset['month'] = month;
    title.textContent = options.words.month(Number(month.slice(0, 4)), Number(month.slice(5)));
    grid.replaceChildren(...weeks({ ...options, focused: day, today, allowed, onFocus: (next) => draw(next, true) }));
    if (follow) grid.querySelector<HTMLElement>(`[data-day="${day}"]`)?.focus();
  };
  draw(focused, false);
  return panel;
}

interface GridOptions extends PanelOptions {
  readonly focused: string;
  readonly today: string;
  readonly allowed: (day: string) => boolean;
  /** An arrow key moved the focus to another day (maybe in another month). */
  readonly onFocus: (day: string) => void;
}

function turnButton(turn: 'previous' | 'next', label: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pc-icon-btn';
  button.dataset['size'] = 's';
  button.dataset['turn'] = turn;
  button.setAttribute('aria-label', label);
  button.append(kitIcon(turn === 'previous' ? 'chevronLeft' : 'chevronRight'));
  button.addEventListener('click', onClick);
  return button;
}

function dayButton(day: string, month: string, options: GridOptions): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pc-calendar-day';
  button.setAttribute('role', 'gridcell');
  button.dataset['day'] = day;
  if (day.slice(0, 7) !== month) button.dataset['outside'] = '';
  button.setAttribute('aria-label', dayWords(options.words, day, ''));
  button.setAttribute('aria-selected', String(day === options.value));
  if (day === options.today) button.setAttribute('aria-current', 'date');
  if (!options.allowed(day)) button.setAttribute('aria-disabled', 'true');
  button.tabIndex = day === options.focused ? 0 : -1;
  button.textContent = String(Number(day.slice(8)));
  button.addEventListener('keydown', (event) => {
    const next = stepDay(event.key, day);
    if (next === null) return;
    event.preventDefault();
    options.onFocus(next);
  });
  button.addEventListener('click', () => {
    if (options.allowed(day)) options.onPick(day);
  });
  return button;
}

/** The grid's rows: the weekday names, then six weeks of the focused day's month. */
function weeks(options: GridOptions): HTMLElement[] {
  const { words } = options;
  const month = options.focused.slice(0, 7);
  const header = document.createElement('div');
  header.className = 'pc-calendar-week';
  header.setAttribute('role', 'row');
  words.weekdays.forEach((weekday, index) => {
    const cell = document.createElement('span');
    cell.className = 'pc-calendar-weekday';
    cell.setAttribute('role', 'columnheader');
    cell.setAttribute('aria-label', words.weekdayNames[index] ?? weekday);
    cell.textContent = weekday;
    header.append(cell);
  });
  const days = monthDays(month);
  const rows = Array.from({ length: 6 }, (_, week) => {
    const row = document.createElement('div');
    row.className = 'pc-calendar-week';
    row.setAttribute('role', 'row');
    row.append(...days.slice(week * 7, week * 7 + 7).map((day) => dayButton(day, month, options)));
    return row;
  });
  return [header, ...rows];
}

export interface TimeFieldOptions {
  /** The visible label before the boxes (also their name). */
  readonly label: string;
  /** HH:MM (24-hour), or '' for none. */
  readonly value: string;
  readonly onChange?: (time: string) => void;
  /** A form field's name: a hidden input carries the time (HH:MM or ''). */
  readonly name?: string;
  readonly disabled?: boolean;
  readonly language?: KitLanguage;
}

function two(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * A time of day in 24-hour HH:MM: hours and minutes are two small boxes, ArrowUp/ArrowDown step them. A box marks its
 * number when the focus or a press reaches it, and a whole hour goes on to the minutes, so 1430 is typed straight over a
 * set time. A value only reaches `onChange` once both parts are valid and the one being typed is finished: it has two
 * digits, or Enter or leaving the field ends it (9 is 09). Parts that make no time are dropped when the focus leaves
 * both boxes.
 */
export function timeField(options: TimeFieldOptions): HTMLElement {
  const words = KIT_WORDS[options.language ?? 'zh'];
  const id = kitId();
  let value = options.value;
  const row = document.createElement('div');
  row.className = 'pc-form-row';
  const caption = document.createElement('label');
  caption.className = 'pc-label';
  caption.htmlFor = id;
  caption.textContent = options.label;
  const group = document.createElement('div');
  group.className = 'pc-field pc-time';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', options.label);
  const hidden = options.name === undefined ? null : document.createElement('input');
  const box = (name: string) => {
    const input = document.createElement('input');
    input.className = 'pc-time-part';
    input.type = 'text';
    input.inputMode = 'numeric';
    input.maxLength = 2;
    input.placeholder = '--';
    input.setAttribute('aria-label', `${options.label}${words.colon}${name}`);
    input.disabled = options.disabled === true;
    return input;
  };
  const hours = box(words.hours);
  hours.id = id;
  const minutes = box(words.minutes);
  const reset = () => {
    const [h = '', m = ''] = value === '' ? [] : value.split(':');
    hours.value = h;
    minutes.value = m;
    if (hidden !== null) hidden.value = value;
  };
  const commit = () => {
    const h = Number(hours.value);
    const m = Number(minutes.value);
    const valid = /^\d{1,2}$/u.test(hours.value) && /^\d{1,2}$/u.test(minutes.value) && h < 24 && m < 60;
    const next = valid ? `${two(h)}:${two(m)}` : hours.value === '' && minutes.value === '' ? '' : null;
    if (next === null || next === value) return;
    value = next;
    if (hidden !== null) hidden.value = value;
    options.onChange?.(value);
  };
  // The field itself went on to the minutes and no key came since: a Tab typed by habit after the hour stays there.
  let wentOn = false;
  for (const [input, limit] of [
    [hours, 24],
    [minutes, 60],
  ] as const) {
    input.addEventListener('focus', () => {
      wentOn = false;
      input.select();
    });
    // The press puts its caret after the focus came, so the number is marked once more.
    input.addEventListener('click', () => input.select());
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/gu, '');
      // One digit may be the first of two: the 3 of 30 is not 03.
      if (input.value.length !== 1) commit();
      if (input === minutes || input.value.length < 2 || Number(input.value) >= limit) return;
      minutes.focus();
      wentOn = true;
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Tab' && !event.shiftKey && wentOn) event.preventDefault();
      wentOn = false;
      if (event.key === 'Enter') commit();
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      input.value = two((Number(input.value || 0) + (event.key === 'ArrowUp' ? 1 : -1) + limit) % limit);
      commit();
    });
  }
  group.addEventListener('focusout', (event) => {
    if (event.relatedTarget instanceof Node && group.contains(event.relatedTarget)) return;
    commit();
    reset();
  });
  const colon = document.createElement('span');
  colon.setAttribute('aria-hidden', 'true');
  colon.textContent = ':';
  group.append(hours, colon, minutes);
  if (hidden !== null && options.name !== undefined) {
    hidden.type = 'hidden';
    hidden.name = options.name;
    group.append(hidden);
  }
  row.append(caption, group);
  reset();
  return row;
}
