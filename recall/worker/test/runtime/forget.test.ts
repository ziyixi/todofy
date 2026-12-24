// 删除这个网站的记录 in workerd (../../src/forget.ts, ../../../docs/design.md §2.3): what a 只记网站 pattern covers is
// counted and deleted, subdomains included, and nothing of another site: its pages, visits, texts, pictures, index rows,
// site totals and feed stay as they were. More pages than one press takes go on with the alarm, also on the next day.
import { create } from '@ziyixi/proto/protobuf';
import { SettingsSchema } from '@ziyixi/proto/recall/ui/v1/status_pb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FORGET_BATCH, MAINTENANCE_ROW_LIMIT } from '../../src/limits.ts';
import { batch, document, page, uuid, visit, WEBP, type ChangePage } from './data.ts';
import { DAY, MINUTE, op, reasonOf, rejection, SECOND, startHarness, T0, type Harness } from './harness.ts';

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  await h.dispose();
});

async function upload(items: unknown[], sentMs = T0): Promise<void> {
  const response = await h.upload(batch(items, { sentMs }));
  expect(response.status, await response.clone().text()).toBe(200);
}

const siteOnly = (...siteOnlyPatterns: string[]) =>
  h.api.updateSettings({
    settings: create(SettingsSchema, { name: 'settings', siteOnlyPatterns }),
    updateMask: { paths: ['site_only_patterns'] },
    requestId: op(),
  });

/** A visit of each URL with its text and picture, a minute apart. */
async function read(urls: readonly string[]): Promise<void> {
  const items = await Promise.all(
    urls.map(async (url, i) => {
      const start = T0 - (urls.length - i + 1) * MINUTE;
      return [
        await visit({ id: uuid(i, 1), url, title: `题目 ${String(i)}`, spans: [[start, start + 30 * SECOND]] }),
        await document({
          id: uuid(i, 2),
          visitId: uuid(i, 1),
          url,
          captureMs: start + 20 * SECOND,
          text: `合成正文 ${String(i)}`,
          screenshot: WEBP,
        }),
      ];
    }),
  );
  await upload(items.flat());
}

const urls = async () => (await h.sql<{ url: string }>(`SELECT url FROM pages ORDER BY rowid`)).map((row) => row.url);
const stored = async () => (await (await h.r2()).list()).objects.map((object) => object.key).sort();

describe('deleting what a site-only pattern covers', () => {
  const covered = [
    'https://forum.example.org/t/1',
    'https://www.forum.example.org/t/2',
    'http://old.forum.example.org/t/3',
  ];
  const others = [
    'https://example.org/about',
    'https://notforum.example.org/t/1',
    'https://forum.example.org.example.net/t/1',
    'https://forum.example.net/t/1',
    'https://news.example.com/t/1',
  ];

  it('takes the host and its subdomains, and leaves every other site as it was', async () => {
    // The others alone first: what must still stand at the end.
    await read(others);
    const before = {
      visits: await h.sql(`SELECT * FROM visits ORDER BY id`),
      documents: await h.sql(`SELECT * FROM documents ORDER BY id`),
      sites: await h.sql(`SELECT * FROM sites ORDER BY host`),
      pages: await h.sql(`SELECT * FROM pages ORDER BY rowid`),
      blobs: await stored(),
    };
    const status = await h.api.getServiceStatus({ name: 'serviceStatus' });
    const start = T0 - 30 * MINUTE;
    await upload(
      (
        await Promise.all(
          covered.map(async (url, i) => [
            await visit({ id: uuid(i, 3), url, title: `论坛 ${String(i)}`, spans: [[start, start + 30 * SECOND]] }),
            await document({
              id: uuid(i, 4),
              visitId: uuid(i, 3),
              url,
              captureMs: start + 20 * SECOND,
              text: '论坛的合成正文',
              screenshot: WEBP,
            }),
          ]),
        )
      ).flat(),
    );
    await siteOnly('forum.example.org');
    // Since the rule: the bare site, which it covers too.
    await upload([
      await visit({ id: uuid(9, 3), url: covered[0] ?? '', title: '论坛', spans: [[T0 - 10 * SECOND, T0]] }),
    ]);
    const { headSeq } = await h.api.getServiceStatus({ name: 'serviceStatus' });
    expect(await urls()).toEqual([...others, ...covered, 'https://forum.example.org/']);

    const pattern = { siteOnlyPattern: 'forum.example.org' };
    expect(await h.api.forgetPages({ ...pattern, validateOnly: true })).toMatchObject({ pageCount: 4 });
    expect(await urls()).toHaveLength(9);

    await h.clock(T0 + MINUTE);
    expect(await h.api.forgetPages({ ...pattern, requestId: op() })).toMatchObject({ pageCount: 4, remainingCount: 0 });
    // At once: the API, the search, the feed (a tombstone for each) and R2.
    expect(await urls()).toEqual(others);
    expect((await h.api.searchPages({ query: '论坛' })).results).toEqual([]);
    expect(await stored()).toEqual(before.blobs);
    const feed = await (await h.changes(`?after=${String(headSeq)}&limit=500`)).json<ChangePage>();
    const gone = await Promise.all(
      [...covered, 'https://forum.example.org/'].map(async (url) => (await page(url)).pageId),
    );
    expect(feed.changes.map((change) => change.tombstone?.target).sort()).toEqual(
      gone.map((id) => `pages/${id}`).sort(),
    );

    expect(await h.step(T0 + 2 * MINUTE)).toMatchObject({ purging: false, code: 'ok' });
    expect({
      visits: await h.sql(`SELECT * FROM visits ORDER BY id`),
      documents: await h.sql(`SELECT * FROM documents ORDER BY id`),
      sites: await h.sql(`SELECT * FROM sites ORDER BY host`),
      pages: await h.sql(`SELECT * FROM pages ORDER BY rowid`),
      blobs: await stored(),
    }).toEqual(before);
    expect(await h.sql(`SELECT rowid FROM fts ORDER BY rowid`)).toHaveLength(others.length);
    const after = await h.api.getServiceStatus({ name: 'serviceStatus' });
    expect([after.pageCount, after.visitCount, after.documentCount]).toEqual([
      status.pageCount,
      status.visitCount,
      status.documentCount,
    ]);
    expect((await h.api.searchPages({ query: '合成正文' })).results).toHaveLength(others.length);
  });

  it('takes only what is under the path of a pattern with one, and only www. for a www. pattern', async () => {
    const account = ['https://shop.example.com/Account/orders', 'https://shop.example.com/app#/account/1'];
    const kept = [
      'https://shop.example.com/',
      'https://shop.example.com/accounts',
      'https://shop.example.com/item?n=1',
    ];
    const www = 'https://www.shop.example.net/a';
    const bare = 'https://shop.example.net/a';
    await read([...account, ...kept, www, bare]);
    await siteOnly('shop.example.com/account', 'www.shop.example.net');
    expect(await h.api.forgetPages({ siteOnlyPattern: 'shop.example.com/account', requestId: op() })).toMatchObject({
      pageCount: 2,
      remainingCount: 0,
    });
    expect(await urls()).toEqual([...kept, www, bare]);
    await h.api.forgetPages({ siteOnlyPattern: 'www.shop.example.net', requestId: op() });
    expect(await urls()).toEqual([...kept, bare]);
  });

  it('refuses what is not in the list', async () => {
    await read(['https://forum.example.org/t/1']);
    await siteOnly('forum.example.org');
    for (const siteOnlyPattern of ['example.org', 'org', '', '*', 'https://forum.example.org'])
      expect(reasonOf(await rejection(h.api.forgetPages({ siteOnlyPattern, requestId: op() })))).toBe('NOT_FOUND');
    expect(await urls()).toHaveLength(1);
  });
});

describe('a site with more pages than one press takes', () => {
  const total = 2 * FORGET_BATCH + 20;
  // The oldest is the bare site, which visits go on adding to while the rule stands.
  const bare = 'https://forum.example.org/';
  const url = (n: number) => (n === 0 ? bare : `${bare}t/${String(n)}`);

  it('goes on with the alarm, on the next day when today’s allowance is spent, and takes nothing recorded since', async () => {
    for (let from = 0; from < total; from += 40) {
      const items = Array.from({ length: Math.min(40, total - from) }, (_, i) => from + i).flatMap((n) => {
        const start = T0 - (total - n) * 10 * SECOND;
        const spans: [number, number][] = [[start, start + 9 * SECOND]];
        return [
          visit({ id: uuid(n, 1), url: url(n), title: `论坛 ${String(n)}`, spans }),
          ...(n % 100 === 0 ? [visit({ id: uuid(n, 2), url: `https://example.org/${String(n)}`, spans })] : []),
        ];
      });
      await upload(await Promise.all(items));
    }
    const others = (await urls()).filter((each) => each.startsWith('https://example.org/'));
    await siteOnly('forum.example.org');
    const now = T0 + DAY;
    await h.clock(now);
    await h.rows();
    const requestId = op();
    const first = { pageCount: total, remainingCount: total - FORGET_BATCH };
    expect(await h.api.forgetPages({ siteOnlyPattern: 'forum.example.org', requestId })).toMatchObject(first);
    // A press leaves the day's uploads most of their rows, and does not read the whole site for every page it deletes.
    const cost = await h.rows();
    expect(cost.written).toBeLessThan(4000);
    expect(cost.read).toBeLessThan(20 * total);
    // The same press sent again answers the same and deletes no more.
    expect(await h.api.forgetPages({ siteOnlyPattern: 'forum.example.org', requestId })).toMatchObject(first);
    expect(await urls()).toHaveLength(total - FORGET_BATCH + others.length);

    // The site is read again under the rule, then without it: both pages are new, and stay.
    const after = now + MINUTE;
    await h.clock(after);
    const spans: [number, number][] = [[after - 9 * SECOND, after]];
    await upload([await visit({ id: uuid(1, 5), url: url(1), spans })], after);
    await siteOnly();
    const later = `${bare}later`;
    await upload([await visit({ id: uuid(2, 5), url: later, spans })], after);

    const day = new Date(now).toISOString().slice(0, 10);
    await h.sql(`UPDATE usage SET rows_written = ? WHERE day = ?`, MAINTENANCE_ROW_LIMIT, day);
    expect(await h.step(after)).toMatchObject({ purging: false, deferred: true });
    expect(await urls()).toHaveLength(total - FORGET_BATCH + others.length + 2);
    expect(await h.step(now + DAY)).toMatchObject({ purging: true, deferred: false });
    let result = await h.step(now + DAY + MINUTE);
    for (let runs = 2; result.purging; runs += 1) result = await h.step(now + DAY + runs * MINUTE);
    expect((await urls()).sort()).toEqual([...others, bare, later].sort());
    expect(await h.sql(`SELECT count(*) AS n FROM visits`)).toEqual([{ n: others.length + 2 }]);
    expect(await h.sql(`SELECT * FROM meta WHERE key = 'forget_pages'`)).toEqual([]);
  });
});
