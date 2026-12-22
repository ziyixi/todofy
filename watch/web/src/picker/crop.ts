/** One block cut out of the page's picture, with a ring around it where it is shown in its surroundings. */
import { el } from '@ziyixi/ui-dom';
import { placing, type Box, type Kind, type Shot } from './geometry.ts';

export interface CropOptions {
  readonly kind: Kind;
  /** Page pixels to show around the block. */
  readonly room?: number;
  /** The largest scale. */
  readonly most?: number;
  readonly ring?: boolean;
}

/** The page's picture, decoded once for every crop of it. */
const decoded = new WeakMap<Shot, Promise<HTMLImageElement>>();

function pictureOf(shot: Shot): Promise<HTMLImageElement> {
  const known = decoded.get(shot);
  if (known !== undefined) return known;
  const image = new Image();
  image.src = shot.image;
  const ready = image.decode().then(() => image);
  decoded.set(shot, ready);
  return ready;
}

const RING = 5;

function draw(canvas: HTMLCanvasElement, ring: HTMLElement | null, shot: Shot, box: Box, options: CropOptions): void {
  const [width, height] = [canvas.clientWidth, canvas.clientHeight];
  if (width === 0 || height === 0) return;
  const { room = 26, most = 1.25 } = options;
  const { scale, x, y } = placing(shot, box, [width, height], { room, most });
  if (ring !== null)
    Object.assign(ring.style, {
      left: `${String(x + box.left * scale - RING)}px`,
      top: `${String(y + box.top * scale - RING)}px`,
      width: `${String(box.width * scale + 2 * RING)}px`,
      height: `${String(box.height * scale + 2 * RING)}px`,
    });
  void pictureOf(shot).then(
    (image) => {
      const dense = window.devicePixelRatio;
      canvas.width = Math.round(width * dense);
      canvas.height = Math.round(height * dense);
      // The picture's own pixels for one CSS pixel of the page.
      const own = image.naturalWidth / shot.width;
      canvas
        .getContext('2d')
        ?.drawImage(
          image,
          (-x / scale) * own,
          (-y / scale) * own,
          (width / scale) * own,
          (height / scale) * own,
          0,
          0,
          canvas.width,
          canvas.height,
        );
    },
    () => undefined,
  );
}

/** A crop that fills its element, drawn once it has a size and again when that changes. */
export function crop(shot: Shot, box: Box, options: CropOptions): HTMLElement {
  const canvas = el('canvas', { 'aria-hidden': 'true' });
  const ring = options.ring === false ? null : el('i', { class: 'crop-ring' });
  const frame = el('span', { class: `crop kind-${options.kind}` }, canvas, ring);
  new ResizeObserver(() => draw(canvas, ring, shot, box, options)).observe(frame);
  return frame;
}

/** A picked block's way from the page to its card: a copy of it that goes there and fades. */
export function fly(shot: Shot, box: Box, [from, to]: readonly [DOMRect, Element]): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const end = to.getBoundingClientRect();
  const copy = el('div', { class: 'pick-fly', 'aria-hidden': 'true' }, crop(shot, box, { kind: 'text', ring: false }));
  const place = { left: from.left, top: from.top, width: from.width, height: from.height };
  for (const [side, value] of Object.entries(place)) copy.style.setProperty(side, `${String(value)}px`);
  document.body.append(copy);
  const across = end.left + end.width / 2 - from.left - from.width / 2;
  const down = end.top + end.height / 2 - from.top - from.height / 2;
  const scale = Math.min(end.width / from.width, end.height / from.height, 1);
  const there = `translate(${String(across)}px, ${String(down)}px) scale(${String(scale)})`;
  copy
    .animate(
      [{ transform: 'none' }, { transform: there, opacity: 0.9, offset: 0.85 }, { transform: there, opacity: 0 }],
      {
        duration: 480,
        easing: 'cubic-bezier(0.3, 0.9, 0.3, 1)',
      },
    )
    .addEventListener('finish', () => copy.remove());
}
