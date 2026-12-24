import { describe, expect, it, vi } from 'vitest';
import { lakeText } from '../test/library.ts';
import { drawStrip, seekOn } from './strip.ts';

const drawn = (state: Parameters<typeof drawStrip>[2]): SVGSVGElement => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  drawStrip(svg, lakeText, state);
  return svg;
};
const numbers = (svg: SVGSVGElement, what: string, name: string): number[] =>
  [...svg.querySelectorAll(what)].map((each) => Number(each.getAttribute(name)));

describe('the strip of a book', () => {
  it('gives each chapter its share of the width', () => {
    const svg = drawn({});
    const widths = numbers(svg, '.chapter', 'width');
    expect(widths).toHaveLength(2);
    // 320 wide with 6 at each edge: 40 and 60 of 100 letters, less the gap between chapters.
    expect(widths.map(Math.round)).toEqual([122, 183]);
    expect(svg.querySelector('.hill, .pin, .hit, .read')).toBeNull();
  });

  it('puts what was read, found and reached where it lies', () => {
    const svg = drawn({ spans: [[0, 50]], hits: [0, 100], letter: 50, marks: [10, 11, 90] });
    expect(numbers(svg, '.read', 'width')).toEqual([154]);
    expect(numbers(svg, '.hit', 'x1')).toEqual([6, 314]);
    expect(numbers(svg, '.pin', 'cx')).toEqual([160]);
    expect(svg.querySelectorAll('.hill')).toHaveLength(1);
  });

  it('is one line when the chapters are too many to tell apart, halfway up when it is thin', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const chapters = Array.from({ length: 50 }, (_, k) => ({ s: 2 * k, n: 2 }));
    drawStrip(svg, { n: 100, chapters }, { letter: 50, thin: true });
    expect(numbers(svg, '.chapter', 'y')).toEqual([20]);
    expect(numbers(svg, '.pin', 'cy')).toEqual([23]);
  });

  it('goes nowhere when a drag is broken off, and the pin goes back', () => {
    const svg = drawn({ letter: 50 });
    vi.spyOn(svg, 'clientWidth', 'get').mockReturnValue(320);
    svg.setPointerCapture = vi.fn();
    const seek = { go: vi.fn(), tip: vi.fn(), stay: vi.fn(() => drawStrip(svg, lakeText, { letter: 50 })) };
    seekOn(svg, lakeText, seek, new AbortController().signal);
    const drag = (type: string): boolean => svg.dispatchEvent(new MouseEvent(type, { clientX: 6 }));
    drag('pointerdown');
    expect(numbers(svg, '.pin', 'cx')).toEqual([6]);
    drag('pointercancel');
    drag('pointerup');
    expect(numbers(svg, '.pin', 'cx')).toEqual([160]);
    expect(seek.go).not.toHaveBeenCalled();
    expect(seek.tip).toHaveBeenLastCalledWith(null);
  });
});
