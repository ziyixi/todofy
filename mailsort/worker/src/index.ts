/**
 * Worker "mailsort" (../../docs/design.md): the owner's Gmail sorting. The fetch handler authenticates the owner and
 * hands the owner API to MailsortState, the one SQLite Durable Object that holds everything, schedules itself with
 * setAlarm and makes every Gmail and Model Router call; its daily backup goes to the private bucket BACKUPS
 * (backup.ts). No cron trigger, no D1. The named entrypoint Ops answers
 * the dashboard (ops-v1), MailTiers answers Mail Hero's inbox (mailsort.tiers.v1).
 */
import '@ziyixi/tracing/worker';
import type { Env } from './env.ts';
import { handleRequest } from './http.ts';

export { MailsortState } from './state.ts';
// ops-v1 for the dashboard's service binding (no public route).
export { Ops } from './ops.ts';
// Mail Hero's service binding (no public route): the tier beside each letter of its inbox.
export { MailTiers } from './tiers.ts';

export default {
  fetch(request, env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
