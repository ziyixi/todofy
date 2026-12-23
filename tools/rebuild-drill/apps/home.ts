/** Home: its rounds over every app, the incident inbox, the ops agent's ledger and the owner's receipts. */
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { expect } from 'vitest';
import { taken, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const HOUR = 60 * 60_000;
const HALF = HOUR / 2;
const REQUESTS = [crypto.randomUUID(), crypto.randomUUID()];

const owner = (account: Cloud) => account.client('home', DashboardUiService);
const at = (ms: number) => new Date(ms).toISOString();
const windowsOf = async (account: Cloud) =>
  (await owner(account).getUsageHistory({ name: 'usageHistory' })).windows.map(({ startsAt }) => startsAt);

let saved: string[] = [];
export const home: AppRebuild = {
  name: 'home',
  lost: {
    'HomeState state': 'the new account has its own checks, current status, release facts and next tick',
    'HomeState item_since': 'a current signal starts with the first observation in this account',
    'HomeState attention_occurrences':
      'the first occurrence of a current signal moves with the account that observed it',
    'HomeState ops_items': 'Home updates active items when it checks the new services',
    'HomeState status_days': "each new round adds the current half-hour to the day's availability",
    'HomeState kv:own_restore_drill': 'monthly scratch checks belong to the account that ran them',
  },
  namespace: 'home-copies',
  async fill(account) {
    // Its rounds fill most of it by themselves: one now, and one every half hour until the account ends.
    // Pass half an hour in steps shorter than Mail Hero's 30-minute backup lease so a due snapshot can finish.
    for (let step = 0; step < 3; step++) await account.pass(HALF / 3);
    await taken(account, () => windowsOf(account));
    const pages = owner(account);
    for (const requestId of REQUESTS) await pages.requestWebsiteSync({ name: 'websiteSync', requestId });
    for (const hours of [1, 48])
      await pages.addUsageWindow({
        name: 'usageHistory',
        startsAt: at(account.now + hours * HOUR),
        endsAt: at(account.now + (hours + 3) * HOUR),
        requestId: crypto.randomUUID(),
      });
    saved = await windowsOf(account);
  },
  restored: async (account) => (await windowsOf(account)).length === 2,
  works: async (account) => {
    expect(saved).toHaveLength(2);
    expect(await windowsOf(account)).toEqual(saved);
  },
};
