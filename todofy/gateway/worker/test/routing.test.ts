import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/http.ts';
import worker from '../src/index.ts';
import {
  bodyText,
  fakes,
  hooks,
  HOOKS_HOST,
  logged,
  NO_CONTENT,
  owner,
  OWNER_HOST,
  send,
  statusReason,
} from './helpers.ts';

describe('host routing', () => {
  /** As in production: only a login lets the owner in. */
  const production = { DEV_AUTH_BYPASS: undefined, PUBLIC_HOST: 'todofy.example.com' };

  it('answers an unknown host with 404 and calls nothing', async () => {
    const { env, core, assets } = fakes(production);
    for (const url of [
      'https://elsewhere.example/health',
      'https://elsewhere.example/api/summary',
      `https://other-${HOOKS_HOST}/health`,
    ]) {
      const response = await send(env, url);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(core).toHaveLength(0);
    expect(assets).toHaveLength(0);
  });

  it('serves every hooks host, and the owner host by its own name only', async () => {
    const { env } = fakes({ ...production, TODOFY_HOOKS_HOSTS: ' Todofy-Hooks.localhost , DAILY.localhost ' });
    expect((await send(env, 'http://TODOFY-HOOKS.localhost/health')).status).toBe(200);
    expect((await send(env, 'http://daily.localhost/health')).status).toBe(200);
    const page = await send(env, 'https://TODOFY.example.com/');
    expect([page.status, await statusReason(page)]).toEqual([503, 'ACCESS_NOT_CONFIGURED']);
  });

  it('checks the public host before the hooks hosts', async () => {
    const { env } = fakes({ TODOFY_HOOKS_HOSTS: OWNER_HOST });
    const response = await owner(env, '/api/summary');
    expect(await statusReason(response)).toBe('NOT_FOUND');
  });

  it('logs only the request ID, status and code of an error it emits, each with an ID of its own', async () => {
    const { env } = fakes();
    const ids = [];
    for (const path of ['/?secret=1', '/elsewhere']) {
      const response = await hooks(env, path, { headers: { authorization: 'Bearer secret-token' } });
      const body = await response.json<{ error: { request_id: string } }>();
      ids.push(body.error.request_id);
    }
    expect(new Set(ids).size).toBe(2);
    expect(logged()).toEqual(ids.map((id) => ({ request_id: id, status: 404, code: 'not_found' })));
  });
});

describe('unread uploads', () => {
  /** A request body that records whether the gateway cancelled it. */
  function upload(): {
    request: (url: string, headers?: Record<string, string>) => Request;
    cancelled: () => boolean;
  } {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    return {
      request: (url, headers = {}) =>
        new Request(url, { method: 'POST', body: stream, headers, duplex: 'half' } as RequestInit),
      cancelled: () => cancelled,
    };
  }

  it('discards the body of a request answered on its headers alone', async () => {
    const { env, core } = fakes({ MAIL_WEBHOOK_TOKEN_SHA256: 'ab'.repeat(32) });
    const answers: [string, number][] = [
      [`http://${HOOKS_HOST}/hooks/mail`, 401],
      [`http://${HOOKS_HOST}/elsewhere`, 404],
      [`http://${OWNER_HOST}/api/v1/mailEvents/x:reconcile`, 403],
    ];
    for (const [url, status] of answers) {
      const body = upload();
      const request = body.request(url, { authorization: 'Bearer wrong' });
      expect((await worker.fetch(request as never, env)).status).toBe(status);
      expect(body.cancelled()).toBe(true);
    }
    expect(core).toHaveLength(0);
  });

  it('leaves a body the core took alone', async () => {
    const token = 'webhook-token';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const { env, core } = fakes({ MAIL_WEBHOOK_TOKEN_SHA256: hex }, async (call) => {
      await bodyText(call);
      return NO_CONTENT;
    });
    const body = upload();
    const request = body.request(`http://${HOOKS_HOST}/hooks/mail`, {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    });
    expect((await worker.fetch(request as never, env)).status).toBe(204);
    expect(core).toHaveLength(1);
    expect(body.cancelled()).toBe(false);
  });
});

describe('health', () => {
  it('has the Go service shape the newsletter preflight reads, without calling the core', async () => {
    const { env, core } = fakes();
    const response = await hooks(env, '/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json<Record<string, string>>();
    expect(Object.keys(body)).toEqual(['build', 'service', 'status', 'timestamp']);
    expect(body).toMatchObject({ build: 'test', service: 'todofy', status: 'healthy' });
    expect(body.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(core).toHaveLength(0);
  });

  it('reports "unknown" only when BUILD_SHA is not set', async () => {
    const unset = await (await hooks(fakes({ BUILD_SHA: undefined }).env, '/health')).json<{ build: string }>();
    expect(unset.build).toBe('unknown');
    const empty = await (await hooks(fakes({ BUILD_SHA: '' }).env, '/health')).json<{ build: string }>();
    expect(empty.build).toBe('');
  });

  it('answers only the four hooks routes and their methods', async () => {
    const { env, core } = fakes();
    for (const [method, path] of [
      ['HEAD', '/health'],
      ['POST', '/health'],
      ['GET', '/hooks/mail'],
      ['POST', '/api/summary'],
      ['GET', '/api/v1/overview'],
      ['GET', '/'],
    ] as const) {
      const response = await hooks(env, path, { method });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    expect(core).toHaveLength(0);
  });
});

describe('cron', () => {
  it('wakes the coordinator', async () => {
    const { env, core } = fakes({}, () => undefined);
    await worker.scheduled({ cron: '*/10 * * * *', scheduledTime: 0, noRetry: () => undefined }, env);
    expect(core).toEqual([{ instance: 'inbox-v1', method: 'wake', args: [] }]);
  });

  it('fails the invocation when the coordinator cannot be reached', async () => {
    const { env } = fakes({}, () => {
      throw new Error('stub down');
    });
    await expect(worker.scheduled({ cron: '*/10 * * * *' } as ScheduledController, env)).rejects.toThrow('stub down');
  });
});

describe('error messages', () => {
  it('match the todofy-core ApiError table', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../../../worker/src/core/api-errors.ts'), 'utf8');
    const names = new Map([...source.matchAll(/^ {2}([A-Z_]+): '([a-z_]+)',$/gm)].map((m) => [m[1], m[2]]));
    const core = new Map(
      [...source.matchAll(/^ {2}\[ApiError\.([A-Z_]+)\]: '(.+)',$/gm)].map((m) => [names.get(m[1] ?? ''), m[2]]),
    );
    expect(core.size).toBeGreaterThanOrEqual(Object.keys(MESSAGES).length);
    for (const [code, message] of Object.entries(MESSAGES)) expect(core.get(code), code).toBe(message);
  });
});
