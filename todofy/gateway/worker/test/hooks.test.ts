import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreResult } from '../src/coordinator.ts';
import { matchesAny } from '../src/crypto.ts';
import type { Env } from '../src/env.ts';
import {
  bodyText,
  errorCode,
  failure,
  fakes,
  hooks,
  logged,
  NO_CONTENT,
  ok,
  send,
  type CoreCall,
  type Vars,
} from './helpers.ts';

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const TOKEN = 'webhook-token';
const PREVIOUS = 'previous-token';
const EVENT = JSON.stringify({ event_id: '0b8f5a4e-3c1d-4c52-9f0e-2d7c8b6a5f41', type: 'mail.received.v1' });

async function webhookVars(extra: Vars = {}): Promise<Vars> {
  return {
    MAIL_WEBHOOK_TOKEN_SHA256: (await sha256(TOKEN)).toUpperCase(),
    MAIL_WEBHOOK_TOKEN_SHA256_PREVIOUS: ` ${await sha256(PREVIOUS)} `,
    ...extra,
  };
}

function post(
  headers: Record<string, string>,
  body: string | null = EVENT,
): RequestInit & { headers: Record<string, string> } {
  return { method: 'POST', headers, body };
}

const JSON_BEARER = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

describe('POST /hooks/mail', () => {
  it('keeps report credentials and maintenance separate from webhook authentication', async () => {
    const digest = await sha256(REPORT_CREDENTIAL);
    const vars = await webhookVars({ REPORT_BASIC_AUTH_SHA256: digest });
    const { env, core } = fakes(vars);
    const headers = { ...JSON_BEARER, authorization: basic(REPORT_CREDENTIAL) };
    expect((await hooks(env, '/hooks/mail', post(headers))).status).toBe(401);
    const paused = { ...env, MAINTENANCE_MODE: 'true' };
    expect((await hooks(paused, '/hooks/mail', post({}))).status).toBe(401);
    expect(core).toHaveLength(0);
  });

  it('matches only complete configured values', () => {
    expect(matchesAny('fixture-complete', ['fixture'])).toBe(false);
    expect(matchesAny('fixture-complete', ['fixture', 'fixture-complete'])).toBe(true);
  });

  it('streams the unread body to the core with only the idempotency key', async () => {
    let received = '';
    const { env, core } = fakes(await webhookVars(), async (call: CoreCall) => {
      received = await bodyText(call);
      return NO_CONTENT;
    });
    const request = new Request('http://todofy-hooks.localhost/hooks/mail', {
      method: 'POST',
      body: EVENT,
      headers: {
        ...JSON_BEARER,
        'content-type': 'Application/JSON; charset=utf-8',
        'idempotency-key': '0b8f5a4e-3c1d-4c52-9f0e-2d7c8b6a5f41',
        'x-todofy-owner': 'intruder@example.com',
        'x-todofy-internal': '0',
        'x-todofy-request-id': 'ffffffffffffffff',
        cookie: 'CF_Authorization=abc',
      },
    });
    const { default: worker } = await import('../src/index.ts');
    const response = await worker.fetch(request as never, env);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(core).toHaveLength(1);
    const [ingest] = core;
    expect(ingest?.instance).toBe('inbox-v1');
    expect(ingest?.method).toBe('ingest');
    expect(ingest?.args).toHaveLength(2);
    expect(ingest?.args[0]).toBe('0b8f5a4e-3c1d-4c52-9f0e-2d7c8b6a5f41');
    expect(ingest?.args[1]).toBe(request.body);
    expect(received).toBe(EVENT);
  });

  it('accepts the previous token while rotating and passes the idempotency key as it came', async () => {
    const { env, core } = fakes(await webhookVars());
    const rotated = { ...JSON_BEARER, authorization: `Bearer ${PREVIOUS}` };
    expect((await hooks(env, '/hooks/mail', post({ ...rotated, 'idempotency-key': '' }))).status).toBe(204);
    expect((await hooks(env, '/hooks/mail', post(rotated))).status).toBe(204);
    expect(core.map((call) => call.args[0])).toEqual(['', null]);
  });

  it('answers a core error with the envelope, its message and the gateway request ID, logged once', async () => {
    const { env } = fakes(await webhookVars(), () => failure(409, 'event_conflict'));
    const response = await hooks(env, '/hooks/mail', post(JSON_BEARER));
    expect(response.status).toBe(409);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBeNull();
    const { error } = await response.json<{ error: { code: string; message: string; request_id: string } }>();
    expect(error).toEqual({
      code: 'event_conflict',
      message: 'core: event_conflict',
      request_id: expect.stringMatching(/^[0-9a-f]{16}$/) as string,
    });
    expect(logged()).toEqual([{ request_id: error.request_id, status: 409, code: 'event_conflict' }]);
  });

  it('forwards a body without Content-Length for the core to cap', async () => {
    let received = '';
    const { env } = fakes(await webhookVars(), async (call) => {
      received = await bodyText(call);
      return NO_CONTENT;
    });
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(EVENT));
        controller.close();
      },
    });
    const response = await hooks(env, '/hooks/mail', {
      ...post(JSON_BEARER, null),
      body: chunked,
      duplex: 'half',
    } as RequestInit & { headers: Record<string, string> });
    expect(response.status).toBe(204);
    expect(received).toBe(EVENT);
  });

  it('rejects in the documented order without calling the core', async () => {
    const vars = await webhookVars();
    const cases: [string, Vars, Record<string, string>, number, string][] = [
      [
        'no digest',
        { MAIL_WEBHOOK_TOKEN_SHA256: ' ', MAIL_WEBHOOK_TOKEN_SHA256_PREVIOUS: undefined },
        JSON_BEARER,
        503,
        'not_configured',
      ],
      ['missing token', vars, { 'content-type': 'application/json' }, 401, 'unauthorized'],
      ['wrong token', vars, { ...JSON_BEARER, authorization: 'Bearer nope' }, 401, 'unauthorized'],
      ['lowercase scheme', vars, { ...JSON_BEARER, authorization: `bearer ${TOKEN}` }, 401, 'unauthorized'],
      ['double space', vars, { ...JSON_BEARER, authorization: `Bearer  ${TOKEN}` }, 401, 'unauthorized'],
      ['token with a space', vars, { ...JSON_BEARER, authorization: `Bearer ${TOKEN} x` }, 401, 'unauthorized'],
      [
        'digest as token',
        vars,
        { ...JSON_BEARER, authorization: `Bearer ${await sha256(TOKEN)}` },
        401,
        'unauthorized',
      ],
      [
        'maintenance before 415',
        { ...vars, MAINTENANCE_MODE: 'true' },
        { authorization: `Bearer ${TOKEN}`, 'content-type': 'text/plain' },
        503,
        'maintenance',
      ],
      [
        'wrong media type',
        vars,
        { ...JSON_BEARER, 'content-type': 'application/jsonx' },
        415,
        'unsupported_media_type',
      ],
      ['no media type', vars, { authorization: `Bearer ${TOKEN}` }, 415, 'unsupported_media_type'],
      ['declared too large', vars, { ...JSON_BEARER, 'content-length': '1048577' }, 413, 'payload_too_large'],
    ];
    for (const [name, caseVars, headers, status, code] of cases) {
      const { env, core } = fakes(caseVars);
      const response = await hooks(env, '/hooks/mail', post(headers, null));
      expect(response.status, name).toBe(status);
      expect(await errorCode(response), name).toBe(code);
      expect(response.headers.get('www-authenticate'), name).toBeNull();
      expect(core, name).toHaveLength(0);
    }
  });

  it('asks Mail Hero to come back after one cron interval during maintenance', async () => {
    const { env } = fakes(await webhookVars({ MAINTENANCE_MODE: ' true ' }));
    const response = await hooks(env, '/hooks/mail', post(JSON_BEARER, null));
    expect(response.headers.get('retry-after')).toBe('600');
  });

  it('forwards a body of exactly 1 MiB', async () => {
    const { env, core } = fakes(await webhookVars());
    const response = await hooks(env, '/hooks/mail', post({ ...JSON_BEARER, 'content-length': '1048576' }, null));
    expect(response.status).toBe(204);
    expect(core).toHaveLength(1);
  });

  it('answers 503 unavailable when the core cannot be reached or raises', async () => {
    const { env } = fakes(await webhookVars(), () => {
      throw new Error('PythonError: Traceback ...');
    });
    const response = await hooks(env, '/hooks/mail', post(JSON_BEARER));
    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe('unavailable');
  });
});

// 41 bytes, so its base64 ends with one '='.
const REPORT_CREDENTIAL = 'newsletter:correct-horse-battery-staple-1';
const basic = (credential: string): string => `Basic ${btoa(credential)}`;

describe('newsletter reports', () => {
  // A fresh module per test: the lockout hour is per isolate.
  let lockedCalls = 0;
  // Spaces after the separators, unlike JSON.stringify: the gateway keeps the core's bytes as they are.
  const REPORT = '{"status": "ok", "summary": "今日"}';
  const reply = (call: CoreCall): CoreResult => {
    if (call.method === 'newsletter_auth_failure') {
      lockedCalls += 1;
      return lockedCalls > 2 ? failure(429, 'rate_limited', 120) : failure(401, 'unauthorized');
    }
    return ok(null, REPORT);
  };

  beforeEach(() => {
    lockedCalls = 0;
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-29T12:58:20Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function reportVars(): Promise<Vars> {
    return {
      REPORT_BASIC_AUTH_SHA256: `${await sha256('old:rotated-out')}, ${(await sha256(REPORT_CREDENTIAL)).toUpperCase()}`,
    };
  }

  async function get(env: Parameters<typeof send>[0], path: string, authorization?: string): Promise<Response> {
    const { default: worker } = await import('../src/index.ts');
    const request = new Request(`http://daily.localhost${path}`, authorization ? { headers: { authorization } } : {});
    return worker.fetch(request as never, env);
  }

  it('serves a correct credential from the core with the original query and never counts it', async () => {
    const { env, core } = fakes(await reportVars(), reply);
    const summary = await get(env, '/api/summary', basic(REPORT_CREDENTIAL));
    expect(summary.status).toBe(200);
    expect(summary.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await summary.text()).toBe(REPORT);
    const recommendation = await get(env, '/api/recommendation?top=5&x=%20y', `basic   ${btoa(REPORT_CREDENTIAL)}  `);
    expect(recommendation.status).toBe(200);
    expect(core.map((call) => [call.method, ...call.args])).toEqual([
      ['newsletter', 'summary', ''],
      ['newsletter', 'recommendation', 'top=5&x=%20y'],
    ]);
  });

  it('counts a failure in the core and returns its answer', async () => {
    const { env, core } = fakes(await reportVars(), reply);
    const response = await get(env, '/api/summary', basic('newsletter:wrong'));
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('unauthorized');
    expect(response.headers.get('www-authenticate')).toBe('Basic realm="todofy"');
    expect(core).toEqual([{ instance: 'inbox-v1', method: 'newsletter_auth_failure', args: [] }]);
  });

  it('decodes Basic strictly, as base64.b64decode(validate=True)', async () => {
    const { env, core } = fakes(await reportVars(), reply);
    const encoded = btoa(REPORT_CREDENTIAL);
    for (const header of [
      `Bearer ${encoded}`,
      `Basic ${encoded.replace(/=+$/, '')}`,
      `Basic ${encoded}=`,
      `Basic ${encoded.slice(0, 4)} ${encoded.slice(4)}`,
      'Basic',
      '',
    ]) {
      expect((await get(env, '/api/summary', header || undefined)).status, header).not.toBe(200);
    }
    expect(core.every((call) => call.method === 'newsletter_auth_failure')).toBe(true);
  });

  it('keeps answering 429 without the core once locked, but still serves the correct credential', async () => {
    const { env, core } = fakes(await reportVars(), reply);
    expect((await get(env, '/api/summary', basic('x:1'))).status).toBe(401);
    expect((await get(env, '/api/summary', basic('x:2'))).status).toBe(401);
    const locked = await get(env, '/api/summary', basic('x:3'));
    expect(locked.status).toBe(429);
    expect(locked.headers.get('retry-after')).toBe('120');
    expect(locked.headers.get('www-authenticate')).toBeNull();
    expect(core).toHaveLength(3);

    const local = await get(env, '/api/recommendation', basic('x:4'));
    expect(local.status).toBe(429);
    expect(await errorCode(local)).toBe('rate_limited');
    expect(local.headers.get('retry-after')).toBe('100');
    expect(core).toHaveLength(3);

    expect((await get(env, '/api/summary', basic(REPORT_CREDENTIAL))).status).toBe(200);
    expect(core).toHaveLength(4);

    vi.setSystemTime(new Date('2026-09-29T13:00:00Z'));
    lockedCalls = 0;
    expect((await get(env, '/api/summary', basic('x:5'))).status).toBe(401);
    expect(core).toHaveLength(5);
  });

  it('answers 503 when no credential is configured or the core is down', async () => {
    const unconfigured = fakes({ REPORT_BASIC_AUTH_SHA256: ' , ' }, reply);
    const response = await get(unconfigured.env, '/api/summary', basic(REPORT_CREDENTIAL));
    expect(response.status).toBe(503);
    expect(await errorCode(response)).toBe('not_configured');
    expect(unconfigured.core).toHaveLength(0);

    const down = fakes(await reportVars(), () => {
      throw new Error('stub down');
    });
    for (const credential of [REPORT_CREDENTIAL, 'x:wrong']) {
      const failed = await get(down.env, '/api/summary', basic(credential));
      expect(failed.status).toBe(503);
      expect(await errorCode(failed)).toBe('unavailable');
    }
  });
});

describe('newsletter notes relay', () => {
  const FEEDBACK = {
    feedback: [{ id: '00000000-0000-4000-8000-000000000001', kind: 'less', text: 'Synthetic feedback' }],
  };
  const CONTEXT = { version: 1, day: '2026-12-08', today: { tasks: [] }, agreements: [], unavailable: [] };
  const EDITION = {
    title: 'Synthetic edition',
    sent_at: '2026-12-08T15:20:00Z',
    items: [{ heading: 'Synthetic headline', line: 'Synthetic line.' }],
  };

  beforeEach(() => {
    vi.resetModules();
  });

  async function setup(notes: Partial<NonNullable<Env['NEWSLETTER_NOTES']>> | null) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(REPORT_CREDENTIAL));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const calls: unknown[][] = [];
    const { env, core } = fakes({ REPORT_BASIC_AUTH_SHA256: hex }, (call) =>
      call.method === 'newsletter_auth_failure' ? failure(401, 'unauthorized') : NO_CONTENT,
    );
    const stub =
      notes === null
        ? undefined
        : {
            feedback: () => {
              calls.push(['feedback']);
              return notes.feedback ? notes.feedback() : Promise.resolve(FEEDBACK);
            },
            context: () => {
              calls.push(['context']);
              return notes.context ? notes.context() : Promise.resolve(CONTEXT);
            },
            putEdition: (input: unknown) => {
              calls.push(['putEdition', input]);
              return notes.putEdition
                ? notes.putEdition(input)
                : Promise.resolve({ issue_date: '2026-12-08', stored: true as const });
            },
          };
    return { env: { ...env, ...(stub ? { NEWSLETTER_NOTES: stub } : {}) }, core, calls };
  }

  const auth = { authorization: `Basic ${btoa(REPORT_CREDENTIAL)}` };
  const put = (body: string, headers: Record<string, string> = { ...auth, 'content-type': 'application/json' }) => ({
    method: 'PUT',
    headers,
    body,
  });

  it('authenticates both the context read and edition update before the relay', async () => {
    const { env, calls } = await setup({});
    expect((await send(env, 'http://daily.localhost/api/newsletter/context')).status).toBe(401);
    const write = await send(
      env,
      'http://daily.localhost/api/newsletter/editions/2026-12-08',
      put(JSON.stringify(EDITION), { 'content-type': 'application/json' }),
    );
    expect(write.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('relays the feedback read and an edition put for the newsletter credential, never through the core', async () => {
    const { env, core, calls } = await setup({});
    const read = await send(env, 'http://daily.localhost/api/newsletter/feedback', { headers: auth });
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(FEEDBACK);
    const context = await send(env, 'http://daily.localhost/api/newsletter/context', { headers: auth });
    expect([context.status, await context.json()]).toEqual([200, CONTEXT]);
    const stored = await send(
      env,
      'http://daily.localhost/api/newsletter/editions/2026-12-08',
      put(JSON.stringify({ ...EDITION, issue_date: '1999-01-01' })),
    );
    expect(stored.status).toBe(200);
    expect(await stored.json()).toEqual({ issue_date: '2026-12-08', stored: true });
    // The path's date wins over any date in the body.
    expect(calls).toEqual([['feedback'], ['context'], ['putEdition', { ...EDITION, issue_date: '2026-12-08' }]]);
    expect(core).toEqual([]);
  });

  it('counts a wrong credential like the reports and relays nothing', async () => {
    const { env, core, calls } = await setup({});
    const response = await send(env, 'http://daily.localhost/api/newsletter/feedback', {
      headers: { authorization: `Basic ${btoa('newsletter:wrong')}` },
    });
    expect(response.status).toBe(401);
    expect(core.map((call) => call.method)).toEqual(['newsletter_auth_failure']);
    expect(calls).toEqual([]);
  });

  it('refuses a bad edition body before or after the relay, and answers 503 without the binding or when it fails', async () => {
    const { env, calls } = await setup({ putEdition: () => Promise.reject(new Error('invalid_input')) });
    const path = 'http://daily.localhost/api/newsletter/editions/2026-12-08';
    expect((await send(env, path, put('{', { ...auth, 'content-type': 'text/plain' }))).status).toBe(415);
    expect(await errorCode(await send(env, path, put('{')))).toBe('invalid_request');
    expect(await errorCode(await send(env, path, put('[1]')))).toBe('invalid_request');
    expect((await send(env, path, put(JSON.stringify({ title: 'x'.repeat(70_000) })))).status).toBe(413);
    const refused = await send(env, path, put(JSON.stringify(EDITION)));
    expect(refused.status).toBe(400);
    expect(await errorCode(refused)).toBe('invalid_request');
    expect(calls).toHaveLength(1);
    expect((await send(env, 'http://daily.localhost/api/newsletter/editions/latest', put('{}'))).status).toBe(404);

    const unbound = await setup(null);
    const missing = await send(unbound.env, 'http://daily.localhost/api/newsletter/feedback', { headers: auth });
    expect(await errorCode(missing)).toBe('not_configured');
    const down = await setup({ feedback: () => Promise.reject(new Error('Synthetic outage')) });
    const failed = await send(down.env, 'http://daily.localhost/api/newsletter/feedback', { headers: auth });
    expect(failed.status).toBe(503);
    expect(await errorCode(failed)).toBe('unavailable');
    // Personal MCP before this read existed answers the call with an error, like an outage.
    const older = await setup({ context: () => Promise.reject(new TypeError('no such method')) });
    const absent = await send(older.env, 'http://daily.localhost/api/newsletter/context', { headers: auth });
    expect([absent.status, await errorCode(absent)]).toEqual([503, 'unavailable']);
  });
});

describe('newsletter archive relay', () => {
  const COPY = {
    key: 'edition:synthetic',
    title: '2026-12-09｜Synthetic',
    folders: ['简报'],
    markdown: 'Synthetic body.',
  };

  beforeEach(() => {
    vi.resetModules();
  });

  async function setup(archive: ((input: unknown) => Promise<unknown>) | null) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(REPORT_CREDENTIAL));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const calls: unknown[] = [];
    const { env, core } = fakes({ REPORT_BASIC_AUTH_SHA256: hex }, (call) =>
      call.method === 'newsletter_auth_failure' ? failure(401, 'unauthorized') : NO_CONTENT,
    );
    const stub =
      archive === null
        ? undefined
        : {
            archiveDocument: (input: unknown) => {
              calls.push(input);
              return archive(input);
            },
          };
    return { env: { ...env, ...(stub ? { NEWSLETTER_ARCHIVE: stub } : {}) }, core, calls };
  }

  const auth = { authorization: `Basic ${btoa(REPORT_CREDENTIAL)}` };
  const post = (body: string, headers: Record<string, string> = { ...auth, 'content-type': 'application/json' }) => ({
    method: 'POST',
    headers,
    body,
  });
  const PATH = 'http://daily.localhost/api/newsletter/archive';

  it('relays a copy for the newsletter credential and answers the notes application, never through the core', async () => {
    const { env, core, calls } = await setup(() =>
      Promise.resolve({ document_id: '20261209000000-abcdefg', outcome: 'created' }),
    );
    const answer = await send(env, PATH, post(JSON.stringify(COPY)));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ document_id: '20261209000000-abcdefg', outcome: 'created' });
    expect(calls).toEqual([COPY]);
    expect(core).toEqual([]);
  });

  it('counts a wrong credential and relays nothing', async () => {
    const { env, core, calls } = await setup(() => Promise.resolve({}));
    const response = await send(
      env,
      PATH,
      post(JSON.stringify(COPY), {
        authorization: `Basic ${btoa('newsletter:wrong')}`,
        'content-type': 'application/json',
      }),
    );
    expect(response.status).toBe(401);
    expect(core.map((call) => call.method)).toEqual(['newsletter_auth_failure']);
    expect(calls).toEqual([]);
  });

  it('maps refusals: 400 invalid input, 429 until the next UTC day, 503 otherwise or without the binding', async () => {
    const { env, calls } = await setup(() => Promise.reject(new Error('invalid_input')));
    expect((await send(env, PATH, post('{', { ...auth, 'content-type': 'text/plain' }))).status).toBe(415);
    expect(await errorCode(await send(env, PATH, post('{')))).toBe('invalid_request');
    expect(await errorCode(await send(env, PATH, post('[1]')))).toBe('invalid_request');
    expect((await send(env, PATH, post(JSON.stringify({ markdown: 'x'.repeat(9 * 1024 * 1024) })))).status).toBe(413);
    const refused = await send(env, PATH, post(JSON.stringify(COPY)));
    expect(refused.status).toBe(400);
    expect(calls).toHaveLength(1);

    const limited = await setup(() => Promise.reject(new Error('daily_limit')));
    const later = await send(limited.env, PATH, post(JSON.stringify(COPY)));
    expect(later.status).toBe(429);
    const wait = Number(later.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(86_400);

    const down = await setup(() => Promise.reject(new Error('unavailable')));
    expect(await errorCode(await send(down.env, PATH, post(JSON.stringify(COPY))))).toBe('unavailable');
    const unbound = await setup(null);
    expect(await errorCode(await send(unbound.env, PATH, post(JSON.stringify(COPY))))).toBe('not_configured');
    expect((await send(env, PATH, { method: 'PUT', headers: auth, body: '{}' })).status).toBe(404);
  });
});
