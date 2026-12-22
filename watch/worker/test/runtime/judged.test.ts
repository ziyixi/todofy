/**
 * Pages judged by what they say, in workerd (../../../docs/design.md §5, stages 4 to 6), against synthetic sites: the
 * second read of a new watch, a part that changes by itself, rewording, a change only some of the site's servers show at
 * first, differences below the floor, many reports in one day, and a notified state written by an older release. And
 * the exact triggers beside them: the same price again, and items with random IDs.
 */
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Change_State, Change_SuppressionReason } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, Watch_NotifyPolicy, type WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { atom, page } from '../fake-sites.ts';
import { DAY, HOUR, MINUTE, op, resetWatches, startHarness, T0, watchRow, type Harness } from './harness.ts';

let h: Harness;
let clock = T0;

beforeAll(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await resetWatches(h);
});

afterAll(async () => {
  await h.dispose();
});

async function wait(ms: number): Promise<void> {
  clock += ms;
  await h.clock(clock);
  await h.run(clock);
}

/** The next regular check, and the second read of what it found. */
async function check(): Promise<void> {
  await wait(8 * HOUR);
  await wait(2 * MINUTE);
}

/** A new watch on `url`, its text read twice. */
async function watchOf(id: string, url: string, watch: MessageInitShape<typeof WatchSchema> = {}): Promise<void> {
  clock += DAY;
  await h.clock(clock);
  await h.api.createWatch({ watchId: id, requestId: op(), watch: { displayName: id, uri: url, ...watch } });
  await h.run(clock);
  await wait(2 * MINUTE);
}

async function changes(id: string, filter = '') {
  return (await h.api.listChanges({ parent: `watches/${id}`, filter })).changes;
}

const lines = (...texts: string[]) => page('P', texts.map((text) => `<p>${text}</p>`).join(''));
const NEWS = ['The library opens at nine', 'The reading room is on the second floor', 'Cards are free for students'];

describe('a new watch', () => {
  it('is read twice, and what differed between the two is known to change by itself', async () => {
    const url = 'https://learn.example.com/p';
    let opened = 0;
    h.sites.set(url, () => ({
      headers: { 'content-type': 'text/html' },
      body: lines(...NEWS, `${String(1000 + 37 * opened++)} people are looking at this page`),
    }));
    await watchOf('learn', url);
    expect(h.sites.requestsTo(url)).toHaveLength(2);
    expect(await changes('learn')).toEqual([]);
    // The state the owner is taken to know holds only what both reads had.
    const row = await watchRow(h, 'learn');
    expect(JSON.parse(String(row['reads']))).toHaveLength(3);
    for (let i = 0; i < 3; i++) await check();
    expect(await changes('learn', 'state = NEW')).toEqual([]);
    expect(await changes('learn', 'state = PENDING_CONFIRMATION')).toEqual([]);
  });

  it('is learned without its confirmation too when the owner skips it: read once', async () => {
    const url = 'https://once.example.com/p';
    h.sites.html(url, lines(...NEWS));
    await watchOf('once', url, { stability: { skipConfirmation: true } });
    expect(h.sites.requestsTo(url)).toHaveLength(1);
  });
});

describe('what a page changes by itself', () => {
  it('is kept as one small change a day with its count, and never reaches the owner', async () => {
    const url = 'https://banner.example.com/p';
    const quotes = ['Slow and steady wins', 'Early birds catch worms', 'Still waters run deep', 'All roads lead home'];
    let opened = 0;
    h.sites.set(url, () => ({
      headers: { 'content-type': 'text/html' },
      body: lines(...NEWS, quotes[opened++ % quotes.length] ?? '', 'Contact us by phone'),
    }));
    await watchOf('banner', url);
    for (let i = 0; i < 3; i++) await check();
    const all = await changes('banner');
    expect(all).toHaveLength(1);
    expect(all[0]?.state).toBe(Change_State.SUPPRESSED);
    expect(all[0]?.suppressionReason).toBe(Change_SuppressionReason.SELF_CHANGING);
    expect(all[0]?.summary).toBe('自己在变的部分，每次打开都不一样');
    expect(all[0]?.repeatCount).toBe(2);
    // An older release reads the row too: its reason column holds only the codes it knows.
    expect(await h.sql('SELECT suppression, small_reason FROM changes WHERE watch_id = ?', 'banner')).toEqual([
      { suppression: 'BELOW_THRESHOLD', small_reason: 'SELF_CHANGING' },
    ]);
    // A day later the page's movement gets a row of its own.
    await wait(DAY);
    await wait(2 * MINUTE);
    expect(await changes('banner')).toHaveLength(2);

    // A real change beside it is told, and shows only itself.
    h.sites.set(url, () => ({
      headers: { 'content-type': 'text/html' },
      body: lines(
        'The library opens at ten',
        ...NEWS.slice(1),
        quotes[opened++ % quotes.length] ?? '',
        'Contact us by phone',
      ),
    }));
    await check();
    const [told] = await changes('banner', 'state = NEW');
    expect(told?.diffLines.map((line) => line.text)).toEqual(['The library opens at nine', 'The library opens at ten']);
    expect(told?.summary).toBe('新增 1 行，删除 1 行');
  });

  it('is settled in the end: a text only some servers show at first is told once it stays', async () => {
    const url = 'https://servers.example.com/p';
    const old = lines(...NEWS);
    const fresh = lines(...NEWS, 'The library is closed on Friday');
    h.sites.html(url, old);
    await watchOf('servers', url);
    // The new page once, the old one a minute later: nothing is told, and nothing is forgotten.
    let opened = 0;
    h.sites.set(url, () => ({ headers: { 'content-type': 'text/html' }, body: opened++ === 0 ? fresh : old }));
    await check();
    expect((await changes('servers'))[0]?.suppressionReason).toBe(Change_SuppressionReason.FLICKER);
    h.sites.html(url, fresh);
    for (let i = 0; i < 4 && (await changes('servers', 'state = NEW')).length === 0; i++) await check();
    const [told] = await changes('servers', 'state = NEW');
    expect(told?.diffLines.map((line) => line.text)).toEqual(['The library is closed on Friday']);
    // Told once.
    for (let i = 0; i < 4; i++) await check();
    expect(await changes('servers', 'state = NEW')).toHaveLength(1);
  });

  it('is no change either when the page had not loaded: the check failed', async () => {
    const url = 'https://loading.example.com/p';
    h.sites.html(url, lines(...NEWS));
    await watchOf('loading', url);
    h.sites.html(url, lines('Loading...', 'Loading…', '加载中…', 'Please wait'));
    h.sites.html(url, lines('Loading...', 'Loading…', '加载中…'));
    await wait(8 * HOUR);
    expect((await h.api.getWatch({ name: 'watches/loading' })).health?.lastFailure).toBe(FailureReason.TOO_SHORT);
    expect(await changes('loading')).toEqual([]);
  });
});

describe('the same thing said otherwise', () => {
  it.each([
    ['another order', lines(...[...NEWS].reverse()), Change_SuppressionReason.FORMAT_ONLY],
    ['another writing', lines(...NEWS.map((text) => `${text.toUpperCase()}.`)), Change_SuppressionReason.FORMAT_ONLY],
    ['one paragraph', lines(NEWS.join(' ')), Change_SuppressionReason.FORMAT_ONLY],
    [
      'a politer label',
      lines('The library opens at nine', 'The reading room is on the second floor', 'Cards are free for the students'),
      Change_SuppressionReason.WORDING_ONLY,
    ],
  ])('%s is kept with its reason', async (_, body, reason) => {
    const url = 'https://same.example.com/p';
    h.sites.html(url, lines(...NEWS));
    await watchOf('same', url);
    h.sites.html(url, body);
    await check();
    const [change] = await changes('same');
    expect(change?.state).toBe(Change_State.SUPPRESSED);
    expect(change?.suppressionReason).toBe(reason);
    for (let i = 0; i < 9; i++) await check();
    expect(await changes('same')).toHaveLength(1);
  });
});

describe('many reports in one day', () => {
  it('the third waits for the digest although the watch is urgent', async () => {
    const url = 'https://often.example.com/p';
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    const closed = (n: number) => lines(...NEWS, ...days.slice(0, n).map((day) => `The library is closed on ${day}`));
    h.sites.html(url, closed(0));
    await watchOf('often', url, { notifyPolicy: Watch_NotifyPolicy.URGENT, checkIntervalMinutes: 60 });
    for (let n = 1; n <= 4; n++) {
      h.sites.html(url, closed(n));
      await wait(2 * HOUR);
      await wait(2 * MINUTE);
    }
    const policies = async () =>
      (await h.sql<{ policy: string }>("SELECT policy FROM notifications WHERE watch_id = 'often' ORDER BY id")).map(
        (row) => row.policy,
      );
    expect(await policies()).toEqual(['urgent', 'urgent', 'digest', 'digest']);
    await wait(2 * DAY);
    h.sites.html(url, closed(5));
    await wait(2 * HOUR);
    await wait(2 * MINUTE);
    expect((await policies()).at(-1)).toBe('urgent');
  });
});

describe('an interval edited while a change waits for its second read', () => {
  it('keeps the second read where it was', async () => {
    const url = 'https://interval.example.com/p';
    h.sites.html(url, lines(...NEWS));
    await watchOf('interval', url);
    h.sites.html(url, lines(...NEWS, 'The library is closed on Friday'));
    clock += 8 * HOUR;
    await h.clock(clock);
    await h.step(clock);
    const before = Number((await watchRow(h, 'interval'))['next_check_at']);
    expect(before - clock).toBeLessThan(2 * MINUTE);
    await h.api.updateWatch({
      watch: { name: 'watches/interval', checkIntervalMinutes: 2880 },
      updateMask: { paths: ['check_interval_minutes'] },
      requestId: op(),
    });
    expect((await watchRow(h, 'interval'))['next_check_at']).toBe(before);
    await wait(2 * MINUTE);
    expect(await changes('interval', 'state = NEW')).toHaveLength(1);
  });
});

describe('a notified state written by an older release', () => {
  /** Rewrites the watch's snapshots in the first format, as the old release would have stored them. */
  async function writeLegacy(id: string, content: { l: string[]; k: string[] | null; t?: boolean }): Promise<void> {
    const body = gzipSync(JSON.stringify({ n: null, a: null, ...content })).toString('hex');
    await h.sql(`UPDATE snapshots SET body = x'${body}' WHERE watch_id = ?`, id);
    await h.sql('UPDATE watches SET reads = NULL, raw_sha = NULL, http_etag = NULL WHERE id = ?', id);
  }

  it('a page is compared with it as before', async () => {
    const url = 'https://legacy.example.com/p';
    h.sites.html(url, lines(...NEWS));
    await watchOf('legacy', url);
    await writeLegacy('legacy', { l: NEWS, k: null, t: false });
    await check();
    expect(await changes('legacy')).toEqual([]);
    h.sites.html(url, lines(...NEWS, 'The library is closed on Friday'));
    await check();
    expect((await changes('legacy', 'state = NEW'))[0]?.diffLines.map((line) => line.text)).toEqual([
      'The library is closed on Friday',
    ]);
  });

  it('a long paragraph that was cut short is stored whole without a change, and then watched to its end', async () => {
    const url = 'https://legacylong.example.com/p';
    const sentences = Array.from({ length: 80 }, (_, i) => `Rule ${String(i)} of the long synthetic paragraph.`);
    const long = sentences.join(' ');
    h.sites.html(url, lines(long));
    await watchOf('legacylong', url);
    await writeLegacy('legacylong', { l: [long.slice(0, 2000)], k: null, t: false });
    await h.sql("UPDATE watches SET seen_sha = 'older' WHERE id = 'legacylong'");
    await check();
    expect(await changes('legacylong')).toEqual([]);
    h.sites.html(url, lines(`${long} One more rule about the garden.`));
    await check();
    expect((await changes('legacylong', 'state = NEW'))[0]?.diffLines.map((line) => line.text)).toEqual([
      'One more rule about the garden.',
    ]);
  });
});

describe('the exact triggers', () => {
  const json = (value: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });

  it('tells a second drop to the very price told before', async () => {
    const url = 'https://again.example.com/price';
    h.sites.set(url, json({ price: 120 }));
    await watchOf('again', url, {
      source: { json: { path: '$.price' } },
      trigger: { number: { lowerThreshold: 100 } },
    });
    for (const price of [99, 120, 99, 120, 99]) {
      h.sites.set(url, json({ price }));
      await check();
    }
    const drops = await changes('again', 'state = NEW');
    expect(drops.map((change) => [change.previousValue, change.currentValue])).toEqual([
      ['120', '99'],
      ['120', '99'],
      ['120', '99'],
    ]);
    // The page reads as it did when it was last told: the change shows what differs from the check before.
    expect(drops[0]?.diffLines.map((line) => line.text)).toEqual(['120', '99']);
    // Staying there is no further change.
    for (let i = 0; i < 2; i++) await check();
    expect(await changes('again', 'state = NEW')).toHaveLength(3);
  });

  it('tells new items whose IDs are random, and stores an older masked state again without a change', async () => {
    const url = 'https://uuid.example.org/feed';
    const id = (n: number) => `urn:uuid:${String(n).repeat(8)}-1111-4111-8111-${String(n).repeat(12)}`;
    const entry = (n: number) => ({
      id: id(n),
      title: `Entry ${String(n)}`,
      link: `https://uuid.example.org/${String(n)}`,
    });
    const feed = (...items: number[]) => ({
      headers: { 'content-type': 'application/atom+xml' },
      body: atom(items.map(entry)),
    });
    h.sites.set(url, feed(1, 2));
    await watchOf('uuid', url, { source: { feed: {} }, trigger: { newItem: {} } });
    const stored = ['Entry 1 — https://uuid.example.org/1', 'Entry 2 — https://uuid.example.org/2'];
    const body = gzipSync(
      JSON.stringify({ l: stored, k: ['urn:uuid:⟨随机串⟩', 'urn:uuid:⟨随机串⟩'], n: null, a: null, t: false }),
    ).toString('hex');
    await h.sql(`UPDATE snapshots SET body = x'${body}', sha = 'older' WHERE watch_id = 'uuid'`);
    await h.sql("UPDATE watches SET seen_sha = 'older', raw_sha = NULL WHERE id = 'uuid'");
    await check();
    expect(await changes('uuid')).toEqual([]);
    h.sites.set(url, feed(3, 1, 2));
    await check();
    const [fresh] = await changes('uuid', 'state = NEW');
    expect(fresh?.summary).toBe('新增 1 项');
  });

  it('tells a text that appears again on a page, once its second read has it too', async () => {
    const url = 'https://tickets.example.com/concert';
    h.sites.html(url, lines('Synthetic concert', 'Tickets on sale'));
    await watchOf('tickets', url, { trigger: { textAppears: { text: 'on sale' } } });
    h.sites.html(url, lines('Synthetic concert', 'Sold out'));
    await check();
    h.sites.html(url, lines('Synthetic concert', 'Tickets on sale'));
    await check();
    const [again, ...others] = await changes('tickets', 'state = NEW');
    expect([again?.summary, others.length]).toEqual(['关注的文字出现了', 0]);
    expect(again?.diffLines.map((line) => line.text)).toEqual(['Sold out', 'Tickets on sale']);
    await check();
    expect(await changes('tickets', 'state = NEW')).toHaveLength(1);
  });

  it('an ID made anew for every request is no difference, and a list of bare IDs is one item each', async () => {
    const uuid = (n: number) => `1a2b3c4d-1111-4222-8333-44445555666${String(n)}`;
    const url = 'https://requestid.example.com/doc';
    h.sites.set(url, json({ id: uuid(1), status: 'open' }));
    await watchOf('requestid', url, { source: { json: {} } });
    h.sites.set(url, json({ id: uuid(2), status: 'open' }));
    await check();
    expect(await changes('requestid')).toEqual([]);

    const list = 'https://ids.example.com/list';
    h.sites.set(list, json([uuid(1), uuid(2)]));
    await watchOf('ids', list, { source: { json: {} }, trigger: { newItem: {} } });
    h.sites.set(list, json([uuid(1), uuid(2), uuid(3)]));
    await check();
    expect((await changes('ids', 'state = NEW')).map((change) => change.summary)).toEqual(['新增 1 项']);
  });

  it('watches a JSON document to its end', async () => {
    const url = 'https://longjson.example.com/doc';
    const document = (status: string) => ({
      rows: Array.from({ length: 60 }, (_, i) => ({ note: `Synthetic row ${String(i)} ${'text '.repeat(10)}` })),
      status,
    });
    h.sites.set(url, json(document('open')));
    await watchOf('longjson', url, { source: { json: {} } });
    h.sites.set(url, json(document('closed for good')));
    await check();
    expect((await changes('longjson', 'state = NEW'))[0]?.diffLines.map((line) => line.text)).toEqual([
      'status: open',
      'status: closed for good',
    ]);
  });
});
