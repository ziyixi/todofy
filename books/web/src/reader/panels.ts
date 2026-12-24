/** What opens beside the page, one at a time: the contents and the map, the search, the notes, how the page is set. */
import { el, fill, kitIconButton } from '@ziyixi/ui-dom';
import { sign } from '../icons.ts';
import { hidePop } from '../pop.ts';
import { contentsPanel } from './contents.ts';
import type { PanelName } from './frame.ts';
import type { Marks } from './marks.ts';
import { notesPanel } from './notes.ts';
import type { Reader } from './reader.ts';
import { searchPanel } from './search-panel.ts';
import { settingPanel } from './setting-panel.ts';

export interface PanelContext {
  readonly reader: Reader;
  readonly marks: Marks;
  /** Closes the panel and the bars, then goes where a line of the panel leads. */
  readonly leave: (go: () => Promise<void> | void) => void;
  /** Draws the open panel again. */
  readonly again: () => void;
}

const NAMES: Readonly<Record<PanelName, string>> = {
  contents: '目录',
  search: '在这本书里搜索',
  notes: '划线和笔记',
  setting: '排版',
};

export class Panels {
  open: PanelName | null = null;
  private readonly context: PanelContext;
  private readonly title = el('h2');
  private readonly body = el('div', { class: 'panel-body' });
  private readonly shade = el('div', { class: 'panel-shade', hidden: true });
  private readonly panel: HTMLElement;
  /** The words in the search field, which stay while the book is open. */
  private words = '';

  constructor(reader: Reader, marks: Marks, bars: (on: boolean) => void) {
    this.context = {
      reader,
      marks,
      leave: (go) => {
        this.close();
        bars(false);
        void go();
      },
      again: () => this.draw(),
    };
    this.panel = el(
      'aside',
      { class: 'panel', hidden: true },
      el(
        'header',
        {},
        this.title,
        kitIconButton(sign('close'), '关上', () => this.close()),
      ),
      this.body,
    );
    this.shade.addEventListener('click', () => this.close());
    reader.frame.root.append(this.shade, this.panel);
    for (const name of Object.keys(NAMES) as PanelName[])
      reader.frame.tools[name].addEventListener('click', () => this.toggle(name));
    reader.frame.quick.contents.addEventListener('click', () => this.toggle('contents'));
    addEventListener(
      'keydown',
      (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        if (this.open !== null) this.close();
        else if (reader.frame.root.hasAttribute('data-bars')) {
          bars(false);
          // The button that opened them is there again.
          reader.frame.quick.menu.focus({ preventScroll: true });
        }
      },
      { signal: reader.closed },
    );
  }

  toggle(name: PanelName): void {
    if (this.open === name) {
      this.close();
      return;
    }
    hidePop();
    this.press(false);
    this.open = name;
    this.press(true);
    this.panel.dataset['kind'] = name;
    this.panel.setAttribute('aria-label', NAMES[name]);
    this.title.textContent = NAMES[name];
    this.shade.classList.toggle('clear', name === 'setting');
    this.panel.hidden = this.shade.hidden = false;
    // Before it is drawn: the contents then move to where the reader is.
    this.body.scrollTop = 0;
    this.draw();
  }

  /** Opens the search with words already in it. */
  search(words: string): void {
    this.words = words;
    if (this.open !== 'search') this.toggle('search');
  }

  private press(on: boolean): void {
    if (this.open !== null) this.context.reader.frame.tools[this.open].setAttribute('aria-pressed', String(on));
  }

  close(): void {
    this.press(false);
    this.panel.hidden = this.shade.hidden = true;
    this.open = null;
  }

  draw(): void {
    const { context } = this;
    switch (this.open) {
      case 'contents':
        contentsPanel(this.body, context);
        break;
      case 'search':
        searchPanel(this.body, context, this.words, (words) => (this.words = words));
        break;
      case 'notes':
        notesPanel(this.body, context);
        break;
      case 'setting':
        fill(this.body, settingPanel(context));
        break;
      case null:
        break;
    }
  }
}
