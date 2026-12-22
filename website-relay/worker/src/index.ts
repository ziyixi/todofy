/**
 * The Worker ziyixi-notion-publish: asks GitHub Actions once a day, and when the owner asks in Home, to check the
 * website's Notion content and publish it. Reached only through Home's service bindings; every public request is a 404.
 */
import '@ziyixi/tracing/worker';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import type * as sync from '@ziyixi/proto/website/sync/v1/sync_wire';
import { step } from '@ziyixi/tracing';
import type { Env } from './env.ts';
import { getSyncRequest, requestSync } from './request.ts';
import { getSyncStatus, opsStatus } from './status.ts';

export const Ops = opsEntrypoint<Env>({ status: (env) => opsStatus(env) });

/** The sync itself (website.sync.v1): its evidence and the owner's requests. */
export class WebsiteSync extends WorkerEntrypoint<Env> implements sync.WebsiteSyncService {
  getSyncStatus(): Promise<sync.WebsiteSyncStatus> {
    return getSyncStatus(this.env);
  }

  requestSync(input: sync.RequestSyncRequest): Promise<sync.WebsiteSyncRequestResult> {
    return step('sync.request', [input.request_id], () => requestSync(this.env, input));
  }

  getSyncRequest(input: sync.GetSyncRequestRequest): Promise<sync.WebsiteSyncRequestResult> {
    return getSyncRequest(this.env, input);
  }
}

export default {
  fetch: () => new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } }),
  async scheduled(_controller, env) {
    const request_id = crypto.randomUUID();
    const { state, run_id, error_code } = await step('sync.request', [request_id], () =>
      requestSync(env, { request_id }, 'cron'),
    );
    console.log(JSON.stringify({ relay: 'daily_sync', state, run_id: run_id ?? null, error_code: error_code ?? null }));
  },
} satisfies ExportedHandler<Env>;
