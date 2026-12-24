/** An open book on the page: its text, its reading, and everything around them, until it is closed. */
import { drawStrip, seekOn } from '../charts/strip.ts';
import { setting } from '../device.ts';
import { hidePop, popBusy } from '../pop.ts';
import type { Outbox } from '../outbox.ts';
import { Reading } from '../reading.ts';
import { clamp, type Text } from '../text.ts';
import { frame, type Seeker } from './frame.ts';
import { hands } from './hands.ts';
import { jumpCard } from './jump.ts';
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

const TIP_EDGE = 8;
const START: Spot = { chapter: 0, block: '', offset: 0, page: 0, letter: 0 };

/** The whole book as a line, and what it says under the pointer; answers how to draw it again. */
function seeking(reader: Reader, { root, strip, tip }: Seeker, thin: boolean): () => void {
  const redraw = (): void => {
    const { marks, spans } = reader.reading;
    const letter = reader.spot?.letter;
    const state = thin ? { spans, thin } : { marks: marks.map((mark) => mark.letter), spans, hits: reader.hits };
    drawStrip(strip, reader.text, letter === undefined ? state : { ...state, letter });
  };
  const seek = {
    go: (letter: number) => void reader.goLetter(letter),
    tip: (at: { x: number; chapter: string; page: number | null } | null) => {
      tip.hidden = at === null;
      if (at === null) return;
      tip.textContent = [at.page === null ? '' : `第 ${String(at.page)} 页`, at.chapter].filter(Boolean).join(' · ');
      // It may reach past the ends of a short line, not past the page.
      const page = (root.closest('.stage') ?? reader.frame.root).getBoundingClientRect();
      const from = strip.getBoundingClientRect().left;
      const most = page.right - from - tip.offsetWidth - TIP_EDGE;
      tip.style.left = `${String(clamp(at.x - tip.offsetWidth / 2, page.left - from + TIP_EDGE, most))}px`;
    },
    stay: redraw,
  };
  seekOn(strip, reader.text, seek, reader.closed);
  return redraw;
}

export interface Opening {
  readonly text: Text;
  /** Where to open it; without one, where it was read last. */
  readonly spot: Spot | null;
  /** The newest place the shelf knows. */
  readonly last: (Spot & { readonly at: number }) | null;
}

/** Opens a book in `host`; `leave` goes back to the shelf. Throws when its page cannot be loaded. */
export async function openBook(
  host: HTMLElement,
  opening: Opening,
  outbox: Outbox,
  leave: () => void,
): Promise<OpenBook> {
  const { text } = opening;
  const parts = frame();
  const { root } = parts;
  root.dataset['paper'] = setting().paper;
  host.replaceChildren(root);
  const reading = new Reading(text.id, outbox);
  const reader = new Reader(text, parts, reading);
  const marks = new Marks(reader);
  const { quick, seekers } = parts;
  const line = seeking(reader, seekers.row, true);
  const barLine = seeking(reader, seekers.bar, false);
  const redraw = (): void => {
    if (root.hasAttribute('data-bars')) barLine();
    else line();
  };
  const showBars = (on: boolean): void => {
    root.toggleAttribute('data-bars', on);
    redraw();
  };
  const bars = (): void => showBars(!root.hasAttribute('data-bars'));
  hands(reader, marks, bars);
  const panels = new Panels(reader, marks, showBars);
  const original = new Original(reader);
  for (const back of [parts.back, quick.back]) back.addEventListener('click', leave);
  quick.menu.addEventListener('click', bars);
  quick.jump.addEventListener('click', () => {
    // The press that closed the card is not one that opens it again.
    if (!popBusy()) jumpCard(reader);
  });
  reader.watch(() => {
    hidePop();
    redraw();
  });
  reading.onChange = () => {
    marks.paint();
    redraw();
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
