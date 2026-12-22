/**
 * The ready fault test of an app that programs may use, asked as the app `api` asks it: over a service binding, whose
 * `access` alone says what it opens. An app with the plugin `programs` passes it as it is.
 *
 *   import { programsFaults } from '@ziyixi/service-test/programs';
 *   programsFaults('LinksApi', LinksUiService, { read: (api) => api.listLinks({}), change: (api) => api.createLink(link) });
 *
 * An app whose methods have files too passes `programFilesFaults` as well.
 */
import { createHash } from 'node:crypto';
import type { HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import type { DescService } from '@ziyixi/proto/protobuf';
import { expect, serviceTest, type RunningService, type ServiceTestContext } from '@ziyixi/service-test';

type Ask<D extends DescService> = (api: HttpClient<ShapeOf<D>>) => Promise<unknown>;

interface Calls<D extends DescService> {
  /** A method that answers a new service. */
  readonly read: Ask<D>;
  /** One that changes something in it. */
  readonly change?: Ask<D>;
  /** Waits until a new service answers at all, for one that looks for a backup of itself first. */
  readonly ready?: (service: RunningService) => Promise<unknown>;
}

/**
 * `entrypoint` and `service` as in app.toml and the proto; the calls succeed. `others` answers what else the app asks
 * once it runs.
 */
export function programsFaults<D extends DescService>(
  entrypoint: string,
  service: D,
  { read, change, ready }: Calls<D>,
  others: (test: ServiceTestContext) => void = () => undefined,
): void {
  serviceTest('opens its API to programs as far as the binding says, and to none that says nothing', async (test) => {
    others(test);
    const running = await test.start();
    await ready?.(running);
    // Only the binding differs from one call to the next, so nothing else can be why one is refused.
    const over = (props: { access?: string }) => running.client(service, { binding: { entrypoint, props } });
    await read(over({ access: 'read' }));
    await expect(read(over({}))).rejects.toThrow();
    if (change === undefined) return;
    await expect(change(over({ access: 'read' }))).rejects.toThrow();
    await change(over({ access: 'read-write' }));
  });
}

/** A service with a file to take, where the app takes any, and what it gives once it has it. */
export interface ServiceWithFiles {
  readonly service: RunningService;
  /** The address of a part that is still missing, and the part. */
  readonly part?: { readonly path: string; readonly content: string };
  /** Asked once the part is there: the addresses of the files, each with what is in it. */
  readonly files: () => Promise<Readonly<Record<string, string>>>;
}

/** The files the app `api` passes on: it has no page of theirs to prove, so the binding alone says what is allowed. */
export function programFilesFaults(
  entrypoint: string,
  ready: (test: ServiceTestContext) => Promise<ServiceWithFiles>,
): void {
  serviceTest('takes and gives files over a binding as far as it says', async (test) => {
    const { service, part, files } = await ready(test);
    const over = (props: { access?: string }) => ({ binding: { entrypoint, props } });
    if (part !== undefined) {
      const headers = { 'x-part-sha256': createHash('sha256').update(part.content).digest('hex') };
      const send = async (props: { access?: string }, body = part.content) =>
        (await service.fetch(part.path, { ...over(props), method: 'PUT', headers, body })).status;
      expect(await send({ access: 'read' })).toBe(405);
      expect(await send({ access: 'read-write' }, part.content.replace(/.$/, '?'))).toBe(400);
      expect(await send({ access: 'read-write' })).toBe(200);
    }
    for (const [path, content] of Object.entries(await files())) {
      expect((await service.fetch(path, over({}))).status).toBe(401);
      const answer = await service.fetch(path, over({ access: 'read' }));
      expect([answer.status, await answer.text()]).toEqual([200, content]);
    }
  });
}
