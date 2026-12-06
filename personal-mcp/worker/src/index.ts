import { WorkerEntrypoint } from 'cloudflare:workers';
import { connectionFor } from './connections.ts';
import { STORE_OBJECT, type Env } from './env.ts';
import { PRIVATE_ACTION_SOURCES, type PrivateActionSource, type PrivateActionSyncResult } from './private-actions.ts';
export { SubscriptionStore } from './store.ts';
export { Ops } from './ops.ts';

interface PrivateActionBridgeProps {
  source?: unknown;
}

/** Narrow reverse-bound entrypoint for private apps to sync bounded action notices and drain owner confirmations. */
export class PrivateActionBridge extends WorkerEntrypoint<Env, PrivateActionBridgeProps> {
  async sync(input: unknown): Promise<PrivateActionSyncResult> {
    const source = this.ctx.props.source;
    if (typeof source !== 'string' || !PRIVATE_ACTION_SOURCES.includes(source as PrivateActionSource)) {
      throw new Error('connection_not_allowed');
    }
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT))
      .syncPrivateAction(source as PrivateActionSource, input);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // One host per connection, each behind its own Access application (connections.ts): a host this Worker does not
    // serve, or a path its connection does not, is not found. On the main connection that is the MCP endpoint and the
    // owner's restore call (docs/backup.md); on each operations connection only the MCP endpoint.
    const url = new URL(request.url);
    const connection = connectionFor(url, env);
    if (connection === null || !connection.paths.has(url.pathname)) return new Response('Not found', { status: 404 });
    // Keep SDK parsing and JWT verification in the DO's CPU budget; the outer Worker only routes.
    return env.SUBSCRIPTIONS.get(env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).fetch(request);
  },
} satisfies ExportedHandler<Env>;
