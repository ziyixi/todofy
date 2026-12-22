/** An open book on the page: its text, its reading, and everything around them, until it is closed. */
import { drawStrip, seekOn } from '../charts/strip.ts';
import { setting } from '../device.ts';
import { hidePop } from '../pop.ts';
import { Reading, type Outbox } from '../reading.ts';
import { clamp, openText } from '../text.ts';
import { frame, type Frame } from './frame.ts';
import { hands } from './hands.ts';
import { Marks } from './marks.ts';
import { Original } from './original.ts';
import { Panels } from './panels.ts';
import type { Spot } from './position.ts';
import { Reader } from './reader.ts';

export interface OpenBook {
  readonly reading: Reading;
  /** Shows where the words are that led here. */
  readonly flash: (block: string, words: string) => void;
  /** Opens the book's own search with these words. */
  readonly search: (words: string) => void;
  readonly close: () => void;
}

const START: Spot = { chapter: 0, block: '', offset: 0, page: 0, letter: 0 };

/** The strip at the foot of the page and what it says under the pointer. */
function seeking(reader: Reader, { strip, stripTip }: Frame): () => void {
  const redraw = (): void => {
    const { marks, spans } = reader.reading;
    const letter = reader.spot?.letter;
    const state = { marks: marks.map((mark) => mark.letter), spans, hits: reader.hits };
    drawStrip(strip, reader.text, letter === undefined ? state : { ...state, letter });
  };
  const seek = {
    go: (letter: number) => void reader.goLetter(letter),
    tip: (at: { x: number; chapter: string; page: number | null } | null) => {
      stripTip.hidden = at === null;
      if (at === null) return;
      stripTip.textContent = `${at.chapter}${at.page === null ? '' : ` · 第 ${String(at.page)} 页`}`;
      const left = clamp(at.x - stripTip.offsetWidth / 2, 0, Math.max(0, strip.clientWidth - stripTip.offsetWidth));
      stripTip.style.left = `${String(left)}px`;
    },
  };
  seekOn(strip, reader.text, seek, reader.closed);
  return redraw;
}

export interface Opening {
  readonly book: string;
  readonly revision: number;
  /** Where to open it; without one, where it was read last. */
  readonly spot: Spot | null;
  /** The newest place the shelf knows. */
  readonly last: (Spot & { readonly at: number }) | null;
}

/** Opens a book in `host`; `leave` goes back to the shelf. Throws when its text cannot be loaded. */
export async function openBook(
  host: HTMLElement,
  opening: Opening,
  outbox: Outbox,
  leave: () => void,
): Promise<OpenBook> {
  const text = await openText(opening.book, opening.revision);
  const parts = frame();
  const { root } = parts;
  root.dataset['paper'] = setting().paper;
  host.replaceChildren(root);
  const reading = new Reading(opening.book, outbox);
  const reader = new Reader(text, parts, reading);
  const marks = new Marks(reader);
  const redraw = seeking(reader, parts);
  const showBars = (on: boolean): void => {
    root.toggleAttribute('data-bars', on);
    if (on) redraw();
  };
  const bars = (): void => showBars(!root.hasAttribute('data-bars'));
  hands(reader, marks, bars);
  const panels = new Panels(reader, marks, showBars);
  const original = new Original(reader);
  parts.back.addEventListener('click', leave);
  reader.watch(() => {
    hidePop();
    if (root.hasAttribute('data-bars')) redraw();
  });
  reading.onChange = () => {
    marks.paint();
    if (root.hasAttribute('data-bars')) redraw();
    if (panels.open === 'notes') panels.draw();
    reader.offerElsewhere();
  };
  const mine = reading.last;
  const last = opening.last !== null && opening.last.at > (mine?.at ?? 0) ? opening.last : mine;
  await reader.open(opening.spot ?? last ?? START);
  parts.stage.focus({ preventScroll: true });
  const refresh = (): void => {
    // Without a network the device's own copy goes on; the outbox tells when it is refused.
    if (document.visibilityState === 'visible') void reading.refresh().catch(() => undefined);
  };
  refresh();
  document.addEventListener('visibilitychange', refresh, { signal: reader.closed });
  return {
    reading,
    flash: (block, words) => marks.flash(block, words),
    search: (words) => panels.search(words),
    close: () => {
      hidePop();
      original.close();
      reader.close();
      root.remove();
    },
  };
}
