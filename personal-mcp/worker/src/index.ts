import '@ziyixi/tracing/worker';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { connectionFor } from './connections.ts';
import { STORE_OBJECT, type Env } from './env.ts';
import type * as records from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { newsletterContext, type NewsletterContext } from './newsletter-context.ts';
import type { NewsletterFeedback } from './newsletter-notes.ts';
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
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).syncPrivateAction(
      source as PrivateActionSource,
      input,
    );
  }
}

/**
 * The daily newsletter's notes, through Todofy's hooks host (its only binding, no props): Todofy authenticates the
 * newsletter with its existing Basic credential and relays three calls. `putEdition` stores an edition's headlines after
 * a delivery; `feedback` answers the owner's active feedback before the newsletter freezes a run (newsletter-notes.ts);
 * `context` answers what falls on the owner's day before it renders an edition (newsletter-context.ts).
 */
export class NewsletterBridge extends WorkerEntrypoint<Env> {
  async putEdition(input: unknown): Promise<{ issue_date: string; stored: true }> {
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).putNewsletterEdition(input);
  }

  async feedback(): Promise<{ feedback: NewsletterFeedback[] }> {
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).newsletterFeedback();
  }

  context(): Promise<NewsletterContext> {
    return newsletterContext(this.env, () =>
      this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).newsletterAgreements(),
    );
  }
}

/** The assistant's schedule registry and the owner's agreements, read only, for Home's pages (assistant.records.v1). */
export class AssistantRecords extends WorkerEntrypoint<Env> implements records.AssistantRecordsService {
  async readSchedules(): Promise<records.ReadSchedulesResponse> {
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).readSchedules();
  }

  async readAgreements(): Promise<records.ReadAgreementsResponse> {
    return this.env.SUBSCRIPTIONS.get(this.env.SUBSCRIPTIONS.idFromName(STORE_OBJECT)).readAgreements();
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
