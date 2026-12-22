/**
 * The feed's own small pictures, for a story without a chart: one motif a subject, laid out differently for each
 * heading so two stories side by side do not look the same. They carry no data and no meaning beyond the subject, so
 * a screen reader never hears of them.
 */
import type { ReactNode } from 'react';

/** Numbers from 0 to 1 that are always the same for the same text. */
export function seeded(text: string): () => number {
  let state = 0x811c9dc5;
  for (const letter of text) state = Math.imul(state ^ (letter.codePointAt(0) ?? 0), 0x01000193);
  return () => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
    const mixed = Math.imul(state ^ (state >>> 13), 0x297a2d39);
    return ((mixed ^ (mixed >>> 16)) >>> 0) / 2 ** 32;
  };
}

type Next = () => number;
const between = (next: Next, from: number, to: number): number => Math.round((from + next() * (to - from)) * 10) / 10;
const range = (length: number): number[] => Array.from({ length }, (_, index) => index);

/** A globe with a few places and the ways between them. */
function World(next: Next): ReactNode {
  const [x, y, r] = [between(next, 146, 174), between(next, 86, 96), between(next, 62, 72)];
  const tilt = between(next, -24, 24);
  const places = range(4).map((index) => {
    const angle = (index / 4) * Math.PI * 2 + next();
    return [x + Math.cos(angle) * r * 0.72, y + Math.sin(angle) * r * 0.6] as const;
  });
  return (
    <>
      <circle cx={x} cy={y} r={r} opacity={0.14} />
      <g transform={`rotate(${tilt} ${x} ${y})`} className="art-line" opacity={0.45}>
        <circle cx={x} cy={y} r={r} />
        {[0.38, 0.78].map((part) => (
          <ellipse key={part} cx={x} cy={y} rx={r * part} ry={r} />
        ))}
        {[-0.5, 0, 0.5].map((part) => {
          const half = r * Math.sqrt(1 - part * part);
          return <line key={part} x1={x - half} x2={x + half} y1={y + r * part} y2={y + r * part} />;
        })}
      </g>
      {places.slice(1).map(([px, py], index) => {
        const [fromX, fromY] = places[index]!;
        const lift = between(next, 34, 62);
        return (
          <path
            key={px}
            className="art-line strong"
            d={`M${fromX} ${fromY}Q${(fromX + px) / 2} ${(fromY + py) / 2 - lift} ${px} ${py}`}
          />
        );
      })}
      {places.map(([px, py]) => (
        <circle key={px} cx={px} cy={py} r={4.5} />
      ))}
    </>
  );
}

/** Layers of points, all joined, with one way through them. */
function Network(next: Next): ReactNode {
  const layers = [3, between(next, 0, 1) > 0.5 ? 5 : 4, 5, 3].map((many, layer) =>
    range(many).map((index) => [58 + layer * 68, 90 + (index - (many - 1) / 2) * 31 + between(next, -4, 4)] as const),
  );
  const way = layers.map((layer) => layer[Math.floor(next() * layer.length)]!);
  return (
    <>
      <g className="art-line" opacity={0.22}>
        {layers
          .slice(1)
          .flatMap((layer, before) =>
            layer.flatMap(([x, y]) =>
              layers[before]!.map(([fromX, fromY]) => (
                <line key={`${fromX} ${fromY} ${x} ${y}`} x1={fromX} y1={fromY} x2={x} y2={y} />
              )),
            ),
          )}
      </g>
      <path className="art-line strong" d={`M${way.map(([x, y]) => `${x} ${y}`).join('L')}`} />
      {layers.flat().map((point) => (
        <circle
          key={point.join(' ')}
          cx={point[0]}
          cy={point[1]}
          r={way.includes(point) ? 8 : 6}
          opacity={way.includes(point) ? 1 : 0.4}
        />
      ))}
    </>
  );
}

/** Ways around a nucleus. */
function Orbits(next: Next): ReactNode {
  const [x, y, turn] = [between(next, 146, 174), 90, between(next, 0, 60)];
  return (
    <>
      {range(9).map((index) => (
        <circle
          key={index}
          cx={between(next, 14, 306)}
          cy={between(next, 12, 168)}
          r={between(next, 1.5, 3)}
          opacity={0.3}
        />
      ))}
      {[0, 60, 120].map((angle) => (
        <g key={angle} transform={`rotate(${turn + angle} ${x} ${y})`}>
          <ellipse className="art-line" cx={x} cy={y} rx={72} ry={25} opacity={0.5} />
          <circle cx={x + (next() > 0.5 ? 72 : -72)} cy={y} r={6} />
        </g>
      ))}
      <circle cx={x} cy={y} r={24} opacity={0.18} />
      <circle cx={x} cy={y} r={12} />
    </>
  );
}

/** Coins on a table, in piles. */
function Coins(next: Next): ReactNode {
  return (
    <>
      <line className="art-line" x1={26} x2={294} y1={150} y2={150} opacity={0.4} />
      {range(4).map((pile) => {
        const x = 62 + pile * 65 + between(next, -8, 8);
        const many = 2 + Math.floor(next() * 6);
        return range(many).map((coin) => {
          const [left, top] = [x - 25 + between(next, -3, 3), 137 - coin * 15];
          return (
            <g key={`${pile} ${coin}`}>
              <rect x={left} y={top} width={50} height={12} rx={6} opacity={coin === many - 1 ? 0.9 : 0.24} />
              <line className="art-line" x1={left + 9} x2={left + 41} y1={top + 6} y2={top + 6} opacity={0.3} />
            </g>
          );
        });
      })}
    </>
  );
}

/** A chip and the wires that leave it. */
function Chip(next: Next): ReactNode {
  const [x, y] = [160, 90];
  const wires = [-1, 1].flatMap((side) =>
    range(5).map((index) => {
      const from = y - 32 + index * 16;
      const [bend, end] = [between(next, 14, 46), between(next, 78, 118)];
      const to = from + (index - 2) * between(next, 2, 9);
      return { key: `${side} ${index}`, from, to, side, bend, end };
    }),
  );
  return (
    <>
      {wires.map(({ key, from, to, side, bend, end }) => (
        <g key={key} opacity={0.6}>
          <path
            className="art-line"
            d={`M${x + side * 44} ${from}h${side * bend}L${x + side * (44 + bend + Math.abs(to - from))} ${to}H${x + side * (44 + end)}`}
          />
          <circle cx={x + side * (44 + end)} cy={to} r={3.6} />
        </g>
      ))}
      <rect x={x - 44} y={y - 44} width={88} height={88} rx={10} opacity={0.2} />
      <rect className="art-line strong" x={x - 44} y={y - 44} width={88} height={88} rx={10} />
      <rect x={x - 22} y={y - 22} width={44} height={44} rx={5} opacity={0.85} />
    </>
  );
}

/** Cells, one of them marked. */
function Cells(next: Next): ReactNode {
  const cells = range(7).map((index) => ({
    x: 56 + (index % 4) * 70 + (index > 3 ? 35 : 0) + between(next, -8, 8),
    y: (index > 3 ? 126 : 58) + between(next, -8, 8),
    r: between(next, 25, 36),
  }));
  const marked = Math.floor(next() * cells.length);
  return (
    <>
      {cells.map(({ x, y, r }, index) => (
        <g key={x}>
          <circle cx={x} cy={y} r={r} opacity={index === marked ? 0.34 : 0.13} />
          <circle className="art-line" cx={x} cy={y} r={r} opacity={0.4} />
          {index === marked ? (
            <path d={`M${x - 4} ${y - 13}h8v9h9v8h-9v9h-8v-9h-9v-8h9z`} />
          ) : (
            <circle cx={x + between(next, -6, 6)} cy={y + between(next, -6, 6)} r={r * 0.28} opacity={0.5} />
          )}
        </g>
      ))}
    </>
  );
}

/** Pages with one line that matters, under a glass. */
function Pages(next: Next): ReactNode {
  const line = 1 + Math.floor(next() * 4);
  const [glassX, glassY] = [between(next, 176, 208), 52 + line * 17];
  return (
    <>
      {[-9, 5].map((turn) => (
        <rect
          key={turn}
          x={106}
          y={24}
          width={104}
          height={136}
          rx={5}
          opacity={0.14}
          transform={`rotate(${turn} 158 92)`}
        />
      ))}
      <rect className="art-paper" x={106} y={24} width={104} height={136} rx={5} />
      {range(6).map((index) => (
        <rect
          key={index}
          x={120}
          y={46 + index * 17}
          width={index === line ? 74 : between(next, 40, 76)}
          height={6}
          rx={3}
          opacity={index === line ? 0.95 : 0.25}
        />
      ))}
      <circle cx={glassX} cy={glassY} r={27} opacity={0.12} />
      <circle className="art-line strong" cx={glassX} cy={glassY} r={27} />
      <line className="art-line strong" x1={glassX + 20} y1={glassY + 20} x2={glassX + 42} y2={glassY + 42} />
    </>
  );
}

/** Hills one behind another, and the sun. */
function Hills(next: Next): ReactNode {
  return (
    <>
      <circle cx={between(next, 70, 250)} cy={58} r={24} opacity={0.75} />
      {[88, 110, 134].map((top, index) => {
        const [first, second] = [between(next, -26, 20), between(next, -20, 26)];
        return (
          <path
            key={top}
            opacity={0.18 + index * 0.16}
            d={`M0 ${top}C70 ${top + first} 110 ${top - first} 170 ${top + second / 2}S270 ${top + second} 320 ${top}V180H0Z`}
          />
        );
      })}
    </>
  );
}

const MOTIFS: Readonly<Record<string, (next: Next) => ReactNode>> = {
  world: World,
  ai_ml: Network,
  science: Orbits,
  economy: Coins,
  technology: Chip,
  health: Cells,
  feature: Pages,
};

export function Art({ kind, seed }: { kind: string | undefined; seed: string }) {
  return (
    <svg className="art" viewBox="0 0 320 180" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      {(MOTIFS[kind ?? ''] ?? Hills)(seeded(seed))}
    </svg>
  );
}
