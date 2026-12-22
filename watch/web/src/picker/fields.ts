/** The controls of one watched block that the picker and the watch's own page share: what it is watched as, when the
 * owner is told, how often the page is looked at and where a change goes. */
import { dateField, el, fill, segmented, textField } from '@ziyixi/ui-dom';
import { firstWhen, KIND_WORDS, WHENS, type Condition, type When } from './conditions.ts';
import type { Kind } from './geometry.ts';

/** The words around the value of a condition that takes one. */
const ARGS: Readonly<Partial<Record<When, { readonly label: string; readonly hint: string }>>> = {
  reach: { label: '到哪个数', hint: '例如 3000' },
  appears: { label: '哪个词', hint: '例如 加开' },
  gone: { label: '哪个词', hint: '例如 售罄' },
};

function argField({ when, arg }: Condition, type: (arg: string) => void): HTMLElement | null {
  if (when === 'before') return dateField({ label: '早于哪天', value: arg, onChange: type, placeholder: '选一天' });
  const words = when === null ? undefined : ARGS[when];
  if (words === undefined) return null;
  const input = el('input', { 'aria-label': words.label, placeholder: words.hint, maxlength: '100' });
  if (when === 'reach') input.inputMode = 'decimal';
  input.value = arg;
  input.addEventListener('input', () => type(input.value));
  return textField(input);
}

/** A condition's controls: `kinds` are what the block can be watched as (one: that is not asked). */
export function conditionFields(
  start: Condition,
  kinds: readonly Kind[],
  change: (condition: Condition) => void,
): HTMLElement {
  const fields = el('div', { class: 'pick-fields' });
  const draw = (now: Condition) => {
    const set = (next: Condition) => {
      change(next);
      draw(next);
    };
    const kindWords = kinds.map((kind) => [kind, KIND_WORDS[kind]] as const);
    fill(
      fields,
      kinds.length < 2
        ? null
        : segmented('盯什么', kindWords, now.kind, (kind) => {
            if (kind !== now.kind) set({ kind, when: firstWhen(kind), arg: '' });
          }),
      segmented('什么时候说', WHENS[now.kind], now.when, (when) => {
        if (when !== now.when) set({ ...now, when, arg: '' });
      }),
      argField(now, (arg) => {
        now = { ...now, arg };
        change(now);
      }),
    );
  };
  draw(start);
  return fields;
}

/** How often the page is looked at, and whether a change also becomes a task; null: neither of the choices. */
export interface Routine {
  readonly minutes: number | null;
  readonly task: boolean | null;
}

const EVERY: readonly (readonly [number, string])[] = [
  [60, '每小时'],
  [360, '每 6 小时'],
  [1440, '每天'],
];
const THEN: readonly (readonly [boolean, string])[] = [
  [false, '只记下来'],
  [true, '放进任务'],
];

/** The note under these choices: only the browser sees a picture, and it looks at a page every six hours at most. */
export class PaceNote {
  readonly element = el('p', { class: 'pick-note', hidden: true }, '画面最快每 6 小时看一次。');

  show({ minutes }: Routine, kinds: readonly Kind[]): void {
    this.element.hidden = minutes !== 60 || !kinds.includes('picture');
  }
}

export function routineFields(start: Routine, change: (routine: Routine) => void): HTMLElement {
  const fields = el('div', { class: 'pick-routine' });
  const draw = (now: Routine) => {
    const set = (next: Routine) => {
      change(next);
      draw(next);
    };
    fill(
      fields,
      el('span', {}, '多久看一次'),
      segmented('多久看一次', EVERY, now.minutes, (minutes) => set({ ...now, minutes })),
      el('span', {}, '变了以后'),
      segmented('变了以后', THEN, now.task, (task) => set({ ...now, task })),
    );
  };
  draw(start);
  return fields;
}
