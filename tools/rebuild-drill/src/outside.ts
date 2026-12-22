/** What lives outside the account and outlives it, on the loopback: Dropbox, and the services an app talks to. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Answers a request to its origin; undefined when the request is meant for another service there. */
export type Service = (request: Request) => Promise<Response | undefined>;

async function bodyOf(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export class Outside {
  readonly #servers: Server[] = [];
  /** The address behind each origin, for the account's `hosts`. */
  readonly hosts = new Map<string, string>();

  /** Stands in for `origin`: the first of its services that knows the request answers it. */
  async serve(origin: string, services: readonly Service[]): Promise<void> {
    const server = createServer((request, response) => {
      this.#answer(origin, services, request, response).catch((error: unknown) => {
        response.writeHead(500).end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#servers.push(server);
    this.hosts.set(origin, `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
  }

  async close(): Promise<void> {
    for (const server of this.#servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  async #answer(
    origin: string,
    services: readonly Service[],
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const { method = 'GET', url = '/' } = request;
    const body = await bodyOf(request);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (typeof value === 'string' && name !== 'host') headers.set(name, value);
    const init = method === 'GET' || method === 'HEAD' ? {} : { body: body as BodyInit };
    let answer: Response | undefined;
    for (const service of services)
      answer ??= await service(new Request(`${origin}${url}`, { method, headers, ...init }));
    answer ??= new Response('no service here knows this request', { status: 404 });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(new Uint8Array(await answer.arrayBuffer()));
  }
}
