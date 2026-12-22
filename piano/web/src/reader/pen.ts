/** Writing on the score with the pencil: lines belong to their system, so they stay on their note at any size. */
import { heightOf, systemNear } from '../anchor.ts';
import { newId, UNIT, type Colour, type Stroke } from '../piece.ts';
import type { Score, ScoreSystem } from '../score.ts';
import { endsOf, liesIn, passes, pathOf, thinned } from './ink.ts';
import type { Paper, Part, Stage } from './stage.ts';

const SVG = 'http://www.w3.org/2000/svg';
/** The width of a line: about half a millimetre on paper. */
const WIDTH = 24;
const REACH = 80;
const MOST_UNDO = 60;

export type Tool = Colour | 'rubber';

/** One thing the pencil did: a line that came, or one that went. */
interface Step {
  readonly stroke: Stroke;
  readonly came: boolean;
}

/** The line the pencil is writing. */
interface Writing {
  readonly paper: Paper;
  readonly colour: Colour;
  readonly points: number[];
  readonly path: SVGPathElement;
  time: number;
}

/** A line as it is drawn, moved right `by` a share of the page's width. */
function line(points: readonly number[], colour: Colour, width: number, by = 0): SVGPathElement {
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', pathOf(points));
  path.setAttribute('class', 'pen-line');
  // The picture over a row counts in page widths.
  path.setAttribute('transform', `translate(${String(by)}) scale(${String(1 / UNIT)})`);
  path.dataset['colour'] = colour;
  path.setAttribute('stroke-width', String(width));
  return path;
}

const middleOf = (points: readonly number[]): number => endsOf(points).reduce((sum, end) => sum + end / 2 / UNIT, 0);

/**
 * How far a new line moves to where it is kept, so that it stays in sight where it was written: from clefs that are
 * drawn again to those of the print, and back from beyond the last bar of a row, where on the page the next one stands.
 */
function homeOf({ from, to, again }: Part, points: readonly number[]): number {
  const middle = middleOf(points);
  if (middle < from) return -again;
  // A little before the barline: what stands on it shows in the next row too.
  return middle > to ? to - (endsOf(points)[1] + REACH) / UNIT : 0;
}

/**
 * How far a line moves to lie on its own page. Where two pages lie side by side on one picture its first point tells
 * which of them it is on (`systemNear`), and one may begin in the margin beyond the fold.
 */
function overFold(score: Score, { page, place }: ScoreSystem, points: readonly number[], home: number): number {
  const gutter = score.pages[page]?.gutter;
  if (gutter === undefined) return 0;
  const isLeft = place.left < gutter;
  if (Math.round((points[0] ?? 0) + home * UNIT) < gutter * UNIT === isLeft) return 0;
  const [low, high] = endsOf(points).map((x) => x / UNIT + home);
  return isLeft ? gutter - (high ?? 0) - REACH / UNIT : gutter - (low ?? 0) + REACH / UNIT;
}

export class Pen {
  tool: Tool = 'red';
  /** What was written changed; `wrote` tells a new line from one taken away. */
  onChange: (how: (strokes: readonly Stroke[]) => readonly Stroke[], wrote: boolean) => void = () => undefined;
  private strokes: readonly Stroke[] = [];
  private readonly systems = new Map<string, number>();
  private readonly steps: Step[] = [];
  private readonly stage: Stage;
  private readonly score: Score;
  private open: Writing | null = null;
  /** The pencil came down as a rubber and stays one until it leaves: a turn meanwhile puts the rubber away. */
  private rubbing = false;

  constructor(stage: Stage, score: Score, strokes: readonly Stroke[]) {
    this.stage = stage;
    this.score = score;
    this.strokes = strokes;
    stage.onRow = (part, over) => {
      for (const { stroke, by } of this.shown(part)) over.append(line(stroke.points, stroke.colour, stroke.width, by));
    };
  }

  get canUndo(): boolean {
    return this.steps.length > 0;
  }

  /** What is written now, also by another device. */
  show(strokes: readonly Stroke[]): void {
    if (strokes === this.strokes) return;
    const [before, now] = [new Set(this.strokes), new Set(strokes)];
    const other = [
      ...this.strokes.filter((stroke) => !now.has(stroke)),
      ...strokes.filter((stroke) => !before.has(stroke)),
    ];
    this.strokes = strokes;
    for (const system of new Set(other.map((stroke) => this.systemOf(stroke)))) this.stage.rewrite(system);
  }

  private systemOf({ id, page, system, points: [x = 0] }: Stroke): number {
    const known = this.systems.get(id) ?? systemNear(this.score, { page, x, y: system });
    this.systems.set(id, known);
    return known;
  }

  /** The lines that a row shows, each with how far it is moved right there. */
  private shown({ system, from, to, again }: Part): { readonly stroke: Stroke; readonly by: number }[] {
    const all = [];
    for (const stroke of this.strokes) {
      if (this.systemOf(stroke) !== system) continue;
      if (liesIn(stroke.points, from * UNIT, to * UNIT)) all.push({ stroke, by: 0 });
      // What is written on the clefs stands on them wherever they are drawn again.
      if (middleOf(stroke.points) + again < from) all.push({ stroke, by: again });
    }
    return all;
  }

  private step({ stroke, came }: Step): void {
    this.onChange((strokes) => (came ? [...strokes, stroke] : strokes.filter(({ id }) => id !== stroke.id)), came);
  }

  private do(step: Step): void {
    this.steps.push(step);
    if (this.steps.length > MOST_UNDO) this.steps.shift();
    this.step(step);
  }

  undo(): void {
    const last = this.steps.pop();
    if (last !== undefined) this.step({ stroke: last.stroke, came: !last.came });
  }

  use(event: PointerEvent, phase: 'down' | 'move' | 'up'): void {
    const between = phase === 'move' ? event.getCoalescedEvents() : [];
    const parts = between.length > 0 ? between : [event];
    if (phase === 'down') {
      this.rubbing = this.tool === 'rubber';
      if (this.tool !== 'rubber') this.begin(event.clientY, this.tool);
    }
    if (this.rubbing) {
      for (const { clientX, clientY } of parts) this.rub(clientX, clientY);
      return;
    }
    const { open } = this;
    if (open === null) return;
    for (const { clientX, clientY, timeStamp } of parts) {
      // Safari hands some points over twice.
      if (timeStamp <= open.time) continue;
      open.time = timeStamp;
      open.points.push(...open.paper.at(clientX, clientY).map((share) => share * UNIT));
    }
    open.path.setAttribute('d', pathOf(open.points));
    open.paper.over.append(open.path);
    if (phase === 'up') this.finish(open);
  }

  private begin(clientY: number, colour: Colour): void {
    // One that Safari broke off leaves nothing behind.
    this.open?.path.remove();
    const paper = this.stage.paper(clientY);
    this.open = paper === null ? null : { paper, colour, points: [], path: line([], colour, WIDTH), time: -1 };
  }

  private finish({ paper: { part }, colour, points, path }: Writing): void {
    this.open = null;
    path.remove();
    const system = this.score.systems[part.system];
    if (points.length === 0 || system === undefined) return;
    const home = homeOf(part, points);
    const by = (home + overFold(this.score, system, points, home)) * UNIT;
    const stroke = {
      id: newId(),
      page: system.page + 1,
      system: heightOf(system),
      colour,
      width: WIDTH,
      points: thinned(points.map((value, k) => (k % 2 === 0 ? value + by : value))),
    };
    this.do({ stroke, came: true });
  }

  private rub(clientX: number, clientY: number): void {
    const paper = this.stage.paper(clientY);
    if (paper === null) return;
    const [x, y] = paper.at(clientX, clientY);
    const hit = this.shown(paper.part).find(({ stroke: { points }, by }) =>
      passes(points, (x - by) * UNIT, y * UNIT, REACH),
    );
    if (hit !== undefined) this.do({ stroke: hit.stroke, came: false });
  }
}
