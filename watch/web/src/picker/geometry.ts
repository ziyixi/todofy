/**
 * Where the pointer, the glass and the crops are on a captured page: CSS pixels of the page from its top left corner.
 * Pure functions; glass.ts and crop.ts draw them.
 */
import { BlockSource_Kind, type BlockSource } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { CapturePageResponse } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';

export type Kind = 'number' | 'date' | 'text' | 'picture';

/** Left, top, width and height. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface Block extends Box {
  /** The index of the block around it. */
  readonly parent: number | null;
  readonly kind: Kind;
  readonly text: string;
  readonly title: string;
  /** What a watch of this block sends back to the Worker. */
  readonly source: BlockSource;
}

/** A captured page: its picture and the blocks on it. */
export interface Shot {
  readonly image: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly blocks: readonly Block[];
  readonly likely: readonly number[];
  /** Where the watch's own block is now, when one was asked for. */
  readonly found: readonly number[];
  readonly sure: boolean;
  readonly truncated: boolean;
}

/** Left, top, right and bottom of the glass. */
export type Edges = readonly [number, number, number, number];
export type Point = readonly [number, number];

const KINDS: Readonly<Partial<Record<BlockSource_Kind, Kind>>> = {
  [BlockSource_Kind.NUMBER]: 'number',
  [BlockSource_Kind.DATE]: 'date',
  [BlockSource_Kind.PICTURE]: 'picture',
};

export const kindOf = (source: Pick<BlockSource, 'kind'>): Kind => KINDS[source.kind] ?? 'text';

export function shotOf(page: CapturePageResponse): Shot {
  const { title, width, height, truncated, likelyBlocks: likely, foundBlocks: found, blockFound: sure } = page;
  const blocks = page.blocks.flatMap(({ source, parent, ...block }): Block[] =>
    source === undefined
      ? []
      : [
          {
            left: block.left,
            top: block.top,
            width: block.width,
            height: block.height,
            parent: parent ?? null,
            kind: kindOf(source),
            text: source.text,
            title: block.title,
            source,
          },
        ],
  );
  const image = `data:image/jpeg;base64,${page.jpegBase64}`;
  return { image, title, width, height, blocks, likely, found, sure, truncated };
}

export function blockAt({ blocks }: Shot, index: number): Block {
  const block = blocks[index];
  if (block === undefined) throw new RangeError(`no block ${String(index)}`);
  return block;
}

/** Whether a block can be aimed at: one that is most of the page is its frame, not a part of it. */
export function selectable({ width, height }: Shot, block: Box): boolean {
  return block.width * block.height < width * height * 0.42 && block.height < height * 0.8;
}

/** The smallest selectable block at a point, or -1. */
export function hit(shot: Shot, [x, y]: Point): number {
  let found = -1;
  let area = Infinity;
  shot.blocks.forEach((block, index) => {
    const { left, top, width, height } = block;
    const inside = x >= left - 2 && x <= left + width + 2 && y >= top - 2 && y <= top + height + 2;
    if (inside && width * height < area && selectable(shot, block)) [found, area] = [index, width * height];
  });
  return found;
}

/** Whether block `outer` is around block `inner`. */
export function isAround(shot: Shot, outer: number, inner: number): boolean {
  let up = blockAt(shot, inner).parent;
  while (up !== null && up !== outer) up = blockAt(shot, up).parent;
  return up !== null;
}

/** The next larger block that can be picked, or -1. */
export function larger(shot: Shot, index: number): number {
  let up = blockAt(shot, index).parent;
  while (up !== null && !selectable(shot, blockAt(shot, up))) up = blockAt(shot, up).parent;
  return up ?? -1;
}

/** The glass around a block: some room beside it, never smaller than a finger's, never off the page. */
export function glassOf(shot: Shot, index: number): Edges {
  const { left, top, width, height } = blockAt(shot, index);
  const [roomX, roomY] = height > 90 ? [12, 12] : [19, 14];
  const x = Math.max(roomX, (56 - width) / 2);
  const y = Math.max(roomY, (42 - height) / 2);
  return [
    Math.max(3, left - x),
    Math.max(3, top - y),
    Math.min(shot.width - 3, left + width + x),
    Math.min(shot.height - 3, top + height + y),
  ];
}

/**
 * The block the glass is over for a pointer now over block `next`: while the pointer is still in the glass, leaving the
 * few letters under it for the block around them moves nothing.
 */
export function stay(shot: Shot, at: number, next: number, [x, y]: Point): number {
  if (at < 0 || next === at) return next;
  const [left, top, right, bottom] = glassOf(shot, at);
  if (x < left || x > right || y < top || y > bottom) return next;
  return next < 0 || isAround(shot, next, at) ? at : next;
}

/** One edge of the glass on its spring. */
export interface Edge {
  readonly at: number;
  readonly speed: number;
}

/** The leading edges are quicker than the ones behind, so that the glass stretches on its way and settles. */
const STIFF = { leads: 560, follows: 250 } as const;
const DAMPING = 1.6;

/** The edges `seconds` later, on their way to `target`. */
export function spring(edges: readonly Edge[], target: Edges, seconds: number): Edge[] {
  const goal = (index: number) => target[index] ?? 0;
  const place = (index: number) => edges[index]?.at ?? 0;
  const across = goal(0) + goal(2) - place(0) - place(2);
  const down = goal(1) + goal(3) - place(1) - place(3);
  const leads = [across < 0, down < 0, across > 0, down > 0];
  const half = seconds / 2;
  return edges.map(({ at, speed }, index) => {
    const stiff = leads[index] === true ? STIFF.leads : STIFF.follows;
    let [x, v] = [at, speed];
    for (let step = 0; step < 2; step += 1) {
      v += ((goal(index) - x) * stiff - v * DAMPING * Math.sqrt(stiff)) * half;
      x += v * half;
    }
    const rests = Math.abs(goal(index) - x) + Math.abs(v) * 0.02 <= 0.15;
    return rests ? { at: goal(index), speed: 0 } : { at: x, speed: v };
  });
}

/** How a crop of `width` × `height` pixels shows a block: the scale, and the page's corner relative to the crop's. */
export interface Placing {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export function placing(
  shot: Pick<Shot, 'width' | 'height'>,
  block: Box,
  [width, height]: readonly [number, number],
  { room, most }: { readonly room: number; readonly most: number },
): Placing {
  const fits = Math.min(width / (block.width + 2 * room), height / (block.height + 2 * room), most);
  const scale = Math.max(width / shot.width, height / shot.height, fits);
  const middle = (start: number, length: number, box: number, page: number) =>
    Math.min(0, Math.max(box - page * scale, box / 2 - (start + length / 2) * scale));
  return {
    scale,
    x: middle(block.left, block.width, width, shot.width),
    y: middle(block.top, block.height, height, shot.height),
  };
}
