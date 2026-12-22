/** The relay's WebsiteSync entrypoint (proto/website/sync/v1): its sync evidence and the owner's requests. */
import {
  WebsiteSyncRequestResultSchema,
  RequestSyncRequestSchema,
  WebsiteSyncStatusSchema,
} from '@ziyixi/proto/website/sync/v1/sync_pb';
import type { OpsStatus, WebsiteSyncRequestResult, WebsiteSyncStatus } from './api-types.ts';
import type { Env } from './env.ts';
import { callOps, conform, type OpsCall } from './ops-client.ts';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';

/** The relay's two signals of what it could not observe: the token's faults, and the causes that pass by themselves. */
const UNREAD_CODES: ReadonlySet<string> = new Set(['website_sync_provider_unavailable', 'website_sync_unobserved']);

/**
 * The code of a status with which the relay says that GitHub, its only record, was not read: nothing is known of the
 * website's sync then, so its `down` is no app that is down. Null for any other status.
 */
export function unreadRelay(status: OpsStatus): string | null {
  if (status.app !== 'notion-publish' || status.health !== 'down') return null;
  return status.signals.find((signal) => UNREAD_CODES.has(signal.code))?.code ?? null;
}

export async function callWebsiteRequest(
  env: Env,
  requestId: string,
  lookup: boolean,
): Promise<OpsCall<WebsiteSyncRequestResult>> {
  const input = toWire(RequestSyncRequestSchema, fromWire(RequestSyncRequestSchema, { request_id: requestId }).message);
  return callOps(
    () => {
      if ((env.WEBSITE_SYNC as Env['WEBSITE_SYNC'] | undefined) === undefined)
        return Promise.reject(new Error('unavailable'));
      return lookup ? env.WEBSITE_SYNC.getSyncRequest(input) : env.WEBSITE_SYNC.requestSync(input);
    },
    (value) => {
      const result = conform(WebsiteSyncRequestResultSchema, value);
      if (result === null || result.request_id !== requestId) return null;
      if (result.state === 'accepted' && (!result.run_id || !result.run_url)) return null;
      return result;
    },
  );
}

/** The sync evidence, read next to each status() poll of notion-publish (the relay's signals come with that). */
export function callWebsiteSyncStatus(env: Env): Promise<OpsCall<WebsiteSyncStatus>> {
  return callOps(
    () => {
      if ((env.WEBSITE_SYNC as Env['WEBSITE_SYNC'] | undefined) === undefined)
        return Promise.reject(new Error('unavailable'));
      return env.WEBSITE_SYNC.getSyncStatus();
    },
    (value) => conform(WebsiteSyncStatusSchema, value),
  );
}

export function unconfirmedWebsiteRequest(requestId: string, error = 'dispatch_unconfirmed'): WebsiteSyncRequestResult {
  return { request_id: requestId, state: 'unconfirmed', error_code: error };
}
