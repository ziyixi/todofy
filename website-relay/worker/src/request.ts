import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { RequestSyncRequestSchema, WebsiteSyncRequestResultSchema } from '@ziyixi/proto/website/sync/v1/sync_pb';
import type { WebsiteSyncRequestResult } from '@ziyixi/proto/website/sync/v1/sync_wire';
import { step } from '@ziyixi/tracing';
import type { Env } from './env.ts';
import {
  dispatch,
  id,
  jsonOf,
  listRuns,
  LOOKUP_RUN_PAGE,
  object,
  refusal,
  releaseInputs,
  runUrl,
  WAIT_MS,
} from './github.ts';

/** An accepted dispatch answers its run's ID and addresses. */
const DISPATCH_BYTES = 16_384;
/** The token is refused, or GitHub asks to wait. Any other refusal is about the request itself. */
const DENIED = new Set([401, 403, 429]);

function result(value: WebsiteSyncRequestResult): WebsiteSyncRequestResult {
  return toWire(
    WebsiteSyncRequestResultSchema,
    fromWire(WebsiteSyncRequestResultSchema, value, { strict: true }).message,
  );
}
export function requestIdentity(input: unknown): string {
  try {
    return fromWire(RequestSyncRequestSchema, input, { strict: true }).message.requestId;
  } catch {
    throw new Error('invalid_input');
  }
}
/** Home durably records the intent before this call. Uncertain intents use lookup only. */
export async function requestSync(
  env: Env,
  input: unknown,
  trigger: 'manual' | 'cron' = 'manual',
): Promise<WebsiteSyncRequestResult> {
  const requestId = requestIdentity(input);
  if (!env.GITHUB_DISPATCH_TOKEN)
    return result({ request_id: requestId, state: 'failed', error_code: 'not_configured' });
  try {
    const response = await step('sync.request', [requestId], () =>
      dispatch(env, releaseInputs(env, trigger, requestId), AbortSignal.timeout(WAIT_MS)),
    );
    if (response.status !== 200 && response.status !== 204) {
      return result({
        request_id: requestId,
        state: response.status >= 500 || response.status === 408 ? 'unconfirmed' : 'failed',
        error_code: DENIED.has(response.status) ? refusal(response) : 'github_dispatch_failed',
      });
    }
    if (response.status === 200) {
      const runId = object(await jsonOf(response, DISPATCH_BYTES))?.workflow_run_id;
      if (id(runId))
        return result({
          request_id: requestId,
          state: 'accepted',
          run_id: String(runId),
          run_url: runUrl(env, runId),
        });
    }
  } catch {
    /* The dispatch may have been accepted. Never send it again. */
  }
  return result({
    request_id: requestId,
    state: 'unconfirmed',
    error_code: 'github_dispatch_unconfirmed',
  });
}
export async function getSyncRequest(env: Env, input: unknown): Promise<WebsiteSyncRequestResult> {
  const requestId = requestIdentity(input);
  if (!env.GITHUB_DISPATCH_TOKEN)
    return result({ request_id: requestId, state: 'unconfirmed', error_code: 'not_configured' });
  try {
    const match = (await listRuns(env, LOOKUP_RUN_PAGE, AbortSignal.timeout(WAIT_MS))).find(
      (run) => run.requestId === requestId,
    );
    if (match)
      return result({
        request_id: requestId,
        state: 'accepted',
        run_id: String(match.id),
        run_url: runUrl(env, match.id),
      });
  } catch {
    return result({
      request_id: requestId,
      state: 'unconfirmed',
      error_code: 'github_unavailable',
    });
  }
  return result({
    request_id: requestId,
    state: 'unconfirmed',
    error_code: 'github_dispatch_unconfirmed',
  });
}
