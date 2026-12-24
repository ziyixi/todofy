/** Rows of an export (src/rows.ts), steps of a piece of work (src/work.ts) and a list's numbers (src/query.ts). */
import { describe, expect, it } from 'vitest';
import { readExport } from '../src/otlp.ts';
import { workNumbers } from '../src/query.ts';
import { chunksOf, joinKeys, requestsOf } from '../src/rows.ts';
import { steps } from '../src/work.ts';
import { otlpExport, stepOf, traceId, type SpanInput } from './spans.ts';

const START = Date.parse('2026-11-28T12:00:00Z');
const read = (spans: readonly SpanInput[]) => readExport(otlpExport('mail-hero', spans));

describe('the rows of an export', () => {
  const chunks = chunksOf(
    read([
      { trace: 1, id: 1, start: START, name: 'alarm' },
      { trace: 1, id: 2, parent: 1, start: START + 1, attributes: stepOf('mail.parse', 'mail:0123456789') },
      { trace: 1, id: 3, parent: 2, start: START + 2, name: 'd1_batch', error: true },
      { trace: 2, id: 4, start: START, links: [1] },
    ]),
    'export',
  );

  it('are a chunk a trace, and a request for every named step, or for the root of a trace that names none', () => {
    expect(chunks.map(({ trace, id, spans }) => [trace, id, spans.length])).toEqual([
      [traceId(1), 'export', 3],
      [traceId(2), 'export', 1],
    ]);
    const rows = chunks.flatMap((chunk) => requestsOf(chunk, []));
    expect(rows.map(({ name, step, failed, errors, keys }) => [name, step, failed, errors, keys])).toEqual([
      ['mail.parse', true, false, 1, ['mail:0123456789']],
      ['fetch', false, false, 0, [`trace:${traceId(1)}`]],
    ]);
  });

  it("are joined by the steps' IDs and the linked traces", () => {
    expect(chunks.map(joinKeys)).toEqual([['mail:0123456789'], [`trace:${traceId(1)}`]]);
  });
});

describe('the steps of a piece of work', () => {
  it('are the outermost named spans in time order, each with what ran inside it', () => {
    const found = steps(
      read([
        { trace: 1, id: 1, start: START + 50, name: 'alarm' },
        { trace: 1, id: 2, parent: 1, start: START + 51, attributes: stepOf('mail.deliver', 'mail:0123456789') },
        { trace: 1, id: 3, parent: 2, start: START + 52, name: 'GET' },
        { trace: 1, id: 4, parent: 3, start: START + 53, attributes: stepOf('mail.accept', 'mail:0123456789') },
        { trace: 1, id: 5, parent: 1, start: START + 90, name: 'r2_put' },
        { trace: 2, id: 6, start: START, attributes: stepOf('mail.receive', 'mail:0123456789') },
      ]),
    );
    expect(found.map(({ spans }) => spans.map(({ span, depth }) => [span.step || span.name, depth]))).toEqual([
      [['mail.receive', 0]],
      [
        ['mail.deliver', 0],
        ['GET', 1],
        ['mail.accept', 2],
      ],
    ]);
  });

  it('are the roots of a trace that names none, and end on IDs that go in a circle', () => {
    const plain = steps(
      read([
        { trace: 1, id: 1, start: START },
        { trace: 1, id: 2, parent: 9, start: START + 5 },
      ]),
    );
    expect(plain.map(({ root }) => root.start - START)).toEqual([0, 5]);
    const circle = [
      { trace: 1, id: 1, parent: 2, start: START, attributes: stepOf('a.step') },
      { trace: 1, id: 2, parent: 1, start: START + 1 },
    ];
    expect(steps(read(circle))).toHaveLength(0);
  });
});

it('numbers the pieces of work of a list by the traces and IDs they share', () => {
  const rows = [
    { trace: 'a', keys: ['mail:1'] },
    { trace: 'b', keys: [] },
    { trace: 'c', keys: ['mail:2'] },
    { trace: 'd', keys: ['mail:2', 'mail:1'] },
    { trace: 'e', keys: ['trace:b'] },
    { trace: 'f', keys: [] },
  ];
  expect(workNumbers(rows)).toEqual([1, 2, 1, 1, 2, 3]);
  expect(workNumbers([])).toEqual([]);
});
