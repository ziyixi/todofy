/** A live replacement between preview and confirmation, over the owner API and the feed. */
import { randomUUID } from 'node:crypto';
import { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { rejection, startHarness, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.dispose();
});

const day = '2026-01-01';
const range = { name: 'ledger', startDay: day, endDay: day };
const live = async () => (await h.api.queryAccountBalances(range)).balances;
const handOver = (account: string) =>
  h.replaceAccountBalances({
    start_day: day,
    end_day: day,
    balances: [{ day, account, account_ending: '0001', kind: 'checking', balance_cents: 50_000 }],
  });
const stage = async () => {
  const sessionId = randomUUID();
  await h.api.stageBalanceImport({
    ...range,
    sessionId,
    rowOffset: 0,
    balances: [{ day, account: 'Example A', accountEnding: '0001', kind: AccountKind.CHECKING, balanceCents: 100_000 }],
  });
  const request = { name: 'ledger', sessionId };
  const preview = () => h.api.previewBalanceImport(request);
  const commit = (etag?: string, requestId = randomUUID()) =>
    h.api.commitBalanceImport({ ...request, expectedRowCount: 1, requestId, ...(etag === undefined ? {} : { etag }) });
  return { preview, commit };
};
const stale = async (call: Promise<unknown>) => {
  expect(await rejection(call)).toMatchObject({
    status: { httpStatus: 409, status: 'ABORTED', reason: 'BALANCE_IMPORT_STALE' },
  });
};

it.each(['Example B', 'Example A'])('rejects an insert or a changed balance after preview (%s)', async (account) => {
  if (account === 'Example A') await handOver(account);
  const { preview, commit } = await stage();
  const first = await preview();
  expect(first.deletedCount).toBe(0);
  if (account === 'Example B') await handOver(account);
  else
    await h.replaceAccountBalances({
      start_day: day,
      end_day: day,
      balances: [{ day, account, account_ending: '0001', kind: 'checking', balance_cents: 75_000 }],
    });
  const before = await live();
  await stale(commit(first.etag));
  expect(await live()).toEqual(before);
  const next = await preview();
  expect(next.etag).not.toBe(first.etag);
  expect(next.deletedCount).toBe(account === 'Example B' ? 1 : 0);
  const requestId = randomUUID();
  const result = await commit(next.etag, requestId);
  expect(result.deletedCount).toBe(next.deletedCount);
  expect(await live()).toMatchObject([{ account: 'Example A', balanceCents: 100_000 }]);
  await handOver('Later');
  expect(await commit(next.etag, requestId)).toEqual(result);
  expect(await live()).toMatchObject([{ account: 'Later' }]);
});

it('requires the preview version and invalidates another session on commit', async () => {
  const first = await stage();
  const other = await stage();
  const { etag } = await first.preview();
  expect(etag).toBe('b0');
  await stale(first.commit());
  await stale(first.commit('wrong'));
  expect(await live()).toEqual([]);
  expect((await other.preview()).etag).toBe(etag);
  await first.commit(etag);
  await stale(other.commit(etag));
  expect((await other.preview()).etag).toBe('b1');
});
