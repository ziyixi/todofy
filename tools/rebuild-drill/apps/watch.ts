/** Watch: watched pages, their changes, what was told to Tasks, and the page texts in a bucket of their own. */
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_NotifyPolicy, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { expect } from 'vitest';
import { taken, statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';

/** Longer than the time between two looks at a page. */
const HOUR = 80 * 60_000;
/** One page of the first site changes when the drill says so; the second site never does. */
const site = { version: 1, reads: 0 };
const html = (body: string): Response =>
  new Response(`<!doctype html><title>Synthetic</title><main>${body}</main>`, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
const sites = {
  'https://news.example.com': async (request: Request) => {
    if (new URL(request.url).pathname === '/robots.txt') return new Response(null, { status: 404 });
    site.reads += 1;
    return html(`<p>第 ${String(site.version)} 版：<b>price ${String(100 - site.version)}</b>.</p>`);
  },
  'https://still.example.org': async (request: Request) =>
    new URL(request.url).pathname === '/robots.txt'
      ? new Response('User-agent: *\nDisallow: /private/\n')
      : html('<p>Never changes.</p>'),
};

const owner = (account: Cloud) => account.client('watch', WatchUiService);
const changesOf = async (account: Cloud) =>
  (await owner(account).listChanges({ parent: 'watches/news', pageSize: 100 })).changes;
/** The tasks Watch made in Tasks, by title. */
const tasksOf = (account: Cloud) =>
  account.sql('tasks', "SELECT title FROM tasks WHERE title LIKE '%合成%' ORDER BY title");

/** The page says something new, and Watch finds it at one of its next looks: then it knows `count` changes. */
async function changed(account: Cloud, count: number): Promise<void> {
  site.version += 1;
  for (let looks = 0; looks < 6 && (await changesOf(account)).length < count; looks++) await account.pass(HOUR);
  expect(await changesOf(account)).toHaveLength(count);
}

const watched = (watchId: string, uri: string) => ({
  watchId,
  requestId: crypto.randomUUID(),
  watch: {
    displayName: `合成 ${watchId}`,
    uri,
    checkIntervalMinutes: 60,
    notifyPolicy: Watch_NotifyPolicy.URGENT,
    stability: { skipConfirmation: true },
  },
});

export const watch: AppRebuild = {
  name: 'watch',
  lost: {
    'WatchState meta': 'the event sequence is advanced and the next cleanup has its own clock',
    'WatchState watches': 'two active pages keep their settings and get new check times',
    'WatchState hosts': 'each host has a new next fetch',
    'WatchState robots': 'the cached robots answers have a new expiry',
    'WatchState ledger': 'checks keep accruing on each day',
    'WatchState notifications': 'restored unsent notifications are closed without sending',
    'WatchState url_fetches': 'the new account fetched the watched URLs again',
    'WatchState intents': 'a later digest or an outstanding intent is settled without sending twice',
    'WatchState check_hours': 'the new account records its own fetch hours and latencies',
    'WatchState kv:own_restore_drill': 'monthly scratch checks belong to the account that ran them',
  },
  namespace: 'watch-copies',
  outside: sites,
  async fill(account) {
    const initial = watched('news', 'https://news.example.com/');
    await taken(account, () => owner(account).createWatch(initial));
    await owner(account).createWatch(watched('still', 'https://still.example.org/'));
    await owner(account).createWatch(watched('paused', 'https://still.example.org/other'));
    await account.until('the first look at each page', () => site.reads > 0, HOUR);
    for (let change = 1; change <= 3; change++) await changed(account, change);
    const [first] = await changesOf(account);
    if (first === undefined) throw new Error('Watch lost its changes');
    await owner(account).acknowledgeChange({ name: first.name, requestId: crypto.randomUUID() });
    await owner(account).pauseWatch({ name: 'watches/paused', requestId: crypto.randomUUID() });
  },
  restored: async (account) => {
    const { modes } = await statusOf(account, 'watch');
    return modes['maintenance'] === false && (await owner(account).listWatches({})).watches.length === 3;
  },
  works: async (account) => {
    const before = await changesOf(account);
    expect(before).toHaveLength(3);
    expect(before.filter((change) => change.state === Change_State.ACKNOWLEDGED)).toHaveLength(1);
    const expected = {
      news: 'https://news.example.com/',
      still: 'https://still.example.org/',
      paused: 'https://still.example.org/other',
    };
    for (const [id, uri] of Object.entries(expected)) {
      const page = await owner(account).getWatch({ name: 'watches/' + id });
      expect(page).toMatchObject({
        displayName: '合成 ' + id,
        uri,
        state: id === 'paused' ? Watch_State.PAUSED : Watch_State.ACTIVE,
        checkIntervalMinutes: 60,
        notifyPolicy: Watch_NotifyPolicy.URGENT,
      });
    }
  },
  afterSnapshot: async (account) => {
    const told = await tasksOf(account);
    await changed(account, 4);
    const [change] = await changesOf(account);
    await owner(account).acknowledgeChange({ name: change?.name ?? '', requestId: crypto.randomUUID() });
    expect((await tasksOf(account)).length).toBeLessThanOrEqual(told.length + 1);
  },
};
