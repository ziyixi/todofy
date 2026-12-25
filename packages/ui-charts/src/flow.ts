/**
 * Where an amount went: named stops in columns, ribbons as wide as the amount between them. Hovering a stop or a
 * ribbon lights the whole path through it; a click opens it.
 */
import { emptyState } from '@ziyixi/ui-dom';
import { max, min } from 'd3-array';
import { sankey, type SankeyGraph, type SankeyLink, type SankeyNode } from 'd3-sankey';
import { count } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import {
  moveFlow,
  type FlowPlaces,
  type MovingRibbon,
  type MovingStop,
  type RibbonPlace,
  type StopPlace,
} from './flow-motion.ts';
import { draw, fitText, ink, textWidth, type Colour } from './svg.ts';
import type { TipRow } from './tip.ts';

export interface FlowStop {
  readonly id: string;
  readonly name: string;
  /** Which column it stands in, from 0. */
  readonly column: number;
  readonly colour?: Colour;
  /** The number to print when the ribbons are drawn to another scale. */
  readonly text?: string;
  /** Extra lines for the tip. */
  readonly rows?: readonly TipRow[];
}

export interface FlowLink {
  readonly from: string;
  readonly to: string;
  readonly value: number;
  readonly colour?: Colour;
  readonly text?: string;
}

export interface FlowOptions {
  readonly label: string;
  readonly stops: readonly FlowStop[];
  readonly links: readonly FlowLink[];
  readonly height?: number;
  readonly unit?: string;
  readonly minWidth?: number;
  /** Glides from the last painting and lets grains run along the ribbons (flow-motion.ts). */
  readonly moving?: boolean;
  readonly pickStop?: (id: string) => void;
  readonly pickLink?: (from: string, to: string) => void;
}

type Node = SankeyNode<FlowStop, FlowLink>;
type Link = SankeyLink<FlowStop, FlowLink>;

const BAR = 9;
const THINNEST = 1.5;

function arrange(options: FlowOptions, width: number, height: number): SankeyGraph<FlowStop, FlowLink> {
  const last = max(options.stops, (stop) => stop.column) ?? 0;
  const ends = options.stops.filter((stop) => stop.column === last);
  const needed = Math.max(40, ...ends.map((stop) => textWidth(`${stop.name} ${stop.text ?? '0000'}`) + 18));
  const room = Math.min(needed, width / Math.min(3, last + 1));
  const named = new Set(options.links.flatMap((link) => [link.from, link.to]));
  const crowd = max(
    Array.from({ length: last + 1 }, (_, column) => options.stops.filter((s) => s.column === column).length),
  );
  const build = sankey<FlowStop, FlowLink>()
    .nodeId((stop) => stop.id)
    .nodeAlign((stop) => stop.column)
    .nodeWidth(BAR)
    .nodePadding((crowd ?? 1) > 5 ? 12 : 18)
    // The page's order stands: P1 above P4, whatever their sizes.
    .nodeSort(null)
    .linkSort(null)
    .extent([
      [0, 8],
      [width - room, height - 8],
    ]);
  return build({
    nodes: options.stops.filter((stop) => named.has(stop.id)).map((stop) => ({ ...stop })),
    links: options.links
      .filter((link) => link.value > 0)
      .map((link) => ({ ...link, source: link.from, target: link.to })),
  });
}

const keyOf = (link: Link) => `${link.from} ${link.to}`;

function placeOf(link: Link): RibbonPlace {
  return {
    x0: (link.source as Node).x1 ?? 0,
    y0: link.y0 ?? 0,
    x1: (link.target as Node).x0 ?? 0,
    y1: link.y1 ?? 0,
    width: Math.max(THINNEST, link.width ?? 0),
  };
}

/** A ribbon as a filled shape: a stroked curve this wide would kink where it bends. */
function ribbon({ x0, y0, x1, y1, width }: RibbonPlace): string {
  const half = width / 2;
  const middle = (x0 + x1) / 2;
  return (
    `M${x0},${y0 - half}C${middle},${y0 - half} ${middle},${y1 - half} ${x1},${y1 - half}` +
    `V${y1 + half}C${middle},${y1 + half} ${middle},${y0 + half} ${x0},${y0 + half}Z`
  );
}

/** Every link on a path through `node`. */
function through(node: Node): Set<Link> {
  const found = new Set<Link>();
  const walk = (from: Node, side: 'sourceLinks' | 'targetLinks') => {
    for (const link of from[side] ?? []) {
      if (found.has(link)) continue;
      found.add(link);
      walk((side === 'sourceLinks' ? link.target : link.source) as Node, side);
    }
  };
  walk(node, 'sourceLinks');
  walk(node, 'targetLinks');
  return found;
}

/** Keep the first word whole when the rest of the name belongs in the tip. */
function compactName(name: string, room: number): string {
  if (textWidth(name) <= room) return name;
  const first = name.split(' ')[0] ?? name;
  return textWidth(first) <= room ? first : fitText(name, room);
}

function paint(options: FlowOptions, frame: Frame): void {
  const { height = 280, unit = '', pickStop, pickLink } = options;
  // The layout divides by the sum of the links, so it cannot place stops that nothing connects.
  if (!options.links.some((link) => link.value > 0)) {
    frame.root.append(emptyState('还没有流向可画'));
    return;
  }
  const { nodes, links } = arrange(options, frame.width, height);
  const svg = frame.svg(height);
  const shapes = new Map<Link, SVGElement>();
  const ribbons: MovingRibbon[] = [];
  const stops: MovingStop[] = [];
  let run: (keys: ReadonlySet<string> | null) => void = () => undefined;
  const light = (on: ReadonlySet<Link> | null) => {
    for (const [link, shape] of shapes) {
      if (on === null) delete shape.dataset.light;
      else shape.dataset.light = on.has(link) ? 'on' : 'off';
    }
    run(on === null ? null : new Set([...on].map(keyOf)));
  };
  const amount = (value: number | undefined, text?: string) => `${text ?? count(value ?? 0)}${unit}`;
  /** Its place from the top among what shares its column, for the arrow keys. */
  const order = new Map<number, number>();
  const next = (column: number) => {
    const place = order.get(column) ?? 0;
    order.set(column, place + 1);
    return place;
  };
  const downward = [...links].sort((a, b) => (a.y0 ?? 0) - (b.y0 ?? 0));
  downward.forEach((link) => {
    const source = link.source as Node;
    const target = link.target as Node;
    const colour = link.colour ?? target.colour ?? source.colour ?? 'neutral';
    const place = placeOf(link);
    const shape = draw(svg, 'path', { d: ribbon(place), fill: ink(colour), class: 'pc-chart-ribbon' });
    shapes.set(link, shape);
    ribbons.push({ key: keyOf(link), place, fill: ink(colour), put: (at) => shape.setAttribute('d', ribbon(at)) });
    frame.marks.add(shape, {
      tip: { title: `${source.name} 到 ${target.name}`, rows: [{ name: '', value: amount(link.value, link.text) }] },
      at: [source.column + 0.5, next(source.column + 0.5)],
      light: (on) => light(on ? new Set([link]) : null),
      ...(pickLink === undefined ? {} : { pick: () => pickLink(link.from, link.to) }),
    });
  });
  const grains = draw(svg, 'g', { class: 'pc-chart-grains', 'aria-hidden': 'true' });
  nodes.forEach((node) => {
    const [x, top, bottom] = [node.x0 ?? 0, node.y0 ?? 0, node.y1 ?? 0];
    const middle = (top + bottom) / 2;
    const amountText = node.text ?? count(node.value ?? 0);
    // Where the next column is too near for both, the number is left to the tip.
    const near = min(nodes, (other) => ((other.x0 ?? 0) > x ? other.x0 : undefined)) ?? Infinity;
    const narrow = frame.width < 540;
    const gap = narrow ? 4 : 8;
    const available = Math.min(frame.width, near) - x - BAR - gap - 4;
    const text = textWidth(`${node.name} ${amountText}`) > available ? '' : amountText;
    const name = narrow ? compactName(node.name, available) : node.name;
    const group = draw(svg, 'g', { class: 'pc-chart-stop' });
    draw(group, 'rect', {
      class: 'pc-chart-hit',
      x: x - 4,
      y: Math.min(top, middle - 12),
      width: Math.min(available + BAR + gap + 8, BAR + textWidth(`${name} ${text}`) + gap + 12),
      height: Math.max(24, bottom - top),
    });
    const bar = draw(group, 'rect', {
      x,
      y: top,
      width: BAR,
      height: Math.max(2, bottom - top),
      rx: 2.5,
      fill: ink(node.colour ?? 'neutral'),
    });
    const label = draw(group, 'text', { x: x + BAR + gap, y: middle + 4, class: 'pc-chart-over' });
    // The space keeps "Contoso" and "5" two words, as in the mark's name.
    draw(label, 'tspan', { class: 'pc-chart-strong' }, text === '' ? name : `${name} `);
    if (text !== '') draw(label, 'tspan', { dx: 3 }, text);
    const put = (at: StopPlace) => {
      bar.setAttribute('x', String(at.x));
      bar.setAttribute('y', String(at.top));
      bar.setAttribute('height', String(Math.max(2, at.height)));
      label.setAttribute('x', String(at.x + BAR + gap));
      label.setAttribute('y', String(at.top + at.height / 2 + 4));
    };
    stops.push({ key: node.id, place: { x, top, height: bottom - top }, put });
    frame.marks.add(group, {
      tip: { title: node.name, rows: [{ name: '', value: amount(node.value, node.text) }, ...(node.rows ?? [])] },
      at: [node.column, next(node.column)],
      light: (on) => light(on ? through(node) : null),
      ...(pickStop === undefined ? {} : { pick: () => pickStop(node.id) }),
    });
  });
  if (options.moving !== true) return;
  const places = frame.keep<FlowPlaces>('flow', () => ({ ribbons: new Map(), stops: new Map() }));
  run = moveFlow(svg, grains, { ribbons, stops }, places.value);
}

export function flow(options: FlowOptions): Drawing {
  return { label: options.label, minWidth: options.minWidth ?? 0, paint: (frame) => paint(options, frame) };
}
