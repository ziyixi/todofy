/**
 * Where an amount went: named stops in columns, ribbons as wide as the amount between them. Hovering a stop or a
 * ribbon lights the whole path through it; a click opens it.
 */
import { max } from 'd3-array';
import { sankey, type SankeyGraph, type SankeyLink, type SankeyNode } from 'd3-sankey';
import { count } from './axis.ts';
import type { Drawing, Frame } from './chart.ts';
import { draw, ink, textWidth, type Colour } from './svg.ts';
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
  const room = Math.max(40, ...ends.map((stop) => textWidth(`${stop.name} ${stop.text ?? '0000'}`) + 18));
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

/** A ribbon as a filled shape: a stroked curve this wide would kink where it bends. */
function ribbon(link: Link): string {
  const from = (link.source as Node).x1 ?? 0;
  const to = (link.target as Node).x0 ?? 0;
  const half = Math.max(THINNEST, link.width ?? 0) / 2;
  const middle = (from + to) / 2;
  const [y0, y1] = [link.y0 ?? 0, link.y1 ?? 0];
  return (
    `M${from},${y0 - half}C${middle},${y0 - half} ${middle},${y1 - half} ${to},${y1 - half}` +
    `V${y1 + half}C${middle},${y1 + half} ${middle},${y0 + half} ${from},${y0 + half}Z`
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

function paint(options: FlowOptions, frame: Frame): void {
  const { height = 280, unit = '', pickStop, pickLink } = options;
  const { nodes, links } = arrange(options, frame.width, height);
  const svg = frame.svg(height);
  const shapes = new Map<Link, SVGElement>();
  const light = (on: ReadonlySet<Link> | null) => {
    for (const [link, shape] of shapes) {
      if (on === null) delete shape.dataset.light;
      else shape.dataset.light = on.has(link) ? 'on' : 'off';
    }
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
    const shape = draw(svg, 'path', { d: ribbon(link), fill: ink(colour), class: 'pc-chart-ribbon' });
    shapes.set(link, shape);
    frame.marks.add(shape, {
      tip: { title: `${source.name} 到 ${target.name}`, rows: [{ name: '', value: amount(link.value, link.text) }] },
      at: [source.column + 0.5, next(source.column + 0.5)],
      light: (on) => light(on ? new Set([link]) : null),
      ...(pickLink === undefined ? {} : { pick: () => pickLink(link.from, link.to) }),
    });
  });
  nodes.forEach((node) => {
    const [x, top, bottom] = [node.x0 ?? 0, node.y0 ?? 0, node.y1 ?? 0];
    const middle = (top + bottom) / 2;
    const text = node.text ?? count(node.value ?? 0);
    const group = draw(svg, 'g', { class: 'pc-chart-stop' });
    draw(group, 'rect', {
      class: 'pc-chart-hit',
      x: x - 4,
      y: Math.min(top, middle - 12),
      width: BAR + textWidth(`${node.name} ${text}`) + 20,
      height: Math.max(24, bottom - top),
    });
    draw(group, 'rect', {
      x,
      y: top,
      width: BAR,
      height: Math.max(2, bottom - top),
      rx: 2.5,
      fill: ink(node.colour ?? 'neutral'),
    });
    const label = draw(group, 'text', { x: x + BAR + 8, y: middle + 4, class: 'pc-chart-over' });
    // The space keeps "Contoso" and "5" two words, as in the mark's name.
    draw(label, 'tspan', { class: 'pc-chart-strong' }, `${node.name} `);
    draw(label, 'tspan', { dx: 3 }, text);
    frame.marks.add(group, {
      tip: { title: node.name, rows: [{ name: '', value: amount(node.value, node.text) }, ...(node.rows ?? [])] },
      at: [node.column, next(node.column)],
      light: (on) => light(on ? through(node) : null),
      ...(pickStop === undefined ? {} : { pick: () => pickStop(node.id) }),
    });
  });
}

export function flow(options: FlowOptions): Drawing {
  return { label: options.label, minWidth: options.minWidth ?? 540, paint: (frame) => paint(options, frame) };
}
