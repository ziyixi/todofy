/** The picker's side panel: a card for each picked block (one open, the others one line each), the blocks of this page
 * an owner may have come for, and what holds for all of them. */
import { button, el, fill, kitButton, kitIcon, kitIconButton, textField, type Child } from '@ziyixi/ui-dom';
import { conditionText, KIND_WORDS, type Condition } from './conditions.ts';
import { crop } from './crop.ts';
import { conditionFields, PaceNote, routineFields, type Routine } from './fields.ts';
import { blockAt, type Shot } from './geometry.ts';
import { howToPick, type Pin } from './glass.ts';
import { kindsOf, moved, narrowed, unfinished, widened, type Pick } from './picks.ts';

/** Watches of one page at a time, and suggestions under them. */
const PICKS_MAX = 8;
const HINTS_MAX = 3;

export interface PanelOptions {
  readonly shot: Shot;
  /** One watch whose block is picked again: another block takes the place of the one picked before. */
  readonly single: boolean;
  readonly picks: readonly Pick[];
  readonly routine: Routine;
  readonly onRoutine?: (routine: Routine) => void;
  /** Blocks to offer, and the line over them. */
  readonly hints: { readonly title: string; readonly blocks: readonly number[] };
  readonly saveLabel: (count: number) => string;
  /** A block as it is first picked. */
  readonly pickOf: (index: number, taken: readonly string[]) => Pick;
  readonly onPicks: (pins: readonly Pin[]) => void;
  /** Brings a block into view on the page. */
  readonly onShow: (index: number) => void;
  readonly onSave: (picks: readonly Pick[], routine: Routine) => void;
  readonly say: (message: string) => void;
}

/** One line for a block: its crop, its name and what is said about it. */
function line(shot: Shot, index: number, [name, about]: readonly [string, string], press: () => void): HTMLElement {
  const block = blockAt(shot, index);
  const words = el('span', { class: 'pick-line-words' }, el('b', {}, name), el('small', {}, about));
  const node = button(crop(shot, block, { kind: block.kind, room: 14, most: 0.9, ring: false }), press, {
    class: 'pick-line',
  });
  node.append(words);
  return node;
}

export class PickPanel {
  readonly element: HTMLElement;
  private readonly options: PanelOptions;
  private readonly list = el('div', {
    class: 'pick-list',
    tabindex: '0',
    role: 'group',
    'aria-label': '选中的块',
  });
  private readonly note = new PaceNote();
  private readonly save = kitButton('', () => this.press(), { kind: 'primary', class: 'pick-save' });
  private picks: readonly Pick[];
  private routine: Routine;
  /** The pick whose card is open. */
  private open: number;

  constructor(options: PanelOptions) {
    this.options = options;
    this.picks = options.picks;
    this.routine = options.routine;
    this.open = this.picks.length - 1;
    const routine = routineFields(this.routine, (next) => {
      this.routine = next;
      options.onRoutine?.(next);
      this.pace();
    });
    const foot = el('div', { class: 'pick-foot' }, routine, this.note.element, this.save);
    this.element = el('aside', { class: 'pick-panel', 'aria-label': '要盯的' }, this.list, foot);
    this.draw(this.open);
  }

  /** Picks a block, or opens its card when it is picked already; answers the card. */
  pick(index: number): HTMLElement | null {
    const { shot, single, say, pickOf } = this.options;
    const known = this.picks.findIndex((pick) => pick.index === index);
    const [first] = this.picks;
    const names = this.picks.map(({ name }) => name);
    if (known < 0 && !single && this.picks.length >= PICKS_MAX) {
      say(`一次最多选 ${String(PICKS_MAX)} 块，先存下这些`);
      return null;
    }
    if (known < 0)
      this.picks = single && first !== undefined ? [moved(shot, first, index)] : [...this.picks, pickOf(index, names)];
    this.draw(known < 0 ? this.picks.length - 1 : known);
    const card = this.list.querySelector<HTMLElement>('.pick-card');
    card?.scrollIntoView({ block: 'nearest' });
    return card;
  }

  /** While the watches are being saved nothing can be pressed twice. */
  busy(saving: boolean): void {
    this.element.toggleAttribute('inert', saving);
    this.save.disabled = saving || this.picks.length === 0;
  }

  /** Leaves only these picks (the ones that could not be saved). */
  keep(picks: readonly Pick[]): void {
    this.picks = picks;
    this.draw(picks.length - 1);
  }

  private press(): void {
    const { shot, onSave, say } = this.options;
    const stuck = this.picks.findIndex((pick) => unfinished(shot, pick) !== null);
    const first = this.picks[stuck];
    if (first === undefined) {
      onSave(this.picks, this.routine);
      return;
    }
    if (this.open !== stuck) this.draw(stuck);
    say(`“${first.name.trim() === '' ? '没有名字的一块' : first.name}”还差一步：${unfinished(shot, first) ?? ''}`);
  }

  /** Changes a pick without drawing its card again: its text boxes keep the focus. */
  private edit(at: number, change: Partial<Pick>): void {
    this.picks = this.picks.map((pick, index) => (index === at ? { ...pick, ...change } : pick));
    this.pin();
  }

  private pace(): void {
    this.note.show(
      this.routine,
      this.picks.map(({ condition }) => condition.kind),
    );
  }

  private pin(): void {
    this.pace();
    this.options.onPicks(this.picks.map(({ index, condition }) => ({ index, kind: condition.kind })));
  }

  /** One step larger or smaller; the block may be out of sight. */
  private resize(at: number, step: typeof widened): void {
    const pick = this.picks[at];
    const next = pick === undefined ? null : step(this.options.shot, pick);
    if (next === null) return;
    this.edit(at, next);
    this.draw(at);
    this.options.onShow(next.index);
  }

  private remover(at: number): HTMLElement {
    const remove = () => {
      this.picks = this.picks.filter((_, index) => index !== at);
      this.draw(this.picks.length - 1);
    };
    return kitIconButton(kitIcon('close'), '不盯这一块', remove, { size: 's' });
  }

  private card(pick: Pick, at: number): HTMLElement {
    const { shot } = this.options;
    const block = blockAt(shot, pick.index);
    const { kind } = pick.condition;
    const name = el('input', { 'aria-label': '名字', placeholder: '起个名字', maxlength: '80' });
    name.value = pick.name;
    name.addEventListener('input', () => this.edit(at, { name: name.value, named: true }));
    const smaller = kitButton('小一点', () => this.resize(at, narrowed), { size: 's' });
    const bigger = kitButton('大一点', () => this.resize(at, widened), { size: 's' });
    smaller.disabled = pick.inner.length === 0;
    bigger.disabled = widened(shot, pick) === null;
    const card = el(
      'article',
      { class: `pick-card kind-${kind}`, 'aria-label': pick.name === '' ? '选中的块' : pick.name },
      el('div', { class: 'pick-look' }, crop(shot, block, { kind, room: 30, most: 1 }), smaller, bigger),
      el('div', { class: 'pick-name' }, textField(name), this.remover(at)),
      block.text === ''
        ? el('p', { class: 'pick-now' }, '现在的样子已经拍下')
        : el('p', { class: 'pick-now' }, '现在是 ', el('b', {}, block.text)),
      conditionFields(pick.condition, kindsOf(shot, pick), (condition: Condition) => {
        this.edit(at, { condition });
        card.className = `pick-card kind-${condition.kind}`;
      }),
    );
    return card;
  }

  private row(pick: Pick, at: number): HTMLElement {
    const { shot, onShow } = this.options;
    const { condition, index, name } = pick;
    const about = `${KIND_WORDS[condition.kind]}，${conditionText(condition)}`;
    const show = () => {
      this.draw(at);
      onShow(index);
    };
    return el(
      'div',
      { class: `pick-row kind-${condition.kind}` },
      line(shot, index, [name, about], show),
      this.remover(at),
    );
  }

  private offered(): Child[] {
    const { shot, single, hints, onShow } = this.options;
    const blocks = hints.blocks.filter((index) => !this.picks.some((pick) => pick.index === index));
    if (blocks.length === 0 || (single && this.picks.length > 0)) return [];
    const lines = blocks.slice(0, HINTS_MAX).map((index) => {
      const { kind, title, text } = blockAt(shot, index);
      const about = `${KIND_WORDS[kind]}${text === '' ? '' : `，现在是 ${text}`}`;
      return line(shot, index, [title === '' ? KIND_WORDS[kind] : title, about], () => {
        onShow(index);
        this.pick(index);
      });
    });
    return [el('p', { class: 'pick-note' }, hints.title), ...lines];
  }

  /** Draws the list with the card of pick `open` open. */
  private draw(open: number): void {
    this.open = open;
    const { single, saveLabel } = this.options;
    const how = single ? '在网页上点一下原来要盯的那一块。' : howToPick();
    const cards = this.picks.map((pick, at) => (at === open ? this.card(pick, at) : this.row(pick, at)));
    const list = cards.length === 0 ? [el('p', { class: 'pick-note' }, how)] : cards;
    fill(this.list, ...list, ...this.offered());
    this.save.textContent = saveLabel(this.picks.length);
    this.save.disabled = this.picks.length === 0;
    this.pin();
  }
}
