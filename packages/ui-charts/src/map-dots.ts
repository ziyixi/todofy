/**
 * The dots that travel a system map's lines (map.ts). All move at one speed, so how close they follow each other says
 * how busy a line is. Each is a small element moved by a transform animation the compositor runs alone: the page does no
 * work while they move. Nothing moves for a reader who asked for less motion.
 */
export type Place = readonly [x: number, y: number];
/** From one place to the next, level where it leaves and where it arrives. */
export type Leg = readonly [from: Place, to: Place];

/** Pixels in a second. */
const SPEED = 46;
/** Between two dots on the least and on the busiest line. */
const SPACING = [220, 40] as const;
/** Steps along a curve; between two of them a dot goes straight. */
const STEPS = 14;
const SIZE = 5;

/** A point on a leg's curve (map.ts draws the same one), `t` from 0 to 1. */
function along([[x0, y0], [x1, y1]]: Leg, t: number): Place {
  const middle = (x0 + x1) / 2;
  const u = 1 - t;
  return [
    u ** 3 * x0 + 3 * u * t * middle + t ** 3 * x1,
    (u ** 3 + 3 * u ** 2 * t) * y0 + (3 * u * t ** 2 + t ** 3) * y1,
  ];
}

/** The places a dot passes, each with how far it has come. */
export function places(way: readonly Leg[]): { at: Place; gone: number }[] {
  const points = way.flatMap((leg, index) =>
    Array.from({ length: STEPS + 1 }, (_, step) => along(leg, step / STEPS)).slice(index === 0 ? 0 : 1),
  );
  let gone = 0;
  return points.map((at, index) => {
    const before = points[index - 1] ?? at;
    gone += Math.hypot(at[0] - before[0], at[1] - before[1]);
    return { at, gone };
  });
}

const still = (): boolean => typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Puts the dots of one line into `root` and starts them, already spread along it. A line shorter than the space between
 * two dots is empty for a while: a dot that has arrived waits its turn just past the end, under the stop's card.
 */
export function travel(
  root: HTMLElement,
  way: readonly Leg[],
  { colour, busy, phase }: { readonly colour: string; readonly busy: number; readonly phase: number },
): HTMLElement[] {
  if (busy <= 0 || still()) return [];
  const passed = places(way);
  const length = passed.at(-1)?.gone ?? 0;
  if (length <= 0) return [];
  const spacing = SPACING[0] + (SPACING[1] - SPACING[0]) * Math.min(1, busy);
  const count = Math.ceil(length / spacing);
  const round = count * spacing;
  const duration = (round / SPEED) * 1000;
  const put = ([x, y]: Place) => `translate(${(x - SIZE / 2).toFixed(1)}px, ${(y - SIZE / 2).toFixed(1)}px)`;
  const [endX, endY] = passed.at(-1)?.at ?? [0, 0];
  const waiting = put([endX + 2 * SIZE, endY]);
  const frames = [
    ...passed.map(({ at, gone }) => ({ offset: Math.min(1, gone / round), transform: put(at) })),
    { offset: Math.min(1, length / round), transform: waiting },
    { offset: 1, transform: waiting },
  ];
  return Array.from({ length: count }, (_, index) => {
    const dot = document.createElement('i');
    dot.className = 'pc-map-dot';
    dot.style.background = colour;
    dot.setAttribute('aria-hidden', 'true');
    root.append(dot);
    if (typeof dot.animate === 'function')
      dot.animate(frames, { duration, iterations: Infinity, delay: (-duration * (index + phase)) / count });
    return dot;
  });
}
