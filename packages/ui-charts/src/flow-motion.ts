/**
 * How a flow moves: after another range is chosen its stops and ribbons glide from where they stood, and small grains
 * run along the ribbons for a few seconds, or along the lit path while something is hovered. With reduced motion, and
 * where the browser cannot say, nothing moves.
 */
import { draw } from './svg.ts';

/** Where a ribbon runs: from (x0, y0) to (x1, y1), `width` pixels wide. */
export interface RibbonPlace {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly width: number;
}

export interface StopPlace {
  readonly x: number;
  readonly top: number;
  readonly height: number;
}

/** What the next painting starts from. */
export interface FlowPlaces {
  ribbons: Map<string, RibbonPlace>;
  stops: Map<string, StopPlace>;
}

export interface MovingRibbon {
  readonly key: string;
  readonly place: RibbonPlace;
  readonly fill: string;
  readonly put: (place: RibbonPlace) => void;
}

export interface MovingStop {
  readonly key: string;
  readonly place: StopPlace;
  readonly put: (place: StopPlace) => void;
}

const GLIDE_MS = 620;
const RUN_MS = 5200;
const FADE_MS = 900;
const MOST_GRAINS = 9;

function calm(): boolean {
  return typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const between = (from: number, to: number, part: number) => from + (to - from) * part;
const eased = (part: number) => (part < 0.5 ? 4 * part ** 3 : 1 - (2 - 2 * part) ** 3 / 2);

function ribbonBetween(from: RibbonPlace, to: RibbonPlace, part: number): RibbonPlace {
  return {
    x0: between(from.x0, to.x0, part),
    y0: between(from.y0, to.y0, part),
    x1: between(from.x1, to.x1, part),
    y1: between(from.y1, to.y1, part),
    width: between(from.width, to.width, part),
  };
}

function stopBetween(from: StopPlace, to: StopPlace, part: number): StopPlace {
  return {
    x: between(from.x, to.x, part),
    top: between(from.top, to.top, part),
    height: between(from.height, to.height, part),
  };
}

/** Runs `step` every frame while it answers true and `node` is on the page. */
function everyFrame(node: Element, step: (now: number) => boolean): void {
  const frame = (now: number) => {
    if (node.isConnected && step(now)) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function glide(svg: SVGSVGElement, ribbons: readonly MovingRibbon[], stops: readonly MovingStop[], last: FlowPlaces) {
  const starts = {
    ribbons: ribbons.map(({ key, place }) => last.ribbons.get(key) ?? { ...place, width: 0 }),
    stops: stops.map(
      ({ key, place }) => last.stops.get(key) ?? { ...place, top: place.top + place.height / 2, height: 0 },
    ),
  };
  const put = (part: number) => {
    ribbons.forEach((each, index) => each.put(ribbonBetween(starts.ribbons[index] ?? each.place, each.place, part)));
    stops.forEach((each, index) => each.put(stopBetween(starts.stops[index] ?? each.place, each.place, part)));
  };
  put(0);
  const begun = performance.now();
  everyFrame(svg, (now) => {
    const part = Math.max(0, Math.min(1, (now - begun) / GLIDE_MS));
    put(eased(part));
    return part < 1;
  });
}

interface Grain {
  readonly node: SVGCircleElement;
  readonly ribbon: MovingRibbon;
  /** How far along the ribbon it is, 0 to 1. */
  along: number;
  /** Its place across the ribbon, -0.5 to 0.5. */
  readonly across: number;
  readonly speed: number;
}

function putGrain({ node, ribbon, along, across }: Grain, light: number): void {
  const { x0, y0, x1, y1, width } = ribbon.place;
  const back = 1 - along;
  const middle = (x0 + x1) / 2;
  const x = back ** 3 * x0 + 3 * back * along * middle + along ** 3 * x1;
  const y = (back ** 3 + 3 * back * back * along) * y0 + (3 * back * along * along + along ** 3) * y1;
  node.setAttribute('cx', String(x));
  node.setAttribute('cy', String(y + across * Math.max(0, width - 5)));
  node.setAttribute('opacity', String(0.85 * light * Math.sqrt(Math.sin(Math.PI * along))));
}

/** More grains on a wider ribbon. */
function sow(layer: SVGGElement, ribbons: readonly MovingRibbon[]): Grain[] {
  const widest = Math.max(1, ...ribbons.map(({ place }) => place.width));
  return ribbons.flatMap((ribbon) => {
    const count = Math.max(1, Math.round(MOST_GRAINS * Math.sqrt(ribbon.place.width / widest)));
    return Array.from({ length: count }, (_, index) => ({
      node: draw(layer, 'circle', { r: 2.1, fill: ribbon.fill, opacity: 0 }),
      ribbon,
      along: (index + Math.random()) / count,
      across: Math.random() - 0.5,
      speed: 0.13 + Math.random() * 0.09,
    }));
  });
}

/** Lets grains run along the ribbons; the answer moves them to the lit ribbons, or back to rest with null. */
function run(svg: SVGSVGElement, layer: SVGGElement, ribbons: readonly MovingRibbon[]) {
  const grains = sow(layer, ribbons);
  let lit: ReadonlySet<string> | null = null;
  let until = performance.now() + GLIDE_MS + RUN_MS;
  let last = performance.now();
  let running = false;
  const step = (now: number): boolean => {
    const passed = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    running = lit !== null || now < until;
    const fade = lit === null ? Math.max(0, Math.min(1, (until - now) / FADE_MS)) : 1;
    for (const grain of grains) {
      const on = lit === null || lit.has(grain.ribbon.key);
      grain.along = (grain.along + passed * grain.speed * (lit === null ? 1 : 1.5)) % 1;
      putGrain(grain, running && on ? fade : 0);
    }
    return running;
  };
  const start = () => {
    if (running) return;
    running = true;
    last = performance.now();
    everyFrame(svg, step);
  };
  start();
  return (keys: ReadonlySet<string> | null) => {
    lit = keys;
    until = performance.now() + (keys === null ? FADE_MS : 0);
    start();
  };
}

/** Moves a painted flow; the answer says which ribbons are lit (null for none). */
export function moveFlow(
  svg: SVGSVGElement,
  layer: SVGGElement,
  painted: { readonly ribbons: readonly MovingRibbon[]; readonly stops: readonly MovingStop[] },
  places: FlowPlaces,
): (keys: ReadonlySet<string> | null) => void {
  const { ribbons, stops } = painted;
  const last = { ...places };
  places.ribbons = new Map(ribbons.map(({ key, place }) => [key, place]));
  places.stops = new Map(stops.map(({ key, place }) => [key, place]));
  if (calm() || typeof requestAnimationFrame !== 'function') return () => undefined;
  glide(svg, ribbons, stops, last);
  return run(svg, layer, ribbons);
}
