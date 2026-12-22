/**
 * Worker "money" (../../docs/design.md): where the owner's money comes from and goes. The fetch handler checks the
 * owner's Access login and hands the work to MoneyState, the one SQLite Durable Object that holds the ledger. The
 * assistant hands the ledger over through the private LedgerFeed entrypoint; the app itself fetches nothing.
 */
import type { Env } from './env.ts';
import { handleRequest } from './http.ts';

export { MoneyState } from './state.ts';
// money.feed.v1 for Personal MCP's service binding, and ops-v1 for Home's (no public route).
export { LedgerFeed } from './service.ts';
export { Ops } from './ops.ts';

export default { fetch: handleRequest } satisfies ExportedHandler<Env>;
