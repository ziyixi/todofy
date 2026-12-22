/** The service as the page calls it: answers in its wire JSON by method and address, and a list of what was asked. */
import { vi } from 'vitest';

export interface Asked {
  /** `<METHOD> <address>`, without the host. */
  readonly what: string;
  readonly headers: Headers;
  readonly body: unknown;
}

type Json = Readonly<Record<string, unknown>> | readonly unknown[];
export type Answer = Json | Response | ((asked: Asked) => Json | Response | Promise<Json | Response>);

/** A refusal as the owner API writes it. */
export function refusal(status: number, reason: string): Response {
  const info = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'books.ziyixi.science' };
  return Response.json({ error: { code: status, message: reason, details: [info] } }, { status });
}

/** Answers every request of the page; one that `answers` does not name fails as if there were no network. */
export function serve(answers: Record<string, Answer>): Asked[] {
  const asked: Asked[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // The bytes of a file stay out of the request: jsdom's files are not the kind it takes.
    const sent = init?.body instanceof Blob ? { ...init, body: null } : init;
    const request = new Request(new URL(input instanceof Request ? input.url : input, location.origin), sent);
    const { pathname, search } = new URL(request.url);
    const json = request.headers.get('content-type')?.startsWith('application/json') === true;
    const body: unknown = json ? await request.json() : (init?.body ?? null);
    const one: Asked = {
      what: `${request.method} ${pathname}${decodeURIComponent(search)}`,
      headers: request.headers,
      body,
    };
    asked.push(one);
    const answer = answers[one.what];
    if (answer === undefined) throw new TypeError('no network');
    const given = typeof answer === 'function' ? await answer(one) : answer;
    return given instanceof Response ? given.clone() : Response.json(given);
  });
  return asked;
}
