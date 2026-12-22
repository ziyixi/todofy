/** Watch: watched pages, their changes, what was told to Tasks, and the page texts in a bucket of their own. */
import { BackupService } from '@ziyixi/proto/common/backup/v1/backup_service_pb';
import { Watch_NotifyPolicy } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { WatchUiService } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { expect } from 'vitest';
import { statusOf, type AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { Outside } from '../src/outside.ts';

/** Longer than the time between two looks at a page. */
const HOUR = 80 * 60_000;
/** One page of the first site changes when the drill says so; the second site never does. */
const site = { version: 1, reads: 0 };
const html = (body: string): Response =>
  new Response(`<!doctype html><title>Synthetic</title><main>${body}</main>`, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
const sites = new Outside({
  'https://news.example.com': (request) => {
    if (new URL(request.url).pathname === '/robots.txt') return new Response(null, { status: 404 });
    site.reads += 1;
    return html(`<p>第 ${String(site.version)} 版：<b>price ${String(100 - site.version)}</b>.</p>`);
  },
  'https://still.example.org': (request) =>
    new URL(request.url).pathname === '/robots.txt'
      ? new Response('User-agent: *\nDisallow: /private/\n')
      : html('<p>Never changes.</p>'),
});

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
  namespace: 'watch-copies',
  outside: sites,
  async fill(account) {
    await owner(account).createWatch(watched('news', 'https://news.example.com/'));
    await owner(account).createWatch(watched('still', 'https://still.example.org/'));
    await owner(account).createWatch(watched('paused', 'https://still.example.org/other'));
    await account.until('the first look at each page', () => site.reads > 0, HOUR);
    for (let change = 1; change <= 3; change++) await changed(account, change);
    const [first] = await changesOf(account);
    if (first === undefined) throw new Error('Watch lost its changes');
    await owner(account).acknowledgeChange({ name: first.name, requestId: crypto.randomUUID() });
    await owner(account).pauseWatch({ name: 'watches/paused', requestId: crypto.randomUUID() });
  },
  restore: (account) => account.client('watch', BackupService).restoreBackup({ name: 'backupStatus', backup: '' }),
  restored: async (account) => {
    const { modes } = await statusOf(account, 'watch');
    return modes['maintenance'] === false && (await owner(account).listWatches({})).watches.length === 3;
  },
  works: async (account) => {
    const before = await changesOf(account);
    expect(before).toHaveLength(3);
    const told = await tasksOf(account);
    await changed(account, 4);
    const [change] = await changesOf(account);
    await owner(account).acknowledgeChange({ name: change?.name ?? '', requestId: crypto.randomUUID() });
    expect((await tasksOf(account)).length).toBeLessThanOrEqual(told.length + 1);
  },
};
