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
  fail,
  reply,
  serviceTest,
  waitFor,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults, pastFirstHour } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { causes, lastFailure, reported, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTES = 60_000;
const HOUR = 60 * MINUTES;
const DAY = 24 * HOUR;
const STATE = { binding: 'MONEY', object: 'money-v1' };

/** The ledger of the day it is `ahead` of now: what the assistant hands over once the clock was moved that far. */
const ledgerOf = (ahead = 0): feed.ReplaceLedgerDaysRequest => {
  const day = new Date(Date.now() + ahead).toISOString().slice(0, 10);
  return {
    start_day: day,
    end_day: day,
    transactions: [
      {
        key: `row-${day}`,
        day,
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
};
const TAKEN = { ok: { transaction_count: 1 } };
const give = (service: RunningService, ahead = 0) => service.call(STATE, 'replaceLedgerDays', ledgerOf(ahead));

/**
 * One day's hand-over, as the assistant makes it. A new ledger first asks Storage whether there is a backup of itself;
 * one that hears nothing asks again for an hour before it takes any.
 */
async function handOver(service: RunningService, ahead = 0): Promise<void> {
  const taken = async () => expect(await give(service, ahead)).toMatchObject(TAKEN);
  try {
    await waitFor(taken, { timeout: 3000 });
  } catch {
    await service.advanceClock(1.1 * HOUR);
    await eventually(taken);
  }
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

serviceTest('takes no hand-over for a week while Storage has no Dropbox', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('NOT_CONFIGURED'));
  const service = await start();
  expect(await give(service)).toEqual({ refused: 'unavailable' });
  // The assistant comes again every day; the first one taken would keep the old ledger from coming back.
  await pastFirstHour(service);
  expect(await give(service)).toEqual({ refused: 'unavailable' });
  await service.advanceClock(6 * DAY);
  await eventually(async () => expect(await count(service)).toBe(0));
  expect(await give(service)).toEqual({ refused: 'unavailable' });
  await service.advanceClock(DAY);
  await handOver(service);
  expect(await count(service)).toBe(1);
});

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

serviceTest(
  'tells Home when no ledger has arrived for over two days, names any refusal, and clears once one lands',
  async ({ binding, start }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    const service = await start();
    await handOver(service);
    expect(await reported(service)).not.toContain('ledger_stale');
    await service.advanceClock(51 * HOUR);
    expect(await reported(service)).toContain('ledger_stale');
    expect(await causes(service, 'ledger_stale')).toEqual([]);
    // They come once a day: the second one that did not come was due three hours ago, two days after the last one.
    const missed = (await lastFailure(service, 'ledger_stale')) ?? 0;
    expect(Math.abs(Date.now() + 48 * HOUR - missed)).toBeLessThan(HOUR);
    const later = ledgerOf(51 * HOUR);
    const refused = (await service.call(STATE, 'replaceLedgerDays', {
      ...later,
      totals: { ...later.totals, spending_cents: 9999 },
    })) as { refused?: string };
    expect(refused.refused).toBeTruthy();
    expect(await causes(service, 'ledger_stale')).toEqual([refused.refused]);
    expect(await lastFailure(service, 'ledger_stale')).toBeGreaterThan(missed);
    // The ledger of a day more than two back fills a gap: it does not say that the daily run works again.
    await handOver(service, 51 * HOUR);
    expect(await reported(service)).not.toContain('ledger_stale');
  },
);

const copies = ({ binding }: ServiceTestContext) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
};
backupFaults({ fill: handOver });
loginFaults('https://money.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
programsFaults(
  'MoneyUiApi',
  MoneyUiService,
  {
    // A new ledger first looks for a backup of itself.
    read: (api) => eventually(() => api.getLedger({ name: 'ledger' })),
    change: (api) =>
      api.importLedger({
        name: 'ledger',
        startDay: '2026-10-01',
        endDay: '2026-10-02',
        requestId: crypto.randomUUID(),
      }),
  },
  copies,
);
statusFaults('money', [], copies);
