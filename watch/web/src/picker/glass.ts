/**
 * The page's picture with a piece of glass on it that goes to the block under the pointer (../../../docs/design.md §9).
 * Nothing of the watched page runs here: there is one picture and a list of places. The pointer itself always stays
 * visible. A mouse aims by moving and picks by clicking; a finger's first tap aims, and its second, or 盯它, picks.
 *
 * The glass shows the same picture three times: a little larger in the middle, and two rims that look some pixels
 * further out, as an edge bends light. That needs no filter a browser may lack.
 */
import { draw } from '@ziyixi/ui-charts';
import { el, fill, kitButton } from '@ziyixi/ui-dom';
import { KIND_WORDS } from './conditions.ts';
import {
  blockAt,
  glassOf,
  hit,
  isAround,
  selectable,
  spring,
  stay,
  type Edge,
  type Kind,
  type Point,
  type Shot,
} from './geometry.ts';

/** The pointer passes the gaps between blocks: the glass waits so long before it lets go. */
const LEAVE_MS = 150;
/** How many pixels further out each rim looks. */
const RIMS = [10, 26] as const;
/** Between the tag and the edge of what is seen. */
const TAG_GAP = 6;

/** How to aim, in words: a finger does not hover. */
export const howToPick = () =>
  window.matchMedia('(hover: none)').matches
    ? '在网页上点一下，那一块就亮起来；再点“盯它”，就开始盯。'
    : '鼠标移到网页上，哪一块亮起来，点一下就盯它。';

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const px = (value: number) => `${String(value)}px`;

/** The thin outlines of every block, seen only around the pointer. */
function outlines(shot: Shot, parent: Element): SVGElement {
  const all = draw(parent, 'svg', {
    class: 'glass-outlines',
    viewBox: `0 0 ${String(shot.width)} ${String(shot.height)}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
  });
  for (const { left, top, width, height } of shot.blocks.filter((block) => selectable(shot, block))) {
    draw(all, 'rect', { x: left - 3, y: top - 3, width: width + 6, height: height + 6, rx: 6 });
  }
  return all;
}

export interface Pin {
  readonly index: number;
  readonly kind: Kind;
}

export class Glass {
  readonly element: HTMLElement;
  private readonly shot: Shot;
  private readonly onPick: (index: number, from: DOMRect) => void;
  private readonly lens = el('div', { class: 'glass-lens' });
  private readonly layers = ['glass-middle', 'glass-rim', 'glass-rim outer'].map((name) => el('div', { class: name }));
  private readonly halo: SVGElement;
  private readonly tag = el('div', { class: 'glass-tag' });
  private readonly pinned = el('div', {});
  private edges: Edge[] | null = null;
  private at = -1;
  private pointer: Point = [0, 0];
  private leaving: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private last = 0;

  constructor(shot: Shot, alt: string, onPick: (index: number, from: DOMRect) => void) {
    this.shot = shot;
    this.onPick = onPick;
    const image = el('img', { src: shot.image, alt, draggable: 'false' });
    image.width = shot.width;
    image.height = shot.height;
    for (const layer of this.layers) layer.style.backgroundImage = `url(${shot.image})`;
    const wave = el('div', { class: 'glass-wave' }, el('i', {}));
    this.lens.append(...this.layers, el('div', { class: 'glass-shine' }), el('div', { class: 'glass-edge' }), wave);
    this.element = el('div', { class: 'glass' }, image, el('div', { class: 'glass-shade' }));
    this.halo = outlines(shot, this.element);
    this.element.append(this.lens, this.pinned, this.tag);
    this.listen();
    new ResizeObserver(() => this.draw()).observe(this.element);
  }

  /** Numbered rings on the blocks picked so far. */
  pins(pins: readonly Pin[]): void {
    const percent = (value: number, of: number) => `${String((value / of) * 100)}%`;
    const { width, height } = this.shot;
    this.pinned.replaceChildren(
      ...pins.map(({ index, kind }, order) => {
        const block = blockAt(this.shot, index);
        const pin = el('div', { class: `glass-pin kind-${kind}` }, el('b', {}, String(order + 1)));
        Object.assign(pin.style, {
          left: percent(block.left - 6, width),
          top: percent(block.top - 6, height),
          width: percent(block.width + 12, width),
          height: percent(block.height + 12, height),
        });
        return pin;
      }),
    );
  }

  /** Puts the glass on a block (-1: takes it away). */
  aim(index: number): void {
    clearTimeout(this.leaving);
    this.element.classList.toggle('on', index >= 0);
    if (index < 0) {
      this.at = -1;
      return;
    }
    if (index !== this.at) {
      this.at = index;
      this.label(index);
      this.edges ??= glassOf(this.shot, index).map((at) => ({ at, speed: 0 }));
    }
    this.run();
  }

  /** Puts the glass on a block and, where it is out of sight, brings it to the middle. */
  show(index: number): void {
    const view = this.element.parentElement;
    const { left, top, width, height } = blockAt(this.shot, index);
    this.pointer = [left + width / 2, top + height / 2];
    this.aim(index);
    if (view === null) return;
    const [x, y] = this.pointer.map((at) => at * this.scale) as [number, number];
    const seen = (at: number, from: number, length: number) => at > from + 40 && at < from + length - 40;
    if (seen(x, view.scrollLeft, view.clientWidth) && seen(y, view.scrollTop, view.clientHeight)) return;
    const behavior = calm() ? 'auto' : 'smooth';
    view.scrollTo({ left: x - view.clientWidth / 2, top: y - view.clientHeight / 2, behavior });
  }

  private get scale(): number {
    return this.element.clientWidth / this.shot.width;
  }

  private place(event: MouseEvent): Point {
    const { left, top } = this.element.getBoundingClientRect();
    const scale = this.scale || 1;
    return [(event.clientX - left) / scale, (event.clientY - top) / scale];
  }

  private listen(): void {
    this.element.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      this.element.classList.remove('touch');
      this.pointer = this.place(event);
      this.move(stay(this.shot, this.at, hit(this.shot, this.pointer), this.pointer));
    });
    this.element.addEventListener('pointerleave', (event) => {
      if (event.pointerType !== 'touch') this.aim(-1);
    });
    this.element.addEventListener('click', (event) => {
      this.pointer = this.place(event);
      const index = hit(this.shot, this.pointer);
      const touch = event instanceof PointerEvent && event.pointerType === 'touch';
      this.element.classList.toggle('touch', touch);
      const aimed = index === this.at;
      this.aim(index);
      if (index >= 0 && (aimed || !touch)) this.pick(index);
    });
  }

  /** To a block beside or inside at once; to the one around, or to none, only after a moment. */
  private move(index: number): void {
    clearTimeout(this.leaving);
    const leaves = this.at >= 0 && index !== this.at && (index < 0 || isAround(this.shot, index, this.at));
    if (leaves) this.leaving = setTimeout(() => this.aim(index), LEAVE_MS);
    else this.aim(index);
    if (this.at >= 0) this.run();
  }

  private pick(index: number): void {
    this.lens.classList.remove('press');
    // Read, so that the animation starts anew.
    const from = this.lens.getBoundingClientRect();
    this.lens.classList.add('press');
    this.onPick(index, from);
  }

  private label(index: number): void {
    const block = blockAt(this.shot, index);
    this.tag.className = `glass-tag kind-${block.kind}`;
    fill(
      this.tag,
      el('em', {}, KIND_WORDS[block.kind]),
      block.title === '' ? null : el('b', {}, block.title),
      block.text === '' || block.text === block.title ? null : el('span', {}, block.text),
      kitButton('盯它', () => this.pick(this.at), { size: 's' }),
    );
    // The button is on the picture: its tap is not a tap on the block under it.
    this.tag.lastElementChild?.addEventListener('click', (event) => event.stopPropagation());
  }

  private run(): void {
    if (this.frame !== 0) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame((now) => this.tick(now));
  }

  private tick(now: number): void {
    this.frame = 0;
    if (!this.element.isConnected || this.edges === null) return;
    const seconds = Math.min(0.032, Math.max(0.004, (now - this.last) / 1000));
    this.last = now;
    if (this.at >= 0) {
      const target = glassOf(this.shot, this.at);
      this.edges = calm() ? target.map((at) => ({ at, speed: 0 })) : spring(this.edges, target, seconds);
    }
    this.draw();
    if (this.edges.some(({ speed }) => speed !== 0)) this.frame = requestAnimationFrame((next) => this.tick(next));
  }

  private draw(): void {
    if (this.edges === null) return;
    const { scale } = this;
    const [left = 0, top = 0, right = 0, bottom = 0] = this.edges.map(({ at }) => at * scale);
    const [width, height] = [Math.max(8, right - left), Math.max(8, bottom - top)];
    const [x, y] = [this.pointer[0] * scale, this.pointer[1] * scale];
    const lens = this.lens.style;
    lens.transform = `translate(${px(left)}, ${px(top)})`;
    lens.width = px(width);
    lens.height = px(height);
    lens.setProperty('--round', px(Math.min(18, height / 2.4)));
    lens.setProperty('--thick', String(Math.min(1, scale)));
    lens.setProperty('--light-x', px(x - left));
    lens.setProperty('--light-y', px(y - top));
    lens.setProperty('--turn', `${String(Math.atan2(y - top - height / 2, x - left - width / 2) + Math.PI / 2)}rad`);
    this.halo.style.setProperty('--light-x', px(x));
    this.halo.style.setProperty('--light-y', px(y));
    this.refract([left, top, width, height]);
    this.placeTag();
  }

  /** Puts the tag beside the block, but always where it is seen: the picture is larger than its view on a phone. */
  placeTag(): void {
    const view = this.element.parentElement;
    if (this.edges === null || view === null) return;
    const [left = 0, top = 0, right = 0, bottom = 0] = this.edges.map(({ at }) => at * this.scale);
    this.tag.style.maxWidth = px(view.clientWidth - 2 * TAG_GAP);
    const { offsetWidth, offsetHeight } = this.tag;
    const seen = (at: number, from: number, room: number) =>
      Math.max(from + TAG_GAP, Math.min(from + room - TAG_GAP, at));
    const x = seen((left + right - offsetWidth) / 2, view.scrollLeft, view.clientWidth - offsetWidth);
    const y = seen(top > 52 ? top - 46 : bottom + 10, view.scrollTop, view.clientHeight - offsetHeight);
    this.tag.style.transform = `translate(${px(x)}, ${px(y)})`;
  }

  /** The picture in the glass: larger in the middle, and at each rim as if seen from further out. */
  private refract([left, top, width, height]: readonly [number, number, number, number]): void {
    const { scale, shot } = this;
    const middle = Math.min(1.045, 1 + 9 / width);
    const rims = RIMS.map((pixels) => pixels * Math.min(1, scale));
    const zooms = [[middle, middle], ...rims.map((out) => [width / (width + out), height / (height + out)])];
    this.layers.forEach((layer, index) => {
      const [across = 1, down = 1] = zooms[index] ?? [];
      layer.style.backgroundSize = `${px(shot.width * scale * across)} ${px(shot.height * scale * down)}`;
      const x = width / 2 - (left + width / 2) * across;
      const y = height / 2 - (top + height / 2) * down;
      layer.style.backgroundPosition = `${px(x)} ${px(y)}`;
    });
  }
}
