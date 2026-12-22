/** Takes a new piece in: draws each page once, sets one upright that leans or lies, and finds its systems and bars. */
import { numbersAt } from '../numbers.ts';
import type { PagePlace } from '../sheet/analyse.ts';
import type { Grey } from '../sheet/ink.ts';
import type { ReadAsk } from '../sheet/worker.ts';
import { toneOf, type Tone } from './clean.ts';
import { greyOf, type Pose, type Source } from './source.ts';

/** Its places were measured when it was set upright. */
export interface SheetPage extends PagePlace, Pose {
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

  place(grey: Grey, gutter?: number): Promise<PagePlace> {
    const id = this.next++;
    const ask: ReadAsk = { id, grey, gutter };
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

/**
 * How many clefs a page shows, and on how large a share of its staves. That tells how it lies: the staves of a page on
 * its head are found as well, but hardly a clef.
 */
function clefsOf({ systems }: PagePlace): { readonly clefs: number; readonly share: number } {
  const clefs = systems.flatMap((system) => system.clefs ?? []).filter(({ sign }) => sign !== null).length;
  return { clefs, share: clefs / Math.max(1, systems.flatMap(({ staves }) => staves).length) };
}

/** Goes on behind the pages that are `known`. `onPage` gets all that are read and is waited for after each. */
export async function readPages(
  source: Source,
  known: readonly SheetPage[],
  onPage: (read: readonly SheetPage[]) => Promise<void>,
): Promise<SheetPage[]> {
  const reading = new Reading();
  const pages = [...known];
  try {
    for (let index = pages.length; index < source.count; index++) {
      const at = async (pose: Pose, width = WIDTH, gutter?: number): Promise<PagePlace> =>
        reading.place(await greyOf(source, index, width, pose), gutter);
      const grey = await greyOf(source, index, WIDTH, { lean: 0 });
      const tone = toneOf(grey.data);
      let place = await reading.place(grey);
      let pose: Pose = { lean: 0 };
      let seen = clefsOf(place);
      // A photograph or a scan may lie on its side. One that is blurred does not show all its clefs, so the way with the
      // most of them counts. A page without music is left as it is.
      for (const turn of [1, 3, 2]) {
        if (seen.share > 1 / 2) break;
        const turned = await at({ lean: 0, turn });
        const there = clefsOf(turned);
        if (there.clefs > seen.clefs && there.share > 1 / 3) [place, pose, seen] = [turned, { lean: 0, turn }, there];
      }
      if (Math.abs(place.slope) > LEANS) {
        pose = { ...pose, lean: place.slope };
        place = await at(pose, WIDTH, place.gutter);
      }
      // Two pages side by side are drawn twice as wide: the signs of each are then as large as those of a single one.
      if (place.gutter !== undefined) place = await at(pose, 2 * WIDTH, place.gutter);
      // A scan's text was guessed by a program and leans with the page: it is not asked.
      const words = pose.lean === 0 ? await source.words(index, pose.turn) : [];
      const numbers = place.systems.map((system) => numbersAt(system, words));
      pages.push({ ...place, ...pose, tone, numbers });
      await onPage([...pages]);
    }
  } finally {
    reading.close();
  }
  return pages;
}
