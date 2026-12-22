/** Draws made-up pages of music for tests, as grey pictures like the ones the reader is given. No real score is in here. */
import { CLEFS, FLAT, SHARP, type Picture, type Sign } from '../sheet/glyphs.ts';
import type { Grey } from '../sheet/ink.ts';

/** The staves of a system by the heights of their first lines, and where they begin and end. */
export interface Lines {
  readonly tops: readonly number[];
  readonly left: number;
  readonly right: number;
}

/** Which way a note's stem goes; a whole note has none. */
export type Stem = 'up' | 'down' | 'none';

export class Page {
  readonly w: number;
  readonly h: number;
  /** From one staff line to the next. */
  readonly gap = 14;
  readonly data: Uint8Array;

  constructor(h = 800, w = 1100) {
    this.w = w;
    this.h = h;
    this.data = new Uint8Array(w * h).fill(255);
  }

  get grey(): Grey {
    return { data: this.data, w: this.w, h: this.h };
  }

  /** Fills a rectangle, by default with ink. */
  fill(left: number, top: number, right: number, bottom: number, grey = 0): this {
    for (let y = Math.max(0, Math.round(top)); y < Math.min(this.h, Math.round(bottom)); y++)
      this.data.fill(
        grey,
        y * this.w + Math.max(0, Math.round(left)),
        y * this.w + Math.min(this.w, Math.round(right)),
      );
    return this;
  }

  /** A filled oval: a note's head, a dot. `across` and `down` are half its size. */
  oval(x: number, y: number, across: number, down: number): this {
    for (let row = Math.ceil(y - down); row <= y + down; row++) {
      const half = across * Math.sqrt(Math.max(0, 1 - ((row - y) / down) ** 2));
      this.fill(x - half, row, x + half, row + 1);
    }
    return this;
  }

  /** A stroke that rises or falls by little: a slur's piece, a hairpin, a beam. */
  stroke(x1: number, y1: number, x2: number, y2: number, thick = 2): this {
    for (let x = Math.round(x1); x < x2; x++) {
      const y = y1 + ((y2 - y1) * (x - x1)) / (x2 - x1);
      this.fill(x, y - thick / 2, x + 1, y + thick / 2);
    }
    return this;
  }

  staff(top: number, left = 80, right = this.w - 60): Lines {
    for (let line = 0; line < 5; line++) this.fill(left, top + line * this.gap, right, top + line * this.gap + 2);
    return { tops: [top], left, right };
  }

  /** Two staves under each other, joined by a line at their left end, a clef on each. */
  grand(top: number, { joined = true, left = 80, right = this.w - 60 } = {}): Lines {
    const lower = top + 11 * this.gap;
    this.staff(top, left, right);
    this.staff(lower, left, right);
    if (joined) this.fill(left, top, left + 2, lower + 4 * this.gap + 2);
    for (const each of [top, lower]) this.clef(left + 1.8 * this.gap, each);
    return { tops: [top, lower], left, right };
  }

  /** The brace before a system, its tip in the middle. */
  brace({ tops, left }: Lines): this {
    const top = tops[0] ?? 0;
    const bottom = (tops.at(-1) ?? 0) + 4 * this.gap;
    for (let y = top; y < bottom; y++) {
      const away = Math.abs((2 * (y - top)) / (bottom - top) - 1);
      const x = left - 6 - 16 * (1 - away) ** 1.5;
      this.fill(x - 2, y, x + 2, y + 1);
    }
    return this;
  }

  /** A sign from its picture in squares a quarter of a space wide, `size` of them to one of its own; `x`, `y` top left. */
  private picture({ rows }: Picture, x: number, y: number, size: number): void {
    const unit = (this.gap / 4) * size;
    const at = (row: number, col: number): number => Number(rows[row]?.[col] ?? 0) || 0;
    for (let down = 0; down < rows.length * unit; down++)
      for (let right = 0; right < (rows[0]?.length ?? 0) * unit; right++) {
        const [row, col] = [(down + 0.5) / unit - 0.5, (right + 0.5) / unit - 0.5];
        const [r, c] = [Math.floor(row), Math.floor(col)];
        const upper = at(r, c) * (c + 1 - col) + at(r, c + 1) * (col - c);
        const lower = at(r + 1, c) * (c + 1 - col) + at(r + 1, c + 1) * (col - c);
        if (upper * (r + 1 - row) + lower * (row - r) > 4) this.fill(x + right, y + down, x + right + 1, y + down + 1);
      }
  }

  /** A treble or a bass clef as it is printed; one that changes another is smaller. */
  sign(sign: Sign, x: number, top: number, size = 1): this {
    const picture = CLEFS[0]?.[sign];
    // Its height is kept at the line it names.
    const line = sign === 'G' ? 12 : 4;
    if (picture !== undefined)
      this.picture(picture, x, top + 1 + ((line + (picture.from - line) * size) * this.gap) / 4, size);
    return this;
  }

  /** A key of so many sharps, or flats below zero, from `x` on, behind a clef. */
  key(count: number, x: number, top: number, sign: Sign): this {
    const picture = count > 0 ? SHARP : FLAT;
    const places = count > 0 ? [0, 3, -1, 2, 5, 1, 4] : [4, 1, 5, 2, 6, 3, 7];
    places.slice(0, Math.abs(count)).forEach((place, k) => {
      const y = top + 1 + ((place + (sign === 'F' ? 2 : 0)) * this.gap) / 2;
      this.picture(picture, x + k * this.gap, y + (picture.from * this.gap) / 4, 1);
    });
    return this;
  }

  /** Something as tall as a clef and as wide as two notes, with paper inside, that is like no clef. */
  clef(x: number, top: number): this {
    const { gap } = this;
    this.fill(x - 1, top - gap, x + 2, top + 5 * gap);
    this.oval(x, top + 3 * gap, gap, gap * 0.8).oval(x + 0.3 * gap, top + 0.4 * gap, gap * 0.6, gap);
    return this;
  }

  /** A barline through the staves; `apart` leaves the space between them free, as old engravings do. */
  bar(x: number, { tops }: Lines, { thick = 2, apart = false } = {}): this {
    const last = tops.at(-1) ?? 0;
    if (apart) for (const top of tops) this.fill(x, top, x + thick, top + 4 * this.gap + 2);
    else this.fill(x, tops[0] ?? 0, x + thick, last + 4 * this.gap + 2);
    return this;
  }

  /**
   * A repeat sign's thin and thick line and its dots: 1 opens a repeat, -1 closes one. `x` is where the bars part;
   * old prints put a dot in each of the four spaces.
   */
  repeat(x: number, lines: Lines, side: 1 | -1, dots: readonly number[] = [1.5, 2.5]): this {
    const { gap } = this;
    this.bar(side > 0 ? x : x - 6, lines, { thick: 6 }).bar(x + side * 10, lines);
    for (const top of lines.tops)
      for (const line of dots) this.oval(x + side * 17 + 1, top + line * gap + 1, gap * 0.22, gap * 0.22);
    return this;
  }

  /** The bracket over a first or second ending: its line, the hook it begins with, and its number. */
  bracket(from: number, to: number, staff: number, { hook = 2, closed = false } = {}): this {
    const { gap } = this;
    const y = staff - 5 * gap;
    this.fill(from, y, to, y + 2).fill(from, y, from + 2, y + hook * gap);
    if (closed) this.fill(to - 2, y, to, y + hook * gap);
    return this.fill(from + 0.8 * gap, y + 0.6 * gap, from + gap, y + 1.6 * gap);
  }

  /** An arch over `from` to `to`, its ends at `y`: a slur. */
  slur(from: number, to: number, y: number, high: number): this {
    const half = (to - from) / 2;
    for (let x = Math.round(from); x < to; x++) {
      const at = y - high * Math.sqrt(Math.max(0, 1 - ((x - from - half) / half) ** 2));
      const next = y - high * Math.sqrt(Math.max(0, 1 - ((x + 1 - from - half) / half) ** 2));
      this.fill(x, Math.min(at, next), x + 1, Math.max(at, next) + 2);
    }
    return this;
  }

  /** A note `place` half spaces under the first line; its stem is three and a half spaces long. */
  note(x: number, top: number, place: number, stem: Stem = 'up'): this {
    const { gap } = this;
    const y = top + (place * gap) / 2 + 1;
    this.oval(x, y, gap * 0.62, gap * 0.45);
    if (stem === 'up') this.fill(x + 0.62 * gap - 2, y - 3.5 * gap, x + 0.62 * gap, y);
    if (stem === 'down') this.fill(x - 0.62 * gap, y, x - 0.62 * gap + 2, y + 3.5 * gap);
    for (let line = -2; line > place - 1; line -= 2) this.ledger(x, top, line);
    for (let line = 10; line < place + 1; line += 2) this.ledger(x, top, line);
    return this;
  }

  private ledger(x: number, top: number, place: number): void {
    const y = top + (place * this.gap) / 2;
    this.fill(x - this.gap, y, x + this.gap, y + 2);
  }

  /** Notes between `from` and `to` on every staff of a system, never two of a system under each other. */
  notes(lines: Lines, from: number, to: number): this {
    const { gap } = this;
    lines.tops.forEach((top, staff) => {
      for (let x = from + (1.5 + staff) * gap, k = 0; x < to - gap; x += 3.7 * gap, k++)
        this.note(x, top, 2 + ((k * 3 + staff) % 5), k % 2 === 0 ? 'up' : 'down');
    });
    return this;
  }

  /** A quarter rest: a thin stroke down the middle of the staff. */
  rest(x: number, top: number): this {
    const { gap } = this;
    this.fill(x, top + 0.8 * gap, x + 3, top + 3.2 * gap);
    return this.oval(x, top + 3 * gap, gap * 0.4, gap * 0.2).oval(x + 2, top + gap, gap * 0.35, gap * 0.2);
  }

  /** Letters between two heights: uprights and bows, each on its own. */
  word(x: number, y: number, letters: number, size = 14): this {
    for (let k = 0; k < letters; k++) {
      const left = x + k * size * 0.8;
      this.fill(left, y, left + size * 0.16, y + size);
      this.stroke(left, y + size * (k % 2 === 0 ? 0.15 : 0.6), left + size * 0.55, y + size * 0.4, size * 0.16);
    }
    return this;
  }

  /** The same page as it lies askew under a scanner: it falls by `slope` to the right. */
  leaning(slope: number): Page {
    const page = new Page(this.h, this.w);
    for (let y = 0; y < this.h; y++)
      for (let x = 0; x < this.w; x++) {
        const row = Math.round(y - slope * (x - this.w / 2));
        const col = Math.round(x + slope * (y - this.h / 2));
        if (row >= 0 && row < this.h && col >= 0 && col < this.w)
          page.data[y * this.w + x] = this.data[row * this.w + col] ?? 255;
      }
    return page;
  }

  /**
   * The same page as a photograph has it. It bends down by `bow` points in the middle, or up below zero, and by `more`
   * more at its foot and less at its head; seen from below it is larger at its foot, wider there by `aslant` of its
   * width than at its head.
   */
  photographed({ bow = 0, more = 0, aslant = 0 }): Page {
    const page = new Page(this.h, this.w);
    for (let y = 0; y < this.h; y++) {
      const deep = y / this.h - 0.5;
      const wide = 1 + aslant * deep;
      for (let x = 0; x < this.w; x++) {
        const flat = y - (bow + 2 * more * deep) * Math.sin((Math.PI * x) / this.w);
        const row = Math.round(this.h / 2 + (flat - this.h / 2) / wide);
        const col = Math.round(this.w / 2 + (x - this.w / 2) / wide);
        if (row >= 0 && row < this.h && col >= 0 && col < this.w)
          page.data[y * this.w + x] = this.data[row * this.w + col] ?? 255;
      }
    }
    return page;
  }

  /**
   * This page and `right` side by side on one picture, `right` lower by so many points, as an open book is scanned. A
   * `shadow` lies in the fold, black for so many points and grey for as many on both sides.
   */
  beside(right: Page, { lower = 0, shadow = 0 } = {}): Page {
    const page = new Page(Math.max(this.h, right.h + lower), this.w + right.w);
    for (let y = 0; y < this.h; y++) page.data.set(this.data.subarray(y * this.w, (y + 1) * this.w), y * page.w);
    for (let y = 0; y < right.h; y++)
      page.data.set(right.data.subarray(y * right.w, (y + 1) * right.w), (y + lower) * page.w + this.w);
    for (let y = 0; y < page.h; y++)
      for (let x = this.w - 1.5 * shadow; x < this.w + 1.5 * shadow; x++) {
        const light = Math.max(0, Math.abs(x - this.w) / shadow - 0.5);
        page.data[y * page.w + x] = (page.data[y * page.w + x] ?? 255) * light;
      }
    return page;
  }

  /** The columns of a picture from one to another: a photograph shows a strip of the page beside it, or cuts one off. */
  part(from: number, to: number): Page {
    const page = new Page(this.h, to - from);
    for (let y = 0; y < this.h; y++) page.data.set(this.data.subarray(y * this.w + from, y * this.w + to), y * page.w);
    return page;
  }

  /** The same page where only a share of the light falls, from 0 to 1; its ink is not quite black. */
  under(light: (x: number, y: number) => number): Page {
    const page = new Page(this.h, this.w);
    for (let y = 0; y < this.h; y++)
      for (let x = 0; x < this.w; x++)
        page.data[y * this.w + x] = (30 + 0.8 * (this.data[y * this.w + x] ?? 255)) * light(x, y);
    return page;
  }

  /** The same page on grey paper that darkens towards one side, its ink no longer black. */
  shaded(): Page {
    const page = new Page(this.h, this.w);
    for (let i = 0; i < page.data.length; i++) {
      const paper = 235 - (110 * (i % this.w)) / this.w;
      page.data[i] = Math.round(paper * (0.45 + (0.55 * (this.data[i] ?? 255)) / 255));
    }
    return page;
  }
}
