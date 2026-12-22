/**
 * The ready fault test of an app that programs may use, asked as the app `api` asks it: over a service binding, whose
 * `access` alone says what it opens. An app with the plugin `programs` passes it as it is.
 *
 *   import { programsFaults } from '@ziyixi/service-test/programs';
 *   programsFaults('LinksApi', LinksUiService, { read: (api) => api.listLinks({}), change: (api) => api.createLink(link) });
 */
import type { HttpClient } from '@ziyixi/proto/http-client';
import type { ShapeOf } from '@ziyixi/proto/http-transcoder';
import type { DescService } from '@ziyixi/proto/protobuf';
import { expect, serviceTest, type ServiceTestContext } from '@ziyixi/service-test';

type Ask<D extends DescService> = (api: HttpClient<ShapeOf<D>>) => Promise<unknown>;

/**
 * `entrypoint` and `service` as in app.toml and the proto. `read` is a method that answers a new service, `change` one
 * that changes something in it; both succeed. `others` answers what else the app asks once it runs.
 */
export function programsFaults<D extends DescService>(
  entrypoint: string,
  service: D,
  { read, change }: { readonly read: Ask<D>; readonly change?: Ask<D> },
  others: (test: ServiceTestContext) => void = () => undefined,
): void {
  serviceTest('opens its API to programs as far as the binding says, and to none that says nothing', async (test) => {
    others(test);
    const running = await test.start();
    // Only the binding differs from one call to the next, so nothing else can be why one is refused.
    const over = (props: { access?: string }) => running.client(service, { binding: { entrypoint, props } });
    await read(over({ access: 'read' }));
    await expect(read(over({}))).rejects.toThrow();
    if (change === undefined) return;
    await expect(change(over({ access: 'read' }))).rejects.toThrow();
    await change(over({ access: 'read-write' }));
  });
}
