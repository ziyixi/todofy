/** The shelf: the piece played last beside how much was practised lately, the others under them, and the bin. */
import { chartBox, columns, legend, openDetail, seriesColour } from '@ziyixi/ui-charts';
import { button, el, emptyState, kitButton, kitLink, textField, toast } from '@ziyixi/ui-dom';
import { sign } from '../icons.ts';
import { dayOf, practiceOf, type Piece } from '../piece.ts';
import { shade } from '../reader/map.ts';
import { scoreOf } from '../score.ts';
import type { Store } from '../store.ts';
import type { Health, Sync } from '../sync/sync.ts';
import { closePanel, openPanel, panelIn } from './panel.ts';
import {
  blocksOf,
  DAYS,
  dayWords,
  minutes,
  minuteWords,
  practiceIn,
  seriesOf,
  shortDay,
  streak,
  totals,
} from './practice.ts';
import { lineOf } from './words.ts';

/** From this many pieces on the shelf can be searched. */
const MANY = 9;

/** The bars of a piece in one line, darker the longer they were practised. */
function strip(piece: Piece): HTMLElement {
  const blocks = blocksOf(practiceOf(piece).bars, scoreOf(piece.pages).bars.length);
  const most = Math.max(20, ...blocks);
  return el(
    'div',
    { class: 'strip', 'aria-hidden': 'true' },
    ...blocks.map((seconds) => {
      const block = el('span');
      block.style.setProperty('--shade', String(shade(seconds, most)));
      return block;
    }),
  );
}

/** The piece's first bars; five empty lines until this device has read them. */
const cover = ({ cover: picture }: Piece): HTMLElement =>
  picture === ''
    ? el('div', { class: 'cover blank' })
    : el('div', { class: 'cover' }, el('img', { src: picture, alt: '' }));

/** What a card shows of a piece, and whose it is. The sync notes more on it than that, and leaves these as they are. */
const shown = ({ id, title, composer, cover: picture, pages, mine, others }: Piece): readonly unknown[] => [
  id,
  title,
  composer,
  picture,
  pages,
  mine,
  others,
];

/** Puts `nodes` into `parent`, and does not touch those that stand there already. */
function place(parent: HTMLElement, nodes: readonly HTMLElement[]): void {
  const stay = new Set<Element>(nodes);
  for (const child of [...parent.children]) if (!stay.has(child)) child.remove();
  nodes.forEach((node, k) => {
    const there = parent.children[k] ?? null;
    if (there !== node) parent.insertBefore(node, there);
  });
}

/** What a shelf without pieces says. A device that never heard the server cannot say that there are none. */
function emptyWords(heard: boolean, health: Health): readonly [title: string, hint: string] {
  if (heard)
    return [
      '放第一份谱进来',
      'PDF、扫描的老谱、手机拍的照片都行。几秒钟就会找出每一行和每一小节，之后按行翻，不用再对着整页放大缩小。',
    ];
  if (health === 'busy') return ['正在看云端有没有谱', '第一次在这台设备上打开，要稍等一下。'];
  return ['还没连上云端', '你在别的设备上放的谱，连上后会自己出现。这会儿也可以先放新的。'];
}

export class ShelfPage {
  readonly root = el('div', { class: 'shelf' });
  private readonly store: Store;
  private readonly sync: Sync;
  private readonly open: (id: string) => void;
  private readonly add: () => void;
  private readonly field = el('input', {
    type: 'search',
    placeholder: '找一首曲子',
    'aria-label': '找一首曲子',
    autocomplete: 'off',
  });
  private readonly front = el('div', { class: 'front' });
  private readonly grid = el('ul', { class: 'grid', 'aria-label': '其他曲子' });
  private readonly find = el('div', { class: 'find' }, textField(this.field, { icon: 'search' }));
  private readonly foot = el('p', { class: 'shelf-foot' });
  /** What is looked for. */
  private sought = '';
  /** What was drawn last, and of what. */
  private readonly drawn = new Map<string, { readonly of: readonly unknown[]; readonly node: HTMLElement }>();

  constructor(store: Store, sync: Sync, open: (id: string) => void, add: () => void) {
    this.store = store;
    this.sync = sync;
    this.open = open;
    this.add = add;
    const look = (): void => {
      this.sought = this.field.value.trim().toLowerCase();
      this.drawGrid(Date.now());
    };
    this.field.addEventListener('input', (event) => {
      // The letters Chinese is typed with are in no title.
      if (!(event instanceof InputEvent && event.isComposing)) look();
    });
    this.field.addEventListener('compositionend', look);
  }

  /** A piece opens over the shelf: whoever comes back sees all of them, not only what was looked for. */
  leave(): void {
    this.field.value = '';
    this.sought = '';
  }

  draw(now = Date.now()): void {
    // The panel hangs on a button of a card: the cards stay as they are until it is closed.
    if (panelIn(this.root)) return;
    const { all, bin } = this.store;
    const [first] = all;
    place(
      this.foot,
      bin.length === 0
        ? []
        : [this.keep('bin', [bin.length], () => kitLink(`删掉的谱（${String(bin.length)}）`, () => this.showBin()))],
    );
    if (first === undefined) {
      place(this.root, [this.empty(), this.foot]);
      return;
    }
    place(this.front, [this.hero(first, now), this.lately(now)]);
    this.drawGrid(now);
    this.find.hidden = all.length < MANY && this.field.value === '';
    place(this.root, [this.front, this.find, this.grid, this.foot]);
  }

  /**
   * Makes a part anew only when what it shows is another. The sync draws the shelf with every page it reads and every
   * answer it gets, and a button that is replaced under a finger is not pressed.
   */
  private keep(name: string, of: readonly unknown[], make: () => HTMLElement): HTMLElement {
    const before = this.drawn.get(name);
    if (before?.of.length === of.length && of.every((one, k) => one === before.of[k])) return before.node;
    const node = make();
    this.drawn.set(name, { of, node });
    return node;
  }

  private drawGrid(now: number): void {
    const words = this.sought;
    const [, ...rest] = this.store.all;
    const found =
      words === ''
        ? rest
        : this.store.all.filter((one) => `${one.title} ${one.composer}`.toLowerCase().includes(words));
    place(
      this.grid,
      found.length === 0 && words !== ''
        ? [this.keep('none', [], () => el('li', { class: 'none' }, '没有叫这个的曲子。'))]
        : found.map((piece) => this.tile(piece, now)),
    );
  }

  private empty(): HTMLElement {
    const { health } = this.sync;
    const [title, hint] = emptyWords(this.store.synced > 0 || health === 'fresh', health);
    return this.keep('empty', [title], () =>
      emptyState(title, hint, kitButton('添加乐谱', this.add, { kind: 'primary' })),
    );
  }

  /** What stands at the foot of every card, and the buttons over it. */
  private under(piece: Piece): HTMLElement[] {
    const more = button(sign('more'), () => this.showMenu(more, piece.id), {
      class: 'tile-more',
      'aria-label': `${piece.title} 的更多操作`,
    });
    return [
      strip(piece),
      el('p', { class: 'facts' }),
      button('', () => this.open(piece.id), { class: 'opener', 'aria-label': `打开 ${piece.title}` }),
      more,
    ];
  }

  /** The line of a card says how far the sync is, so it is written anew while the card stays. */
  private withLine(card: HTMLElement, piece: Piece, now: number): HTMLElement {
    const line = card.querySelector('.facts');
    const words = lineOf(piece, this.sync, this.store.hasFiles(piece.id), now);
    if (line !== null && line.textContent !== words) line.textContent = words;
    return card;
  }

  private hero(piece: Piece, now: number): HTMLElement {
    const card = this.keep('hero', shown(piece), () =>
      el(
        'section',
        { class: 'hero', 'aria-label': '接着练' },
        cover(piece),
        el(
          'div',
          { class: 'names' },
          el('h2', {}, piece.title),
          piece.composer === '' ? null : el('span', { class: 'by' }, piece.composer),
        ),
        ...this.under(piece),
      ),
    );
    return this.withLine(card, piece, now);
  }

  private tile(piece: Piece, now: number): HTMLElement {
    const card = this.keep(piece.id, shown(piece), () =>
      el(
        'li',
        { class: 'tile' },
        cover(piece),
        el('b', {}, piece.title),
        piece.composer === '' ? null : el('span', { class: 'by' }, piece.composer),
        ...this.under(piece),
      ),
    );
    return this.withLine(card, piece, now);
  }

  /** Minutes a day over five weeks, by piece. What was practised stays when the piece goes into the bin. */
  private lately(now: number): HTMLElement {
    const pieces = this.store.every;
    return this.keep('lately', [dayOf(now), ...pieces.flatMap(shown)], () => {
      const practice = practiceIn(pieces, DAYS, now);
      const seconds = totals(practice);
      const week = seconds.slice(-7).reduce((sum, value) => sum + value, 0);
      const days = streak(pieces, now);
      const facts = [`近 7 天 ${String(minutes(week))} 分钟`, days > 1 ? `连着练了 ${String(days)} 天` : ''];
      return el(
        'section',
        { class: 'lately', 'aria-label': '最近练了多久' },
        el('div', { class: 'big' }, '今天 ', el('b', {}, String(minutes(seconds.at(-1) ?? 0))), ' 分钟'),
        el('p', { class: 'facts' }, facts.filter((fact) => fact !== '').join(' · ')),
        ...(seconds.every((value) => value === 0)
          ? [el('p', { class: 'hint' }, '打开一份谱弹起来，弹了哪几小节、弹了多久会自己记下来。')]
          : this.chart(practice, Math.max(30, ...seconds.map((each) => Math.ceil(each / 60))))),
      );
    });
  }

  private chart(practice: ReturnType<typeof practiceIn>, max: number): HTMLElement[] {
    const series = seriesOf(practice);
    const drawing = columns({
      label: '最近五周每天练了多少分钟，按曲子分',
      at: practice.days.map(shortDay),
      title: (index) => dayWords(practice.days[index] ?? ''),
      series,
      height: 190,
      every: 7,
      max,
      format: minuteWords,
    });
    const names = series.map(({ name, colour }, k) => ({ name, colour: colour ?? seriesColour(k) }));
    return [chartBox(drawing), ...(names.length > 1 ? [legend(names)] : [])];
  }

  private showMenu(anchor: HTMLElement, id: string): void {
    const piece = this.store.piece(id);
    if (piece === undefined) return;
    const field = (value: string, length: number): HTMLInputElement =>
      el('input', { type: 'text', value, maxlength: String(length), autocomplete: 'off', enterkeyhint: 'done' });
    const title = field(piece.title, 120);
    const by = field(piece.composer, 80);
    const save = (): void => {
      const [name, composer] = [title.value.trim() || piece.title, by.value.trim()];
      // Only what was typed: another device may have changed the other one meanwhile.
      const typed = { ...(name !== piece.title && { title: name }), ...(composer !== piece.composer && { composer }) };
      if (Object.keys(typed).length > 0) this.store.change(id, (now) => ({ ...now, ...typed }));
    };
    const remove = (): void => {
      closePanel();
      this.remove(id);
    };
    const form = el(
      'form',
      { class: 'panel' },
      textField(title, { label: '曲名' }),
      textField(by, { label: '作曲' }),
      kitButton('保存', () => undefined, { type: 'submit', kind: 'primary', class: 'wide' }),
      kitButton('删掉这份谱', remove, { kind: 'danger-quiet', class: 'wide' }),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      closePanel();
    });
    // Nothing opens over a name that is being typed.
    this.sync.wanted = '';
    openPanel(anchor, piece.title, form, (reason) => {
      // What was typed counts however the panel goes; only Escape takes it back.
      if (reason !== 'escape') save();
      this.draw();
    });
  }

  /** Nothing is lost at once, so nothing is asked: it can come back from here and, for 30 days, from the bin. */
  private remove(id: string): void {
    const title = this.store.piece(id)?.title ?? '';
    this.store.bring(id, 'in');
    toast(`删掉了“${title}”，30 天内能找回来。`, {
      tone: 'info',
      action: { label: '撤销', run: () => this.store.bring(id, 'out') },
    });
  }

  private showBin(): void {
    // Nor behind this window.
    this.sync.wanted = '';
    const rows = (): HTMLElement[] =>
      this.store.bin.map((piece) => {
        const left = Math.max(0, Math.ceil(((piece.gone ?? 0) - Date.now()) / 86_400_000));
        return el(
          'li',
          {},
          el('span', { class: 'bin-name' }, piece.title),
          el('span', { class: 'hint' }, `${String(left)} 天后彻底删掉`),
          kitButton('放回谱架', () => {
            this.store.bring(piece.id, 'out');
            if (this.store.bin.length === 0) detail.close();
            else list.replaceChildren(...rows());
          }),
        );
      });
    const list = el('ul', { class: 'bin' }, ...rows());
    const detail = openDetail('删掉的谱', list);
  }
}
