import { toastRegion } from '@ziyixi/ui-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Source } from '../paper/source.ts';
import type { Passage, Piece } from '../piece.ts';
import { pageOf, pieceOf, strokeOf } from '../test/pieces.ts';
import { Silence } from '../test/sound.ts';
import { Reader } from './reader.ts';

// Nothing is drawn here: jsdom has no canvas.
vi.mock('./strips.ts', () => ({
  Strips: class {
    row = (): Promise<HTMLCanvasElement> => Promise.resolve(document.createElement('canvas'));
    page = (): Promise<HTMLCanvasElement> => Promise.resolve(document.createElement('canvas'));
    forget = (): void => undefined;
    close = (): void => undefined;
  },
}));

const source: Source = {
  count: 2,
  ratio: () => Promise.resolve(1.4),
  draw: () => Promise.resolve(),
  words: () => Promise.resolve([]),
  names: () => Promise.resolve({ title: '', composer: '' }),
  close: () => undefined,
};

const nothing = (): void => undefined;

/** The second and third bar of the made-up piece. */
const passage: Passage = {
  id: 'passage-1',
  from: { page: 1, x: 5000, y: 2000 },
  to: { page: 1, x: 7500, y: 2000 },
  bpm: 60,
  rounds: 3,
  at: 1,
};

beforeEach(() => {
  vi.useFakeTimers();
  screen = [1160, 800];
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => screen[0]);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => screen[1]);
  // The lower half of the screen begins at 400.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return new DOMRect(0, this.closest('.half:last-child') === null ? 0 : 400, 1160, 0);
  });
  Object.assign(Element.prototype, { setPointerCapture: nothing, scrollIntoView: nothing });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = nothing;
      disconnect = nothing;
      constructor(callback: () => void) {
        resized = callback;
      }
    },
  );
  vi.stubGlobal('AudioContext', Silence);
  Silence.made = [];
  away = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => away);
});

let screen: readonly [width: number, height: number] = [1160, 800];
let resized = nothing;
/** The iPad is turned. */
function stand(): void {
  screen = [800, 1160];
  resized();
}

/** Whether the app is looked at. */
let away: DocumentVisibilityState = 'visible';
function leave(to: DocumentVisibilityState): void {
  away = to;
  document.dispatchEvent(new Event('visibilitychange'));
}

const opened: Reader[] = [];
afterEach(() => {
  for (const reader of opened.splice(0)) reader.close();
});

/** Opens a piece as the app does, and answers what is kept of it. */
function open(change: Partial<Piece> = {}): { readonly kept: () => Piece; readonly reader: Reader } {
  let piece = pieceOf('waltz', change);
  let told = false;
  let pencil = false;
  const reader = new Reader(piece, source, {
    change: (how) => (piece = how(piece)),
    close: nothing,
    tellOnce: () => !told && (told = true),
    pencil: () => pencil,
    wrote: () => (pencil = true),
  });
  opened.push(reader);
  document.body.replaceChildren(reader.root, toastRegion());
  reader.start();
  return { kept: () => piece, reader };
}

function press(words: string): void {
  const found = [...document.querySelectorAll('button')].find(({ textContent }) => textContent.startsWith(words));
  if (found === undefined) throw new Error(`no button ${words}`);
  found.click();
}

/** The bars that are tinted, by where the tint lies. */
const lit = (): string[] => [...document.querySelectorAll<HTMLElement>('.lit')].map(({ style }) => style.left);

/** A finger or the pencil on the score. */
function touch(x: number, y = 100, pointerType = 'touch'): void {
  for (const type of ['pointerdown', 'pointerup']) {
    const init = { bubbles: true, isPrimary: true, clientX: x, clientY: y, pointerId: 1, pointerType };
    document.querySelector('.stage')?.dispatchEvent(new PointerEvent(type, init));
    vi.advanceTimersByTime(20);
  }
}

/** A finger that stays on a bar, and the panel it opens. */
function hold(x: number, y = 100): void {
  const init = { bubbles: true, isPrimary: true, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch' };
  document.querySelector('.stage')?.dispatchEvent(new PointerEvent('pointerdown', init));
  vi.advanceTimersByTime(1000);
  document.querySelector('.stage')?.dispatchEvent(new PointerEvent('pointerup', init));
}
const panel = (): string | null | undefined => document.querySelector('.pc-pop')?.getAttribute('aria-label');

/** A finger in the middle, once the hand that wrote is away. */
function callButtons(): void {
  vi.advanceTimersByTime(1000);
  touch(500);
}
const pedal = (key = 'PageDown'): boolean =>
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
const tools = (): string[] => [...document.querySelectorAll('.foot .tool')].map(({ textContent }) => textContent);
const foot = (): string | undefined => document.querySelector<HTMLElement>('.reader')?.dataset['foot'];
const buttons = (): string | undefined => document.querySelector<HTMLElement>('.foot')?.dataset['kind'];
const at = (): string | undefined => document.querySelector<HTMLElement>('.foot')?.dataset['at'];
const line = (): string | undefined => document.querySelector<HTMLElement>('.line span')?.style.width;
const minutes = ({ mine }: Piece): number => Object.values(mine.days).reduce((sum, seconds) => sum + seconds, 0) / 60;

describe('a passage', () => {
  const begin = (change: Partial<Piece> = {}): ReturnType<typeof open> => {
    const opened = open({ passages: [passage], ...change });
    press('练一段');
    press('第 2–3 小节');
    return opened;
  };

  it('counts all the time it is practised, by hand as with the beat', () => {
    const { kept } = begin();
    vi.advanceTimersByTime(20 * 60_000);
    press('回全曲');
    expect(minutes(kept())).toBeCloseTo(20, 1);
    press('练一段');
    press('第 2–3 小节');
    press('开始');
    vi.advanceTimersByTime(6 * 60_000);
    expect(minutes(kept())).toBeGreaterThan(25);
    press('回全曲');
    expect(minutes(kept())).toBeCloseTo(26, 1);
  });

  it('is kept when it was practised for a while, and not when it was a mistake', () => {
    const { kept } = open();
    const choose = (): void => {
      press('练一段');
      touch(600);
      touch(600);
    };
    choose();
    vi.advanceTimersByTime(10_000);
    press('回全曲');
    expect(kept().passages).toEqual([]);
    choose();
    vi.advanceTimersByTime(40_000);
    press('回全曲');
    expect(kept().passages).toHaveLength(1);
  });

  it('may end on a later page than it begins', () => {
    open({ place: { page: 1, x: 3000, y: 2000 } });
    press('练一段');
    touch(300);
    const before = line();
    pedal();
    press('往后');
    expect(line()).not.toBe(before);
    touch(1100, 700);
    expect(document.querySelector('.title b')?.textContent).toBe('第 1–9 小节');
  });

  it('leaves no panel without its button when a pedal starts the beat', () => {
    begin();
    press('更多');
    pedal();
    expect([tools().includes('停'), document.querySelector('.pc-pop')]).toEqual([true, null]);
  });

  it('goes for good only when nobody wants it back', () => {
    const { kept } = begin();
    vi.advanceTimersByTime(60_000);
    press('更多');
    press('不再练这一段');
    expect(kept().passages).toEqual([]);
    press('撤销');
    expect(kept().passages).toMatchObject([{ id: 'passage-1', rounds: 3 }]);
  });

  it('goes on from the rounds another device counted, also when that one took it away', () => {
    const { kept, reader } = begin();
    reader.heard({ ...kept(), passages: [{ ...passage, rounds: 12 }] });
    expect(document.querySelector('.rounds')?.textContent).toBe('练了 12 遍');
    reader.heard({ ...kept(), passages: [] });
    press('开始');
    // Four beats before it begins, then two bars of four.
    vi.advanceTimersByTime(12_500);
    expect(kept().passages).toMatchObject([{ id: 'passage-1', rounds: 13 }]);
  });
});

describe('the time', () => {
  /** Two lines on each of four pages: something is left to turn on every one. */
  const long: Partial<Piece> = { pages: Array.from({ length: 4 }, () => pageOf([0.2, 0.6])) };
  const counted = ({ mine }: Piece): number[] => mine.bars.map((seconds) => Math.round(seconds));

  it('counts to its end for a piece that is on the screen as a whole, and for all its bars', () => {
    const { kept, reader } = open();
    vi.advanceTimersByTime(20 * 60_000);
    reader.close();
    expect(minutes(kept())).toBeCloseTo(20, 1);
    expect(new Set(counted(kept()))).toEqual(new Set([133]));
    expect(kept().mine.bars).toHaveLength(9);
  });

  it('ends after four minutes where somebody who plays has to turn', () => {
    const { kept, reader } = open(long);
    vi.advanceTimersByTime(20 * 60_000);
    reader.close();
    expect(minutes(kept())).toBeCloseTo(4, 1);
  });

  it('goes to the half that is turned from, also where both are on the screen', () => {
    const { kept } = open();
    vi.advanceTimersByTime(60_000);
    pedal();
    const [first = 0] = counted(kept());
    expect(first).toBeGreaterThan(0);
    expect(kept().mine.bars.length).toBeLessThan(9);
  });

  it('counts a visit from its beginning, and one that only looked at the piece not at all', () => {
    const { kept, reader } = open(long);
    vi.advanceTimersByTime(10_000);
    pedal();
    vi.advanceTimersByTime(10_000);
    pedal();
    expect(minutes(kept())).toBe(0);
    vi.advanceTimersByTime(20_000);
    pedal();
    expect(minutes(kept()) * 60).toBeCloseTo(40, 0);
    expect(counted(kept()).filter((seconds) => seconds > 0).length).toBeGreaterThan(6);
    // Long enough by now: what follows counts at once.
    vi.advanceTimersByTime(5000);
    reader.close();
    expect(minutes(kept()) * 60).toBeCloseTo(45, 0);
    const glance = open(long);
    vi.advanceTimersByTime(20_000);
    leave('hidden');
    vi.setSystemTime(Date.now() + 86_400_000);
    leave('visible');
    vi.advanceTimersByTime(20_000);
    glance.reader.close();
    expect(glance.kept().mine).toEqual({ bars: [], days: {} });
  });
});

describe('a passage and its beat', () => {
  const loop = (): ReturnType<typeof open> => {
    const all = open({ passages: [passage] });
    press('练一段');
    press('第 2–3 小节');
    press('开始');
    return all;
  };

  it('stop when the iPad is locked: nobody plays then', () => {
    const { kept } = loop();
    vi.advanceTimersByTime(12_500);
    expect(kept().passages).toMatchObject([{ rounds: 4 }]);
    leave('hidden');
    vi.advanceTimersByTime(60_000);
    leave('visible');
    expect(kept().passages).toMatchObject([{ rounds: 4 }]);
    expect([lit(), tools().includes('开始'), Silence.made[0]?.state]).toEqual([[], true, 'suspended']);
  });

  it('stop when another app takes the sound for good', () => {
    loop();
    vi.advanceTimersByTime(6000);
    const [sound] = Silence.made;
    if (sound === undefined) throw new Error('no sound was made');
    sound.taken = true;
    sound.become('interrupted');
    vi.advanceTimersByTime(3500);
    expect(tools()).toContain('开始');
  });

  it('leave the speed alone once the button that changes it is gone', () => {
    const { kept } = loop();
    const more = document.querySelector('.foot [aria-label="速度加"]');
    more?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    vi.advanceTimersByTime(800);
    pedal();
    const speed = kept().passages[0]?.bpm ?? 0;
    expect(speed).toBeGreaterThan(60);
    vi.advanceTimersByTime(5000);
    expect(kept().passages[0]?.bpm).toBe(speed);
  });

  it('let go of the sound when the piece is closed', () => {
    const { reader } = loop();
    reader.close();
    expect(Silence.made.map(({ state }) => state)).toEqual(['closed']);
  });
});

describe('a walk', () => {
  const start = (change: Partial<Piece> = {}): ReturnType<typeof open> => {
    const all = open(change);
    press('跟着走');
    press('从这里开始');
    return all;
  };

  it('goes on from the bar where a pedal stopped it, with one tap', () => {
    start();
    vi.advanceTimersByTime(10_000);
    const at = lit();
    pedal();
    expect([foot(), lit(), tools()]).toEqual(['shown', at, ['接着走', '静音', '不走了']]);
    // The hands were long at the keys, and the count begins there again.
    vi.advanceTimersByTime(60_000);
    press('接着走');
    vi.advanceTimersByTime(5000);
    expect([lit(), tools()]).toEqual([at, ['停', '静音']]);
    press('停');
    press('不走了');
    expect([lit(), tools().includes('练一段')]).toEqual([[], true]);
  });

  it('begins at the bar a jump led to, and with the whole half once it has come to the end', () => {
    start({ bpm: 208, beats: 2 });
    const first = lit();
    press('停');
    press('不走了');
    press('地图');
    document.querySelector<HTMLElement>('.map-bar[aria-label="第 3 小节"]')?.click();
    press('跟着走');
    press('从这里开始');
    expect(lit()).not.toEqual(first);
    vi.advanceTimersByTime(8000);
    expect([lit(), tools().includes('跟着走')]).toEqual([[], true]);
    press('跟着走');
    press('从这里开始');
    expect(lit()).toEqual(first);
  });

  it('begins again with its own piece, also where another one ends on the same half', () => {
    screen = [500, 1160];
    // Two pieces of two lines each.
    start({ pages: [{ ...pageOf([0.1, 0.3, 0.5, 0.7]), numbers: [[], [4], [], [4]] }], bpm: 208, beats: 2 });
    press('停');
    press('不走了');
    const row = (): number => [...document.querySelectorAll('.row')].findIndex((one) => one.querySelector('.lit'));
    press('地图');
    document.querySelectorAll<HTMLElement>('.map-bar')[6]?.click();
    press('跟着走');
    press('从这里开始');
    expect(row()).toBe(2);
    vi.advanceTimersByTime(10_000);
    expect([lit(), tools().includes('跟着走')]).toEqual([[], true]);
    press('跟着走');
    press('从这里开始');
    expect(row()).toBe(2);
  });

  it('has its buttons on the half that is not played, also when the iPad is turned', () => {
    open();
    pedal();
    callButtons();
    press('跟着走');
    press('从这里开始');
    pedal();
    expect([tools()[0], at()]).toEqual(['接着走', 'top']);
    // Laid anew, the half that is played stands at the top.
    stand();
    expect([tools()[0], at()]).toEqual(['接着走', 'bottom']);
  });

  it('tints the upbeat while it counts, and gives it no beats of its own', () => {
    start({ pages: [{ ...pageOf([0.2, 0.6]), numbers: [[], [3]] }] });
    const upbeat = lit();
    vi.advanceTimersByTime(3800);
    expect([document.querySelector('.count')?.textContent, lit()]).toEqual(['1', upbeat]);
    vi.advanceTimersByTime(500);
    const first = lit();
    expect(first).not.toEqual(upbeat);
    vi.advanceTimersByTime(3000);
    expect(lit()).toEqual(first);
  });

  it('offers the repeats only where there are some', () => {
    open();
    press('跟着走');
    expect(document.querySelector('.panel')?.textContent).not.toContain('反复');
    const page = pageOf([0.2, 0.6]);
    const systems = page.systems.map((system) => ({
      ...system,
      cuts: system.cuts.map((cut, k) => ({ ...cut, closes: k === 2 })),
    }));
    const { kept } = open({ pages: [{ ...page, systems }] });
    press('跟着走');
    press('不反复');
    expect(kept().repeats).toBe(false);
  });
});

describe('the pencil', () => {
  it('writes on clefs that are drawn again as on those of the print', () => {
    const { kept } = open({ passages: [passage] });
    press('练一段');
    press('第 2–3 小节');
    const lines = (): number[] =>
      [...document.querySelectorAll('.half:not([hidden]) .row')].map((row) => row.querySelectorAll('.pen-line').length);
    touch(30, 100, 'pen');
    // The clefs of the made-up pages end at 2000.
    expect(kept().strokes[0]?.points[0]).toBeLessThan(2000);
    expect(lines()).toEqual([1, 1]);
    press('橡皮');
    touch(30, 100, 'pen');
    expect(kept().strokes).toEqual([]);
    expect(lines()).toEqual([0, 0]);
  });

  it('keeps on the last bar what is written beside a passage', () => {
    const { kept } = open({ passages: [{ ...passage, to: passage.from }] });
    press('练一段');
    press('第 2 小节');
    touch(900, 100, 'pen');
    // The bar ends at 6000.
    expect(kept().strokes[0]?.points[0]).toBeGreaterThan(5800);
    expect(kept().strokes[0]?.points[0]).toBeLessThan(6000);
    expect(document.querySelectorAll('.pen-line')).toHaveLength(1);
  });

  it('keeps a line on its own page where two lie side by side, also one that begins in the margin beyond the fold', () => {
    const { systems, ...page } = pageOf([0.2, 0.6]);
    const half = (from: number): typeof systems =>
      systems.map((system) => ({
        ...system,
        left: from + system.left / 2,
        right: from + system.right / 2,
        head: from + system.head / 2,
        cuts: system.cuts.map((cut) => ({ ...cut, x: from + cut.x / 2 })),
        box: { ...system.box, left: from + system.box.left / 2, right: from + system.box.right / 2 },
      }));
    const { kept } = open({ pages: [{ ...page, gutter: 0.5, systems: [...half(0), ...half(0.5)] }] });
    const drawn = (): number => document.querySelectorAll('.half:first-child .pen-line').length;
    touch(1159, 100, 'pen');
    expect(drawn()).toBe(1);
    expect(kept().strokes[0]?.points[0]).toBe(4920);
    pedal();
    pedal();
    touch(1, 100, 'pen');
    expect(drawn()).toBe(1);
    expect(kept().strokes[1]?.points[0]).toBeGreaterThanOrEqual(5000);
  });

  it('chooses a passage as a finger does', () => {
    const { kept } = open();
    press('练一段');
    touch(300, 100, 'pen');
    touch(1100, 100, 'pen');
    expect(document.querySelector('.title b')?.textContent).toBe('第 1–3 小节');
    expect(kept().strokes).toEqual([]);
  });

  it('lays the rubber down with the buttons', () => {
    const { kept } = open({ strokes: [strokeOf('one')] });
    press('写字');
    press('橡皮');
    press('好了');
    touch(300, 100, 'pen');
    expect(kept().strokes).toHaveLength(2);
    callButtons();
    press('写字');
    press('橡皮');
    pedal();
    touch(300, 100, 'pen');
    expect(kept().strokes).toHaveLength(3);
  });

  it('is asked for on a device that never saw one, whatever is written on the piece', () => {
    open({ strokes: [strokeOf('from-the-ipad')] });
    const said = (): boolean =>
      document.querySelector('.foot')?.textContent.includes('只有 Apple Pencil 能写') === true;
    press('写字');
    expect(said()).toBe(true);
    touch(300, 100, 'pen');
    expect([buttons(), said()]).toEqual(['pen', false]);
    press('好了');
    callButtons();
    press('写字');
    expect(said()).toBe(false);
  });

  it('shows how to undo a line, until its buttons are put away', () => {
    open();
    const shown = (): boolean => foot() === 'shown' && buttons() === 'pen';
    touch(300, 100, 'pen');
    expect(shown()).toBe(true);
    pedal();
    expect(shown()).toBe(false);
    touch(300, 100, 'pen');
    expect(shown()).toBe(true);
    press('好了');
    touch(300, 100, 'pen');
    expect(foot()).toBe('hidden');
    callButtons();
    press('写字');
    touch(300, 100, 'pen');
    expect(shown()).toBe(true);
  });

  it('chooses bars like a finger when bars are to be chosen', () => {
    const { kept } = open();
    press('练一段');
    touch(300, 100, 'pen');
    touch(700, 100, 'pen');
    expect(kept().strokes).toEqual([]);
    expect(document.querySelector('.title b')?.textContent).toMatch(/^第 1–/);
  });

  it('keeps its buttons when the iPad is turned under a passage, which would have none then', () => {
    open({ passages: [passage] });
    press('练一段');
    press('第 2–3 小节');
    touch(300, 100, 'pen');
    stand();
    expect([foot(), buttons()]).toEqual(['shown', 'pen']);
  });

  it('leaves the way to stop the beat', () => {
    open();
    press('跟着走');
    press('从这里开始');
    touch(300, 100, 'pen');
    expect(tools()).toEqual(['撤销', '好了']);
    press('好了');
    expect(tools()).toContain('停');
  });

  it('has its buttons on the other half of the screen', () => {
    open();
    touch(300, 700, 'pen');
    expect(at()).toBe('top');
    touch(300, 100, 'pen');
    expect(at()).toBe('bottom');
  });
});

describe('a turn', () => {
  it('stops the beat first, and stays where it is', () => {
    open();
    press('跟着走');
    press('从这里开始');
    vi.advanceTimersByTime(5000);
    const before = line();
    pedal();
    expect([line(), foot(), buttons()]).toEqual([before, 'shown', 'walk']);
    pedal();
    expect(line()).not.toBe(before);
    expect([foot(), lit()]).toEqual(['hidden', []]);
  });

  it('says once how the buttons come back, and takes it along when the piece is closed', () => {
    const { reader } = open();
    const said = (): boolean => foot() === 'shown' && buttons() === 'hint';
    pedal();
    expect(said()).toBe(true);
    // What it tells works at once.
    touch(500);
    expect([foot(), buttons()]).toEqual(['shown', 'main']);
    pedal('PageUp');
    expect(foot()).toBe('hidden');
    reader.root.remove();
    expect(document.body.textContent).toBe('');
  });

  it('is not made by Enter on a button, unless the button was only clicked before', () => {
    open();
    const before = line();
    const size = document.querySelectorAll<HTMLButtonElement>('.foot .tool')[1];
    const enter = (): void => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };
    size?.focus();
    enter();
    expect(line()).toBe(before);
    // A key makes a click without a count: the panel has the focus then.
    size?.click();
    expect(document.activeElement?.closest('.pc-pop')).not.toBeNull();
    size?.focus();
    size?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    enter();
    expect(line()).not.toBe(before);
  });

  it('is not made by the press that closes a panel', () => {
    open();
    const before = line();
    press('大小');
    touch(1000);
    expect([document.querySelector('.pc-pop'), line(), foot()]).toEqual([null, before, 'shown']);
    touch(1000);
    expect(line()).not.toBe(before);
  });
});

it('opens where it was closed, and at its beginning a day after it was played to its end', () => {
  const place = { page: 2, x: 3000, y: 2000 };
  open({ place, opened: Date.now() - 1000 });
  expect(line()).toBe('100%');
  const { kept } = open({ place, opened: Date.now() - 86_400_000 });
  expect(line()).toBe('50%');
  expect(kept()).toMatchObject({ place: { page: 1, y: 2000 }, opened: Date.now() });
  // Left open at its end, the iPad only locked: the same evening it stays there.
  pedal();
  for (const [hours, at] of [
    [0, '100%'],
    [24, '50%'],
  ] as const) {
    leave('hidden');
    vi.setSystemTime(Date.now() + hours * 3_600_000);
    leave('visible');
    expect(line()).toBe(at);
  }
  // Played on over midnight, it was put away only for a moment.
  pedal();
  vi.setSystemTime(Date.now() + 86_400_000);
  leave('hidden');
  leave('visible');
  expect(line()).toBe('100%');
});

it('opens where the owner looked on while a passage was to be chosen', () => {
  const { kept } = open();
  press('练一段');
  press('往后');
  expect(kept().place).toMatchObject({ page: 1, y: 2000 });
  press('算了');
  expect(kept().place).toMatchObject({ page: 2, y: 2000 });
});

it('shows the pages as they are in the file, and goes back to where the score was', () => {
  open();
  const before = line();
  const whole = (): string | null | undefined => document.querySelector('.whole')?.getAttribute('aria-label');
  press('地图');
  press('看原来的整页');
  expect([panel(), whole()]).toEqual([undefined, '第 1 页，共 2 页']);
  pedal();
  expect([whole(), line()]).toEqual(['第 2 页，共 2 页', before]);
  press('往回');
  expect(whole()).toBe('第 1 页，共 2 页');
  press('好了');
  expect(whole()).toBeUndefined();
  pedal();
  expect(line()).not.toBe(before);
});

it('closes the panel of a bar when the iPad is turned, and leaves one that hangs on a button', () => {
  open();
  hold(600);
  expect(panel()).toBe('第 3 小节');
  stand();
  expect([panel(), document.querySelector('.spot'), lit()]).toEqual([undefined, null, []]);
  press('大小');
  screen = [1160, 800];
  resized();
  expect(panel()).toBe('谱子的大小');
});

it('moves the numbers of the first movement only: those of the next one are the print’s', () => {
  // The number at the head of the second line of each page: two pages that both count from 1.
  const pages = [1, 2].map(() => ({ ...pageOf([0.2, 0.6]), numbers: [[], [4]] }));
  open({ pages, first: 11 });
  hold(600);
  expect(panel()).toBe('第 1 页第 13 小节');
  expect(document.querySelectorAll('.pc-pop .step')).toHaveLength(2);
  open({ pages, first: 11, place: { page: 2, x: 3000, y: 2000 }, opened: Date.now() });
  hold(600, 500);
  expect(panel()).toBe('第 2 页第 3 小节');
  expect(document.querySelectorAll('.pc-pop .step')).toHaveLength(0);
  expect(document.querySelector('.pc-pop .number')?.textContent).toBe('3');
  press('从这里跟着走');
  vi.advanceTimersByTime(60_000);
  expect(buttons()).not.toBe('walk');
});

it('takes two fingers to the next size that is another', () => {
  // Lying, three rows a system are no larger than two here.
  const { kept } = open({ parts: 2 });
  const pinch = (from: number, to: number): void => {
    // The end of the touch is not heard: the row under the fingers was laid anew.
    for (const [type, apart] of [
      ['touchstart', from],
      ['touchmove', from],
      ['touchmove', to],
    ] as const) {
      const touches = [0, apart].map((clientX) => ({ clientX, clientY: 0 }));
      document.querySelector('.stage')?.dispatchEvent(Object.assign(new Event(type), { touches }));
    }
  };
  const rows = (): number => document.querySelectorAll('.row').length;
  const before = rows();
  pinch(100, 140);
  expect([kept().parts, rows()]).toEqual([3, before]);
  pinch(200, 140);
  expect(kept().parts).toBe(1);
  expect(rows()).not.toBe(before);
});
