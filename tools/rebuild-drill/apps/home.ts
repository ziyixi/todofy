/** Home: its rounds over every app, the incident inbox, the ops agent's ledger and the owner's receipts. */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { expect } from 'vitest';
import type { AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const HOUR = 60 * 60_000;
const HALF = HOUR / 2;
const REQUESTS = [crypto.randomUUID(), crypto.randomUUID()];

const owner = (account: Cloud) => account.client('home', DashboardUiService);
const at = (ms: number) => new Date(ms).toISOString();
const windowsOf = async (account: Cloud) =>
  (await owner(account).getUsageHistory({ name: 'usageHistory' })).windows.map(({ startsAt }) => startsAt);

export const home: AppRebuild = {
  name: 'home',
  namespace: 'home-copies',
  async fill(account) {
    // Its rounds fill most of it by themselves: one now, and one every half hour until the account ends.
    await account.advance(HALF);
    const pages = owner(account);
    for (const requestId of REQUESTS) await pages.requestWebsiteSync({ name: 'websiteSync', requestId });
    for (const hours of [1, 48])
      await pages.addUsageWindow({
        name: 'usageHistory',
        startsAt: at(account.now + hours * HOUR),
        endsAt: at(account.now + (hours + 3) * HOUR),
        requestId: crypto.randomUUID(),
      });
  },
  restore: (account, backup) => account.client('home', BackupService).restoreBackup({ name: 'backupStatus', backup }),
  restored: async (account) => (await windowsOf(account)).length === 2,
  works: async (account) => {
    expect(await windowsOf(account)).toHaveLength(2);
  },
};
