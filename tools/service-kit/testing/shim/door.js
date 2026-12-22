/**
 * What a Worker under test needs besides ./shim.js when workerd serves it by itself, as on the VPS. There is no Worker
 * beside it, and workerd lets one it reads from a wrangler.json call public addresses only. So the test comes in by one
 * request header, and what leaves the Worker goes to the test over a WebSocket the test opened (../src/self-hosted.ts).
 */
import { DurableObject } from 'cloudflare:workers';
import { CALL_ID, calling, test } from './service-test-shim.js';

const HEADER = 'service-test-door';
const LOST = 'Network connection lost.';
const base64 = (bytes) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
const bytes = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** The internet: every request goes to the test, which knows the fakes. */
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { signal } = request;
  const id = crypto.randomUUID();
  const headers = [...request.headers, [HEADER, id], [CALL_ID, id]];
  const body = request.body === null ? null : await request.arrayBuffer();
  const gone = () => test.fetch('http://test/gone', { method: 'POST', body: id });
  signal.throwIfAborted();
  const sent = { method: request.method, headers, body, redirect: 'manual', signal };
  return calling(id, () => test.fetch(request.url, sent)).catch(async (error) => {
    if (signal.aborted) await gone();
    throw error;
  });
};

/** The one object that holds the WebSocket: any request may ask it, and only its own context may use the socket. */
export class ServiceTestRelay extends DurableObject {
  /** An alarm that is due when the program starts calls out before the test has connected: that call waits. */
  #socket = Promise.withResolvers();
  #waiting = new Map();

  async fetch(request) {
    if (request.headers.get('upgrade') === 'websocket') return this.#connect();
    const id = crypto.randomUUID();
    const answered = new Promise((resolve) => this.#waiting.set(id, resolve));
    const { method, url, headers } = request;
    const body = base64(new Uint8Array(await request.arrayBuffer()));
    (await this.#socket.promise).send(JSON.stringify({ id, method, url, headers: [...headers], body }));
    const answer = await answered;
    if (answer.lost === true) throw new Error(LOST);
    const { status } = answer;
    const part = bytes(answer.body);
    if (answer.cut !== true) return new Response([204, 304].includes(status) ? null : part, answer);
    const half = new ReadableStream({
      start(controller) {
        controller.enqueue(part);
      },
      pull(controller) {
        controller.error(new Error(LOST));
      },
    });
    return new Response(half, answer);
  }

  #connect() {
    const { 0: client, 1: server } = new globalThis.WebSocketPair();
    server.accept();
    server.addEventListener('message', ({ data }) => {
      const { id, ...answer } = JSON.parse(data);
      this.#waiting.get(id)?.(answer);
      this.#waiting.delete(id);
    });
    this.#socket.resolve(server);
    return new Response(null, { status: 101, webSocket: client });
  }
}

/** What the test asks for, past every mock. */
const TASKS = {
  call: ({ entrypoint, binding, object, method, args }, env, ctx) => {
    const target =
      entrypoint === undefined ? env[binding].get(env[binding].idFromName(object)) : ctx.exports[entrypoint];
    return target[method](...args);
  },
  cron: async ({ cron, scheduledTime }, env, ctx, handlers) => {
    await handlers.scheduled({ cron, scheduledTime, noRetry: () => undefined }, env, ctx);
    return 'ok';
  },
  sql: async ({ binding, query, params }, env) => {
    const statement = env[binding].prepare(query).bind(...params);
    return (await statement.all()).results;
  },
  exec: async ({ binding, query }, env) => {
    await env[binding].exec(query);
  },
};

/** The handlers of the entry module, with the test's own way in. */
export function door(handlers) {
  return {
    ...handlers,
    async fetch(request, env, ctx) {
      const asked = JSON.parse(request.headers.get(HEADER) ?? '{}');
      if (asked.task === 'connect') return test.fetch(request);
      if (asked.task !== undefined) {
        try {
          return Response.json({ ok: (await TASKS[asked.task](await request.json(), env, ctx, handlers)) ?? null });
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (asked.url === undefined) return handlers.fetch(request, env, ctx);
      const headers = new Headers(request.headers);
      headers.delete(HEADER);
      const arrived = new Request(asked.url, new Request(request, { headers }));
      return asked.entrypoint === undefined
        ? handlers.fetch(arrived, env, ctx)
        : ctx.exports[asked.entrypoint]({ props: asked.props }).fetch(arrived);
    },
  };
}
