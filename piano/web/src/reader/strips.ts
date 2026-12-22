/** Draws the rows of a layout from the piece's own pages, exactly as large as the screen shows them. */
import { toInk } from '../paper/clean.ts';
import { partOf, type Source } from '../paper/source.ts';
import type { Placed } from '../layout.ts';
import type { Box } from '../sheet/systems.ts';
import { movementOf, type Score } from '../score.ts';
import type { StaffPlace, SystemPlace } from '../sheet/analyse.ts';
import { headsBefore } from '../sheet/before.ts';

/** How many drawn systems are kept: two halves on the screen, the ones after them and the one before. */
const KEPT = 14;

interface Part {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** The clef and the key of one staff, with the height of the staff's middle line and the distance to the next. */
interface Signs extends Part {
  readonly line: number;
  readonly gap: number;
}

/** How strongly a clef and a key are drawn that may not hold any more. */
const PALE = 0.35;

/** How far the lowest clefs reach under a staff's first line, in spaces. */
const UNDER = 6.3;
/** Staves whose sizes differ by less are as large as each other: their measure is no finer, and drawn anew lines blur. */
const SAME = 0.05;

/** How high the first line of a staff lies at a place across the page. */
function heightAt({ y, bend }: StaffPlace, x: number): number {
  const [first] = bend ?? [];
  if (bend === undefined || first === undefined) return y;
  let [left, high] = first;
  for (const [right, low] of bend) {
    if (right >= x) return right > left ? high + ((low - high) * (Math.max(x, left) - left)) / (right - left) : low;
    [left, high] = [right, low];
  }
  return high;
}

/** Where the clefs of a system begin, just before the first of them, in shares of the page's width. */
function edgeOf({ clefs = [], left, head, staves }: SystemPlace): number {
  const gap = staves[0]?.gap ?? 0;
  const firsts = staves.flatMap((_, staff) => clefs.find((clef) => clef.staff === staff) ?? []);
  const known = firsts.filter(({ sign }) => sign !== null).map(({ x }) => x);
  // The line before the staves is some points wide, and a brace can count as their beginning.
  const edge = Math.max(left + 0.3 * gap, known.length === 0 ? left + gap : Math.min(...known));
  // Without a head the row begins at once: ink is clear beside it, and what is drawn twice would show through.
  return Math.min(edge, head);
}

/**
 * What stands before the clefs, brace and line, without the words and the number over them; a clef may reach there.
 * On a page that bends it sinks to where the staves lie at `x`.
 */
function braceOf(place: SystemPlace, width: number, x: number): Part & { readonly sink: number } {
  const { box, staves } = place;
  const [first] = staves;
  const last = staves.at(-1);
  if (first === undefined || last === undefined) return { x: 0, y: 0, w: 0, h: 0, sink: 0 };
  const edge = edgeOf(place);
  const [high, low] = [heightAt(first, edge), heightAt(last, edge)];
  const y = Math.max(0, Math.round((high - 0.6 * first.gap - box.top) * width));
  const bottom = Math.round((Math.min(box.bottom, low + UNDER * last.gap) - box.top) * width);
  const sink = Math.round(((heightAt(first, x) - high + heightAt(last, x) - low) / 2) * width);
  return { x: 0, y, w: Math.round((edge - box.left) * width), h: bottom - y, sink };
}

/**
 * A clef reaches two spaces over its staff and a little more under it, but never half way to the next staff. `at` is
 * where the staff's height counts, on a page that bends: at the clef itself, or where the row goes on behind it.
 */
function signsOf(place: SystemPlace, index: number, width: number, at = edgeOf(place)): Signs | undefined {
  const { box, staves, head } = place;
  const staff = staves[index];
  if (staff === undefined) return undefined;
  const { gap } = staff;
  const y = heightAt(staff, at);
  const [above, below] = [staves[index - 1], staves[index + 1]];
  const over = above === undefined ? 0 : (heightAt(above, at) + 4 * above.gap + y) / 2;
  const under = below === undefined ? Infinity : (y + 4 * gap + heightAt(below, at)) / 2;
  const top = Math.max(box.top, y - 2 * gap, over);
  const bottom = Math.min(box.bottom, y + UNDER * gap, under);
  const x = Math.round((edgeOf(place) - box.left) * width);
  const row = Math.round((top - box.top) * width);
  return {
    x,
    y: row,
    w: Math.round((head - box.left) * width) - x,
    h: Math.round((bottom - box.top) * width) - row,
    line: (y + 2 * gap - box.top) * width,
    gap: gap * width,
  };
}

/** Draws a staff's signs before a row where those of `room` stood, as large as that staff is. */
function lay(
  context: CanvasRenderingContext2D,
  strip: HTMLCanvasElement,
  { x, y, w, h, line, gap }: Signs,
  room: Signs,
): void {
  if (w <= 0 || h <= 0 || room.w <= 0) return;
  const size = Math.abs(room.gap / gap - 1) < SAME ? 1 : room.gap / gap;
  const top = Math.round(room.line - (line - y) * size);
  const wide = Math.min(room.w, Math.round(w * size));
  const high = Math.round(h * size);
  context.drawImage(strip, x, y, w, h, room.x, top, wide, high);
  // Where they are narrower only the staff's lines go on to the first bar.
  if (wide < room.w) context.drawImage(strip, x + w - 1, y, 1, h, room.x + wide, top, room.w - wide, high);
}

export class Strips {
  private readonly source: Source;
  private readonly score: Score;
  private readonly places: readonly SystemPlace[];
  private readonly drawn = new Map<string, Promise<HTMLCanvasElement | null>>();
  /** One after the other: two pages drawn at once take longer than each in turn, and the first is the one waited for. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(source: Source, score: Score) {
    this.source = source;
    this.score = score;
    this.places = score.systems.map(({ place }) => place);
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
    const system = this.score.systems[index];
    const drawing = this.inTurn(async () =>
      system === undefined ? null : this.draw(system.page, system.place.box, width, system.place.strange),
    );
    this.drawn.set(key, drawing);
    for (const old of [...this.drawn.keys()].slice(0, Math.max(0, this.drawn.size - KEPT))) this.drawn.delete(old);
    return drawing;
  }

  /** A whole page as ink, `width` device pixels wide. */
  page(index: number, width: number): Promise<HTMLCanvasElement | null> {
    const bottom = this.score.pages[index]?.ratio ?? 1;
    return this.inTurn(() => this.draw(index, { left: 0, top: 0, right: 1, bottom }, width));
  }

  private inTurn<T>(draw: () => Promise<T>): Promise<T> {
    const drawing = this.last.then(draw);
    this.last = drawing.catch(() => undefined);
    return drawing;
  }

  /** A part of a page as ink, with what is `strange` to it taken away. */
  private async draw(
    index: number,
    box: Box,
    width: number,
    strange: readonly Box[] = [],
  ): Promise<HTMLCanvasElement | null> {
    const page = this.score.pages[index];
    if (page === undefined) return null;
    const context = await partOf(this.source, index, { box, width, pose: page });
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
    const start = Math.round(row.start * ratio);
    const [, end] = movementOf(this.score, row.first);
    const after = (this.score.bars[end]?.system ?? this.places.length) + 1;
    const copied = start > 0 ? headsBefore(this.places, row.system, row.from, after) : [];
    // All asked for at once: a system that another row waits for is drawn after those this one needs.
    const [strip = null, ...others] = await Promise.all(
      [row.system, ...copied.map(({ system }) => system)].map((system) => this.system(system, width)),
    );
    const place = this.places[row.system];
    const context = canvas.getContext('2d');
    if (strip === null || context === null || place === undefined) return canvas;
    const { box } = place;
    if (start > 0) {
      const { x, y, w, h, sink } = braceOf(place, width, row.from);
      if (w > 0 && h > 0) context.drawImage(strip, x, y, w, h, x, y + sink, w, h);
      copied.forEach(({ system, staff, sure }, index) => {
        const [source, drawn] = [this.places[system], others[index] ?? null];
        const room = signsOf(place, index, width, row.from);
        const signs = source === undefined ? undefined : signsOf(source, staff, width);
        if (drawn === null || room === undefined || signs === undefined) return;
        context.globalAlpha = sure ? 1 : PALE;
        lay(context, drawn, signs, room);
        context.globalAlpha = 1;
      });
    }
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
