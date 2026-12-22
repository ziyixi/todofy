/** Draws the rows of a layout from the piece's own pages, exactly as large as the screen shows them. */
import { toInk } from '../paper/clean.ts';
import { partOf, type Source } from '../paper/source.ts';
import type { Placed } from '../layout.ts';
import type { Score } from '../score.ts';
import type { SystemPlace } from '../sheet/analyse.ts';

/** How many drawn systems are kept: two halves on the screen, the ones after them and the one before. */
const KEPT = 14;

interface Part {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** What is drawn again before the second row of a system: brace, clefs and key, without the words and the number over them. */
function headOf({ box, left, staves }: SystemPlace, width: number, start: number): Part[] {
  const [first] = staves;
  const last = staves.at(-1);
  if (first === undefined || last === undefined) return [];
  const { gap } = first;
  const edge = Math.min(start, Math.round((left - box.left + gap) * width));
  const part = (x: number, end: number, over: number): Part => {
    const y = Math.max(0, Math.round((first.y - over * gap - box.top) * width));
    const bottom = Math.round((Math.min(box.bottom, last.y + (4 + over) * last.gap) - box.top) * width);
    return { x, y, w: end - x, h: bottom - y };
  };
  // A clef reaches two spaces over its staff; the number of the bar stands there too, but further to the left.
  return [part(0, edge, 0.6), part(edge, start, 2)].filter(({ w, h }) => w > 0 && h > 0);
}

export class Strips {
  private readonly source: Source;
  private readonly score: Score;
  private readonly drawn = new Map<string, Promise<HTMLCanvasElement | null>>();
  /** One after the other: two pages drawn at once take longer than each in turn, and the first is the one waited for. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(source: Source, score: Score) {
    this.source = source;
    this.score = score;
  }

  /** A whole system as ink, with its page `width` device pixels wide. */
  private system(index: number, width: number): Promise<HTMLCanvasElement | null> {
    const key = `${String(index)}@${width.toFixed(1)}`;
    const known = this.drawn.get(key);
    if (known !== undefined) {
      this.drawn.delete(key);
      this.drawn.set(key, known);
      return known;
    }
    const drawing = this.last.then(() => this.draw(index, width));
    this.last = drawing.catch(() => undefined);
    this.drawn.set(key, drawing);
    for (const old of [...this.drawn.keys()].slice(0, Math.max(0, this.drawn.size - KEPT))) this.drawn.delete(old);
    return drawing;
  }

  private async draw(index: number, width: number): Promise<HTMLCanvasElement | null> {
    const system = this.score.systems[index];
    const page = system === undefined ? undefined : this.score.pages[system.page];
    if (system === undefined || page === undefined) return null;
    const { box, strange } = system.place;
    const context = await partOf(this.source, system.page, { box, width, lean: page.lean });
    const { canvas } = context;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.fillStyle = `rgb(${String(page.tone.paper)} ${String(page.tone.paper)} ${String(page.tone.paper)})`;
    for (const other of strange) {
      const left = (other.left - box.left) * width - 1;
      const top = (other.top - box.top) * width - 1;
      context.fillRect(left, top, (other.right - other.left) * width + 2, (other.bottom - other.top) * width + 2);
    }
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    toInk(image, page.tone);
    context.putImageData(image, 0, 0);
    return canvas;
  }

  /** A row on a canvas of its own, `ratio` device pixels a CSS pixel. */
  async row(row: Placed, ratio: number): Promise<HTMLCanvasElement> {
    const canvas = document.createElement('canvas');
    const width = row.scale * ratio;
    canvas.width = Math.max(1, Math.round((row.start + (row.to - row.from) * row.scale) * ratio));
    canvas.height = Math.max(1, Math.round(row.height * ratio));
    canvas.style.width = `${String(canvas.width / ratio)}px`;
    canvas.style.height = `${String(canvas.height / ratio)}px`;
    const strip = await this.system(row.system, width);
    const system = this.score.systems[row.system];
    const context = canvas.getContext('2d');
    if (strip === null || context === null || system === undefined) return canvas;
    const { box } = system.place;
    const start = Math.round(row.start * ratio);
    if (start > 0)
      for (const { x, y, w, h } of headOf(system.place, width, start)) context.drawImage(strip, x, y, w, h, x, y, w, h);
    const from = Math.round((row.from - box.left) * width);
    const wide = Math.min(canvas.width - start, strip.width - from);
    if (wide > 0) context.drawImage(strip, from, 0, wide, strip.height, start, 0, wide, strip.height);
    return canvas;
  }

  /** Lets go of everything drawn: the screen's size has changed. */
  forget(): void {
    this.drawn.clear();
  }

  close(): void {
    this.forget();
    this.source.close();
  }
}
