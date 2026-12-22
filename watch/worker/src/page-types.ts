/**
 * What the Worker (browser.ts) and the program it runs inside a rendered page (../page/) say to each other. Types only:
 * the program is built apart from the Worker, with the browser's types.
 */

export type BlockKind = 'text' | 'number' | 'date' | 'picture';

/** Left, top, width and height in CSS pixels, from the page's top left corner. */
export type Rect = readonly [number, number, number, number];

/** A short text beside a block (`raw`), without its digits (`t`), and how many levels out it was found (`d`). */
export interface Label {
  readonly t: string;
  readonly raw: string;
  readonly d: number;
}

/**
 * What tells a block from the others of its page, so that it is found again after a redesign: the texts beside it, its
 * own text, the heading above it, and how it looks and where. Stored as JSON with the watch.
 */
export interface Fingerprint {
  readonly v: 1;
  readonly kind: BlockKind;
  readonly tag: string;
  /** Its id and classes, but for those a build made up. */
  readonly id: string;
  readonly cls: readonly string[];
  readonly text: string;
  /** The text without its digits. */
  readonly shape: string;
  readonly labels: readonly Label[];
  readonly head: string;
  /** What it calls itself: its heading or first part (a row's first cell), or how its text opens. */
  readonly name: string;
  /** The text of the next element of its list: what stands in its place when it is taken out. */
  readonly next: string;
  /** Font size in pixels, width as a share of the viewport's, height in pixels, and its middle as shares of the page. */
  readonly fs: number;
  readonly w: number;
  readonly h: number;
  readonly x: number;
  readonly y: number;
}

/** One block the owner may pick. */
export interface PageBlock {
  readonly rect: Rect;
  /** The index of the block around it, or null. */
  readonly parent: number | null;
  readonly kind: BlockKind;
  readonly text: string;
  readonly selector: string;
  readonly print: Fingerprint;
}

/** Every block of a page, in document order. */
export interface PageBlocks {
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly blocks: readonly PageBlock[];
  /** Blocks beyond the limits were left out. */
  readonly truncated: boolean;
  /** Where a block that was asked for is now: the block, the likeliest ones when it is not sure, or none. */
  readonly found: readonly number[];
  readonly how: FoundHow | null;
}

/**
 * How a block was found again: at its own selector, by its fingerprint, not surely (`ask`: some blocks are like it), or
 * not at all.
 */
export type FoundHow = 'selector' | 'matched' | 'ask' | 'lost';

export interface FoundBlock {
  readonly how: FoundHow;
  /** The block as it is now, when it was found surely. */
  readonly block: Omit<PageBlock, 'parent'> | null;
}

/** How a picture differs from others, in percent of the part that stands still; `moving` is the share that does not. */
export interface PictureDifference {
  readonly moving: number;
  readonly differs: readonly number[];
}

/** What the program answers to, as the global `watchPage` of its isolated world. */
export interface PageProgram {
  /** Waits until the page stops changing (at most `settleMs`) and scrolls it through once, for what loads late. */
  prepare(options: { readonly settleMs: number; readonly maxHeight: number }): Promise<void>;
  /** Lists the page's blocks, and where the block `find` is among them. */
  list(options: {
    readonly maxHeight: number;
    readonly maxBlocks: number;
    readonly find: { readonly print: Fingerprint; readonly selector: string } | null;
  }): PageBlocks;
  /** Finds a block again (retrying for `limitMs` while the page still loads) and marks it for the extraction. */
  find(print: Fingerprint, selector: string, limitMs: number): Promise<FoundBlock>;
  /** Compares a picture (two shots a moment apart, so that what moves by itself shows) with others; JPEGs as base64. */
  compare(now: readonly [string, string], before: readonly string[]): Promise<PictureDifference>;
}
