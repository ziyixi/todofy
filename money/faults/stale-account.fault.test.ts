/**
 * End-to-end workerd fault test for `account_balance_stale`: proves that multiple stalled active accounts aggregate
 * into ONE privacy-safe Ops signal (zero account names, masks, or amounts), survive a Durable Object restart, show
 * their exact identities only on the Money owner API, and clear immediately once balances resume changing.
 * Every account name, mask, and balance is invented.
 */
import { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { eventually, expect, serviceTest, waitFor, type RunningService } from '@ziyixi/service-test';
import { reported, status } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const HOUR = 3_600_000;
const DAY_MS = 24 * HOUR;
const STATE = { binding: 'MONEY', object: 'money-v1' };
const NOW = Date.now();
const ago = (days: number): string => new Date(NOW - days * DAY_MS).toISOString().slice(0, 10);

async function pushBalances(
  service: RunningService,
  request: feed.ReplaceAccountBalancesRequest,
): Promise<feed.ReplaceAccountBalancesResponse> {
  const send = async () => {
    const answer = (await service.call(STATE, 'replaceAccountBalances', request)) as {
      ok?: feed.ReplaceAccountBalancesResponse;
      refused?: string;
    };
    expect(answer.ok).toBeDefined();
    return answer.ok as feed.ReplaceAccountBalancesResponse;
  };
  try {
    return await waitFor(send, { timeout: 3000 });
  } catch {
    await service.advanceClock(1.1 * HOUR);
    return await eventually(send);
  }
}

interface AccountSpec {
  readonly account: string;
  readonly ending: string;
  readonly kind: feed.AccountKind;
  readonly flatDays: number;
  readonly stepDays: number;
  readonly startCents: number;
  readonly closedZero?: boolean;
}

function buildWindow(specs: readonly AccountSpec[], totalDays: number): feed.AccountBalanceDay[] {
  const balances: feed.AccountBalanceDay[] = [];
  for (const spec of specs) {
    let cents = spec.startCents;
    for (let offset = totalDays; offset >= 0; offset -= 1) {
      if (offset >= spec.flatDays && spec.flatDays < totalDays) {
        const elapsed = totalDays - offset;
        if ((elapsed > 0 && elapsed % spec.stepDays === 0) || offset === spec.flatDays) cents += 1_350;
      }
      const value = spec.closedZero === true && offset <= spec.flatDays ? 0 : cents;
      balances.push({
        day: ago(offset),
        account: spec.account,
        account_ending: spec.ending,
        kind: spec.kind,
        balance_cents: value,
      });
    }
  }
  return balances;
}

serviceTest(
  'aggregates multiple stalled active accounts into one privacy-safe signal, survives restart, and clears on change',
  async ({ binding, start }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    const service = await start();

    // First phase: all active accounts are still moving (no account flat >= 20d) -> no signal.
    const healthySpecs: AccountSpec[] = [
      {
        account: 'Synthetic Brokerage',
        ending: '1111',
        kind: 'investment',
        flatDays: 0,
        stepDays: 2,
        startCents: 9_123_456,
      },
      {
        account: 'Synthetic 401k',
        ending: '2222',
        kind: 'retirement_401k',
        flatDays: 0,
        stepDays: 2,
        startCents: 5_432_100,
      },
      {
        account: 'Synthetic Checking',
        ending: '3333',
        kind: 'checking',
        flatDays: 0,
        stepDays: 2,
        startCents: 876_543,
      },
      {
        account: 'Synthetic Active Card',
        ending: '4444',
        kind: 'credit',
        flatDays: 0,
        stepDays: 2,
        startCents: 210_000,
      },
      { account: 'Synthetic Static CD', ending: '5555', kind: 'cd', flatDays: 60, stepDays: 60, startCents: 3_000_000 },
      {
        account: 'Synthetic Closed Acct',
        ending: '6666',
        kind: 'checking',
        flatDays: 25,
        stepDays: 2,
        startCents: 400_000,
        closedZero: true,
      },
    ];
    await pushBalances(service, {
      start_day: ago(60),
      end_day: ago(0),
      balances: buildWindow(healthySpecs, 60),
    });
    expect(await reported(service)).not.toContain('account_balance_stale');
    expect((await service.client(MoneyUiService).getLedger({ name: 'ledger' })).staleAccounts).toEqual([]);

    // Second phase: 3 active non-zero accounts go flat for 26d, 23d, and 20d; static CD & closed $0 remain ignored.
    const staleSpecs: AccountSpec[] = [
      {
        account: 'Synthetic Brokerage',
        ending: '1111',
        kind: 'investment',
        flatDays: 26,
        stepDays: 2,
        startCents: 9_123_456,
      },
      {
        account: 'Synthetic 401k',
        ending: '2222',
        kind: 'retirement_401k',
        flatDays: 23,
        stepDays: 2,
        startCents: 5_432_100,
      },
      {
        account: 'Synthetic Checking',
        ending: '3333',
        kind: 'checking',
        flatDays: 20,
        stepDays: 2,
        startCents: 876_543,
      },
      {
        account: 'Synthetic Active Card',
        ending: '4444',
        kind: 'credit',
        flatDays: 0,
        stepDays: 2,
        startCents: 210_000,
      },
      { account: 'Synthetic Static CD', ending: '5555', kind: 'cd', flatDays: 60, stepDays: 60, startCents: 3_000_000 },
      {
        account: 'Synthetic Closed Acct',
        ending: '6666',
        kind: 'checking',
        flatDays: 25,
        stepDays: 2,
        startCents: 400_000,
        closedZero: true,
      },
    ];
    await pushBalances(service, {
      start_day: ago(60),
      end_day: ago(0),
      balances: buildWindow(staleSpecs, 60),
    });

    const ops = await status(service);
    const staleSignals = ops.signals.filter(({ code }) => code === 'account_balance_stale');
    expect(staleSignals).toHaveLength(1);
    expect(staleSignals[0]?.metrics).toEqual({ stale_accounts: 3, oldest_stale_days: 26 });

    // Strict privacy check on raw wire Ops payload: ZERO account names, endings, or amounts.
    const rawOps = await service.call({ entrypoint: 'Ops' }, 'status', {});
    const serialized = JSON.stringify(rawOps);
    expect(serialized).not.toMatch(/Synthetic|1111|2222|3333|4444|5555|6666|9123456|5432100|876543/);

    // Survives cold Durable Object restart from persisted SQLite account_balances.
    await service.restart();
    expect(await reported(service)).toContain('account_balance_stale');
    const afterRestart = await service.client(MoneyUiService).getLedger({ name: 'ledger' });
    expect(afterRestart.staleAccounts).toEqual([
      expect.objectContaining({
        account: 'Synthetic Brokerage',
        accountEnding: '1111',
        kind: AccountKind.INVESTMENT,
        unchangedDays: 26,
        lastChangedDay: ago(26),
      }),
      expect.objectContaining({
        account: 'Synthetic 401k',
        accountEnding: '2222',
        kind: AccountKind.RETIREMENT_401K,
        unchangedDays: 23,
        lastChangedDay: ago(23),
      }),
      expect.objectContaining({
        account: 'Synthetic Checking',
        accountEnding: '3333',
        kind: AccountKind.CHECKING,
        unchangedDays: 20,
        lastChangedDay: ago(20),
      }),
    ]);

    // Third phase: accounts reconnect and balances change -> signal and Money UI list both clear cleanly.
    await pushBalances(service, {
      start_day: ago(0),
      end_day: ago(0),
      balances: [
        {
          day: ago(0),
          account: 'Synthetic Brokerage',
          account_ending: '1111',
          kind: 'investment',
          balance_cents: 9_999_999,
        },
        {
          day: ago(0),
          account: 'Synthetic 401k',
          account_ending: '2222',
          kind: 'retirement_401k',
          balance_cents: 5_999_999,
        },
        {
          day: ago(0),
          account: 'Synthetic Checking',
          account_ending: '3333',
          kind: 'checking',
          balance_cents: 999_999,
        },
        {
          day: ago(0),
          account: 'Synthetic Active Card',
          account_ending: '4444',
          kind: 'credit',
          balance_cents: 255_000,
        },
        { day: ago(0), account: 'Synthetic Static CD', account_ending: '5555', kind: 'cd', balance_cents: 3_000_000 },
        { day: ago(0), account: 'Synthetic Closed Acct', account_ending: '6666', kind: 'checking', balance_cents: 0 },
      ],
    });
    expect(await reported(service)).not.toContain('account_balance_stale');
    expect((await service.client(MoneyUiService).getLedger({ name: 'ledger' })).staleAccounts).toEqual([]);
  },
);
