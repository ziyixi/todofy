/** Home: its rounds over every app, the incident inbox, the ops agent's ledger and the owner's receipts. */
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { expect } from 'vitest';
import { taken, utcDay, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

const HOUR = 60 * 60_000;
const HALF = HOUR / 2;
const REQUESTS = [crypto.randomUUID(), crypto.randomUUID()];

const owner = (account: Cloud) => account.client('home', DashboardUiService);
const at = (ms: number) => new Date(ms).toISOString();
const windowsOf = async (account: Cloud) =>
  (await owner(account).getUsageHistory({ name: 'usageHistory' })).windows.map(({ startsAt }) => startsAt);

const attentionOf = async (account: Cloud) => (await owner(account).getHomeView({ name: 'homeView' })).attention;
/** A reminder of Home's own that holds on both accounts: neither may read Cloudflare's usage. */
const reminder = ({ source, code }: { source: string; code: string }) =>
  source === 'dashboard' && code === 'usage_not_configured';

/** What each round writes about the account it looks at; the rest of `state` is kept as it was. */
const ROUND =
  /^(?:attention_sequence|capability_watch|digest|guard|item_sightings|meta|probe:.+|status:.+|usage|usage_forecast)$/u;

let saved: string[] = [];
export const home: AppRebuild = {
  name: 'home',
  lost: (_, copied) => ({
    'HomeState state': {
      why: 'the new account has its own checks, current status, usage and next round',
      rows: ({ key }) => ROUND.test(String(key)),
    },
    'HomeState item_since': 'a current signal starts with the first observation in this account',
    'HomeState attention_occurrences': {
      why: 'a reminder goes with its signal, and one that comes anew is another; those the owner put away stay so',
      rows: (row) => row['dismissed_at'] === null,
    },
    'HomeState ops_items': {
      why:
        'each round brings the items up to date (critical_at: since when an error is back on its open item), and one ' +
        'opened, closed or reopened after the copy is so again',
      columns: ['active', 'critical_at', 'evidence', 'last_seen'],
      // A round's time is its half-hour, and it may run a little later, after the copy was begun; a closed item may
      // also reopen on the new account when its condition recurs during the rebuild outage.
      rows: (row) => Number(row['state_at']) > copied.getTime() - HALF || row['state'] === 'closed',
    },
    'HomeState status_days': {
      why: "each round adds its half-hour to the day's availability, and the copy was made during a day",
      rows: ({ day }) => String(day) >= utcDay(copied),
    },
    'HomeState kv:own_restore_drill': 'monthly scratch checks belong to the account that ran them',
    'DB settings': {
      why: 'the new account stamps its own finished round for GitHub, and Settings pushes the rest',
      rows: ({ name }) => name === 'home_round',
    },
  }),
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
    const shown = async () => (await attentionOf(account))?.items.find(reminder);
    await account.until('a round with the reminder', async () => (await shown()) !== undefined, HOUR);
    const { name = '', etag = '' } = (await shown()) ?? {};
    await pages.dismissAttention({ name, etag, requestId: crypto.randomUUID() });
  },
  restored: async (account) => (await windowsOf(account)).length === 2,
  works: async (account) => {
    expect(saved).toHaveLength(2);
    expect(await windowsOf(account)).toEqual(saved);
    // What the owner put away stays away.
    const attention = await attentionOf(account);
    expect(attention?.dismissedItems.filter(reminder)).toHaveLength(1);
    expect(attention?.items.filter(reminder)).toEqual([]);
  },
};
