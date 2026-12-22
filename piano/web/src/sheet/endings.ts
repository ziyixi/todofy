/**
 * The brackets over first and second endings: a thin straight line above a system with a short hook down at its left
 * end. A slur bends, a hairpin slants, an octave line is dashed or hooks at its right end, a beam is far thicker.
 */
import type { Ink } from './ink.ts';
import type { Box } from './marks.ts';
import { lineAt, type Staff } from './staves.ts';

interface Track {
  readonly x: number;
  readonly y: number;
  /** Where it was last seen; how much of the way it was ink. */
  endX: number;
  endY: number;
  seen: number;
  /** The farthest it strayed from the staff's own slope, up and down. */
  high: number;
  low: number;
}

/** The most rows a thin line takes. */
const thickest = ({ gap }: Staff): number => Math.max(3, Math.round(gap * 0.34));
/** The most columns a hook takes: twice a line, because the hooks of two brackets can run into each other. */
const hookWidth = ({ gap }: Staff): number => Math.round(gap * 0.65);

/**
 * Follows every thin line that runs along over a staff, from the row `ceiling` down, and over what crosses it. A line
 * ends where another one hangs down from it: the brackets of two endings can touch each other there.
 */
function tracksOf({ on, w }: Ink, staff: Staff, ceiling: number): Track[] {
  const { gap, slope } = staff;
  const thick = thickest(staff);
  const done: Track[] = [];
  let open: Track[] = [];
  const meets = (x: number, y: number) => (track: Track) => Math.abs(track.endY + slope * (x - track.endX) - y) <= 1.1;
  const goOn = (x: number, y: number): void => {
    const away = y - slope * x;
    const track = open.find(meets(x, y));
    if (track === undefined) open.push({ x, y, endX: x, endY: y, seen: 1, high: away, low: away });
    else if (track.endX < x) {
      track.endX = x;
      track.endY = y;
      track.seen++;
      track.high = Math.min(track.high, away);
      track.low = Math.max(track.low, away);
    }
  };
  const end = (which: (track: Track) => boolean): void => {
    done.push(...open.filter(which));
    open = open.filter((track) => !which(track));
  };
  for (let x = Math.max(1, Math.round(staff.left)); x < Math.min(w - 1, staff.right + 2 * gap); x++) {
    const line = lineAt(staff, x, 0);
    const from = Math.max(1, Math.round(ceiling), Math.round(line - 9 * gap));
    const to = Math.round(line - 0.8 * gap);
    for (let y = from; y < to; y++) {
      if (on[y * w + x] === 0) continue;
      const top = y;
      while (on[y * w + x] === 1) y++;
      if (top === from) continue;
      if (y - top <= thick) goOn(x, (top + y - 1) / 2);
      else if (y - top > gap * 0.7) end(meets(x, top + 1));
    }
    end((track) => x - track.endX > gap * 0.5);
  }
  return [...done, ...open];
}

/** How far a hook goes down from a point, in rows; 0 when nothing does, or only something wider. */
function hookAt({ on, w, h }: Ink, x: number, y: number, staff: Staff): number {
  const [thick, width] = [thickest(staff), hookWidth(staff)];
  const start = Math.round(y);
  let row = start;
  for (; row < h && on[row * w + x] === 1; row++) {
    // The first rows are the corner, where the bracket's own line leaves to the right.
    if (row <= start + thick) continue;
    let left = x;
    while (x - left <= width && on[row * w + left - 1] === 1) left--;
    let right = x;
    while (right - left <= width && on[row * w + right + 1] === 1) right++;
    if (right - left >= width) break;
  }
  return row - start;
}

/** The brackets over a system by its top staff: from the hook to where the line ends, and down to the hook's end. */
export function bracketsOf(ink: Ink, staff: Staff, ceiling: number): Box[] {
  const { gap } = staff;
  return tracksOf(ink, staff, ceiling)
    .filter(({ x, endX, seen }) => endX - x > 4 * gap && seen > 0.85 * (endX - x))
    .filter(({ high, low }) => low - high < Math.max(2, gap * 0.32))
    .flatMap((track): Box[] => {
      let deep = 0;
      let left = track.x;
      for (let x = track.x + 1; x >= Math.max(1, track.x - hookWidth(staff)); x--) {
        const hook = hookAt(ink, x, track.y, staff);
        if (hook > deep) [deep, left] = [hook, x];
      }
      if (deep < gap * 0.7 || deep > gap * 5) return [];
      const top = Math.min(track.y, track.endY) - thickest(staff) / 2;
      return [{ left, right: track.endX, top, bottom: Math.max(track.y, track.endY) + deep }];
    });
}
