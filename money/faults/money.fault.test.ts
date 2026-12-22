/**
 * The ledger while Home, Access, Storage, R2 or the machine fails: the production bundle and its Durable Object, over
 * days of the Worker's own clock. Every merchant and amount is invented.
 */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import type * as feed from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { MoneyUiService } from '@ziyixi/proto/money/ui/v1/money_ui_service_pb';
import {
  blackhole,
  crash,
  eventually,
  expect,
  expectCall,
  serviceTest,
  type RunningService,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTES = 60_000;
const DAY = 24 * 60 * MINUTES;
const STATE = { binding: 'MONEY', object: 'money-v1' };
const today = new Date().toISOString().slice(0, 10);

/** One day's hand-over, as the assistant makes it. */
async function handOver(service: RunningService): Promise<void> {
  const input: feed.ReplaceLedgerDaysRequest = {
    start_day: today,
    end_day: today,
    transactions: [
      {
        key: 'row-1',
        day: today,
        merchant: 'Example Grocer',
        amount_cents: 1250,
        kind: 'spending',
        category: 'Groceries',
        parent_category: 'Food',
        account: 'Example Checking',
      },
    ],
    totals: { transaction_count: 1, income_cents: 0, spending_cents: 1250 },
  };
  expect(await service.call(STATE, 'replaceLedgerDays', input)).toMatchObject({ ok: { transaction_count: 1 } });
}

const count = async (service: RunningService): Promise<number> =>
  (await service.client(MoneyUiService).getLedger({ name: 'ledger' })).transactionCount;

serviceTest(
  'keeps what it took and finishes the backup when the machine dies on the way',
  async ({ binding, start }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    const service = await start();
    await handOver(service);
    expectCall(binding('BACKUPS'), { method: 'put', key: /manifest\.json$/ }).willOnce(crash());
    await service.advanceClock(DAY);
    await service.crashed();
    await service.restart();
    expect(await count(service)).toBe(1);
    await service.advanceClock(10 * MINUTES);
    const backup = service.client(BackupService);
    await eventually(async () => {
      expect((await backup.getBackupStatus({ name: 'backupStatus' })).lastBackup).toMatch(/^backups\//);
    });
  },
);

serviceTest('opens the page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const service = await start({ timeScale: 0.1 });
  const page = await service.fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await page.text()).toContain('<div id="root">');
});

serviceTest('refuses a change that does not come from its own page', async ({ start }) => {
  const service = await start();
  expect((await service.fetch('/api/v1/ledger:import', { method: 'POST', body: '{}' })).status).toBe(403);
});

backupFaults({ fill: handOver });
loginFaults('https://money.ziyixi.science/api/v1/ledger');
programsFaults('MoneyUiApi', MoneyUiService, {
  read: (api) => api.getLedger({ name: 'ledger' }),
  change: (api) =>
    api.importLedger({ name: 'ledger', startDay: '2026-10-01', endDay: '2026-10-02', requestId: crypto.randomUUID() }),
});
statusFaults('money', []);
