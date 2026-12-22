/** The money ledger. */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import { expect } from 'vitest';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const DAY = '2026-12-01';
const transaction = (index: number) => ({
  key: `row-${String(index)}`,
  day: DAY,
  merchant: `Example Shop ${String(index)}`,
  amount_cents: 100 + index,
  kind: 'spending' as const,
  category: 'Groceries',
  parent_category: 'Food',
  account: 'Example Checking',
});
const ROWS = 40;

const ledger = (account: Cloud) => account.client('money', MoneyUiService).getLedger({ name: 'ledger' });

export const money: AppRebuild = {
  name: 'money',
  namespace: 'money-copies',
  async fill(account) {
    const transactions = Array.from({ length: ROWS }, (_, index) => transaction(index));
    const input: feed.ReplaceLedgerDaysRequest = {
      start_day: DAY,
      end_day: DAY,
      transactions,
      totals: {
        transaction_count: ROWS,
        income_cents: 0,
        spending_cents: transactions.reduce((sum, { amount_cents }) => sum + amount_cents, 0),
      },
    };
    await account.call({ worker: 'money', object: 'money-v1' }, 'replaceLedgerDays', input);
  },
  restore: (account, backup) => account.client('money', BackupService).restoreBackup({ name: 'backupStatus', backup }),
  restored: async (account) => {
    const { modes } = await statusOf(account, 'money');
    return modes['maintenance'] === false && (await ledger(account)).transactionCount > 0;
  },
  works: async (account) => {
    expect((await ledger(account)).transactionCount).toBe(ROWS);
  },
};
