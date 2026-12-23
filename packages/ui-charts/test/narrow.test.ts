/** Charts on a phone: what they still name without the room of a wide page, and what a finger's tap opens. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  flow,
  matrix,
  mountChart,
  spark,
  textWidth,
  timeline,
  type Drawing,
  type TimelineOptions,
} from '../src/index.ts';

const PHONE = 350;
let width = PHONE;
let resize: () => void;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = () => undefined;
      disconnect = () => undefined;
    },
  );
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function paint(drawing: Drawing, wide = PHONE): HTMLElement {
  width = wide;
  const host = document.createElement('div');
  document.body.append(host);
  mountChart(host, drawing);
  return host;
}

const legend = (host: Element) => [...host.querySelectorAll('.pc-legend > li')].map((item) => item.textContent);

describe('the names of several lines', () => {
  const lines = {
    at: [0, 50, 100],
    series: [
      { name: '1 分钟', values: [1, 2, 3] },
      { name: '15 分钟', values: [1, 1, 2], colour: 'neutral' },
    ],
  } as const;
  const options = { label: '负载', from: 0, to: 100, axis: 'number', lines } as const satisfies TimelineOptions;

  it('stand over a narrow chart in their colours, and beside the lines’ ends in a wide one', () => {
    const narrow = paint(timeline(options));
    expect(legend(narrow)).toEqual(['1 分钟', '15 分钟']);
    const dots = [...narrow.querySelectorAll<HTMLElement>('.pc-legend .pc-chart-dot')];
    const drawn = [...narrow.querySelectorAll('.pc-chart-line')].map((line) => line.getAttribute('stroke'));
    expect(dots.map((dot) => dot.style.getPropertyValue('--pc-chart-ink'))).toEqual(drawn);
    const wide = paint(timeline(options), 800);
    expect(legend(wide)).toEqual([]);
    expect(wide.textContent).toContain('15 分钟');
  });

  it('are not written for one line, or where the page has a legend of its own', () => {
    expect(legend(paint(timeline({ ...options, lines: { ...lines, series: lines.series.slice(0, 1) } })))).toEqual([]);
    expect(legend(paint(timeline({ ...options, lines: { ...lines, named: true } })))).toEqual([]);
  });
});

it('keeps the same zoomed interval when the plot narrows and widens again', () => {
  const runs = [0, 50, 100].map((from) => ({ from, to: from, tip: { title: String(from), rows: [] } }));
  const host = paint(
    timeline({ label: '记录', axis: 'number', from: 0, to: 100, zoom: true, lanes: [{ name: '收到', runs }] }),
    1300,
  );
  const zoom = host.querySelector<HTMLButtonElement>('button[aria-label="放大"]');
  for (let n = 0; n < 4; n += 1) zoom?.click();
  const visible = () => [...host.querySelectorAll('.pc-chart-run')].map((node) => node.getAttribute('aria-label'));
  expect(visible()).toEqual(['50']);
  for (const size of [600, PHONE, 1300]) {
    width = size;
    resize();
    expect(visible()).toEqual(['50']);
  }
});

it('shows a four-column flow through its destination on a phone without overlapping the next column', () => {
  const stops = ['到信', '由自己的规则判定', 'P1 今天处理', '留在收件箱'].map((name, column) => ({
    name,
    column,
    id: String(column),
  }));
  const links = stops.slice(1).map(({ id }, index) => ({ from: String(index), to: id, value: 529 }));
  const host = paint(flow({ label: '去向', stops, links }));
  expect(host.querySelector('svg')?.getAttribute('width')).toBe(String(PHONE));
  const marks = [...host.querySelectorAll('.pc-chart-stop')];
  expect(marks.at(-1)?.textContent).toContain('留在收件箱');
  expect(marks[1]?.getAttribute('aria-label')).toContain('由自己的规则判定');
  for (const [index, mark] of marks.entries()) {
    const label = mark.querySelector('text');
    const edge = marks[index + 1]?.querySelector('rect[fill]')?.getAttribute('x') ?? PHONE;
    expect(Number(label?.getAttribute('x')) + textWidth(label?.textContent ?? '')).toBeLessThanOrEqual(Number(edge));
  }
});

it.each(['Claude', 'Gemini'])('keeps the visible name of %s inside the spoken name on a phone', (provider) => {
  const stops = ['到信', `${provider} 判断`, 'P1 今天看', '留在收件箱'].map((name, column) => ({
    name,
    column,
    id: String(column),
  }));
  const links = stops.slice(1).map(({ id }, index) => ({ from: String(index), to: id, value: 32 }));
  // The 390 px mail overview leaves the plot 313 px inside its margins and panel.
  for (const available of [PHONE, 313, 288]) {
    const host = paint(flow({ label: '去向', stops, links, unit: '封', pickStop: vi.fn() }), available);
    const stop = host.querySelectorAll('.pc-chart-stop')[1];
    expect(stop?.textContent, String(available)).toBe(provider);
    expect(stop?.getAttribute('aria-label')).toBe(`${provider} 判断，32封`);
  }
});

describe('the groups of a grid', () => {
  const rows = ['Newsletter 引擎', '平台运行时'].flatMap((group) =>
    ['备份', '恢复演练'].map((name) => ({
      group,
      name,
      title: `${group} · ${name}`,
      cells: [{ state: 'ok' }] as const,
    })),
  );
  const drawing = (own = rows) => matrix({ label: '任务', at: ['12/11'], rows: own });
  const heights = (host: Element) =>
    [...host.querySelectorAll('.pc-chart-group')].map((name) => Number(name.getAttribute('y')));
  const tops = (host: Element) =>
    [...host.querySelectorAll('.pc-chart-hit')].map((hit) => Number(hit.getAttribute('y')));

  it('have a line of their own above their rows where their names would take the cells’ room', () => {
    const narrow = paint(drawing());
    const [first = 0, second = 0, third = 0] = tops(narrow);
    const [one = 0, two = 0] = heights(narrow);
    expect(one).toBeLessThan(first);
    expect(two).toBeLessThan(third);
    expect(two).toBeGreaterThan(second);
    // No name is cut, and the cells keep most of the width.
    expect([...narrow.querySelectorAll('.pc-chart-name')].map((name) => name.textContent)).toEqual(
      rows.map(({ name }) => name),
    );
    expect(Number(narrow.querySelector('.pc-chart-hit')?.getAttribute('x'))).toBeLessThan(PHONE / 3);
  });

  it('stand beside their first row in a wide grid, or when they are short', () => {
    const wide = paint(drawing(), 800);
    expect(heights(wide)[0]).toBeGreaterThan(tops(wide)[0] ?? 0);
    const short = paint(drawing(rows.map((row) => ({ ...row, group: row.group.slice(0, 1) }))));
    expect(heights(short)[0]).toBeGreaterThan(tops(short)[0] ?? 0);
  });

  it('are said with each cell', () => {
    const cells = [...paint(drawing()).querySelectorAll('[role="img"]')];
    expect(cells[1]?.getAttribute('aria-label')).toBe('Newsletter 引擎 · 恢复演练 12/11，正常');
  });
});

describe('a tap', () => {
  /** A finger touches, leaves and only then clicks; it never moves over the chart first. */
  function tap(host: Element, clientX: number): void {
    const node = host.querySelector('[role="slider"]');
    for (const type of ['pointerdown', 'pointerleave', 'click']) node?.dispatchEvent(new MouseEvent(type, { clientX }));
  }
  const at = [0, 25, 50, 75, 100];
  const values = [1, 2, 3, 4, 5];
  const line = (pick?: (index: number) => void) =>
    timeline({
      label: '负载',
      from: 0,
      to: 100,
      axis: 'number',
      lines: { at, series: [{ name: '负载', values }], ...(pick === undefined ? {} : { pick }) },
    });

  it('opens the moment under the finger, on lines and on a small line', () => {
    const pick = vi.fn();
    tap(paint(line(pick)), 60);
    tap(paint(spark({ label: '走势', at: at.map(String), values, pick })), 90);
    expect(pick.mock.calls).toEqual([[0], [1]]);
  });

  it('names the moment where it opens nothing', () => {
    tap(paint(line()), 60);
    const tip = document.querySelector<HTMLElement>('.pc-chart-tip');
    expect([tip?.hidden, tip?.textContent]).toEqual([false, '0负载1']);
  });
});
