import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { EditionChart } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import { drawable, SmallChart, stepRow, StoryChart, valuesOf } from './StoryChart.tsx';

const point = (label: string, decimal_value?: string) => ({ label, ...(decimal_value ? { decimal_value } : {}) });
const chart = (kind: string, unit: string, ...points: EditionChart['points'] & object): EditionChart => ({
  kind,
  question: '合成问题？',
  alt_text: '合成说明。',
  unit,
  points,
});

describe("a story's own chart", () => {
  it('prints a value as the email does, and leaves out a point without one', () => {
    const texts = (unit: string) =>
      valuesOf(chart('bar', unit, point('甲', '1234567.50'), point('乙'))).map(({ text }) => text);
    expect(texts('%')).toEqual(['1,234,567.50%']);
    expect(texts('万吨')).toEqual(['1,234,567.50 万吨']);
    expect(texts('每千次请求的毫秒数')).toEqual(['1,234,567.50']);
  });

  it('keeps fractional readings distinct in the values and ticks', () => {
    const { container } = render(
      <StoryChart chart={chart('line', '%', point('M1', '0.1'), point('M2', '0.2'))} colour={5} />,
    );
    const ticks = Array.from(container.querySelectorAll('svg text'), (node) => node.textContent).filter(
      (t) => !t?.startsWith('M'),
    );
    expect(new Set(ticks).size).toBe(ticks.length);
    expect(Array.from(container.querySelectorAll('.pc-chart-column'), (n) => n.getAttribute('aria-label'))).toEqual([
      expect.stringContaining('0.1'),
      expect.stringContaining('0.2'),
    ]);
  });

  it('draws only what has enough to draw', () => {
    expect(drawable(undefined)).toBe(false);
    expect(drawable(chart('bar', '', point('甲', '1')))).toBe(false);
    expect(drawable(chart('bar', '', point('甲', '1'), point('乙', '2')))).toBe(true);
    expect(drawable(chart('steps', '', point('读入 → 写出')))).toBe(true);
    expect(drawable(chart('steps', ''))).toBe(false);
  });

  it('splits steps as the email does, with the changed one marked', () => {
    expect(stepRow('新方法：读入 → 新：并行写')).toEqual({
      name: '新方法',
      steps: [
        { text: '读入', changed: false },
        { text: '并行写', changed: true },
      ],
    });
    expect(stepRow('读入').name).toBe('');
  });

  it('puts a box around each step, never around the row of a method', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(join(import.meta.dirname, 'style.css'), 'utf8');
    document.head.append(style);
    for (const Chart of [StoryChart, SmallChart]) {
      const steps = chart('steps', '', point('旧方法：读入 → 写出'), point('新方法：读入 → 新：并行写'));
      const { container, unmount } = render(<Chart chart={steps} colour={1} />);
      const look = (selector: string) =>
        Array.from(container.querySelectorAll(selector), (item) => {
          const { paddingLeft, marginRight } = getComputedStyle(item);
          return [parseFloat(paddingLeft) > 0, parseFloat(marginRight) > 0];
        });
      expect(look('.step-rows > li')).toEqual([
        [false, false],
        [false, false],
      ]);
      expect(look('.step-rows ol > li')[0]).toEqual([true, true]);
      unmount();
    }
    style.remove();
  });

  it('shows the steps whole as a list, the changed one also in words', () => {
    render(<StoryChart chart={chart('steps', '', point('新方法：读入 → 新：并行写'))} colour={1} />);
    const figure = within(screen.getByRole('figure'));
    expect(figure.getByText('合成问题？')).toBeVisible();
    expect(figure.getByText('并行写').closest('li')).toHaveTextContent('并行写（新）');
  });

  it.each([
    ['bar', '单位：每千次请求的毫秒数。'],
    ['line', '单位：每千次请求的毫秒数。'],
    ['share', '单位：每千次请求的毫秒数。'],
  ])('draws a %s chart with its description and what it measures', (kind, unit) => {
    render(<StoryChart chart={chart(kind, '每千次请求的毫秒数', point('甲', '-3'), point('乙', '8'))} colour={5} />);
    expect(screen.getByRole('group', { name: '合成说明。' })).toBeInTheDocument();
    expect(screen.getByText(unit)).toBeVisible();
  });

  it('stands on a card as a picture: nothing of it is read out or can be picked', () => {
    for (const kind of ['bar', 'line', 'share', 'steps']) {
      const { container, unmount } = render(
        <SmallChart chart={chart(kind, '%', point('甲', '30'), point('乙', '70'))} />,
      );
      expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
      expect(container.querySelector('a, button, [tabindex]')).toBeNull();
      expect(container).toHaveTextContent('合成问题？');
      expect(container).toHaveTextContent('甲');
      unmount();
    }
  });
});
