/**
 * Worker "books" (../../docs/design.md): the owner's books as real text, and a page to read them on. BooksState, the one
 * SQLite Durable Object, holds the shelf and answers the owner's API behind the login (@ziyixi/worker-kit owner-service);
 * the files of the books pass between a request and a bucket (files.ts). The converter on the VPS asks for work through
 * a door of its own (machine.ts).
 *
 * `BooksApi` is what the page does, for another Worker of the account; it has no address. The owner's assistant
 * (../../assistant) gets what reads, and the entry programs call (../../programs) all of it.
 * `Ops` is Home's view of the app: its own configuration, how many books wait and the backup, never a title.
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { shellAssets } from '@ziyixi/ui-shell/inject';
import { apiEntrypoint } from '@ziyixi/worker-kit/entrypoint';
import { ownerService } from '@ziyixi/worker-kit/owner-service';
import { booksState, type Env } from './env.ts';
import { ownerFiles } from './files.ts';
import { converter } from './machine.ts';
import { appStatus } from './ops-status.ts';
import { API } from './reasons.ts';

const service = ownerService<Env>({
  ...API,
  app: 'books',
  api: { object: booksState },
  machine: converter,
  owner: ownerFiles,
  pages: (env) => shellAssets(env.ASSETS, env.SHELL),
});

export const BooksApi = apiEntrypoint<Env>({ ...API, object: booksState, owner: ownerFiles });

export const Ops = opsEntrypoint<Env>({
  status: async (env) => {
    const report = await booksState(env).report();
    return appStatus(
      { ...report, accessProblems: service.accessProblems(env), host: env.PUBLIC_HOST ?? null },
      Date.now(),
    );
  },
});

export { BooksState } from './state.ts';

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
