/**
 * Plain DOM helpers: elements built from tags, attributes and children (text is only ever set as text, never HTML),
 * the toast with its optional action (撤销), and whether a key was typed into a field.
 */

export type Attributes = Readonly<Record<string, string | boolean>>;
export type Child = Node | string | null | false;

/** An element with attributes and children; strings become text nodes, null and false are skipped. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Attributes = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false) continue;
    node.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children) if (child !== null && child !== false) node.append(child);
  return node;
}

/** Replaces the children of `parent` (null and false are skipped). */
export function fill(parent: Element, ...children: Child[]): void {
  parent.replaceChildren(...children.filter((child): child is Node | string => child !== null && child !== false));
}

/** A button that runs `onClick` (its errors are the caller's to show). */
export function button(label: string | Node, onClick: () => void, attributes: Attributes = {}): HTMLButtonElement {
  const node = el('button', { type: 'button', ...attributes }, label);
  node.addEventListener('click', onClick);
  return node;
}

/** Puts the kit's class before a caller's own. */
function withClass(kit: string, own: string | boolean | undefined): string {
  return typeof own === 'string' && own !== '' ? `${kit} ${own}` : kit;
}

/** The kit's kinds of button: secondary (the default) is paper with a hairline, primary the one main action. */
export type KitButtonKind = 'secondary' | 'primary' | 'tint' | 'quiet' | 'danger' | 'danger-quiet';

/** A kit button's look and the attributes it carries besides. */
export type KitButtonOptions = Attributes & { readonly kind?: KitButtonKind; readonly size?: 'm' | 's' };

/**
 * The kit's button (`.pc-btn`, the React kit's Button) that runs `onClick`: `kind` and `size` pick its look, any other
 * attribute (a class of the app's own to find it by, an aria-label) is kept.
 */
export function kitButton(
  label: string | Node,
  onClick: () => void,
  options: KitButtonOptions = {},
): HTMLButtonElement {
  const { kind = 'secondary', size = 'm', ...attributes } = options;
  return button(label, onClick, {
    ...attributes,
    class: withClass('pc-btn', attributes.class),
    'data-kind': kind === 'secondary' ? false : kind,
    'data-size': size === 's' ? 's' : false,
  });
}

/**
 * The kit's square icon button (`.pc-icon-btn`, the React kit's IconButton): an icon or a one-character glyph (‹ ⋯ ✕)
 * named by `name`, its accessible name. `size: 's'` draws the small one; aria-pressed or aria-expanded tint it.
 */
export function kitIconButton(
  icon: string | Node,
  name: string,
  onClick: () => void,
  options: Attributes & { readonly size?: 'm' | 's' } = {},
): HTMLButtonElement {
  const { size = 'm', ...attributes } = options;
  return button(icon, onClick, {
    ...attributes,
    class: withClass('pc-icon-btn', attributes.class),
    'aria-label': name,
    'data-size': size === 's' ? 's' : false,
  });
}

/** The kit's text button (`.pc-link`, the React kit's LinkButton): a light action in a line (撤销, 重试, 展开全部). */
export function kitLink(label: string | Node, onClick: () => void, attributes: Attributes = {}): HTMLButtonElement {
  return button(label, onClick, { ...attributes, class: withClass('pc-link', attributes.class) });
}

/** How long a toast stays. */
export const TOAST_MS = 8000;

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** Shows `message` in the page's toast (#toast), with an action button when given (撤销). */
export function toast(message: string, action?: { readonly label: string; readonly run: () => void }): void {
  const box = document.getElementById('toast');
  if (box === null) return;
  clearTimeout(toastTimer);
  box.replaceChildren(el('span', {}, message));
  if (action !== undefined) {
    box.append(
      button(
        action.label,
        () => {
          box.hidden = true;
          action.run();
        },
        { class: 'link' },
      ),
    );
  }
  box.hidden = false;
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, TOAST_MS);
}

/**
 * Whether a key event was typed into a field or pressed inside one of the kit's panels (a select's list, a date panel,
 * whose arrows and letters are their own): neither is ever a page's shortcut.
 */
export function typing(event: KeyboardEvent): boolean {
  return event.target instanceof Element && event.target.closest('input, textarea, select, .pc-pop') !== null;
}
