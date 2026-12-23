/** The console's forms: one action each, and what the owner typed kept while the window around it is drawn anew. */
import { el, kitButton, type Child } from '@ziyixi/ui-dom';

/** A form whose one action is `submit`. */
export function form(submit: () => void, ...children: Child[]): HTMLFormElement {
  const node = el('form', { class: 'inline-form' }, ...children);
  node.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });
  return node;
}

/** The form's own button. */
export function submitButton(label: string): HTMLButtonElement {
  const button = kitButton(label, () => undefined, { kind: 'primary' });
  button.type = 'submit';
  return button;
}

const fields = (root: ParentNode): HTMLInputElement[] => [...root.querySelectorAll<HTMLInputElement>('input[name]')];

/** What the owner typed into the named fields and has not saved: what differs from the value they were drawn with. */
export const typedIn = (root: ParentNode): ReadonlyMap<string, string> =>
  new Map(fields(root).flatMap((field) => (field.value === field.defaultValue ? [] : [[field.name, field.value]])));

export function typeAgain(root: ParentNode, typed: ReadonlyMap<string, string>): void {
  for (const field of fields(root)) field.value = typed.get(field.name) ?? field.value;
}
