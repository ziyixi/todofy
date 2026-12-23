import { describe, expect, it } from 'vitest';
import { destination, duration, filterFor, fromShare, safeLink, spanDays } from './model.ts';
import { arrange } from './layout.ts';

describe('owner links and calendar filters', () => {
  it('prefills an encoded phone link, including its own query and fragment', () => {
    const link = 'https://example.test/a+b.pdf?x=one&y=二#page=7';
    expect(fromShare('#u=' + encodeURIComponent(link))).toBe(link);
    expect(fromShare('#runs')).toBe('');
    expect(safeLink('javascript:alert(1)')).toBe(false);
    expect(safeLink('https://owner:secret@example.test/')).toBe(false);
    expect(safeLink('https://127.0.0.1/a.pdf')).toBe(false);
    expect(safeLink(link)).toBe(true);
  });

  it('accepts result links only on an HTTPS owner app origin', () => {
    const target = 'https://tasks.' + window.location.hostname + '/?task=sample';
    expect(destination(target)?.href).toBe(target);
    expect(destination('blob:' + target)).toBeUndefined();
    expect(destination('https://outside.example.test/')).toBeUndefined();
    expect(destination('https://user:pass@tasks.' + window.location.hostname + '/')).toBeUndefined();
  });

  it('keeps seven local days across a month boundary and uses an exclusive end', () => {
    const days = spanDays('2026-03-03', 7);
    expect(days[0]).toBe('2026-02-25');
    expect(days.at(-1)).toBe('2026-03-03');
    expect(filterFor('FAILED', '2026-03-02')).toBe(
      `state = FAILED AND create_time >= "${new Date('2026-03-02T00:00:00').toISOString()}" AND create_time < "${new Date('2026-03-03T00:00:00').toISOString()}"`,
    );
    expect(filterFor('ALL', '')).toBe('');
    expect(duration(289_000)).toBe('4 分 49 秒');
    expect(duration(0)).toBe('不到 0.1 秒');
  });
});

describe('flow layout', () => {
  const steps = ['first', 'choose', 'quiet', 'publish', 'end'];
  const edges = [
    { sourceStep: '', targetStep: 'first' },
    { sourceStep: 'first', targetStep: 'choose' },
    { sourceStep: 'choose', targetStep: 'quiet' },
    { sourceStep: 'choose', targetStep: 'publish' },
    { sourceStep: 'publish', targetStep: 'end' },
  ];
  it.each([310, 1140])('places each step once inside %i pixels, including both branches', (width) => {
    const graph = arrange(steps, edges, width);
    expect(graph.vertical).toBe(width === 310);
    expect(graph.nodes.map((node) => node.id).sort()).toEqual(['', ...steps].sort());
    for (const node of graph.nodes) {
      expect(node.x).toBeGreaterThanOrEqual(0);
      expect(node.x + node.w).toBeLessThanOrEqual(width + 0.01);
      expect(node.y + node.h).toBeLessThanOrEqual(graph.height);
      for (const other of graph.nodes)
        if (other.id !== node.id)
          expect(
            node.x + node.w <= other.x ||
              other.x + other.w <= node.x ||
              node.y + node.h <= other.y ||
              other.y + other.h <= node.y,
          ).toBe(true);
    }
  });
});
