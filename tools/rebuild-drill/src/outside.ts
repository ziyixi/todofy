/**
 * What the apps talk to beyond the account: a fake on the loopback behind each origin. It outlives the old account, as
 * Dropbox, a mailbox or a watched site does.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Answer = (request: Request) => Response | Promise<Response>;

async function bodyOf(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function pass(origin: string, answer: Answer, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { method = 'GET', url = '/' } = request;
  const body = await bodyOf(request);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers))
    if (typeof value === 'string' && name !== 'host') headers.set(name, value);
  const init = method === 'GET' || method === 'HEAD' ? {} : { body: body as BodyInit };
  const answered = await answer(new Request(`${origin}${url}`, { method, headers, ...init }));
  response.writeHead(answered.status, Object.fromEntries(answered.headers));
  response.end(new Uint8Array(await answered.arrayBuffer()));
}

export class Outside {
  readonly #answers: Readonly<Record<string, Answer>>;
  readonly #servers: Server[] = [];
  /** The fake behind each origin, for the account's `hosts`; filled once open. */
  readonly hosts = new Map<string, string>();

  constructor(answers: Readonly<Record<string, Answer>>) {
    this.#answers = answers;
  }

  async open(): Promise<void> {
    for (const [origin, answer] of Object.entries(this.#answers)) {
      const server = createServer((request, response) => {
        pass(origin, answer, request, response).catch((error: unknown) => {
          response.writeHead(500).end(String(error));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.#servers.push(server);
      this.hosts.set(origin, `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    }
  }

  async close(): Promise<void> {
    for (const server of this.#servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}
