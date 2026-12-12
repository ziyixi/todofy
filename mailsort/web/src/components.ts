/**
 * The UI's components: the kit's (@ziyixi/ui-dom, kit.css draws them: a card, a KPI number, a meter, a segmented
 * control, an empty state), and its own chip (styles.css). Plain DOM, text only ever as text.
 */
import { el } from '@ziyixi/ui-dom';

export { card, emptyState, kpi, meter, segmented } from '@ziyixi/ui-dom';

export type Tone = 'accent' | 'warn' | 'muted' | '';

/** A chip: a label, a kind or a mode. */
export function chip(text: string, tone: Tone = ''): HTMLElement {
  return el('span', { class: tone === '' ? 'chip' : `chip ${tone}` }, text);
}
