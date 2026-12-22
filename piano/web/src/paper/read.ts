/** Takes a new piece in: draws each page once, sets a leaning scan upright and finds its systems and bars. */
import { numbersAt } from '../numbers.ts';
import type { PagePlace } from '../sheet/analyse.ts';
import type { Grey } from '../sheet/ink.ts';
import type { ReadAsk } from '../sheet/worker.ts';
import { toneOf, type Tone } from './clean.ts';
import { greyOf, type Source } from './source.ts';

export interface SheetPage extends PagePlace {
  /** The slope the page was turned back by before its places were measured. */
  readonly lean: number;
  readonly tone: Tone;
  /** The numbers the print has at the head of each system. */
  readonly numbers: readonly (readonly number[])[];
}

/** Points across a page: enough that a repeat sign's dots are four points wide. */
const WIDTH = 1600;
const LEANS = 0.0012;

interface Answer {
  readonly id: number;
  readonly place: PagePlace;
}

class Reading {
  private readonly worker = new Worker(new URL('../sheet/worker.ts', import.meta.url), { type: 'module' });
  private readonly waiting = new Map<number, (place: PagePlace) => void>();
  /** Fails when the script does not load or breaks: nothing would ever be answered. */
  private readonly broken: Promise<never>;
  private next = 0;

  constructor() {
    this.worker.addEventListener('message', ({ data }: MessageEvent<Answer>) => {
      this.waiting.get(data.id)?.(data.place);
      this.waiting.delete(data.id);
    });
    this.broken = new Promise((_, reject) => {
      this.worker.addEventListener('error', () => reject(new Error('the reader of pages does not run')));
    });
    this.broken.catch(() => undefined);
  }

  place(grey: Grey): Promise<PagePlace> {
    const id = this.next++;
    const ask: ReadAsk = { id, grey };
    const answer = new Promise<PagePlace>((resolve) => {
      this.waiting.set(id, resolve);
      this.worker.postMessage(ask, [grey.data.buffer]);
    });
    return Promise.race([answer, this.broken]);
  }

  close(): void {
    this.worker.terminate();
  }
}

/** `onPage` is waited for after each page. */
export async function readPages(source: Source, onPage: (done: number) => Promise<void>): Promise<SheetPage[]> {
  const reading = new Reading();
  const pages: SheetPage[] = [];
  try {
    for (let index = 0; index < source.count; index++) {
      const grey = await greyOf(source, index, WIDTH, 0);
      const tone = toneOf(grey.data);
      let place = await reading.place(grey);
      const lean = Math.abs(place.slope) > LEANS ? place.slope : 0;
      if (lean !== 0) place = await reading.place(await greyOf(source, index, WIDTH, lean));
      // A scan's text was guessed by a program and leans with the page: it is not asked.
      const words = lean === 0 ? await source.words(index) : [];
      const numbers = place.systems.map((system) => numbersAt(system, words));
      pages.push({ ...place, lean, tone, numbers });
      await onPage(index + 1);
    }
  } finally {
    reading.close();
  }
  return pages;
}
