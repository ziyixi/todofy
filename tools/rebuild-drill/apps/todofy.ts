/** Recover the production summary ledger and replay both sides of a completed owner action. */
import { readFileSync } from 'node:fs';
import { MailEvent_State as State, ReconcileAction } from '@ziyixi/proto/todofy/ui/v1/mail_event_pb';
import { TodofyUiService } from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { expect } from 'vitest';
import { streamed } from '../../service-kit/testing/src/worker.ts';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const CORE = 'todofy-core';
const target = { worker: CORE, object: 'inbox-v1' };
const ui = (account: Cloud) => account.client('todofy', TodofyUiService);
// A frozen contract fixture. Mail that needs review reaches the owner without asking any model.
const body = readFileSync('contracts/mail-received-v1/fixtures/needs_review_no_readable_body.json', 'utf8');
const id = (JSON.parse(body) as { event_id: string }).event_id;
const name = 'mailEvents/' + id;
const send = (account: Cloud, text = body) => account.call(target, 'ingest', id, streamed(text));
const review = { name, action: ReconcileAction.DISMISS, requestId: '00000000-0000-4000-8000-000000000007', etag: '' };
async function ledger(account: Cloud) {
  const rows = await account.tables(CORE);
  return Object.fromEntries(
    [...rows]
      .filter(([table]) => table.startsWith('DB ') && table !== 'DB daily_metrics')
      .map(([table, entries]) => [table, entries.toSorted()]),
  );
}
let before: Awaited<ReturnType<typeof ledger>>;

export const todofy: AppRebuild = {
  name: CORE,
  namespace: 'todofy-copies',
  async fill(account) {
    expect(await send(account)).toMatchObject({ status: 204 });
    const client = ui(account);
    const event = () => client.getMailEvent({ name });
    await account.until(
      'mail ready for review',
      async () => (await event()).state === State.FAILED_SUMMARY,
      5 * 60_000,
    );
    review.etag = (await event()).etag;
    expect((await client.reconcileMailEvent(review)).state).toBe(State.IGNORED);
  },
  async beforeSnapshot(account) {
    before = await ledger(account);
    expect(before['DB mail_events']).toHaveLength(1);
    expect(before['DB owner_actions']).toHaveLength(1);
  },
  async early(account) {
    expect(await send(account)).toMatchObject({ status: 503, error: { code: 'unavailable' } });
    expect((await ledger(account))['DB mail_events']).toEqual([]);
  },
  async restored(account) {
    const { modes } = await statusOf(account, 'todofy');
    return modes['maintenance'] === false && (await ui(account).getMailEvent({ name })).state === State.IGNORED;
  },
  async works(account) {
    // Compare in both directions, including event transitions and the request receipt.
    expect(await ledger(account)).toEqual(before);
    expect(await send(account)).toMatchObject({ status: 204 });
    expect(await send(account, body + ' ')).toMatchObject({ status: 409 });
    expect((await ui(account).reconcileMailEvent(review)).state).toBe(State.IGNORED);
    expect(await ledger(account)).toEqual(before);
    const next = id.slice(0, -4) + '0789';
    expect(await account.call(target, 'ingest', next, streamed(body.replace(id, next)))).toMatchObject({ status: 204 });
    expect((await ui(account).getMailEvent({ name: 'mailEvents/' + next })).name).toBe('mailEvents/' + next);
  },
  // The object reconstructs its timers and cursors. Every source D1 table is compared above; a midnight
  // metrics rollup flushed after the 10:00 UTC backup is rebuilt from the restored transitions.
  lost: (had) => ({
    'TodofyCore control': 'the new alarm schedules its own report and maintenance ticks',
    'TodofyCore metric_flush': 'the metrics walker resumes by scanning the restored transitions',
    'TodofyCore ops_job_runs': 'the guard records when optional background work ran in this account',
    'TodofyCore notes_archive_state': 'the next archive check is scheduled on this account',
    ...((had.get('DB daily_metrics')?.length ?? 0) > 0
      ? {
          'DB daily_metrics':
            'a midnight metrics rollup flushed after the 10:00 UTC backup is rebuilt from transitions',
        }
      : {}),
  }),
};
