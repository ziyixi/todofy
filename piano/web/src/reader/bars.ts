/** The buttons of an open piece, in one bar that floats over the score and goes away while playing. */
import { button, el, openPopover, segmented, type Child, type Popover } from '@ziyixi/ui-dom';
import { sign, type Sign } from '../icons.ts';

/** The open panel and the tool it hangs on. */
let open: { readonly panel: Popover; readonly anchor: HTMLElement } | null = null;
/** True while the press that closed a panel is still on its way to the score. */
let spent = false;
/** Whether the tool was pressed with a key: a click made by one counts no clicks. */
let byKey = false;

/** A button with its sign over its word, large enough for a finger that comes from the keys. */
export function tool(name: Sign, word: string, onClick: (anchor: HTMLButtonElement) => void): HTMLButtonElement {
  // Pressed again, the tool whose panel is open only closes it.
  const node = button('', () => (open?.anchor === node ? closePanel() : onClick(node)), { class: 'tool' });
  node.addEventListener('click', ({ detail }) => (byKey = detail === 0), { capture: true });
  retool(node, name, word);
  return node;
}

/** Changes a tool's sign and word. */
export function retool(node: HTMLButtonElement, name: Sign, word: string): void {
  node.replaceChildren(sign(name), el('span', {}, word));
  node.dataset['sign'] = name;
}

export function closePanel(): void {
  open?.panel.close('pick');
}

/** Whether this press has already done its work: it closed a panel, and must not turn the page as well. */
export const pressSpent = (): boolean => spent;

/** A small panel over a tool. `gone` runs once it is closed, however that happened. */
export function panelAt(anchor: HTMLElement, label: string, children: readonly Child[], gone?: () => void): void {
  closePanel();
  // Whoever came with the Tab key goes on in the panel, and back to the tool with Escape.
  const keyed = byKey;
  byKey = false;
  const content = el('div', { class: 'panel' }, ...children);
  const panel = openPopover(anchor, content, {
    role: 'dialog',
    label,
    onClose: (reason) => {
      open = null;
      spent = reason === 'outside';
      if (spent) window.setTimeout(() => (spent = false), 0);
      if (keyed && reason === 'escape') anchor.focus();
      gone?.();
    },
  });
  open = { panel, anchor };
  if (keyed) content.querySelector('button')?.focus();
}

/** One of a panel's lines: a word before its control. */
export const setting = (word: string, ...children: Child[]): HTMLElement =>
  el('div', { class: 'setting' }, el('span', { class: 'setting-name' }, word), ...children);

/** One of a few, which shows by itself what was chosen. */
export function choice<T>(
  name: string,
  options: readonly (readonly [T, string])[],
  current: T,
  choose: (value: T) => void,
): HTMLElement {
  const root = segmented(name, options, current, (value) => {
    [...root.children].forEach((option, k) => option.setAttribute('aria-pressed', String(options[k]?.[0] === value)));
    choose(value);
  });
  return root;
}

/** A number between a minus and a plus, which repeat while they are held. */
export function stepper(
  name: string,
  value: number,
  { least, most, step }: { readonly least: number; readonly most: number; readonly step: number },
  onChange: (value: number) => void,
): { readonly root: HTMLElement; readonly set: (value: number) => void } {
  let now = value;
  const shown = el('output', { class: 'number', 'aria-label': name }, String(value));
  const set = (next: number): void => {
    now = Math.min(most, Math.max(least, next));
    shown.textContent = String(now);
  };
  const change = (by: number): void => {
    const before = now;
    set(now + by);
    if (now !== before) onChange(now);
  };
  const side = (word: string, label: string, by: number): HTMLButtonElement => {
    const node = button(word, () => change(by), { class: 'step', 'aria-label': `${name}${label}` });
    let wait = 0;
    let again = 0;
    const stop = (): void => {
      window.clearTimeout(wait);
      window.clearInterval(again);
    };
    node.addEventListener('pointerdown', () => {
      wait = window.setTimeout(() => {
        // Buttons that are replaced under a finger never hear that it went.
        again = window.setInterval(() => (node.isConnected ? change(by) : stop()), 90);
      }, 420);
    });
    for (const type of ['pointerup', 'pointerleave', 'pointercancel']) node.addEventListener(type, stop);
    return node;
  };
  return { root: el('div', { class: 'stepper' }, side('−', '减', -step), shown, side('+', '加', step)), set };
}
