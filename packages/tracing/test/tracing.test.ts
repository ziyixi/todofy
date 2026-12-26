import { afterEach, describe, expect, it } from 'vitest';
import {
  carry,
  extract,
  FAILED,
  inject,
  install,
  step,
  STEP,
  TRACEPARENT,
  WORK,
  type Span,
  type SpanContext,
} from '../src/index.ts';

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const SPAN = 'b7ad6b7169203331';
const MAIL = 'mail_01HZX3J8Q4';

interface Recorded {
  name: string;
  attributes: Record<string, string>;
  links: SpanContext[];
}

/** A tracer that keeps what it was given, with one active span at a time. */
function recorder(traceId = TRACE) {
  const spans: Recorded[] = [];
  const open: Span[] = [];
  const begin = (name: string): Span => {
    const recorded: Recorded = { name, attributes: {}, links: [] };
    spans.push(recorded);
    return {
      setAttribute: (key, value) => (recorded.attributes[key] = value),
      spanContext: () => ({ traceId, spanId: SPAN, traceFlags: 1 }),
      addLink: ({ context }) => recorded.links.push(context),
    };
  };
  return {
    spans,
    getActiveSpan: () => open.at(-1),
    enterSpan: <T>(name: string, run: (span: Span) => T): T => {
      const span = begin(name);
      open.push(span);
      try {
        return run(span);
      } finally {
        open.pop();
      }
    },
  };
}

const broken = {
  getActiveSpan: (): Span => {
    throw new Error('tracer');
  },
  enterSpan: (): never => {
    throw new Error('tracer');
  },
};

afterEach(() => {
  install(null);
});

describe('step', () => {
  it('names the work it belongs to and returns what it runs', () => {
    const tracer = recorder();
    install(tracer);
    expect(step('mail.parse', [MAIL, 'evt_01HZX3J8Q4'], () => 7)).toBe(7);
    expect(tracer.spans).toEqual([
      { name: 'mail.parse', attributes: { [STEP]: 'mail.parse', [WORK]: `${MAIL},evt_01HZX3J8Q4` }, links: [] },
    ]);
  });

  it('leaves out whatever is not an opaque ID', () => {
    const tracer = recorder();
    install(tracer);
    step('mail.parse', ['someone@example.com', 'A mail title', 'short', '', 'x'.repeat(81)], () => undefined);
    step('A mail title', [MAIL], () => undefined);
    expect(tracer.spans.map((span) => span.attributes)).toEqual([{ [STEP]: 'mail.parse' }, { [WORK]: MAIL }]);
  });

  it('runs once and passes its error on, with a tracer, without one and with a broken one', () => {
    for (const tracer of [recorder(), null, broken]) {
      install(tracer);
      let runs = 0;
      const failing = () => {
        runs += 1;
        throw new Error('the step');
      };
      expect(() => step('mail.parse', [MAIL], failing)).toThrow('the step');
      expect(runs).toBe(1);
    }
  });

  it('notes a step that threw or rejected, without its message', async () => {
    const tracer = recorder();
    install(tracer);
    expect(() =>
      step('mail.parse', [MAIL], () => {
        throw new Error('a private message');
      }),
    ).toThrow('a private message');
    await expect(step('mail.parse', [MAIL], () => Promise.reject(new Error('a private message')))).rejects.toThrow(
      'a private message',
    );
    await expect(step('mail.parse', [MAIL], () => Promise.resolve('done'))).resolves.toBe('done');
    expect(tracer.spans.map((span) => span.attributes[FAILED])).toEqual(['true', 'true', undefined]);
    expect(JSON.stringify(tracer.spans)).not.toContain('private');
  });

  it('keeps the result when the span refuses an attribute', () => {
    const span = {
      setAttribute: () => {
        throw new Error('attribute');
      },
      spanContext: () => ({ traceId: TRACE, spanId: SPAN, traceFlags: 1 }),
    };
    install({ getActiveSpan: () => span, enterSpan: (_name, run) => run(span) });
    expect(step('mail.parse', [MAIL], () => 'done')).toBe('done');
  });
});

describe('inject', () => {
  it('sends the current span as a W3C traceparent', () => {
    const headers = new Headers();
    install(recorder());
    step('mail.deliver', [MAIL], () => {
      inject(headers);
    });
    expect(headers.get(TRACEPARENT)).toBe(`00-${TRACE}-${SPAN}-01`);
  });

  it('leaves the request headers alone when the active span cannot provide its context', () => {
    const span = {
      setAttribute: () => undefined,
      spanContext: (): never => {
        throw new Error('context');
      },
    };
    install({ getActiveSpan: () => span, enterSpan: (_name, run) => run(span) });
    const headers = new Headers({ a: '1' });
    inject(headers);
    expect([...headers]).toEqual([['a', '1']]);
  });

  it('sends nothing without a span, without a trace, without a tracer or with a broken one', () => {
    const headers = new Headers();
    for (const tracer of [recorder(), null, broken]) {
      install(tracer);
      inject(headers);
    }
    install(recorder('0'.repeat(32)));
    step('mail.deliver', [MAIL], () => {
      inject(headers);
    });
    expect([...headers]).toEqual([]);
  });
});

describe('carry', () => {
  it('sends the request as it is, with the current span', async () => {
    install(recorder());
    const request = new Request('https://service.example/v1/items', { method: 'POST', body: 'x', headers: { a: '1' } });
    const sent: Request[] = [];
    const call = (next: Request): Promise<Response> => {
      sent.push(next);
      return Promise.resolve(new Response('ok'));
    };
    const answer = await step('mail.deliver', [MAIL], () => carry(request, call));
    expect(await answer.text()).toBe('ok');
    const [next] = sent;
    expect([next?.method, next?.url, await next?.text()]).toEqual(['POST', 'https://service.example/v1/items', 'x']);
    expect([next?.headers.get('a'), next?.headers.get(TRACEPARENT)]).toEqual(['1', `00-${TRACE}-${SPAN}-01`]);
  });
});

describe('extract', () => {
  const linksFor = (value: string | null): SpanContext[] => {
    const tracer = recorder();
    install(tracer);
    step('mail.accept', [MAIL], () => {
      extract(new Headers(value === null ? {} : { [TRACEPARENT]: value }));
    });
    return tracer.spans.flatMap((span) => span.links);
  };

  it("links the caller's span", () => {
    expect(linksFor(`00-${TRACE}-${SPAN}-01`)).toEqual([{ traceId: TRACE, spanId: SPAN, traceFlags: 1 }]);
  });

  it('ignores a header that is missing or not a traceparent', () => {
    const bad = [null, '', 'x', `00-${'0'.repeat(32)}-${SPAN}-01`, `00-${TRACE}-${'0'.repeat(16)}-01`, `ff-${TRACE}`];
    expect(bad.flatMap(linksFor)).toEqual([]);
  });

  it('is inert without a tracer and with a broken one', () => {
    for (const tracer of [null, broken]) {
      install(tracer);
      expect(() => {
        extract(new Headers({ [TRACEPARENT]: `00-${TRACE}-${SPAN}-01` }));
      }).not.toThrow();
    }
  });
});
