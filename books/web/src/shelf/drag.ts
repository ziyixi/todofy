/**
 * Moving books with one pointer: onto another one makes a folder, beside one changes the order. A finger holds first, so
 * that the page still scrolls under it.
 */
import { el } from '@ziyixi/ui-dom';
import { FOLDER } from './arrange.ts';

export type Drop = { readonly on: string } | { readonly before: string | null } | { readonly out: true };

const HOLD_MS = 320;
const MOVE_PX = 8;
const EDGE_PX = 70;
/** The middle of a tile takes what is dropped on it; its sides put it beside. */
const SIDE = 0.22;

interface Drag {
  readonly tile: HTMLElement;
  readonly id: string;
  readonly from: { readonly x: number; readonly y: number };
  readonly finger: boolean;
  x: number;
  y: number;
  ghost: HTMLElement | null;
  hold: ReturnType<typeof setTimeout> | undefined;
  drop: Drop | null;
}

/** Whether a tile of the grid is off its place now. */
export const lifted = (grid: HTMLElement): boolean => grid.querySelector('[data-lifted]') !== null;

const MARKS = ['data-onto', 'data-before', 'data-after'];

/** Where a point of the window would drop the tile. (The shelf may have drawn the lifted one anew: its ID tells it.) */
function dropAt({ x, y, id }: Drag, inFolder: boolean): { drop: Drop; mark: string; target: Element } | null {
  const under = document.elementFromPoint(x, y);
  const out = under?.closest('[data-out]') ?? null;
  if (out !== null) return { drop: { out: true }, mark: 'data-onto', target: out };
  const target = under?.closest<HTMLElement>('.tile') ?? null;
  const there = target?.dataset['id'] ?? '';
  if (target === null || there === id) return null;
  const { left, width } = target.getBoundingClientRect();
  const part = (x - left) / width;
  if (part > SIDE && part < 1 - SIDE && !id.startsWith(FOLDER) && !inFolder)
    return { drop: { on: there }, mark: 'data-onto', target };
  if (part < 0.5) return { drop: { before: there }, mark: 'data-before', target };
  const next = target.nextElementSibling;
  const before = next instanceof HTMLElement ? (next.dataset['id'] ?? null) : null;
  return { drop: { before }, mark: 'data-after', target };
}

/**
 * Lets the tiles of `grid` be dragged; `inFolder` says whether it shows the inside of a folder. `done` hears where a
 * lifted tile was put, null when nowhere.
 */
export function dragging(
  grid: HTMLElement,
  inFolder: () => boolean,
  done: (id: string, drop: Drop | null) => void,
): void {
  let drag: Drag | null = null;
  let rolling = 0;
  let quiet = 0;

  const clear = (): void => {
    for (const mark of MARKS) for (const node of document.querySelectorAll(`[${mark}]`)) node.removeAttribute(mark);
  };
  const follow = (): void => {
    if (drag?.ghost == null) return;
    const { ghost, x, y } = drag;
    ghost.style.transform = `translate(${String(x - ghost.offsetWidth / 2)}px,${String(y - ghost.offsetHeight / 2)}px) rotate(-2deg)`;
    clear();
    const found = dropAt(drag, inFolder());
    drag.drop = found?.drop ?? null;
    found?.target.setAttribute(found.mark, '');
  };
  const begin = (): void => {
    const picture = drag?.tile.querySelector('.cover, .stack');
    if (drag === null || picture == null) return;
    const ghost = el('div', { class: 'ghost', 'aria-hidden': 'true' }, picture.cloneNode(true));
    ghost.style.width = `${String(drag.tile.getBoundingClientRect().width * 0.8)}px`;
    document.body.append(ghost);
    drag.ghost = ghost;
    drag.tile.setAttribute('data-lifted', '');
    if (drag.finger) navigator.vibrate?.(12);
    follow();
  };
  /** Near the top or the bottom of the window the shelf scrolls along. */
  const roll = (): void => {
    cancelAnimationFrame(rolling);
    if (drag?.ghost == null) return;
    const below = drag.y - innerHeight + EDGE_PX;
    const by = drag.y < EDGE_PX ? drag.y - EDGE_PX : Math.max(0, below);
    if (by === 0) return;
    scrollBy(0, by / 6);
    follow();
    rolling = requestAnimationFrame(roll);
  };
  const end = (commit: boolean): void => {
    if (drag === null) return;
    const { ghost, hold, tile, id, drop } = drag;
    clearTimeout(hold);
    drag = null;
    clear();
    ghost?.remove();
    tile.removeAttribute('data-lifted');
    if (ghost === null) return;
    // The press that ends a drag opens nothing.
    quiet = performance.now();
    done(id, commit ? drop : null);
  };

  grid.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const tile = target?.closest<HTMLElement>('.tile') ?? null;
    if (tile === null || target?.closest('.tile-more') != null || event.button !== 0) return;
    const finger = event.pointerType !== 'mouse';
    const [x, y] = [event.clientX, event.clientY];
    drag = {
      tile,
      id: tile.dataset['id'] ?? '',
      from: { x, y },
      finger,
      x,
      y,
      ghost: null,
      hold: undefined,
      drop: null,
    };
    if (finger) drag.hold = setTimeout(begin, HOLD_MS);
  });
  addEventListener('pointermove', (event) => {
    if (drag === null) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    const far = Math.hypot(drag.x - drag.from.x, drag.y - drag.from.y) > MOVE_PX;
    if (drag.ghost !== null) {
      follow();
      roll();
    } else if (far && !drag.finger) begin();
    else if (far) end(false);
  });
  addEventListener('pointerup', () => end(true));
  addEventListener('pointercancel', () => end(false));
  grid.addEventListener(
    'touchmove',
    (event) => {
      if (drag?.ghost != null) event.preventDefault();
    },
    { passive: false },
  );
  grid.addEventListener('contextmenu', (event) => {
    if (drag !== null) event.preventDefault();
  });
  grid.addEventListener('dragstart', (event) => event.preventDefault());
  grid.addEventListener(
    'click',
    (event) => {
      if (performance.now() - quiet < 300) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true },
  );
}
