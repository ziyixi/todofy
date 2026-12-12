import { QueryClientProvider } from '@tanstack/react-query';
import { getByLabelText, render, screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { vi } from 'vitest';
import { createQueryClient } from '../queryClient';
import { routes } from '../routes';
import { dailyMetrics, overview } from './fixtures';

export interface Call {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A JSON body (200), `{status, body}`, or an Error to make fetch itself fail. */
type Reply = object;
type Handler = Reply | ((call: Call) => Reply);

/** The google.rpc.Status the gateway answers an error with: ErrorInfo, LocalizedMessage, RequestInfo, typed details. */
export function apiError(status: number, reason: string, requestId = 'req-test-1', details: object[] = []) {
  return {
    status,
    body: {
      error: {
        code: status,
        message: 'test error',
        status: 'TEST',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'todofy.ziyixi.science' },
          { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'zh-CN', message: '测试错误' },
          { '@type': 'type.googleapis.com/google.rpc.RequestInfo', request_id: requestId },
          ...details,
        ],
      },
    },
  };
}

function isHandlerFunction(handler: Handler): handler is (call: Call) => Reply {
  return typeof handler === 'function';
}

/** The URL a fetch call names. */
function requestHref(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/** A request's JSON body; the UI sends JSON text or nothing. */
function jsonBody(body: RequestInit['body']): unknown {
  if (body === undefined || body === null || body === '') return undefined;
  if (typeof body !== 'string') throw new Error('the API mock reads JSON text bodies only');
  return JSON.parse(body) as unknown;
}

function isReply(value: unknown): value is { status: number; body?: unknown } {
  return typeof value === 'object' && value !== null && 'status' in value && typeof value.status === 'number';
}

/**
 * Stubs fetch with handlers keyed by "METHOD /api/v1/path" (the decoded path: `mailEvents/<id>:reconcile`). Unmatched
 * requests fail the test loudly. GET /api/v1/serviceStatus, /api/v1/modelSettings and /api/v1/metricDays have
 * defaults so every page can render.
 */
export function mockApi(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const table: Record<string, Handler> = {
    'GET /api/v1/serviceStatus': overview(),
    'GET /api/v1/modelSettings': {
      settings: {
        name: 'modelSettings',
        email_model: 'gemini-3.5-flash-lite',
        report_model: 'gemini-3.8-flash',
        etag: '0',
      },
      models: [
        {
          id: 'gemini-3.5-flash-lite',
          display_name: 'Gemini 3.5 Flash-Lite',
          provider: 'google',
          configured: true,
          kind: 'text',
        },
        {
          id: 'gemini-3.8-flash',
          display_name: 'Gemini 3.8 Flash',
          provider: 'google',
          configured: true,
          kind: 'text',
        },
        { id: 'gpt-6.1-sol', display_name: 'Sol 6.1', provider: 'codex', configured: true, kind: 'text' },
        { id: 'openai/gpt-6.1-sol', display_name: 'Sol 6.1', provider: 'openai', configured: true, kind: 'text' },
        { id: 'openai/gpt-6-astra', display_name: 'GPT-6 Astra', provider: 'openai', configured: false, kind: 'text' },
      ],
    },
    'GET /api/v1/metricDays': dailyMetrics(),
    ...handlers,
  };
  function respond(input: RequestInfo | URL, init: RequestInit): Response {
    const url = new URL(requestHref(input), 'https://todofy.example.test');
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const path = decodeURIComponent(url.pathname);
    const call: Call = { method, path, search: url.search, headers, body: jsonBody(init.body) };
    calls.push(call);
    const handler = table[`${method} ${path}`];
    if (handler === undefined) throw new Error(`Unexpected request ${method} ${path}`);
    const reply: Reply = isHandlerFunction(handler) ? handler(call) : handler;
    if (reply instanceof Error) throw reply;
    const { status, body } = isReply(reply) ? reply : { status: 200, body: reply };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }
  // The executor runs at once, as an async function's body would, and a throw in it rejects the promise.
  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init: RequestInit = {}) =>
      new Promise<Response>((resolve) => {
        resolve(respond(input, init));
      }),
  );
  vi.stubGlobal('fetch', fetchMock);

  return { calls, fetchMock };
}

/** Picks `option` in the kit's Select labelled `label`: its button opens a list of options outside the page flow. */
export async function choose(
  user: UserEvent,
  label: string,
  option: string | RegExp,
  scope: HTMLElement = document.body,
) {
  await user.click(getByLabelText(scope, label));
  await user.click(screen.getByRole('option', { name: option }));
}

export function renderApp(path: string) {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...view, router, client };
}
