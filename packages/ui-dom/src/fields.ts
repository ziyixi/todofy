/**
 * The kit's text box for plain DOM, the markup of the React kit's TextField and TextArea: an app's own input or
 * textarea (its name, value, listeners and attributes stay the app's) inside the kit's `.pc-field` box, with an
 * optional icon and unit, and, given a label or a hint, the kit's labelled row (`.pc-form-row`) around it.
 */
import type { KitIconName } from '@ziyixi/ui-kit/plain';
import { el } from './dom.ts';
import { kitIcon } from './popover.ts';
import { kitId } from './select.ts';

export interface TextFieldOptions {
  /** The visible label above the box (also its name); without it the control names itself (aria-label). */
  readonly label?: string;
  /** A quiet line under the box, which the control is described by. */
  readonly hint?: string;
  /** An icon at the box's start (a search glass). */
  readonly icon?: KitIconName;
  /** A unit at the box's end (分钟). */
  readonly suffix?: string;
  /**
   * What is right (8 到 32 个小写字母和数字), said when the browser refuses what was typed (`pattern`, `required`): its own
   * words are in its language and name no format.
   */
  readonly wrong?: string;
}

/** Has the browser say `words` in place of its own for a value it refuses. */
function sayWhenWrong(control: HTMLInputElement | HTMLTextAreaElement, words: string): void {
  control.addEventListener('invalid', () => control.setCustomValidity(words));
  // With words of its own set a control counts as wrong until they are taken away.
  control.addEventListener('input', () => control.setCustomValidity(''));
}

/** `control` in the kit's text box; with a label or a hint, the labelled row around it. */
export function textField(
  control: HTMLInputElement | HTMLTextAreaElement,
  options: TextFieldOptions = {},
): HTMLElement {
  if (options.wrong !== undefined) sayWhenWrong(control, options.wrong);
  const box = el(
    'div',
    { class: 'pc-field' },
    options.icon === undefined ? null : kitIcon(options.icon),
    control,
    options.suffix === undefined ? null : el('span', { class: 'pc-field-suffix' }, options.suffix),
  );
  if (options.label === undefined && options.hint === undefined) return box;
  if (control.id === '') control.id = kitId();
  const hint =
    options.hint === undefined ? null : el('span', { class: 'pc-hint', id: `${control.id}-hint` }, options.hint);
  if (hint !== null) {
    const described = control.getAttribute('aria-describedby');
    control.setAttribute('aria-describedby', described === null ? hint.id : `${described} ${hint.id}`);
  }
  return el(
    'div',
    { class: 'pc-form-row' },
    options.label === undefined ? null : el('label', { class: 'pc-label', for: control.id }, options.label),
    box,
    hint,
  );
}

/** Marks the text box around `control` invalid (or valid again), as the kit's TextField does for an error. */
export function markInvalid(control: HTMLInputElement | HTMLTextAreaElement, invalid: boolean): void {
  control.closest('.pc-field')?.toggleAttribute('data-invalid', invalid);
  if (invalid) control.setAttribute('aria-invalid', 'true');
  else control.removeAttribute('aria-invalid');
}
