import { describe, expect, it } from 'vitest';
import { Page } from '../test/page.ts';
import { analyse, type PagePlace, type SystemPlace } from './analyse.ts';

const read = (page: Page): PagePlace => analyse(page.grey);

function only(page: Page): SystemPlace {
  const { systems } = read(page);
  expect(systems).toHaveLength(1);
  const [system] = systems;
  if (system === undefined) throw new Error('no system');
  return system;
}

/** Barlines in points of the page's picture. */
const cutsOf = (page: Page, system = only(page)): number[] => system.cuts.map(({ x }) => Math.round(x * page.w));
const signs = ({ cuts }: SystemPlace): string =>
  cuts.map(({ opens, closes }) => (closes ? ')' : '') + (opens ? '(' : '') || '|').join(' ');

function near(found: readonly number[], drawn: readonly number[], play = 6): void {
  expect(found).toHaveLength(drawn.length);
  drawn.forEach((x, index) => expect(Math.abs((found[index] ?? 0) - x)).toBeLessThanOrEqual(play));
}

/** A system for the piano with notes in its bars, the clefs clear of them. */
function piano(page: Page, top: number, bars: readonly number[], how: { apart?: boolean; joined?: boolean } = {}) {
  const lines = page.grand(top, { joined: how.joined ?? true });
  const [first = 0] = bars;
  page.notes(lines, lines.left + 5 * page.gap, first);
  bars.forEach((x, index) => {
    page.bar(x, lines, { apart: how.apart ?? false });
    page.notes(lines, x, bars[index + 1] ?? lines.right);
  });
  return (page.bar(lines.right - 2, lines, { apart: how.apart ?? false }), lines);
}

/** The sharps of a key, each at its own height. */
function sharps(page: Page, top: number, at: readonly number[]): void {
  at.forEach((x, k) => {
    const y = top + (([0, 3, -1][k] ?? 0) * page.gap) / 2;
    page.fill(x, y - 18, x + 2, y + 18).fill(x + 6, y - 20, x + 8, y + 16);
    page.stroke(x - 4, y - 5, x + 12, y - 9, 4).stroke(x - 4, y + 9, x + 12, y + 5, 4);
  });
}

/** The C of common time: a bow around the middle line, open to the right, a blob at its upper end. */
function common(page: Page, x: number, top: number): Page {
  const { gap } = page;
  const y = top + 2 * gap;
  for (let turn = 0.6; turn < 2 * Math.PI - 0.6; turn += 0.05)
    page.oval(x + 0.9 * gap * Math.cos(turn), y + gap * Math.sin(turn), 3, 2);
  return page.oval(x + 0.55 * gap, y - 0.6 * gap, 0.3 * gap, 0.3 * gap);
}

describe('staves', () => {
  it('make one system where a line joins them, and each knows its lines', () => {
    const page = new Page();
    const [upper = 0, lower = 0] = piano(page, 200, [420, 730]).tops;
    const system = only(page);
    expect(system.staves).toHaveLength(2);
    near(
      system.staves.map(({ y }) => y * page.w),
      [upper, lower],
      2,
    );
    for (const { gap } of system.staves) expect(gap * page.w).toBeCloseTo(page.gap, 0);
    near([system.left * page.w, system.right * page.w], [80, 1040], 3);
  });

  it('are counted system by system from the top down', () => {
    const page = new Page(1300);
    piano(page, 120, [420, 730]);
    piano(page, 500, [560]);
    piano(page, 880, [360, 560, 800]);
    const { systems } = read(page);
    expect(systems.map(({ staves, cuts }) => `${String(staves.length)}:${String(cuts.length - 1)}`)).toEqual([
      '2:3',
      '2:2',
      '2:4',
    ]);
  });

  it('may stand alone: one staff is a system of its own', () => {
    const page = new Page();
    for (const top of [150, 400]) {
      const lines = page.staff(top);
      page.clef(110, top).notes(lines, 160, 500).bar(500, lines).notes(lines, 500, 1038).bar(1038, lines);
    }
    const { systems } = read(page);
    expect(systems.map(({ staves }) => staves.length)).toEqual([1, 1]);
    for (const system of systems) near(cutsOf(page, system), [80, 501, 1040]);
  });

  it('are not a frame round the page, a title, or rules under it', () => {
    const page = new Page(1000);
    for (const [left, top, right, bottom] of [
      [20, 20, 1080, 24],
      [20, 976, 1080, 980],
      [20, 20, 24, 980],
      [1076, 20, 1080, 980],
    ] as const)
      page.fill(left, top, right, bottom);
    page.word(300, 60, 18, 34).word(420, 120, 14, 18);
    page.fill(200, 160, 900, 162).fill(200, 168, 900, 170);
    piano(page, 420, [420, 730]);
    const system = only(page);
    expect(system.staves).toHaveLength(2);
    // Neither the frame nor the title belongs to the music.
    expect(system.box.top * page.w).toBeGreaterThan(300);
    expect(system.box.bottom * page.w).toBeLessThan(740);
    expect(system.box.left * page.w).toBeGreaterThan(30);
  });

  it('are not found where there is no music', () => {
    expect(read(new Page()).systems).toEqual([]);
    const text = new Page();
    for (let y = 100; y < 700; y += 26) text.word(120, y, 60);
    expect(read(text).systems).toEqual([]);
  });

  it('keep their thin lines on shaded paper', () => {
    const page = new Page();
    piano(page, 200, [420, 730]);
    near(cutsOf(page.shaded()), [80, 421, 731, 1040]);
  });

  it('may lean: the slope is told, and barlines are found all the same', () => {
    const page = new Page();
    piano(page, 200, [420, 730]);
    const { systems, slope } = read(page.leaning(0.012));
    expect(slope).toBeCloseTo(0.012, 3);
    expect(systems.map(({ staves, cuts }) => [staves.length, cuts.length - 1])).toEqual([[2, 3]]);
    expect(Math.abs(read(page).slope)).toBeLessThan(0.0005);
  });
});

describe('barlines', () => {
  it('part a system, and its ends count', () => {
    const page = new Page();
    piano(page, 200, [420, 730]);
    near(cutsOf(page), [80, 421, 731, 1040]);
  });

  it('may leave the space between the staves free, as old engravings do', () => {
    const page = new Page();
    page.brace(piano(page, 200, [360, 560, 800], { apart: true, joined: false }));
    const system = only(page);
    expect(system.staves).toHaveLength(2);
    near(cutsOf(page, system), [80, 361, 561, 801, 1040], 12);
  });

  it('through both staves join them without a line at their left end', () => {
    const page = new Page();
    const lines = page.grand(200, { joined: false });
    page.notes(lines, 150, 500).bar(500, lines).notes(lines, 500, 1038).bar(1038, lines);
    expect(only(page).staves).toHaveLength(2);
  });

  it('may be printed so faintly at the end of a line that they are broken', () => {
    const page = new Page();
    const lines = piano(page, 200, [500, 900]);
    const [upper = 0] = lines.tops;
    for (let y = upper + 5; y < upper + 15 * page.gap; y += 12) page.fill(1036, y, 1042, y + 4, 255);
    near(cutsOf(page), [80, 501, 901, 1040]);
  });

  it('under each other do not make one system of two exercises without a brace', () => {
    const page = new Page();
    piano(page, 200, [360, 560, 800], { apart: true, joined: false });
    expect(read(page).systems.map(({ staves, cuts }) => [staves.length, cuts.length - 1])).toEqual([
      [1, 4],
      [1, 4],
    ]);
  });

  it('may be broken by a word that is written across them', () => {
    const page = new Page();
    const lines = piano(page, 200, [420, 730]);
    const between = (lines.tops[0] ?? 0) + 7 * page.gap;
    page.fill(410, between - 4, 440, between + 18, 255).word(405, between, 4);
    near(cutsOf(page), [80, 421, 731, 1040]);
  });

  it('may lean, or be thin in one staff', () => {
    const page = new Page();
    const lines = piano(page, 200, [420, 860]);
    const [upper = 0, lower = 0] = lines.tops;
    page
      .fill(680, upper, 682, lower + 1)
      .fill(684, lower, 686, lower + 58)
      .fill(675, lower + 20, 689, lower + 24, 255);
    near(cutsOf(page), [80, 421, 681, 861, 1040]);
  });

  it('are not a stem that joins two notes over both staves', () => {
    const page = new Page();
    const [upper = 0, lower = 0] = piano(page, 200, [420, 860]).tops;
    // Two hollow heads on one stem close behind a barline, and two black ones in the middle of a bar.
    page.fill(473, upper, 475, lower + 58).fill(469, lower + 20, 479, lower + 24, 255);
    page.fill(680, upper, 682, lower + 58).fill(675, lower + 20, 689, lower + 24, 255);
    page.note(674, lower, 5, 'none').note(674, upper, 5, 'none');
    near(cutsOf(page), [80, 421, 861, 1040]);
  });

  it('are not stems that stand under each other in both staves', () => {
    const page = new Page();
    const lines = piano(page, 200, [420, 730]);
    const [upper = 0, lower = 0] = lines.tops;
    // Four stems in a line with each other, each as long as its staff is high.
    for (const x of [555, 610, 850, 905]) {
      page.note(x, upper, 8).fill(x + 7, upper - 1, x + 9, upper + 57);
      page.note(x, lower, 8).fill(x + 7, lower - 1, x + 9, lower + 57);
    }
    near(cutsOf(page), [80, 421, 731, 1040]);
  });

  it('do not take the courtesy key at the end of a line for a bar', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 500).bar(500, lines).notes(lines, 500, 940).bar(940, lines);
    // Three sharps for the next line; the staff ends without a barline.
    for (const top of lines.tops) sharps(page, top, [965, 982, 999]);
    near(cutsOf(page), [80, 501, 1040], 8);
  });
});

describe('repeat signs', () => {
  it('have a dot in each of the four spaces in old prints', () => {
    const page = new Page();
    const lines = page.grand(200);
    const dots = [0.5, 1.5, 2.5, 3.5];
    page.notes(lines, 150, 380).repeat(380, lines, 1, dots).notes(lines, 410, 700).repeat(700, lines, -1, dots);
    page.notes(lines, 712, 1030).bar(1038, lines);
    expect(signs(only(page))).toBe('| ( ) |');
  });

  it('may lie a little off where the lines are straight, on paper that was bent', () => {
    for (const off of [-0.12, 0.12]) {
      const page = new Page();
      const lines = page.grand(200);
      page.notes(lines, 150, 700).repeat(700, lines, -1, [1.5 + off, 2.5 + off]);
      page.notes(lines, 712, 1030).bar(1038, lines);
      expect(signs(only(page))).toBe('| ) |');
    }
  });

  it('may have worn dots in one staff, where the other shows them', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 700).repeat(700, lines, -1).notes(lines, 712, 1030).bar(1038, lines);
    const [upper = 0, lower = 0] = lines.tops;
    // The dots of a staff scratched along their middle.
    const wear = (top: number): Page => {
      for (const dot of [1.5, 2.5]) page.fill(682, top + dot * page.gap + 1, 686, top + dot * page.gap + 2, 255);
      return page;
    };
    expect(signs(only(wear(lower)))).toBe('| ) |');
    // Nothing is one where no staff shows them well.
    expect(signs(only(wear(upper)))).toBe('| | |');
  });

  it('may have worn dots in one staff at the beginning of a line too', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 200, 700).bar(700, lines).notes(lines, 712, 1030).bar(1038, lines).repeat(156, lines, 1);
    for (const dot of [1.5, 2.5]) page.fill(172, 354 + dot * page.gap + 1, 176, 354 + dot * page.gap + 2, 255);
    expect(signs(only(page))).toBe('( | |');
  });

  it('close a repeat before the courtesy key at the end of a line', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 500).bar(500, lines).notes(lines, 500, 930).repeat(950, lines, -1);
    for (const top of lines.tops) sharps(page, top, [975, 992, 1009]);
    expect(signs(only(page))).toBe('| | )');
  });

  it('are not two notes in the middle spaces close behind a barline', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 420).bar(420, lines).notes(lines, 470, 1030).bar(1038, lines);
    for (const top of lines.tops) page.note(438, top, 3, 'none').note(438, top, 5, 'none');
    expect(signs(only(page))).toBe('| | |');
  });

  it('are not a natural behind a barline', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 420).bar(420, lines).notes(lines, 470, 1030).bar(1038, lines);
    for (const top of lines.tops) {
      const y = top + 2 * page.gap + 1;
      page.fill(434, y - 20, 436, y + 9).fill(442, y - 9, 444, y + 20);
      page.stroke(434, y - 6, 444, y - 8, 7).stroke(434, y + 8, 444, y + 6, 7);
    }
    expect(signs(only(page))).toBe('| | |');
  });

  it('are not a time signature, whose curls lie where the dots would', () => {
    const page = new Page();
    const lines = page.grand(200);
    // A C behind the key at the line's beginning, and one behind a barline.
    for (const top of lines.tops) common(page, 138, top);
    page.notes(lines, 160, 500).bar(500, lines).notes(lines, 550, 1030).bar(1038, lines);
    for (const top of lines.tops) common(page, 526, top);
    expect(signs(only(page))).toBe('| | |');
  });

  it('open and close a repeat', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 380).repeat(380, lines, 1).notes(lines, 410, 700).repeat(700, lines, -1);
    page.notes(lines, 712, 1030).bar(1038, lines);
    const system = only(page);
    expect(signs(system)).toBe('| ( ) |');
    near(cutsOf(page, system), [80, 387, 694, 1040], 8);
  });

  it('close one and open the next at one barline', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.notes(lines, 150, 520).repeat(536, lines, -1).repeat(536, lines, 1).notes(lines, 566, 1000);
    page.repeat(1038, lines, -1);
    expect(signs(only(page))).toBe('| )( )');
  });

  it('open the first bar of a line behind the clefs without ending one there', () => {
    const page = new Page();
    const lines = page.grand(200);
    page.repeat(150, lines, 1).notes(lines, 180, 600).bar(600, lines).notes(lines, 600, 1030).bar(1038, lines);
    const system = only(page);
    expect(signs(system)).toBe('( | |');
    near(cutsOf(page, system), [80, 601, 1040]);
  });

  it('are not a rest that stands close behind a barline', () => {
    const page = new Page();
    const lines = piano(page, 200, [420, 730]);
    const clear = new Page();
    const own = clear.grand(200);
    clear.notes(own, 150, 420).bar(420, own).notes(own, 490, 1030).bar(1038, own);
    for (const top of lines.tops) clear.rest(434, top);
    expect(signs(only(clear))).toBe('| | |');
    expect(signs(only(page))).toBe('| | | |');
  });
});

/** Whether a system leaves the ink at a point of the page's picture to its neighbour. */
const strange = ({ w }: Page, system: SystemPlace, x: number, y: number): boolean =>
  system.strange.some(
    ({ left, top, right, bottom }) => left <= x / w && x / w <= right && top <= y / w && y / w <= bottom,
  );

describe('what belongs to a system', () => {
  it('reaches as far as its notes, slurs and pedal marks', () => {
    const page = new Page();
    const lines = piano(page, 260, [420, 730]);
    const [upper = 0, lower = 0] = lines.tops;
    // High above and deep below the staves, each on its ledger lines; a finger over the high one, and a long stem.
    page.note(500, upper, -8, 'down').note(640, lower, 17, 'up');
    page.word(496, upper - 6.5 * page.gap, 1).word(300, lower + 7 * page.gap, 3);
    const { box } = only(page);
    expect(box.top * page.w).toBeLessThanOrEqual(upper - 6.5 * page.gap);
    expect(box.bottom * page.w).toBeGreaterThanOrEqual(lower + 8.5 * page.gap + 5);
  });

  it('is told apart where two systems reach into each other', () => {
    const page = new Page(900);
    const first = piano(page, 120, [420, 730]);
    const second = piano(page, 440, [420, 730]);
    const deep = (first.tops[1] ?? 0) + 7 * page.gap;
    const high = second.tops[0] ?? 0;
    // A pedal mark of the first beside a high note of the second: their boxes share rows, not ink.
    page.word(300, deep, 3);
    page.note(600, high, -5, 'up');
    const { systems } = read(page);
    const [upper, lower] = systems;
    if (upper === undefined || lower === undefined) throw new Error('two systems were drawn');
    expect(upper.box.bottom).toBeGreaterThan(lower.box.top);
    expect(strange(page, lower, 301, deep + 7)).toBe(true);
    expect(strange(page, upper, 608, high - 5 * page.gap)).toBe(true);
    expect(strange(page, upper, 301, deep + 7)).toBe(false);
  });

  it('keeps a low note on its ledger lines, close as an accent of the next system may be', () => {
    const page = new Page(1000);
    const lower = piano(page, 150, [420, 730]).tops[1] ?? 0;
    const upper = piano(page, 490, [420, 730]).tops[0] ?? 0;
    // Four ledger lines with a whole note under them, and right below it the accent over a high note.
    const note = lower + 8.5 * page.gap;
    page.note(829, lower, 17, 'none').note(829, upper, -5, 'down');
    page.stroke(821, note + 14, 837, note + 18).stroke(821, note + 22, 837, note + 18);
    const [above, below] = read(page).systems;
    expect((above?.box.bottom ?? 0) * page.w).toBeGreaterThan(note + 6);
    expect((above?.box.bottom ?? 1) * page.w).toBeLessThan(note + 16);
    expect((below?.box.top ?? 0) * page.w).toBeGreaterThan(note);
    expect((below?.box.top ?? 1) * page.w).toBeLessThan(note + 18);
  });

  it('reaches down to an accent under the stem of a very low note', () => {
    const page = new Page(900);
    const lower = piano(page, 200, [420, 730]).tops[1] ?? 0;
    const accent = lower + 12.4 * page.gap;
    page
      .note(843, lower, 17, 'down')
      .stroke(835, accent, 851, accent + 4)
      .stroke(835, accent + 8, 851, accent + 4);
    expect(only(page).box.bottom * page.w).toBeGreaterThan(accent + 8);
  });

  it('takes in a great slur whole, but not what lies beside it and belongs to the system above', () => {
    const page = new Page(1000);
    const first = page.grand(120);
    page.notes(first, 150, 420).bar(420, first).bar(1038, first);
    const top = piano(page, 490, [420, 730]).tops[0] ?? 0;
    const lower = first.tops[1] ?? 0;
    // A slur of the second that rises beside a low note of the first, and a pedal mark right under that note.
    page.note(462, lower, 8, 'down').word(444, lower + 7.8 * page.gap, 3);
    page.slur(440, 900, top + 20, 12 * page.gap);
    const [above, below] = read(page).systems;
    expect((below?.box.top ?? 1) * page.w).toBeLessThan(top + 21 - 12 * page.gap);
    expect((above?.box.bottom ?? 0) * page.w).toBeGreaterThan(lower + 8.8 * page.gap);
  });

  it('keeps a rest that stands over the low end of a long slur of the next system', () => {
    const page = new Page(1000);
    const end = (piano(page, 120, [420, 730]).tops[1] ?? 0) + 4 * page.gap;
    const top = piano(page, end + 12 * page.gap, [420, 730]).tops[0] ?? 0;
    // The slur comes up to the height of the rest, but far to its right.
    const rest = end + 2.6 * page.gap;
    page.word(258, rest, 1, 20).slur(200, 1000, top - page.gap, 6.4 * page.gap);
    const [above, below] = read(page).systems;
    if (above === undefined || below === undefined) throw new Error('two systems were drawn');
    expect(strange(page, above, 260, rest + 10)).toBe(false);
    expect(above.box.bottom * page.w).toBeGreaterThanOrEqual(rest + 20);
    expect(below.box.top * page.w).toBeGreaterThan(rest + 20);
    expect(below.box.top * page.w).toBeLessThanOrEqual(top - 7.3 * page.gap);
  });

  it('gives a slur to the notes that its ends point to, close as it may be to a hairpin of the system above', () => {
    const page = new Page(1000);
    const end = (piano(page, 120, [420, 730]).tops[1] ?? 0) + 4 * page.gap;
    const top = piano(page, end + 12 * page.gap, [420, 730]).tops[0] ?? 0;
    const hairpin = end + 2.5 * page.gap;
    page.stroke(300, hairpin, 700, hairpin - 6).stroke(300, hairpin, 700, hairpin + 6);
    page.slur(180, 1000, top - 3.8 * page.gap, 4.6 * page.gap);
    const [above, below] = read(page).systems;
    expect((above?.box.bottom ?? 0) * page.w).toBeGreaterThanOrEqual(hairpin + 6);
    expect((above?.box.bottom ?? 1) * page.w).toBeLessThan(top - 6 * page.gap);
    expect((below?.box.top ?? 1) * page.w).toBeLessThanOrEqual(top - 8.3 * page.gap);
  });

  it('keeps a pedal mark with its dot, close as the dot may be to a high note of the next system', () => {
    const page = new Page(1000);
    const end = (piano(page, 120, [420, 730]).tops[1] ?? 0) + 4 * page.gap;
    const top = piano(page, end + 10 * page.gap, [420, 730]).tops[0] ?? 0;
    const pedal = end + 2.6 * page.gap;
    page.word(300, pedal, 3).fill(332, pedal + 11, 335, pedal + 14);
    // The high note's stem, from inside of its staff, ends right under the dot, but not under the letters.
    page.fill(345, pedal + 14 + 0.3 * page.gap, 347, top + 20);
    const [above, below] = read(page).systems;
    if (above === undefined || below === undefined) throw new Error('two systems were drawn');
    for (const x of [301, 312, 323, 333]) expect(strange(page, above, x, pedal + 12)).toBe(false);
    expect(above.box.bottom * page.w).toBeGreaterThanOrEqual(pedal + 14);
    expect(below.box.top * page.w).toBeGreaterThan(pedal + 12);
  });

  it('takes in what is joined to its staves, however far it reaches', () => {
    const page = new Page();
    const [upper = 0] = piano(page, 300, [420, 730]).tops;
    // Two notes on a beam twelve spaces up, their stems from inside of the staff.
    const beam = upper - 12 * page.gap;
    page
      .fill(500, beam, 530, beam + 8)
      .fill(500, beam, 502, upper + 20)
      .fill(528, beam, 530, upper + 20);
    expect(only(page).box.top * page.w).toBeLessThanOrEqual(beam);
  });

  it('ends before the staves of the next one, whatever hangs on it', () => {
    const page = new Page(900);
    const lines = piano(page, 120, [420, 730]);
    const [next = 0] = piano(page, 440, [420, 730]).tops;
    // The dark edge of a scan touches the first system and runs on beside the second one.
    page.fill(lines.right, 200, lines.right + 14, 204).fill(lines.right + 14, 100, lines.right + 20, next + 60);
    const [upper, lower] = read(page).systems;
    expect((upper?.box.bottom ?? 1) * page.w).toBeLessThan(next);
    expect((lower?.box.top ?? 0) * page.w).toBeGreaterThan(120 + 15 * page.gap);
  });

  it('takes in staves near it that are too worn to be read, so that they are seen, but no frame, rule or title', () => {
    const page = new Page(1100);
    for (const top of [160, 800]) piano(page, top, [420, 730]);
    page.word(300, 60, 20, 24).fill(80, 1070, 1040, 1072);
    const plain = read(page).systems;
    page.staff(480);
    for (let x = 80; x < 1040; x += 140) page.fill(x, 470, x + 80, 560, 255);
    const { systems } = read(page);
    expect(systems.map(({ staves }) => staves.length)).toEqual([2, 2]);
    expect((systems[0]?.box.top ?? 0) * page.w).toBeGreaterThan(90);
    expect((systems[0]?.box.bottom ?? 0) * page.w).toBeGreaterThan(480 + 4 * page.gap);
    expect(systems[1]?.box).toEqual(plain[1]?.box);
  });

  it('may have a mark in the box of another one, with as much ink there as that has', () => {
    const page = new Page();
    page.grand(300);
    page.fill(500, 280, 560, 282).fill(558, 250, 560, 280).fill(540, 230, 550, 268).fill(700, 180, 712, 192);
    expect(only(page).box.top * page.w).toBeLessThan(231);
  });

  it('includes a tempo that is written high over it, whole', () => {
    const page = new Page(1000);
    piano(page, 120, [420, 730]);
    const top = piano(page, 560, [420, 730]).tops[0] ?? 0;
    page.note(700, top, -7, 'down');
    const tempo = top - 7.3 * page.gap;
    page.word(170, tempo, 12);
    const [upper, lower] = read(page).systems;
    expect((lower?.box.top ?? 1) * page.w).toBeLessThanOrEqual(tempo);
    expect((upper?.box.bottom ?? 1) * page.w).toBeLessThan(tempo);
  });

  it('has a head: the clefs and the key end before the first note', () => {
    const page = new Page();
    piano(page, 200, [420, 730]);
    const { head } = only(page);
    expect(head * page.w).toBeGreaterThan(115);
    expect(head * page.w).toBeLessThan(165);
  });
});

/** Where a page's brackets begin and end, in points of its picture. */
const bracketsOf = (page: Page): number[][] =>
  read(page).systems.flatMap(({ brackets = [] }) =>
    brackets.map(({ from, to }) => [Math.round(from * page.w), Math.round(to * page.w)]),
  );

describe('the brackets of first and second endings', () => {
  /** Bars at 380, 620, 860, and the height above the staff where such things are drawn. */
  const drawn = (): { page: Page; upper: number; over: number } => {
    const page = new Page();
    const [upper = 0] = piano(page, 260, [380, 620, 860]).tops;
    return { page, upper, over: upper - 5 * page.gap };
  };

  it('are found from their hook to their end, closed or open', () => {
    const { page, upper } = drawn();
    page.bracket(382, 615, upper, { closed: true }).bracket(622, 800, upper);
    const found = bracketsOf(page);
    expect(found).toHaveLength(2);
    near(found.flat(), [382, 615, 622, 800], 4);
  });

  it('may run into each other', () => {
    const { page, upper } = drawn();
    page.bracket(382, 622, upper, { closed: true }).bracket(622, 800, upper);
    near(bracketsOf(page).flat(), [382, 622, 622, 800], 6);
  });

  it('are left out of an answer that has none, as in what was kept before they were looked for', () => {
    expect(Object.keys(only(drawn().page))).not.toContain('brackets');
  });

  it('are not a slur, a hairpin, or a line without a hook', () => {
    const { page, over } = drawn();
    page.slur(382, 610, over + 20, 30);
    page.stroke(625, over + 8, 850, over).stroke(625, over + 8, 850, over + 16);
    // Nor the bracket of a triplet, which slants with its notes.
    page.stroke(862, over - 30, 1000, over - 42).fill(862, over - 30, 864, over - 10);
    page.fill(862, over, 1030, over + 2);
    expect(bracketsOf(page)).toEqual([]);
  });

  it('are not an octave line, dashed and hooked at its right end', () => {
    const { page, over } = drawn();
    for (let x = 382; x < 610; x += 14) page.fill(x, over, x + 8, over + 2);
    page.fill(608, over, 610, over + 24);
    // And one that is drawn through.
    page.fill(622, over, 850, over + 2).fill(848, over, 850, over + 24);
    // And one hooked at its left end too.
    for (let x = 862; x < 1030; x += 14) page.fill(x, over, x + 8, over + 2);
    page.fill(862, over, 864, over + 24);
    expect(bracketsOf(page)).toEqual([]);
  });

  it('are not a pedal line under the staves, nor a beam with its stem', () => {
    const page = new Page();
    const [upper = 0, lower = 0] = piano(page, 260, [380, 620, 860]).tops;
    const under = lower + 8 * page.gap;
    page
      .fill(382, under, 610, under + 2)
      .fill(382, under - 20, 384, under)
      .fill(608, under - 20, 610, under);
    page.fill(622, upper - 40, 700, upper - 32).fill(622, upper - 40, 624, upper + 10);
    expect(bracketsOf(page)).toEqual([]);
  });

  it('begin at a barline: one that begins inside of a bar marks something else', () => {
    const { page, upper } = drawn();
    expect(bracketsOf(page.bracket(480, 615, upper))).toEqual([]);
  });
});

describe('what is printed under a page', () => {
  const bottomOf = (page: Page): number => Math.max(...read(page).systems.map(({ box }) => box.bottom * page.w));

  it('is cut off: a copyright line and what stands beside and under it', () => {
    const page = new Page();
    const [, lower = 0] = piano(page, 200, [420, 730]).tops;
    const clear = bottomOf(page);
    const foot = lower + 9 * page.gap;
    page
      .word(250, foot, 45)
      .word(400, foot + 24, 20)
      .fill(230, foot, 236, foot + 38);
    expect(bottomOf(page)).toBeCloseTo(clear, 0);
  });

  it('is cut off below the low notes and pedal marks, which stay', () => {
    const page = new Page();
    const [, lower = 0] = piano(page, 200, [420, 730]).tops;
    // A whole note on its ledger lines reaches deeper than the print beside it begins.
    page.note(900, lower, 19, 'none').word(860, lower + 7 * page.gap, 2);
    const clear = bottomOf(page);
    expect(clear).toBeGreaterThan(lower + 9.9 * page.gap);
    page.word(250, lower + 8.8 * page.gap, 45);
    expect(bottomOf(page)).toBeCloseTo(clear, 0);
  });

  it('is cut off with a short row under it, close as they may stand to the music', () => {
    const page = new Page();
    const [, lower = 0] = piano(page, 200, [420, 730]).tops;
    const clear = bottomOf(page);
    const foot = lower + 6.8 * page.gap;
    page.word(120, foot, 70).word(400, foot + 24, 20);
    expect(bottomOf(page)).toBeCloseTo(clear, 0);
  });

  it('is cut off, but not a sharp, a dot or a pedal mark beside it', () => {
    for (const deep of [3, 4, 5]) {
      const page = new Page(900);
      const [, lower = 0] = piano(page, 200, [420, 730]).tops;
      const foot = lower + (4 + deep) * page.gap;
      const y = lower + 8 * page.gap;
      const marks = [
        [864, y - 20, 880, y + 18],
        [915, y - 6, 921, y],
        [700, y, 755, y + 14],
      ] as const;
      page
        .note(900, lower, 16)
        .oval(918, y - 3, 3, 3)
        .word(700, y, 5);
      page.fill(868, y - 18, 870, y + 18).fill(874, y - 20, 876, y + 16);
      page.stroke(864, y - 5, 880, y - 9, 4).stroke(864, y + 9, 880, y + 5, 4);
      page.word(120, foot, 40);
      const { box, strange } = only(page);
      for (const [left, top, right, bottom] of marks) {
        expect(box.bottom * page.w).toBeGreaterThanOrEqual(bottom - 1);
        const painted = strange.filter(
          (each) =>
            each.left * page.w < right &&
            each.right * page.w > left &&
            each.top * page.w < bottom &&
            each.bottom * page.w > top,
        );
        expect(painted).toEqual([]);
      }
      // The print itself is not shown where the picture ends inside of it.
      if (deep === 5) expect(strange.length).toBeGreaterThan(20);
    }
  });

  it('is not a direction for the player, long and deep as it may be', () => {
    const page = new Page(900);
    const [, lower = 0] = piano(page, 200, [420, 730]).tops;
    // Two rows of it, under a low note.
    const words = lower + 8.6 * page.gap;
    page
      .note(300, lower, 14, 'none')
      .word(310, words, 20)
      .word(310, words + 20, 16);
    expect(bottomOf(page)).toBeGreaterThanOrEqual(words + 33);
  });

  it('is cut off where it stands clear of the music, short as it may be', () => {
    const page = new Page(900);
    const [, lower = 0] = piano(page, 200, [420, 730]).tops;
    const clear = bottomOf(page);
    page.word(470, lower + 9.6 * page.gap, 14);
    expect(bottomOf(page)).toBeCloseTo(clear, 0);
  });

  it('may be the words of a song, which stand under every staff', () => {
    const page = new Page();
    for (const top of [150, 400]) {
      const lines = page.staff(top);
      page.clef(110, top).notes(lines, 160, 500).bar(500, lines).notes(lines, 500, 1038).bar(1038, lines);
      page.word(160, top + 8.3 * page.gap, 40).word(660, top + 8.3 * page.gap, 25);
    }
    for (const { box, staves } of read(page).systems)
      expect(box.bottom).toBeGreaterThan((staves[0]?.y ?? 0) + (8.3 * page.gap + 12) / page.w);
  });
});
