/** Reading an export (src/otlp.ts): what is kept, and that nothing else is. Invented values only. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_SPANS, readExport } from '../src/otlp.ts';
import { hexId, otlpExport, otlpSpan, stepOf, traceId } from './spans.ts';

const START = Date.parse('2026-11-28T12:00:00.125Z');

describe('an export', () => {
  it('keeps names, times, status and IDs, and nothing that could be content', () => {
    const spans = readExport(
      otlpExport('mail-hero', [
        {
          trace: 1,
          id: 2,
          parent: 3,
          name: 'fetch',
          start: START,
          ms: 12.5,
          links: [9],
          attributes: {
            ...stepOf('mail.deliver', 'mail:0123456789', 'a b', 'short'),
            'cloudflare.entrypoint': 'MailState',
            'http.response.status_code': 502,
            'server.address': 'api.anthropic.com',
            'url.full': 'https://private.example/path?token=secret',
            'email.from': 'someone@private.example',
            'db.query.text': 'SELECT secret',
            'geo.city': 'Privateville',
          },
        },
      ]),
    );
    expect(spans).toEqual([
      {
        trace: traceId(1),
        id: hexId(2, 16),
        parent: hexId(3, 16),
        service: 'mail-hero',
        entry: 'MailState',
        name: 'fetch',
        start: START,
        ms: 12.5,
        failed: true,
        http: 502,
        target: 'anthropic',
        step: 'mail.deliver',
        work: ['mail:0123456789'],
        links: [traceId(9)],
      },
    ]);
    expect(JSON.stringify(spans)).not.toMatch(/private|secret/i);
  });

  it('names an outside host only from its own list', () => {
    const [span] = readExport(
      otlpExport('watch', [{ trace: 1, id: 1, start: START, attributes: { 'server.address': 'watched.example' } }]),
    );
    expect(span?.target).toBe('');
  });

  it('knows a failure by its status, its outcome, its step or a server error', () => {
    const failed = (input: object) =>
      readExport(otlpExport('a-service', [{ trace: 1, id: 1, start: START, ...input }]))[0]?.failed;
    expect(failed({})).toBe(false);
    expect(failed({ error: true })).toBe(true);
    expect(failed({ attributes: { 'cloudflare.outcome': 'ok', 'http.response.status_code': 404 } })).toBe(false);
    expect(failed({ attributes: { 'cloudflare.outcome': 'exceededCpu' } })).toBe(true);
    expect(failed({ attributes: { 'todofy.failed': 'true' } })).toBe(true);
    expect(failed({ attributes: { 'http.response.status_code': 500 } })).toBe(true);
  });

  it('leaves out a span that is not whole, and replaces a name that is not a name of code', () => {
    const whole = otlpSpan({ trace: 1, id: 1, start: START, name: 'GET /private path' });
    const body = otlpExport('a-service', []);
    const spans = [whole, { ...whole, traceId: 'x' }, { ...whole, startTimeUnixNano: '12' }, null, 7];
    const [resource] = body.resourceSpans;
    expect(readExport({ resourceSpans: [{ ...resource, scopeSpans: [{ spans }] }] })).toMatchObject([{ name: 'span' }]);
  });

  it('reads nothing from anything else, and at most MAX_SPANS', () => {
    for (const body of [
      null,
      7,
      'x',
      [],
      {},
      { resourceSpans: 1 },
      { resourceSpans: [{ scopeSpans: [{ spans: {} }] }] },
    ])
      expect(readExport(body)).toEqual([]);
    const many = Array.from({ length: MAX_SPANS + 5 }, (_, id) => ({ trace: 1, id: id + 1, start: START }));
    expect(readExport(otlpExport('a-service', many))).toHaveLength(MAX_SPANS);
  });

  it('reads what the Go services on the VPS send, byte for byte their own export', () => {
    const file = new URL('../../../packages/go-tracing/testdata/export.json', import.meta.url);
    const common = { trace: 'ab000000000000000000000000000001', service: 'newsletter', entry: '', target: '' };
    expect(readExport(JSON.parse(readFileSync(decodeURIComponent(file.pathname), 'utf8')))).toEqual([
      {
        ...common,
        id: '0000000000000001',
        parent: '',
        name: 'POST.v1.blobs.digest',
        start: 1797000000123.4568,
        ms: 42,
        failed: true,
        http: 503,
        step: '',
        work: [],
        links: [common.trace],
      },
      {
        ...common,
        id: '0000000000000002',
        parent: '0000000000000001',
        name: 'backup.upload',
        start: 1797000000123.4568,
        ms: 1,
        failed: false,
        http: 0,
        step: 'backup.upload',
        work: ['backup-20261222'],
        links: [],
      },
    ]);
  });
});
