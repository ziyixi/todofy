/** The kit's check box for plain DOM: the React kit's Checkbox markup, a drawn box over a real (invisible) input. */
import { kitIcon } from './popover.ts';

export interface CheckboxOptions {
  readonly checked: boolean;
  /** The new state, and the change itself (a click's shiftKey, say). */
  readonly onChange?: (checked: boolean, event: Event) => void;
  /** The text beside the box; it is the box's name. */
  readonly text?: string;
  /** A name for a box drawn without text (a row's own check). */
  readonly label?: string;
  /** Round, as a task's completion ring. */
  readonly round?: boolean;
  readonly disabled?: boolean;
  /** A form field's name (the input is real, so forms read it). */
  readonly name?: string;
}

/** A check box; its input is `element.querySelector('input')`. */
export function checkbox(options: CheckboxOptions): HTMLLabelElement {
  const label = document.createElement('label');
  label.className = 'pc-check';
  if (options.round === true) label.dataset['shape'] = 'round';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = options.checked;
  input.disabled = options.disabled === true;
  if (options.name !== undefined) input.name = options.name;
  if (options.label !== undefined) input.setAttribute('aria-label', options.label);
  input.addEventListener('change', (event) => options.onChange?.(input.checked, event));
  const box = document.createElement('span');
  box.className = 'pc-check-box';
  box.setAttribute('aria-hidden', 'true');
  box.append(kitIcon('check', 3));
  label.append(input, box);
  if (options.text !== undefined) label.append(options.text);
  return label;
}
