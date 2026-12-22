/**
 * The system map (docs/design.md "The overview"): the owner's sources on the left, what the apps do with them in the
 * middle, what comes out on the right. Each stop shows its app's state now; a line is as wide as the logarithm of what
 * went along it. Hovering a stop lights every line through it; a click opens it. Drawn with the shared charts' marks,
 * so the pointer, a finger and the keyboard work as in every other chart.
 */
import {
  draw,
  ink,
  seriesColour,
  type Drawing,
  type Frame,
  type State,
  type Tip,
  type TipRow,
} from '@ziyixi/ui-charts';
import type { MapLink } from '@ziyixi/proto/dashboard/ui/v1/system_overview_wire';
import { icon, ICONS, type IconName } from '@ziyixi/ui-shell';

/** A stop as the map draws it. */
export interface MapNode {
  readonly id: string;
  readonly title: string;
  /** Its second line: how much, or when. */
  readonly text: string;
  readonly column: number;
  readonly row: number;
  /** An app's mark; a source outside the system has none. */
  readonly app?: { readonly icon: string; readonly accent: string; readonly state: State; readonly word: string };
  readonly rows?: readonly TipRow[];
  readonly pick?: () => void;
}

export interface MapLine extends Pick<MapLink, 'source' | 'target' | 'via'> {
  readonly width: number;
  /** The amount in words; null when nothing counts it. */
  readonly text: string | null;
}

export interface MapOptions {
  readonly label: string;
  readonly nodes: readonly MapNode[];
  readonly lines: readonly MapLine[];
}

/** A stop's height (app.css .map-node). */
const NODE_HEIGHT = 42;
/** The rows share this much height, no closer than the first and no wider than the second. */
const ROWS_HEIGHT = 330;
const ROW_HEIGHT = [52, 66] as const;
/** Narrower than this, the map scrolls sideways. */
const NARROWEST = 720;
const SOURCE_WIDTH = 122;
const APP_WIDTH = 154;

interface Box {
  readonly left: number;
  readonly right: number;
  readonly middle: number;
}

const curve = (x0: number, y0: number, x1: number, y1: number): string =>
  `C${(x0 + x1) / 2},${y0} ${(x0 + x1) / 2},${y1} ${x1},${y1}`;

/** The left edge of every column, spread over the width. */
function columns(width: number, count: number): number[] {
  const taken = SOURCE_WIDTH + APP_WIDTH * (count - 1);
  const gap = count > 1 ? (width - taken) / (count - 1) : 0;
  return Array.from({ length: count }, (_, column) =>
    column === 0 ? 0 : SOURCE_WIDTH + gap + (column - 1) * (APP_WIDTH + gap),
  );
}

/** The lines that reach the same stop stand one above the other where they arrive, as they left. */
function arrivals(lines: readonly MapLine[], boxes: ReadonlyMap<string, Box>): Map<MapLine, number> {
  const offsets = new Map<MapLine, number>();
  for (const target of new Set(lines.map((line) => line.target))) {
    const into = lines
      .filter((line) => line.target === target)
      .sort((a, b) => (boxes.get(a.source)?.middle ?? 0) - (boxes.get(b.source)?.middle ?? 0));
    into.forEach((line, index) => offsets.set(line, (index - (into.length - 1) / 2) * 8));
  }
  return offsets;
}

/** Every line on a path through a stop. */
function through(lines: readonly MapLine[], id: string): ReadonlySet<MapLine> {
  const found = new Set<MapLine>();
  const walk = (at: string, from: 'source' | 'target', to: 'source' | 'target') => {
    for (const line of lines) {
      if (line[from] !== at || found.has(line)) continue;
      found.add(line);
      walk(line[to], from, to);
    }
  };
  walk(id, 'source', 'target');
  walk(id, 'target', 'source');
  return found;
}

/** A line's colour is its source's: the letters stay one colour from the mailbox to the tasks. */
function origins(options: MapOptions): (line: MapLine) => string {
  const sources = options.nodes.filter((node) => node.column === 0).sort((a, b) => a.row - b.row);
  const colours = new Map(sources.map((node, index) => [node.id, ink(seriesColour(index))]));
  const into = (id: string): string | undefined =>
    colours.get(id) ??
    options.lines
      .filter((line) => line.target === id)
      .map((line) => into(line.source))
      .find((colour) => colour !== undefined);
  return (line) => into(line.source) ?? ink('neutral');
}

function box(node: MapNode, left: number, top: number): HTMLElement {
  const element = document.createElement(node.pick === undefined ? 'div' : 'button');
  if (element instanceof HTMLButtonElement) element.type = 'button';
  element.className = node.app === undefined ? 'map-node map-source' : 'map-node';
  element.style.left = `${left}px`;
  element.style.top = `${top}px`;
  element.style.width = `${node.column === 0 ? SOURCE_WIDTH : APP_WIDTH}px`;
  if (node.app !== undefined) {
    const chip = document.createElement('span');
    chip.className = `icon-chip icon-chip-small accent-${node.app.accent}`;
    chip.append(icon(Object.hasOwn(ICONS, node.app.icon) ? (node.app.icon as IconName) : 'link'));
    element.append(chip);
  }
  const words = document.createElement('span');
  words.className = 'map-words';
  const name = document.createElement('b');
  name.textContent = node.title;
  const text = document.createElement('small');
  text.textContent = node.text;
  // A space between them for a reader; the layout sets them on two lines.
  words.append(name, ' ', text);
  element.append(words);
  if (node.app !== undefined) {
    const state = document.createElement('i');
    state.className = 'pc-state';
    state.dataset.state = node.app.state;
    element.append(state);
  }
  return element;
}

/** What a stop says: its tip, and a name that begins with the words on it, so saying them finds it. */
function spoken(node: MapNode): { tip: Tip; label: string } {
  const rows = [
    ...(node.app === undefined ? [] : [{ name: '现在', value: node.app.word }]),
    ...(node.text === '' ? [] : [{ name: '数量', value: node.text }]),
    ...(node.rows ?? []),
  ];
  const said = node.text === '' ? node.title : `${node.title} ${node.text}`;
  return { tip: { title: node.title, rows }, label: node.app === undefined ? said : `${said}，${node.app.word}` };
}

function paint(options: MapOptions, frame: Frame): void {
  const { nodes, lines } = options;
  const count = Math.max(...nodes.map((node) => node.column), 0) + 1;
  const rows = Math.max(...nodes.map((node) => node.row), 0);
  const lefts = columns(frame.width, count);
  const rowHeight = Math.max(ROW_HEIGHT[0], Math.min(ROW_HEIGHT[1], Math.floor(ROWS_HEIGHT / Math.max(1, rows))));
  const top = (row: number): number => row * rowHeight;
  const height = top(rows) + NODE_HEIGHT;
  const boxes = new Map<string, Box>(
    nodes.map((node) => {
      const left = lefts[node.column] ?? 0;
      const right = left + (node.column === 0 ? SOURCE_WIDTH : APP_WIDTH);
      return [node.id, { left, right, middle: top(node.row) + NODE_HEIGHT / 2 }];
    }),
  );
  const names = new Map(nodes.map((node) => [node.id, node.title]));
  const columnOf = new Map(nodes.map((node) => [node.id, node.column]));
  const svg = frame.svg(height);
  const offsets = arrivals(lines, boxes);
  const colour = origins(options);
  const shapes = new Map<MapLine, SVGElement>();
  const light = (on: ReadonlySet<MapLine> | null) => {
    for (const [line, shape] of shapes) {
      if (on === null) delete shape.dataset.light;
      else shape.dataset.light = on.has(line) ? 'on' : 'off';
    }
  };
  for (const line of lines) {
    const from = boxes.get(line.source);
    const to = boxes.get(line.target);
    if (from === undefined || to === undefined) continue;
    const end = to.middle + (offsets.get(line) ?? 0);
    const column = (columnOf.get(line.source) ?? 0) + 1;
    let path = `M${from.right},${from.middle}`;
    if (line.via !== null && column < (columnOf.get(line.target) ?? 0)) {
      // Straight across the column between them, at the row the map names.
      const [enter, leave] = [lefts[column] ?? 0, (lefts[column] ?? 0) + APP_WIDTH];
      const across = top(line.via) + NODE_HEIGHT / 2;
      path += `${curve(from.right, from.middle, enter, across)}H${leave}${curve(leave, across, to.left, end)}`;
    } else path += curve(from.right, from.middle, to.left, end);
    const shape = draw(svg, 'path', {
      d: path,
      class: 'map-line',
      stroke: colour(line),
      'stroke-width': line.width.toFixed(1),
    });
    shapes.set(line, shape);
    const title = `${names.get(line.source) ?? ''} 到 ${names.get(line.target) ?? ''}`;
    const row = { name: '经过', value: line.text ?? '没有计数' };
    frame.marks.add(shape, {
      tip: { title, rows: [row] },
      at: [column - 0.5, (from.middle + end) / 2 / rowHeight],
      light: (on) => light(on ? new Set([line]) : null),
    });
  }
  for (const node of nodes) {
    const element = box(node, lefts[node.column] ?? 0, top(node.row));
    frame.root.append(element);
    frame.marks.add(element, {
      ...spoken(node),
      at: [node.column, node.row],
      light: (on) => light(on ? through(lines, node.id) : null),
      ...(node.pick === undefined ? {} : { pick: node.pick }),
    });
  }
}

export function systemMap(options: MapOptions): Drawing {
  return { label: options.label, minWidth: NARROWEST, paint: (frame) => paint(options, frame) };
}
