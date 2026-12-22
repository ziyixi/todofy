/**
 * A system map: named stops in columns, what flows between them, and how each stands now. A line is as wide as the page
 * says and, where something went along it, dots travel it, closer together the more there was. A stop that is broken
 * takes its lines with it: they turn to its colour and nothing moves on them. Hovering a stop lights every line through
 * it; a click opens it.
 */
import type { Drawing, Frame } from './chart.ts';
import { travel, type Leg } from './map-dots.ts';
import { draw, ink, seriesColour } from './svg.ts';
import type { Tip, TipRow } from './tip.ts';
import type { State } from './words.ts';

export interface MapStop {
  readonly id: string;
  readonly name: string;
  /** Its second line: how much, or when. */
  readonly text: string;
  readonly column: number;
  /** Its place from the top; half a row is fine. */
  readonly row: number;
  /** How it stands now, and in words. What comes from outside the system has none and is drawn without a card. */
  readonly state?: State;
  readonly word?: string;
  /** Makes the picture before its name. */
  readonly picture?: () => Element;
  /** Extra lines for the tip. */
  readonly rows?: readonly TipRow[];
  readonly pick?: () => void;
}

export interface MapRoute {
  readonly from: string;
  readonly to: string;
  /** The row it takes across a column between them. */
  readonly via?: number | null;
  /** In pixels. */
  readonly width: number;
  /** The amount in words; null when nothing counts it. */
  readonly text: string | null;
  /** How busy it is, from 0 (nothing moves) to 1. */
  readonly busy?: number;
}

export interface MapOptions {
  readonly label: string;
  /** How wide a stop is, for a map of many columns whose lines should still be seen. */
  readonly stopWidth?: number;
  readonly stops: readonly MapStop[];
  readonly routes: readonly MapRoute[];
}

/** A stop's height (charts.css .pc-map-stop). */
const STOP_HEIGHT = 42;
/** The rows share this much height, no closer than the first and no wider than the second. */
const ROWS_HEIGHT = 330;
const ROW_HEIGHT = [52, 66] as const;
/** Narrower than this, the map scrolls sideways. */
const NARROWEST = 720;
const FIRST_WIDTH = 122;
const STOP_WIDTH = 154;
/** The least that shows of a line between two stops. */
const LINE = 26;
/** Between lines that reach the same stop. */
const APART = 8;

interface Box {
  readonly column: number;
  readonly left: number;
  readonly right: number;
  readonly middle: number;
}

/** Where everything stands at one width. */
interface Plan {
  readonly boxes: ReadonlyMap<string, Box>;
  readonly lefts: readonly number[];
  readonly stopWidth: number;
  readonly rowHeight: number;
  readonly height: number;
}

const columnCount = (stops: readonly MapStop[]): number => Math.max(...stops.map((stop) => stop.column), 0) + 1;

/** The left edge of every column, spread over the width but for a pixel, where the last card's edge would be cut off. */
function columns(width: number, count: number, stopWidth: number): number[] {
  const taken = FIRST_WIDTH + stopWidth * (count - 1) + 1;
  const gap = count > 1 ? (width - taken) / (count - 1) : 0;
  return Array.from({ length: count }, (_, column) =>
    column === 0 ? 0 : FIRST_WIDTH + gap + (column - 1) * (stopWidth + gap),
  );
}

function plan({ stops, stopWidth = STOP_WIDTH }: MapOptions, width: number): Plan {
  const lefts = columns(width, columnCount(stops), stopWidth);
  const rows = Math.max(...stops.map((stop) => stop.row), 0);
  const rowHeight = Math.max(ROW_HEIGHT[0], Math.min(ROW_HEIGHT[1], Math.floor(ROWS_HEIGHT / Math.max(1, rows))));
  const boxes = new Map<string, Box>(
    stops.map(({ id, column, row }) => {
      const left = lefts[column] ?? 0;
      const right = left + (column === 0 ? FIRST_WIDTH : stopWidth);
      return [id, { column, left, right, middle: row * rowHeight + STOP_HEIGHT / 2 }];
    }),
  );
  return { boxes, lefts, stopWidth, rowHeight, height: rows * rowHeight + STOP_HEIGHT };
}

/** The routes that reach the same stop stand one above the other where they arrive, as they left. */
function arrivals(routes: readonly MapRoute[], boxes: ReadonlyMap<string, Box>): Map<MapRoute, number> {
  const offsets = new Map<MapRoute, number>();
  for (const to of new Set(routes.map((route) => route.to))) {
    const into = routes
      .filter((route) => route.to === to)
      .sort((a, b) => (boxes.get(a.from)?.middle ?? 0) - (boxes.get(b.from)?.middle ?? 0));
    into.forEach((route, index) => offsets.set(route, (index - (into.length - 1) / 2) * APART));
  }
  return offsets;
}

/** A route's legs, left to right: one curve, or a curve, a straight way across the column between, and a curve. */
function legs(route: MapRoute, from: Box, to: Box, end: number, { lefts, stopWidth, rowHeight }: Plan): Leg[] {
  const start = [from.right, from.middle] as const;
  const finish = [to.left, end] as const;
  const column = from.column + 1;
  if (route.via == null || column >= to.column) return [[start, finish]];
  const enter = [lefts[column] ?? 0, route.via * rowHeight + STOP_HEIGHT / 2] as const;
  const leave = [enter[0] + stopWidth, enter[1]] as const;
  return [
    [start, enter],
    [enter, leave],
    [leave, finish],
  ];
}

function path(way: readonly Leg[]): string {
  const [x, y] = way[0]?.[0] ?? [0, 0];
  const curves = way.map(([[x0, y0], [x1, y1]]) => {
    const middle = (x0 + x1) / 2;
    return y0 === y1 ? `H${x1}` : `C${middle},${y0} ${middle},${y1} ${x1},${y1}`;
  });
  return `M${x},${y}${curves.join('')}`;
}

/** Every route on a way through a stop. */
function through(routes: readonly MapRoute[], id: string): ReadonlySet<MapRoute> {
  const found = new Set<MapRoute>();
  const walk = (at: string, side: 'from' | 'to', other: 'from' | 'to') => {
    for (const route of routes) {
      if (route[side] !== at || found.has(route)) continue;
      found.add(route);
      walk(route[other], side, other);
    }
  };
  walk(id, 'from', 'to');
  walk(id, 'to', 'from');
  return found;
}

/** A route's colour is its source's: the letters stay one colour from the mailbox to the tasks. */
function origins({ stops, routes }: MapOptions): (route: MapRoute) => string {
  const sources = stops.filter((stop) => stop.column === 0).sort((a, b) => a.row - b.row);
  const colours = new Map(sources.map((stop, index) => [stop.id, ink(seriesColour(index))]));
  const into = (id: string): string | undefined =>
    colours.get(id) ??
    routes
      .filter((route) => route.to === id)
      .map((route) => into(route.from))
      .find((colour) => colour !== undefined);
  return (route) => into(route.from) ?? ink('neutral');
}

function card(stop: MapStop, box: Box): HTMLElement {
  const element = document.createElement(stop.pick === undefined ? 'div' : 'button');
  if (element instanceof HTMLButtonElement) element.type = 'button';
  element.className = 'pc-map-stop';
  if (stop.state === undefined) element.dataset.outside = '';
  else element.dataset.state = stop.state;
  element.style.left = `${box.left}px`;
  element.style.top = `${box.middle - STOP_HEIGHT / 2}px`;
  element.style.width = `${box.right - box.left}px`;
  if (stop.picture !== undefined) element.append(stop.picture());
  const words = document.createElement('span');
  words.className = 'pc-map-words';
  const name = document.createElement('b');
  name.textContent = stop.name;
  const text = document.createElement('small');
  text.textContent = stop.text;
  // A space between them for a reader; the layout sets them on two lines.
  words.append(name, ' ', text);
  element.append(words);
  if (stop.state !== undefined) {
    const state = document.createElement('i');
    state.className = 'pc-state';
    state.dataset.state = stop.state;
    element.append(state);
  }
  return element;
}

/** What a stop says: its tip, and a name that begins with the words on it, so saying them finds it. */
function spoken({ name, text, word, rows = [] }: MapStop): { tip: Tip; label: string } {
  const said = text === '' ? name : `${name} ${text}`;
  return {
    tip: {
      title: name,
      rows: [
        ...(word === undefined ? [] : [{ name: '现在', value: word }]),
        ...(text === '' ? [] : [{ name: '数量', value: text }]),
        ...rows,
      ],
    },
    label: word === undefined ? said : `${said}，${word}`,
  };
}

function paint(options: MapOptions, frame: Frame): void {
  const { stops, routes } = options;
  const layout = plan(options, frame.width);
  const { boxes, rowHeight, height } = layout;
  const byId = new Map(stops.map((stop) => [stop.id, stop]));
  const broken = (id: string) => byId.get(id)?.state === 'danger';
  const svg = frame.svg(height);
  const offsets = arrivals(routes, boxes);
  const colour = origins(options);
  const shapes = new Map<MapRoute, readonly (SVGElement | HTMLElement)[]>();
  const light = (on: ReadonlySet<MapRoute> | null) => {
    for (const [route, drawn] of shapes) {
      for (const shape of drawn) {
        if (on === null) delete shape.dataset.light;
        else shape.dataset.light = on.has(route) ? 'on' : 'off';
      }
    }
  };
  for (const [index, route] of routes.entries()) {
    const from = boxes.get(route.from);
    const to = boxes.get(route.to);
    if (from === undefined || to === undefined) continue;
    const end = to.middle + (offsets.get(route) ?? 0);
    const way = legs(route, from, to, end, layout);
    const stopped = broken(route.from) || broken(route.to);
    const stroke = stopped ? ink('danger') : colour(route);
    const shape = draw(svg, 'path', {
      d: path(way),
      class: 'pc-map-line',
      stroke,
      'stroke-width': route.width.toFixed(1),
      'data-stopped': stopped ? '' : undefined,
    });
    // The golden ratio's steps keep any two lines out of step with each other.
    const phase = (index * 0.618) % 1;
    const dots = stopped ? [] : travel(frame.root, way, { colour: stroke, busy: route.busy ?? 0, phase });
    shapes.set(route, [shape, ...dots]);
    frame.marks.add(shape, {
      tip: {
        title: `${byId.get(route.from)?.name ?? ''} 到 ${byId.get(route.to)?.name ?? ''}`,
        rows: [{ name: '经过', value: route.text ?? '没有计数' }],
      },
      at: [from.column + 0.5, (from.middle + end) / 2 / rowHeight],
      light: (on) => light(on ? new Set([route]) : null),
    });
  }
  for (const stop of stops) {
    const at = boxes.get(stop.id);
    if (at === undefined) continue;
    const element = card(stop, at);
    frame.root.append(element);
    frame.marks.add(element, {
      ...spoken(stop),
      at: [stop.column, stop.row],
      light: (on) => light(on ? through(routes, stop.id) : null),
      ...(stop.pick === undefined ? {} : { pick: stop.pick }),
    });
  }
}

export function systemMap(options: MapOptions): Drawing {
  const { label, stops, stopWidth = STOP_WIDTH } = options;
  const count = columnCount(stops);
  const least = FIRST_WIDTH + (stopWidth + LINE) * (count - 1);
  return { label, minWidth: Math.max(NARROWEST, least), paint: (frame) => paint(options, frame) };
}
