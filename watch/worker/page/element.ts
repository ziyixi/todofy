/**
 * What an element is and where it stands, whatever its page calls its fields: in a form a field's name comes before the
 * form's own property (`form.id` is the field named "id"), so these are read with the browser's own getters.
 */
export function idOf(e: Element): string {
  return Reflect.get(Element.prototype, 'id', e);
}

export function childrenOf(e: Element): HTMLCollection {
  return Reflect.get(Element.prototype, 'children', e);
}

export function parentOf(e: Element): Element | null {
  return Reflect.get(Element.prototype, 'parentElement', e);
}
