import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bars,
  binTotals,
  columns,
  cutAt,
  dayBins,
  dayGroups,
  flow,
  heat,
  history,
  HOUR,
  hourBins,
  matrix,
  mountChart,
  rangeChoices,
  rangeOf,
  rangeSpan,
  rangeWords,
  rowName,
  ring,
  spanWords,
  spark,
  split,
  systemMap,
  textWidth,
  timeline,
  tookWords,
  type Drawing,
} from '../src/index.ts';
import { GROUP_GAP } from '../src/grid.ts';
import { places } from '../src/map-dots.ts';
import { fitText } from '../src/svg.ts';

/** Paints a drawing on the page; without a layout engine it is 720 px wide. */
function paint(drawing: Drawing) {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, view: mountChart(host, drawing) };
}

const names = (host: Element, role = 'img') =>
  [...host.querySelectorAll(`[role="${role}"]`)].map((node) => node.getAttribute('aria-label'));

function press(node: Element | null, key: string): void {
  node?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

describe('columns', () => {
  const at = ['12/9', '12/10', '12/11'];

  it('names each day with its parts and their sum, and says when nothing was recorded', () => {
    const { host } = paint(
      columns({
        label: '每天多少封',
        at,
        series: [
          { name: '要看的', values: [2, 3, null] },
          { name: '其他', values: [10, 1, null] },
        ],
      }),
    );
    expect(names(host)).toEqual([
      '12/9，要看的 2，其他 10，合计 12',
      '12/10，要看的 3，其他 1，合计 4',
      '12/11，没有记录',
    ]);
    expect(host.querySelectorAll('.pc-chart-gap')).toHaveLength(1);
    expect(host.querySelector('.pc-chart-paper')?.getAttribute('aria-label')).toBe('每天多少封');
  });

  it('says why a column has no value where the page knows it, and else that nothing was recorded', () => {
    const note = (index: number) => ['都成功', '放弃了'][index];
    const { host } = paint(columns({ label: '用时', at, series: [{ name: '用时', values: [4, null, null] }], note }));
    expect(names(host)).toEqual(['12/9，4，都成功', '12/10，放弃了', '12/11，没有记录']);
  });

  it('never names half of a whole thing on its axis', () => {
    const { host } = paint(columns({ label: '次数', at, series: [{ name: '次', values: [0, 1, 0] }] }));
    expect([...host.querySelectorAll('text[text-anchor="end"]')].map((text) => text.textContent)).toEqual(['0', '1']);
  });

  it('opens a day, by a click or by Enter, and dims the days around the open one', () => {
    const pick = vi.fn();
    const { host } = paint(
      columns({ label: '次数', at, series: [{ name: '次', values: [1, 2, 3] }], selected: 1, pick }),
    );
    const marks = [...host.querySelectorAll('[role="button"]')];
    marks[2]?.dispatchEvent(new MouseEvent('click'));
    press(marks[0] ?? null, 'Enter');
    expect(pick.mock.calls).toEqual([[2], [0]]);
    expect(host.querySelectorAll('.pc-chart-column[data-dim]')).toHaveLength(2);
  });

  it('lights up no more than the plot when two columns stand far apart', () => {
    const { host } = paint(
      columns({ label: '钱', at: ['从哪来', '到哪去'], series: [{ name: '元', values: [4, 4] }] }),
    );
    const hits = [...host.querySelectorAll('.pc-chart-hit')].map((rect) =>
      ['x', 'width'].map((name) => Number(rect.getAttribute(name))),
    );
    const [[from = 0, width = 0] = [], [next = 0, last = 0] = []] = hits;
    // The plot begins where the lines behind it begin, right of the numbers on the axis.
    expect(from).toBe(Number(host.querySelector('line')?.getAttribute('x1')));
    expect(next + last).toBe(720);
    // Between them no place answers for neither.
    expect(from + width).toBeCloseTo(next);
  });

  it('keeps whole numbers on a scale that counts things', () => {
    const { host } = paint(columns({ label: '次数', at, series: [{ name: '次', values: [1, 0, 2] }] }));
    const ticks = [...host.querySelectorAll('text[text-anchor="end"]')].map((node) => node.textContent);
    expect(ticks).toEqual(['0', '1', '2']);
  });

  it('keeps the last date clear of the one before it when it moves in from the edge', () => {
    const days = Array.from({ length: 60 }, (_, index) => `10/${index + 10}`);
    const { host } = paint(columns({ label: '次数', at: days, series: [{ name: '次', values: days.map(() => 1) }] }));
    const feet = [...host.querySelectorAll('text[text-anchor="middle"]')].map((node) => Number(node.getAttribute('x')));
    const gaps = feet.slice(1).map((at, index) => at - (feet[index] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThan(textWidth('10/69', 11) + 5);
  });

  it('writes the name of a limit under its line where the line is the top of the chart', () => {
    const name = (value: number) => {
      const reference = { name: '额度', value };
      const { host } = paint(
        columns({ label: '占用', at, series: [{ name: 'GB', values: [90, 80, 100] }], reference }),
      );
      const text = [...host.querySelectorAll('text')].find((node) => node.textContent === '额度');
      return Number(text?.getAttribute('y')) - Number(host.querySelector('.pc-chart-reference')?.getAttribute('y1'));
    };
    expect(name(100)).toBeGreaterThan(10);
    expect(name(50)).toBeLessThan(0);
  });

  it('hangs what ended under the zero line, counted without a sign and never summed with what began', () => {
    const series = [
      { name: '开始', values: [3, 0, null] },
      { name: '结束', values: [0, 2, null], down: true },
    ];
    const { host } = paint(columns({ label: '每年', at, series }));
    expect(names(host)).toEqual(['12/9，开始 3，结束 0', '12/10，开始 0，结束 2', '12/11，没有记录']);
    const ticks = [...host.querySelectorAll('text[text-anchor="end"]')].map((node) => node.textContent);
    expect(ticks.every((tick) => !tick?.includes('-'))).toBe(true);
    const zero = Number(host.querySelector('.pc-chart-gap')?.getAttribute('y1')) + 1;
    const ends = [...host.querySelectorAll('path')].map((bar) =>
      /,([\d.]+)V([\d.]+)/
        .exec(bar.getAttribute('d') ?? '')
        ?.slice(1)
        .map(Number),
    );
    expect(ends.map((end) => end?.[0])).toEqual([zero, zero]);
    expect(ends[0]?.[1]).toBeLessThan(zero);
    expect(ends[1]?.[1]).toBeGreaterThan(zero);
  });
});

describe('columns far above the rest', () => {
  const values = [1372, 23028, 2228, null, 9, 3, 5, 8, 19, 7, 4];
  const at = values.map((_, index) => `12/${index + 11}`);
  const drawn = (options: { cut?: boolean; figures?: boolean; max?: number }, numbers = values) =>
    paint(columns({ label: '新联系', at, height: 200, series: [{ name: '条', values: numbers }], ...options })).host;
  const figures = (host: Element) =>
    [...host.querySelectorAll('.pc-chart-figure')].map((node) => [node.textContent, Number(node.getAttribute('y'))]);
  /** The top of each column, from its path: the least of the heights it passes. */
  const tops = (host: Element) =>
    [...host.querySelectorAll('.pc-chart-column > path:not(.pc-chart-break)')].map((node) => {
      const path = node.getAttribute('d') ?? '';
      return Math.min(...[...path.matchAll(/(?:,|V)(\d+(?:\.\d+)?)/g)].map((each) => Number(each[1])));
    });

  it('ends the scale at the highest ordinary value, and nowhere when none is out of proportion', () => {
    expect(cutAt(values)).toBe(19);
    expect(cutAt([3, 4, 5, 40])).toBeUndefined();
    expect(cutAt([3, 4, 5, 50])).toBe(5);
    // Half of them that high is how they are.
    expect(cutAt([1, 2, 300, 400])).toBeUndefined();
    expect(cutAt([0, null, 700])).toBeUndefined();
    expect(cutAt([])).toBeUndefined();
  });

  it('cuts them with a break and writes their numbers over them, while the rest use the whole height', () => {
    const plain = tops(drawn({}));
    const host = drawn({ cut: true });
    const cut = tops(host);
    // Without the cut a day of nineteen is no higher than the thinnest line.
    expect(plain.at(-3)).toBeGreaterThan(178);
    expect(cut.at(-3)).toBeLessThan(60);
    expect(cut.slice(0, 3).every((top) => top === cut[0] && top < (cut.at(-3) ?? 0))).toBe(true);
    expect(host.querySelectorAll('.pc-chart-break')).toHaveLength(3);
    expect(figures(host).map(([text]) => text)).toEqual(['1,372', '23,028', '2,228']);
    // The hover still says the exact number, and the marks on the scale stop at the ordinary ones.
    expect(names(host)[1]).toBe('12/12，23,028');
    expect([...host.querySelectorAll('.pc-chart-grid + text')].at(-1)?.textContent).toBe('20');
  });

  it('writes every total when asked, zero too, but nothing for a day without a record', () => {
    const host = drawn({ cut: true, figures: true }, values.with(4, 0));
    expect(figures(host).map(([text]) => text)).toEqual([
      '1,372',
      '23,028',
      '2,228',
      '0',
      '3',
      '5',
      '8',
      '19',
      '7',
      '4',
    ]);
  });

  it('leaves out a number that would touch another', () => {
    const many = Array.from({ length: 60 }, (_, index) => (index < 3 ? 5000 + index : 12_345 % (index + 7)));
    const host = paint(
      columns({
        label: '新联系',
        at: many.map(String),
        series: [{ name: '条', values: many }],
        ...{ cut: true, figures: true },
      }),
    ).host;
    const wide = figures(host).filter(([text]) => String(text).includes(','));
    expect(wide.map(([text]) => text)).toEqual(['5,002']);
  });

  it('keeps the shares of a cut column’s parts, and cuts at a given top too', () => {
    const host = paint(
      columns({
        label: '新联系',
        at: ['12/1', '12/2'],
        max: 10,
        height: 200,
        series: [
          { name: '远的', values: [30, 1] },
          { name: '其余', values: [10, 1] },
        ],
      }),
    ).host;
    const paths = [...host.querySelectorAll('.pc-chart-column')][0]!.querySelectorAll('path');
    expect(paths).toHaveLength(3);
    const [far, rest] = tops(host);
    expect((180 - far!) / (180 - rest!)).toBeCloseTo(0.75, 1);
    expect(figures(host).map(([text]) => text)).toEqual(['40']);
  });
});

describe('a cursor over columns', () => {
  const at = ['2019', '2020', '2021'];
  const series = [{ name: '条', values: [1, 2, 3] }];
  const dragged = (onMove: (index: number) => void, start = 2) =>
    columns({ label: '每年', at, series, cursor: { at: start, label: '看哪一年', onMove } });
  const place = (host: Element) => host.querySelector('.pc-chart-cursor')?.getAttribute('transform');

  it('is one slider the arrow keys move, telling the page every column once', () => {
    const onMove = vi.fn();
    const { host } = paint(dragged(onMove));
    const slider = host.querySelector('[role="slider"]');
    expect(slider?.getAttribute('aria-label')).toBe('看哪一年');
    expect(host.querySelectorAll('[tabindex]')).toHaveLength(1);
    press(slider, 'ArrowLeft');
    press(slider, 'ArrowLeft');
    press(slider, 'ArrowLeft');
    expect(onMove.mock.calls).toEqual([[1], [0]]);
    expect(slider?.getAttribute('aria-valuetext')).toBe('2019，1');
  });

  it('follows the pointer until it is let go, through a repaint in between', () => {
    const onMove = vi.fn();
    const { host, view } = paint(dragged(onMove));
    const hit = host.querySelector('[role="slider"]');
    const send = (target: EventTarget | null, type: string, clientX: number) =>
      target?.dispatchEvent(new MouseEvent(type, { clientX, buttons: 1, bubbles: true }));
    send(hit, 'pointerdown', 700);
    send(window, 'pointermove', 380);
    view.update(dragged(onMove));
    send(window, 'pointermove', 40);
    send(window, 'pointerup', 40);
    send(window, 'pointermove', 700);
    expect(onMove.mock.calls).toEqual([[1], [0]]);
  });

  it('keeps its place when the chart is painted again, and goes where the page puts it', () => {
    const { host, view } = paint(dragged(() => undefined));
    press(host.querySelector('[role="slider"]'), 'ArrowLeft');
    const moved = place(host);
    view.update(dragged(() => undefined));
    expect(place(host)).toBe(moved);
    view.update(dragged(() => undefined, 0));
    expect(place(host)).not.toBe(moved);
  });
});

describe('the keyboard', () => {
  it('makes a chart one tab stop whose marks the arrows walk by row and column', () => {
    const ok = { state: 'ok' } as const;
    const { host } = paint(
      matrix({
        label: '两天',
        at: ['12/10', '12/11'],
        rows: [
          { name: '邮件', cells: [ok, ok] },
          { name: '存储', cells: [ok, { state: 'warn', text: '重试后成功' }] },
        ],
      }),
    );
    const cells = [...host.querySelectorAll<SVGElement>('[role="img"]')];
    expect(cells.map((cell) => cell.getAttribute('tabindex'))).toEqual(['0', '-1', '-1', '-1']);
    cells[0]?.focus();
    press(document.activeElement, 'ArrowRight');
    press(document.activeElement, 'ArrowDown');
    expect(document.activeElement).toBe(cells[3]);
    expect(cells.map((cell) => cell.getAttribute('tabindex'))).toEqual(['-1', '-1', '-1', '0']);
    expect(cells[3]?.getAttribute('aria-label')).toBe('存储 12/11，重试后成功');
    press(document.activeElement, 'ArrowRight');
    expect(document.activeElement).toBe(cells[3]);
  });

  it('writes a group’s name once beside its first row, with a gap before the next; without groups nothing moves', () => {
    const cells = [{ state: 'ok' }] as const;
    const draw = (groups: readonly (string | undefined)[]) =>
      paint(
        matrix({
          label: '一天',
          at: ['12/11'],
          rowHeight: 20,
          rows: groups.map((group, index) => ({
            name: `行 ${String(index)}`,
            cells,
            ...(group === undefined ? {} : { group }),
          })),
        }),
      ).host;
    const tops = (host: Element) =>
      [...host.querySelectorAll('.pc-chart-hit')].map((rect) => Number(rect.getAttribute('y')));
    const grouped = draw(['邮件', '邮件', '平台']);
    expect([...grouped.querySelectorAll('.pc-chart-group')].map((node) => node.textContent)).toEqual(['邮件', '平台']);
    const [first = 0, second = 0, third = 0] = tops(grouped);
    expect([second - first, third - second]).toEqual([20, 20 + GROUP_GAP]);
    const plain = draw([undefined, undefined, undefined]);
    expect(plain.querySelector('.pc-chart-group')).toBeNull();
    const [a = 0, b = 0, c = 0] = tops(plain);
    expect([b - a, c - b]).toEqual([20, 20]);
  });

  it('keeps the focused mark through a repaint', () => {
    const drawing = (last: number) =>
      columns({ label: '次数', at: ['1', '2'], series: [{ name: '次', values: [1, last] }] });
    const { host, view } = paint(drawing(2));
    host.querySelectorAll<SVGElement>('[role="img"]')[1]?.focus();
    const focused = vi.spyOn(SVGElement.prototype, 'focus');
    try {
      view.update(drawing(5));
      expect(document.activeElement?.getAttribute('aria-label')).toBe('2，5');
      expect(focused).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      focused.mockRestore();
    }
  });

  it('leaves browser shortcuts alone while plain arrows still move between marks', () => {
    const { host } = paint(columns({ label: '次数', at: ['1', '2'], series: [{ name: '次', values: [1, 2] }] }));
    const [one, two] = host.querySelectorAll<SVGElement>('[role="img"]');
    two?.focus();
    for (const modifier of ['altKey', 'metaKey', 'ctrlKey']) {
      const key = new KeyboardEvent('keydown', { cancelable: true, key: 'ArrowLeft', [modifier]: true });
      two?.dispatchEvent(key);
      expect(key.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(two);
    }
    press(document.activeElement, 'ArrowLeft');
    expect(document.activeElement).toBe(one);
  });
});

describe('a text too long for its room', () => {
  it('ends after a whole word, in Chinese too, and never on a comma', () => {
    expect(fitText('Todofy', 200)).toBe('Todofy');
    expect(fitText('mail hero worker', 84)).toBe('mail hero…');
    expect(fitText('邮件到任务的流程', 70)).toBe('邮件到任务…');
    expect(fitText('邮件到任务的流程', 60)).toBe('邮件到…');
    expect(fitText('先写结论，再说理由', 75)).toBe('先写结论…');
    expect(fitText('abcdefghijklmnop', 60)).toMatch(/^abc\w*…$/);
  });
});

describe('the tip', () => {
  it('shows what the pointer is on and goes when it leaves', () => {
    const { host } = paint(columns({ label: '次数', at: ['1'], series: [{ name: '次', values: [4] }] }));
    const mark = host.querySelector('[role="img"]');
    mark?.dispatchEvent(new MouseEvent('pointermove', { clientX: 30, clientY: 40 }));
    const tip = document.querySelector<HTMLElement>('.pc-chart-tip');
    expect(tip?.hidden).toBe(false);
    expect(tip?.textContent).toBe('14');
    mark?.dispatchEvent(new MouseEvent('pointerleave'));
    expect(tip?.hidden).toBe(true);
  });
});

describe('timeline', () => {
  const run = { from: 20, to: 40, tip: { title: '采集', rows: [{ name: '', value: '20 分' }] } };
  const options = {
    label: '一次运行',
    from: 0,
    to: 100,
    axis: 'number',
    lines: {
      at: [0, 25, 50, 75, 100],
      max: 100,
      format: (value: number) => `${value}%`,
      series: [{ name: '负载', values: [10, 50, null, 20, 30] }],
    },
  } as const;

  it('reads the lines point by point with the arrows, and says who was running', () => {
    const { host } = paint(timeline({ ...options, lanes: [{ name: '采集', runs: [run] }] }));
    const reader = host.querySelector<SVGElement>('[role="slider"]');
    reader?.focus();
    expect(reader?.getAttribute('aria-valuetext')).toBe('100，负载 30%');
    press(reader, 'ArrowLeft');
    press(reader, 'ArrowLeft');
    expect(reader?.getAttribute('aria-valuetext')).toBe('50，负载 没有记录');
    press(reader, 'ArrowLeft');
    expect(reader?.getAttribute('aria-valuetext')).toBe('25，负载 50%，在跑 采集');
    press(reader, 'ArrowDown');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('采集，20 分');
  });

  it('starts its value axis at zero and includes negative values', () => {
    const lines = { at: [0, 100], series: [{ name: '净值', values: [98, 104] }] };
    const axis = (host: Element) =>
      [...host.querySelectorAll('text[text-anchor="end"]')].map((text) => text.textContent);
    expect(axis(paint(timeline({ ...options, lines })).host)[0]).toBe('0');
    const below = { at: [0, 100], series: [{ name: '差', values: [-4, 2] }] };
    expect(axis(paint(timeline({ ...options, lines: below })).host)).toEqual(expect.arrayContaining(['-4', '0']));
  });

  it('marks whole numbers only on the axis of a count, and parts of one where a value has them', () => {
    const axis = (values: readonly number[]) => {
      const { host } = paint(timeline({ ...options, lines: { at: [0, 100], series: [{ name: '事项', values }] } }));
      return [...host.querySelectorAll('text[text-anchor="end"]')].map((text) => text.textContent);
    };
    expect(axis([0, 1])).toEqual(['0', '1']);
    expect(axis([0, 0.8])).toContain('0.4');
  });

  it('names fewer moments when their labels would touch', () => {
    const from = Date.parse('2026-12-20T12:00:00Z');
    const { host } = paint(
      timeline({ label: '一次上线', from, to: from + 17 * 60_000, lanes: [{ name: '检查', runs: [] }] }),
    );
    expect(host.querySelectorAll('text[text-anchor="middle"]').length).toBeLessThanOrEqual(5);
  });

  it('lets dots that would touch lie over each other, and keeps what went wrong on top', () => {
    const dot = (from: number, shape?: 'diamond') => ({ ...run, from, to: from, ...(shape && { shape }) });
    const lanes = [{ name: '采集', runs: [dot(20), dot(20.5, 'diamond'), dot(21), dot(80)] }];
    const { host } = paint(timeline({ ...options, lanes }));
    expect(host.querySelectorAll('.pc-chart-crowded')).toHaveLength(2);
    expect(host.querySelectorAll('.pc-chart-run circle.pc-chart-end')).toHaveLength(1);
    const last = [...host.querySelectorAll('.pc-chart-run')].at(-1);
    expect(last?.querySelector('path.pc-chart-end')).not.toBeNull();
  });

  it('writes a group of lanes’ name once beside its first, with a gap before the next group', () => {
    const lanes = ['邮件', '邮件', '平台'].map((group, index) => ({ name: `道 ${String(index)}`, group, runs: [] }));
    const { host } = paint(timeline({ label: '两周', from: 0, to: 100, axis: 'number', laneHeight: 20, lanes }));
    expect([...host.querySelectorAll('.pc-chart-group')].map((node) => node.textContent)).toEqual(['邮件', '平台']);
    const [first = 0, second = 0, third = 0] = [...host.querySelectorAll('.pc-chart-rail')].map((rail) =>
      Number(rail.getAttribute('y1')),
    );
    expect([second - first, third - second]).toEqual([20, 20 + GROUP_GAP]);
  });

  it('ends a band where the lanes end, under the dots on it', () => {
    const band = { ...run, from: -50, to: 100, colour: 'ok-soft' as const };
    const lanes = [{ name: '采集', runs: [{ ...run, from: 100, to: 100 }, band] }];
    const { host } = paint(timeline({ ...options, lanes }));
    const rail = host.querySelector('.pc-chart-rail');
    const [under, over] = [...host.querySelectorAll('.pc-chart-run')];
    const rect = under?.querySelector('rect:not(.pc-chart-hit)');
    expect(Number(rect?.getAttribute('x'))).toBeCloseTo(Number(rail?.getAttribute('x1')), 0);
    const end = Number(rect?.getAttribute('x')) + Number(rect?.getAttribute('width'));
    expect(end).toBeCloseTo(Number(rail?.getAttribute('x2')), 0);
    expect(over?.querySelector('circle')).not.toBeNull();
  });

  it('names a line beside its own last point, not at the edge it never reached', () => {
    const series = [
      { name: '到今天', values: [1, 2, 3] },
      { name: '到昨天', values: [1, 2, null] },
    ];
    const { host } = paint(timeline({ ...options, lines: { at: [0, 50, 100], series } }));
    const ends = [...host.querySelectorAll('circle.pc-chart-end')].map((dot) => Number(dot.getAttribute('cx')));
    expect(ends).toHaveLength(2);
    expect(Math.min(...ends)).toBeLessThan(Math.max(...ends) - 100);
  });

  it('zooms with its buttons, keeps the zoom through an update, and leaves out runs outside the window', () => {
    const lanes = [
      {
        name: '采集',
        runs: [
          { ...run, from: 0, to: 0 },
          { ...run, from: 50, to: 55 },
        ],
      },
    ];
    const { host, view } = paint(timeline({ ...options, zoom: true, lanes }));
    expect(names(host)).toHaveLength(2);
    host.querySelector<HTMLButtonElement>('button[aria-label="放大"]')?.click();
    expect(names(host)).toHaveLength(1);
    expect(host.querySelector('svg')?.hasAttribute('data-zoomed')).toBe(true);
    view.update(timeline({ ...options, zoom: true, lanes: [...lanes] }));
    expect(names(host)).toHaveLength(1);
    host.querySelector<HTMLButtonElement>('button[aria-label="看更长一段"]')?.click();
    expect(names(host)).toHaveLength(2);
  });
});

describe('flow', () => {
  const stops = [
    { id: 'in', name: '到信', column: 0 },
    { id: 'a', name: '要看', column: 1 },
    { id: 'b', name: '不看', column: 1 },
    { id: 'c', name: '没来过', column: 1 },
  ];
  const links = [
    { from: 'in', to: 'a', value: 3 },
    { from: 'in', to: 'b', value: 7 },
    { from: 'in', to: 'c', value: 0 },
  ];

  it('names stops and ribbons, leaves out an empty ribbon, and lights the path through a stop', () => {
    const pickStop = vi.fn();
    const { host } = paint(flow({ label: '去向', stops, links, unit: ' 封', pickStop }));
    expect(names(host, 'img')).toEqual(['到信 到 要看，3 封', '到信 到 不看，7 封']);
    expect(names(host, 'button')).toEqual(['到信，10 封', '要看，3 封', '不看，7 封', '没来过，0 封']);
    const seen = host.querySelectorAll<SVGElement>('.pc-chart-stop')[1];
    expect(seen?.textContent).toBe('要看 3');
    seen?.dispatchEvent(new MouseEvent('pointerenter'));
    expect([...host.querySelectorAll<SVGElement>('.pc-chart-ribbon')].map((each) => each.dataset.light)).toEqual([
      'on',
      'off',
    ]);
    seen?.dispatchEvent(new MouseEvent('click'));
    expect(pickStop).toHaveBeenCalledWith('a');
  });

  it('says that there is nothing to draw when no link is positive, and draws again with the next answer', () => {
    const nothing = links.map((link) => ({ ...link, value: 0 }));
    for (const none of [[], nothing]) {
      const { host, view } = paint(flow({ label: '去向', stops, links: none, moving: true }));
      expect(host.querySelector('.pc-empty')?.textContent).toBe('还没有流向可画');
      expect(host.querySelector('svg')).toBeNull();
      view.update(flow({ label: '去向', stops, links, moving: true }));
      expect(host.querySelector('.pc-empty')).toBeNull();
      expect(host.querySelectorAll('.pc-chart-stop')).toHaveLength(4);
    }
  });

  it('leaves a number to the tip where the next column is too near to print it', () => {
    const chain = Array.from({ length: 9 }, (_, column) => ({
      id: String(column),
      name: '一个长名字',
      column,
      text: '$1,234',
    }));
    const steps = chain.slice(1).map((stop, index) => ({ from: String(index), to: stop.id, value: 1 }));
    const { host } = paint(flow({ label: '去向', stops: chain, links: steps }));
    const printed = [...host.querySelectorAll('.pc-chart-stop')].map((stop) => stop.textContent);
    expect(printed).toEqual([...Array<string>(8).fill('一个长名字'), '一个长名字 $1,234']);
    expect(names(host, 'img')).toContain('一个长名字，$1,234');
  });

  describe('that moves', () => {
    afterEach(() => vi.unstubAllGlobals());

    /** Frames run only when the test asks, `ms` later. */
    function clock(reduced: boolean) {
      let now = 1000;
      let waiting: FrameRequestCallback[] = [];
      vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
      vi.stubGlobal('requestAnimationFrame', (step: FrameRequestCallback) => waiting.push(step));
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      return {
        pending: () => waiting.length,
        after: (ms: number) => {
          now += ms;
          const steps = waiting;
          waiting = [];
          for (const step of steps) step(now);
        },
      };
    }
    const shape = (host: Element) => host.querySelector('.pc-chart-ribbon')?.getAttribute('d');
    const grains = (host: Element) => [...host.querySelectorAll('.pc-chart-grains circle')];
    const shown = (host: Element) => grains(host).filter((grain) => Number(grain.getAttribute('opacity')) > 0);
    const other = [
      { from: 'in', to: 'a', value: 9 },
      { from: 'in', to: 'b', value: 1 },
    ];

    it('glides from the last amounts to the new ones, then comes to rest', () => {
      const time = clock(false);
      const { host, view } = paint(flow({ label: '去向', stops, links, moving: true }));
      time.after(700);
      const first = shape(host);
      view.update(flow({ label: '去向', stops, links: other, moving: true }));
      expect(shape(host)).toBe(first);
      time.after(310);
      const midway = shape(host);
      expect(midway).not.toBe(first);
      expect(shown(host).length).toBeGreaterThan(0);
      time.after(400);
      const still = shape(paint(flow({ label: '去向', stops, links: other })).host);
      expect(shape(host)).toBe(still);
      expect(midway).not.toBe(still);
      time.after(10_000);
      expect(shown(host)).toEqual([]);
      expect(time.pending()).toBe(0);
    });

    it('lets grains run again on the lit path only', () => {
      const time = clock(false);
      const { host } = paint(flow({ label: '去向', stops, links, moving: true }));
      time.after(10_000);
      host.querySelectorAll('.pc-chart-stop')[1]?.dispatchEvent(new MouseEvent('pointerenter'));
      time.after(16);
      expect(shown(host).length).toBeGreaterThan(0);
      expect(shown(host).length).toBeLessThan(grains(host).length);
    });

    it('stands still for a reader who asked for less motion', () => {
      const time = clock(true);
      const { host } = paint(flow({ label: '去向', stops, links, moving: true }));
      expect(shape(host)).toBe(shape(paint(flow({ label: '去向', stops, links })).host));
      expect(grains(host)).toEqual([]);
      expect(time.pending()).toBe(0);
    });
  });
});

describe('systemMap', () => {
  const pick = vi.fn();
  const map = (mail: 'ok' | 'danger') =>
    systemMap({
      label: '系统',
      stops: [
        { id: 'box', name: '邮箱', text: '', column: 0, row: 0 },
        { id: 'web', name: '网页', text: '', column: 0, row: 1 },
        { id: 'mail', name: '收件', text: '37 封', column: 1, row: 0, state: mail, word: '正常', pick },
        { id: 'tasks', name: '任务', text: '5 个', column: 2, row: 0.5, state: 'ok', word: '正常' },
      ],
      routes: [
        { from: 'box', to: 'mail', width: 6, text: '37 封', busy: 1 },
        { from: 'mail', to: 'tasks', width: 4, text: '5 个', busy: 0.2 },
        { from: 'web', to: 'tasks', via: 1, width: 2, text: null },
      ],
    });
  const lines = (host: Element) => [...host.querySelectorAll<SVGElement>('.pc-map-line')];
  const motion = (less: boolean) => vi.stubGlobal('matchMedia', () => ({ matches: less }));
  afterEach(() => vi.unstubAllGlobals());

  it('names stops and lines, lights the way through a stop, and opens the one that can be opened', () => {
    const { host } = paint(map('ok'));
    expect(host.querySelector('button')?.getAttribute('aria-label')).toBe('收件 37 封，正常');
    expect(names(host)).toEqual([
      '邮箱 到 收件，经过 37 封',
      '收件 到 任务，经过 5 个',
      '网页 到 任务，经过 没有计数',
      '邮箱',
      '网页',
      '任务 5 个，正常',
    ]);
    const mail = host.querySelector('button');
    mail?.dispatchEvent(new MouseEvent('pointerenter'));
    expect(lines(host).map((line) => line.dataset.light)).toEqual(['on', 'on', 'off']);
    mail?.dispatchEvent(new MouseEvent('click'));
    expect(pick).toHaveBeenCalledOnce();
  });

  it('sends dots along what is busy, more of them the busier, and none where nothing moves or is counted', () => {
    motion(false);
    const dots = (busy?: number) => {
      const stops = [
        { id: 'a', name: '甲', text: '', column: 0, row: 0 },
        { id: 'b', name: '乙', text: '', column: 1, row: 1, state: 'ok' as const },
      ];
      const routes = [{ from: 'a', to: 'b', width: 4, text: '3 个', ...(busy === undefined ? {} : { busy }) }];
      return paint(systemMap({ label: '系统', stops, routes })).host.querySelectorAll('.pc-map-dot').length;
    };
    expect([dots(), dots(0)]).toEqual([0, 0]);
    expect(dots(0.2)).toBeGreaterThan(0);
    expect(dots(1)).toBeGreaterThan(dots(0.2));
  });

  it('scrolls rather than hide its lines: a map of many columns is wider, one of narrower stops less so', () => {
    const across = (count: number, stopWidth?: number) =>
      systemMap({
        label: '系统',
        stops: Array.from({ length: count }, (_, column) => ({
          id: String(column),
          name: '段',
          text: '',
          column,
          row: 0,
        })),
        routes: [],
        ...(stopWidth === undefined ? {} : { stopWidth }),
      }).minWidth ?? 0;
    expect(across(3)).toBe(across(4));
    expect(across(6)).toBeGreaterThan(across(4));
    expect(across(6, 110)).toBeLessThan(across(6));
  });

  it('holds everything at a broken stop, and moves nothing for who asked for less motion', () => {
    motion(false);
    const broken = paint(map('danger')).host;
    expect(lines(broken).map((line) => line.dataset.stopped)).toEqual(['', '', undefined]);
    expect(broken.querySelector('.pc-map-dot')).toBeNull();
    motion(true);
    expect(paint(map('ok')).host.querySelector('.pc-map-dot')).toBeNull();
  });

  it('moves a dot along the curve it draws, from end to end', () => {
    const way = places([
      [
        [0, 0],
        [100, 40],
      ],
      [
        [100, 40],
        [150, 40],
      ],
    ]);
    expect(way[0]).toEqual({ at: [0, 0], gone: 0 });
    expect(way.at(-1)?.at).toEqual([150, 40]);
    expect(way.at(-1)?.gone).toBeGreaterThan(Math.hypot(100, 40) + 50);
    expect(way.every(({ gone }, index) => index === 0 || gone > (way[index - 1]?.gone ?? 0))).toBe(true);
  });
});

describe('the other drawings', () => {
  it('heat leaves an hour that has not come empty and cannot be opened', () => {
    const pick = vi.fn();
    const { host } = paint(
      heat({ label: '几点', rows: ['周一'], columns: ['0', '1'], values: [[3, null]], unit: ' 封', pick }),
    );
    expect(names(host, 'button')).toEqual(['周一 0，3 封']);
    expect(names(host, 'img')).toEqual(['周一 1，没有记录']);
  });

  it('ring lists every part beside its slice, and both light the slice', () => {
    const pick = vi.fn();
    const { host } = paint(
      ring({
        label: '费用',
        centre: { value: '$3', lines: ['上限 $10'] },
        parts: [
          { name: '甲', value: 2, text: '$2', sub: '上限 $5', pick },
          { name: '乙', value: 1, text: '$1' },
        ],
      }),
    );
    expect(host.querySelector('.pc-chart-centre')?.textContent).toBe('$3上限 $10');
    const row = host.querySelector('button');
    expect(row?.getAttribute('aria-label')).toBe('甲，$2，上限 $5');
    row?.dispatchEvent(new MouseEvent('pointerenter'));
    const slices = [...host.querySelectorAll<SVGElement>('.pc-chart-slice')];
    expect(slices.map((slice) => slice.dataset.light)).toEqual(['on', 'off']);
    row?.click();
    slices[0]?.dispatchEvent(new MouseEvent('click'));
    expect(pick).toHaveBeenCalledTimes(2);
  });

  it('reads a row as words with spaces between them', () => {
    const { host } = paint(
      bars({ label: '费用', parts: [{ name: '甲', value: 2, text: '$2', sub: '82 次', pick: () => undefined }] }),
    );
    expect(host.querySelector('button')?.textContent).toBe('甲 $2 82 次');
  });

  it('bars mark where a value will stand, and warn when it comes close to the limit', () => {
    const parts = [
      { name: '请求', value: 5, text: '50%', fill: 0.5, forecast: 0.7 },
      { name: '写入', value: 6, text: '60%', fill: 0.6, forecast: 0.95 },
    ];
    const { host } = paint(bars({ label: '额度', parts }));
    const ticks = [...host.querySelectorAll<HTMLElement>('.pc-chart-track > b')];
    expect(ticks.map((tick) => [tick.style.getPropertyValue('--pc-chart-at'), tick.hasAttribute('data-over')])).toEqual(
      [
        ['70%', false],
        ['95%', true],
      ],
    );
  });

  it('a name cut short is read whole, not its first half', () => {
    const name = 'a-service-with-a-very-long-name-that-no-chart-has-the-room-to-write-out-in-full-anywhere';
    const { host } = paint(
      matrix({ label: '运行', at: ['12/21'], rows: [{ name, pickName: vi.fn(), cells: [{ state: 'ok' }] }] }),
    );
    const mark = host.querySelector('[role="button"]');
    expect(mark?.getAttribute('aria-label')).toBe(name);
    expect(mark?.querySelector('text')?.getAttribute('aria-hidden')).toBe('true');
    expect(mark?.textContent).toMatch(/…$/);
  });

  it('a name of several words is cut between two of them', () => {
    const shown = (text: string, room: number) =>
      rowName(document.createElementNS('http://www.w3.org/2000/svg', 'svg'), text, 0, room).textContent;
    expect(shown('Synthetic ML Notes', 110)).toBe('Synthetic ML…');
    expect(shown('Synthetic ML Notes', 200)).toBe('Synthetic ML Notes');
    expect(shown('Syntheticnotes', 50)).toMatch(/^Synth\w*…$/);
    expect(shown('合成的一个很长的名字', 60)).toBe('合成的…');
    expect(shown('合成的 Synthetic', 80)).toBe('合成的…');
  });

  it('split and spark read their parts', () => {
    const line = paint(split({ label: '费用', max: 10, parts: [{ name: '甲', value: 2, text: '$2' }] }));
    expect(names(line.host)).toEqual(['甲，$2']);
    const small = paint(spark({ label: '走势', at: ['1', '2'], values: [1, null] }));
    const reader = small.host.querySelector<SVGElement>('[role="slider"]');
    reader?.focus();
    expect(reader?.getAttribute('aria-valuetext')).toBe('1，1');
    press(reader, 'ArrowRight');
    expect(reader?.getAttribute('aria-valuetext')).toBe('2，没有记录');
  });

  it('empties its host when it is taken down', () => {
    const { host, view } = paint(spark({ label: '走势', at: ['1'], values: [1] }));
    view.destroy();
    expect(host.childElementCount).toBe(0);
  });
});

describe('history', () => {
  const at = Array.from({ length: 10 }, (_, index) => new Date(2026, 11, 1 + index).getTime());
  const to = new Date(2026, 11, 11).getTime();
  const day = (date: number) => new Date(2026, 11, date).getTime();
  const letters = [{ name: '封', values: [1, 2, 3, 4, null, 6, 7, 8, 9, 10] }];

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 10, 9), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function shown(window: readonly [number, number] | null, extra = {}) {
    const onWindow = vi.fn();
    const { host } = paint(history({ label: '每天多少封', at, to, series: letters, window, onWindow, ...extra }));
    const columnsOf = () =>
      [...host.querySelectorAll('.pc-history .pc-chart-column')].map((node) => node.getAttribute('aria-label'));
    return { host, onWindow, columnsOf, edges: host.querySelectorAll('.pc-history-grip') };
  }

  it('cuts a huge day in both charts, and keeps the day of the page’s detail apart from the others', () => {
    const series = [{ name: '封', values: [900, 2, 3, 4, null, 6, 7, 8, 9, 10] }];
    const { host } = shown(null, { series, cut: true, figures: true, selected: day(3) + 60_000 });
    expect(host.querySelectorAll('.pc-chart-break')).toHaveLength(1);
    expect([...host.querySelectorAll('.pc-chart-figure')].map((node) => node.textContent)).toEqual([
      '900',
      '2',
      '3',
      '4',
      '6',
      '7',
      '8',
      '9',
      '10',
    ]);
    const dim = [...host.querySelectorAll('.pc-chart-column')].map((node) => node.hasAttribute('data-dim'));
    expect(dim.map((each, index) => (each ? -1 : index)).filter((index) => index >= 0)).toEqual([2]);
    // In the strip a day of ten reaches the top beside the cut one.
    expect(host.querySelector('.pc-history-skyline')?.getAttribute('d')).toMatch(/,5L720,5L720,33Z$/);
  });

  /** 72 px a day: without a layout engine a chart is 720 px wide and starts at 0. */
  function drag(node: Element | null, from: number, over: number): void {
    const at_ = (type: string, x: number) =>
      new MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true });
    node?.dispatchEvent(at_('pointerdown', from));
    if (over !== from) window.dispatchEvent(at_('pointermove', over));
    window.dispatchEvent(at_('pointerup', over));
  }

  it('shows the days of the window and says which day a column is', () => {
    const { columnsOf } = shown([day(4), day(7)]);
    expect(columnsOf()).toEqual(['12/4 周五，4', '12/5 周六，没有记录', '12/6 周日，6']);
  });

  it('stands where a time is that begins within a day', () => {
    const { host } = shown([day(4) + 12 * HOUR, day(5) + 12 * HOUR]);
    const pane = host.querySelector('.pc-history-window');
    expect(Number(pane?.getAttribute('x'))).toBeCloseTo(252);
    expect(Number(pane?.getAttribute('width'))).toBeCloseTo(72);
  });

  it('chooses a longer time by an edge, moves by the middle, and starts anew beside it', () => {
    const { host, onWindow, columnsOf, edges } = shown([day(4), day(7)]);
    drag(edges[0]!, 216, 74);
    expect(onWindow).toHaveBeenLastCalledWith([day(2), day(7)]);
    expect(columnsOf()).toHaveLength(5);

    const again = shown([day(4), day(7)]);
    drag(again.host.querySelector('.pc-history-window'), 300, 300 + 144);
    expect(again.onWindow).toHaveBeenLastCalledWith([day(6), day(9)]);

    const anew = shown([day(4), day(7)]);
    drag(anew.host.querySelector('.pc-history-ground'), 0, 100);
    expect(anew.onWindow).toHaveBeenLastCalledWith([day(1), day(2)]);
    expect(host.querySelectorAll('.pc-history-strip')).toHaveLength(1);
  });

  it('brings the window to a press beside it, and leaves it on a press in it', () => {
    const { host, onWindow } = shown([day(1), day(3)]);
    drag(host.querySelector('.pc-history-ground'), 504, 504);
    expect(onWindow).toHaveBeenLastCalledWith([day(7), day(9)]);

    const still = shown([day(1), day(3)]);
    drag(still.host.querySelector('.pc-history-window'), 60, 60);
    expect(still.onWindow).not.toHaveBeenCalled();
  });

  it('is moved by the arrow keys, once the key is let go', () => {
    const { onWindow, edges } = shown([day(4), day(7)]);
    const end = edges[1]!;
    press(end, 'ArrowRight');
    press(end, 'ArrowRight');
    expect(end.getAttribute('aria-valuetext')).toBe('到 12/8 周二，12/4 – 12/8');
    expect(onWindow).not.toHaveBeenCalled();
    end.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
    expect(onWindow).toHaveBeenCalledExactlyOnceWith([day(4), day(9)]);
  });

  it('opens to a day pressed in the chart, and to nothing narrower', () => {
    const { host, onWindow } = shown(null);
    const days = host.querySelectorAll('.pc-history .pc-chart-column');
    days[2]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onWindow).toHaveBeenCalledExactlyOnceWith([day(3), day(4)]);
    const one = shown([day(3), day(4)]);
    expect(one.host.querySelector('.pc-history .pc-chart-column')?.getAttribute('role')).toBe('img');
  });

  it('puts many days together, and shows finer parts of the chosen time when it has them', () => {
    const many = Array.from({ length: 400 }, (_, index) => new Date(2025, 0, 1 + index).getTime());
    const values = many.map(() => 1);
    const onGrain = vi.fn();
    const all = { at: many, to: new Date(2025, 0, 401).getTime(), series: [{ name: '封', values }], onGrain };
    const long = shown(null, all);
    expect(long.columnsOf().length).toBeLessThan(144);
    expect(long.columnsOf().at(-1)).toMatch(/，7$/);
    expect(onGrain).toHaveBeenLastCalledWith(7);
    shown([many[300]!, many[330]!], all);
    expect(onGrain).toHaveBeenLastCalledWith(1);

    const hours = Array.from({ length: 24 }, (_, index) => new Date(2026, 11, 4, index).getTime());
    const detail = { at: hours, to: day(5), series: [{ name: '封', values: hours.map((_, index) => index) }] };
    const fine = shown([day(4), day(5)], { detail });
    expect(fine.columnsOf()).toHaveLength(24);
    expect(fine.columnsOf()[9]).toBe('12/4 周五 09:00 – 10:00，9');
    fine.edges[1]?.dispatchEvent(new MouseEvent('pointerdown', { clientX: 288, bubbles: true }));
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 432 }));
    expect(fine.columnsOf()).toHaveLength(3);
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 288 }));
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 288 }));
    expect(fine.columnsOf()).toHaveLength(24);
    expect(fine.onWindow).not.toHaveBeenCalled();
  });
});

describe('the time that is read', () => {
  const now = new Date(2026, 11, 10, 9, 30).getTime();
  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is the last hours or days, a stretch picked by hand, or everything', () => {
    expect(rangeSpan('24h', now)).toEqual([new Date(2026, 11, 9, 10).getTime(), new Date(2026, 11, 10, 10).getTime()]);
    expect(rangeSpan('7d', now)).toEqual([new Date(2026, 11, 4).getTime(), new Date(2026, 11, 11).getTime()]);
    expect(rangeSpan('all', now)).toBeNull();
    expect(rangeSpan('2026-12-07_2026-12-01', now)).toBeNull();
    for (const text of ['2026-12-01_2026-12-07', '2026-12-01T06_2026-12-01T17', '2026-12-01_2026-12-01']) {
      expect(rangeOf(rangeSpan(text, now)!)).toBe(text);
    }
  });

  it('is said in words', () => {
    expect(rangeWords('7d')).toBe('最近 7 天');
    expect(rangeWords('all')).toBe('全部');
    expect(rangeWords('2026-12-01_2026-12-07')).toBe('12/1 – 12/7');
    expect(rangeWords('2025-12-01_2025-12-01')).toBe('2025/12/1 周一');
    expect(rangeWords('2026-12-01T06_2026-12-01T23')).toBe('12/1 周二 06:00 – 24:00');
    expect(spanWords([new Date(2026, 11, 1, 18).getTime(), new Date(2026, 11, 2, 6).getTime()])).toBe(
      '12/1 18:00 – 12/2 06:00',
    );
    expect(rangeChoices('7d')).toHaveLength(4);
    expect(rangeChoices('2026-12-01_2026-12-07').at(-1)).toEqual({
      value: '2026-12-01_2026-12-07',
      name: '12/1 – 12/7',
    });
  });
});

describe('records by day', () => {
  const at = (day: number, hour = 0, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
  const series = [{ name: '送到', colour: 1 }, { name: '没送到' }] as const;

  // A day of another year than today's is written with its year.
  beforeEach(() => {
    vi.useFakeTimers({ now: at(9), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('gives every day from the first record to today, the ones left out as none', () => {
    const days = [
      { day: '2026-12-02', values: [3, 1] },
      { day: '2026-12-04', values: [2, 0] },
    ];
    expect(dayBins({ start: at(2, 15), now: at(5, 9), days, series })).toEqual({
      at: [at(2), at(3), at(4), at(5)],
      to: at(6),
      series: [
        { name: '送到', colour: 1, values: [3, 0, 2, 0] },
        { name: '没送到', values: [1, 0, 0, 0] },
      ],
    });
    expect(dayBins({ start: null, now: at(5, 9), days: [], series }).at).toEqual([at(5)]);
  });

  it('adds up a stretch of whole days, and says nothing of one that cuts a day', () => {
    const days = [
      { day: '2026-12-02', values: [3, 1] },
      { day: '2026-12-04', values: [2, 0] },
    ];
    const bins = dayBins({ start: at(2, 15), now: at(5, 9), days, series });
    expect(binTotals(bins, null)).toEqual([5, 1]);
    expect(binTotals(bins, [at(3), at(9)])).toEqual([2, 0]);
    expect(binTotals(bins, [at(1), at(3)])).toEqual([3, 1]);
    expect(binTotals(bins, [at(4, 6), at(5)])).toBeNull();
  });

  it('gives every hour of a short stretch, the ones left out as none', () => {
    const {
      at: hours,
      to,
      series: counted,
    } = hourBins([at(5), at(6)], series, [
      { at: at(5, 8), values: [2, 0] },
      { at: at(5, 23), values: [0, 1] },
    ]);
    expect([hours.length, hours[8], to]).toEqual([24, at(5, 8), at(6)]);
    expect(counted.map(({ values }) => [values[8], values[23]])).toEqual([
      [2, 0],
      [0, 1],
    ]);
  });

  it('puts records under their day in the order they come', () => {
    const groups = dayGroups(
      [at(5, 9, 5), at(5, 8), at(4, 22)],
      (ms) => ms,
      (ms, time) => ({ id: String(ms), time, name: '一封' }),
      (records) => `${records.length} 封`,
    );
    expect(groups.map(({ title, note, rows }) => [title, note, rows.map(({ time }) => time)])).toEqual([
      ['12/5 周六', '2 封', ['09:05', '08:00']],
      ['12/4 周五', '1 封', ['22:00']],
    ]);
  });

  it.each([
    [430, '0.4 秒'],
    [12_400, '12 秒'],
    [59_700, '1 分'],
    [3 * 3_600_000, '3 小时'],
    [60 * 3_600_000, '3 天'],
  ])('says how long %d ms is', (ms, words) => {
    expect(tookWords(ms)).toBe(words);
  });
});
