/** Dropbox's two hosts on the loopback, in front of the fake Storage's own tests use: the one thing the drill keeps when
 * the account is gone. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeDropbox } from '../../../storage/worker/test/runtime/fake-dropbox.ts';

const HOSTS = ['https://api.dropboxapi.com', 'https://content.dropboxapi.com'];

async function bodyOf(request: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export class Dropbox {
  readonly #fake = new FakeDropbox();
  readonly #servers: Server[] = [];
  /** The fake behind each of Dropbox's origins, for the account's `hosts`. */
  readonly hosts = new Map<string, string>();

  async open(): Promise<void> {
    this.#fake.childrenOnly = true;
    for (const host of HOSTS) {
      const server = createServer((request, response) => {
        this.#answer(host, request, response).catch((error: unknown) => {
          response.writeHead(500).end(String(error));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.#servers.push(server);
      this.hosts.set(host, `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    }
  }

  async close(): Promise<void> {
    for (const server of this.#servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  /** The files of a namespace, by their path in it. */
  files(namespace: string): ReadonlyMap<string, Uint8Array> {
    const root = `/namespaces/${namespace}/`;
    return new Map(
      [...this.#fake.files]
        .filter(([path]) => path.startsWith(root))
        .map(([path, { bytes }]) => [path.slice(root.length), bytes]),
    );
  }

  get namespaces(): string[] {
    return [...new Set([...this.#fake.files.keys()].map((path) => path.split('/')[2] ?? ''))].sort();
  }

  async #answer(host: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { method = 'GET', url = '/' } = request;
    const body = await bodyOf(request);
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (typeof value === 'string' && name !== 'host') headers.set(name, value);
    const init = method === 'GET' || method === 'HEAD' ? {} : { body: body as BodyInit };
    const answer = await this.#fake.fetch(new Request(`${host}${url}`, { method, headers, ...init }));
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(new Uint8Array(await answer.arrayBuffer()));
  }
}
