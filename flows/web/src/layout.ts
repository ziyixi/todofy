/** A definition is topologically ordered. Give parallel branches separate lanes in their own layer. */
export interface Box {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
interface Edge {
  readonly sourceStep: string;
  readonly targetStep: string;
}
const HEIGHT = 54;
const SPACE = 26;

export function layers(ids: readonly string[], edges: readonly Edge[]) {
  const depth = new Map([['', 0]]);
  const rows = [['']];
  for (const id of ids) {
    const parents = edges.filter((edge) => edge.targetStep === id);
    const level = parents.length
      ? Math.max(...parents.map(({ sourceStep }) => depth.get(sourceStep) ?? 0)) + 1
      : rows.length;
    depth.set(id, level);
    (rows[level] ??= []).push(id);
  }
  return rows;
}

export function arrange(ids: readonly string[], edges: readonly Edge[], width: number) {
  const groups = layers(ids, edges);
  const vertical = width < Math.max(510, groups.length * 136 - SPACE);
  const maxLanes = Math.max(...groups.map((group) => group.length));
  const tracks = vertical ? groups.length : maxLanes;
  const height = tracks * HEIGHT + (tracks - 1) * (vertical ? 36 : SPACE);
  const slot = (width + SPACE) / groups.length;
  const nodes: Box[] = [];
  for (const [i, group] of groups.entries()) {
    const lane = (width + 10) / group.length;
    const w = vertical ? Math.min(205, lane - 10) : Math.min(164, slot - SPACE);
    for (const [j, id] of group.entries()) {
      const x = vertical ? j * lane + (lane - 10 - w) / 2 : (i * (width - w)) / Math.max(1, groups.length - 1);
      const y = vertical ? i * (HEIGHT + 36) : ((height + SPACE) / group.length) * (j + 0.5) - (HEIGHT + SPACE) / 2;
      nodes.push({ id, x, y, w, h: HEIGHT });
    }
  }
  return { height, nodes, vertical };
}

/** Cubic connectors meet the centre of each edge, with a point halfway along for the branch name. */
export function connection(a: Box, b: Box, vertical: boolean) {
  const start = vertical ? ([a.x + a.w / 2, a.y + a.h] as const) : ([a.x + a.w, a.y + a.h / 2] as const);
  const end = vertical ? ([b.x + b.w / 2, b.y] as const) : ([b.x, b.y + b.h / 2] as const);
  const x = (start[0] + end[0]) / 2;
  const y = (start[1] + end[1]) / 2;
  const controls = vertical ? [start[0], y, end[0], y] : [x, start[1], x, end[1]];
  return { x, y, path: 'M' + start.join(' ') + ' C' + controls.join(' ') + ' ' + end.join(' ') };
}
