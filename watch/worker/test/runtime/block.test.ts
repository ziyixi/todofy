/**
 * One picked block of a page, in workerd (../../../docs/design.md §5): the capture it is picked on, the first read a
 * minute later, plain requests from then on where they read the same, and the browser again when they do not; a page
 * redesigned, a block that moved or is gone, a block picked again, dates, and pictures. What the program inside the page
 * answers is each test's own (../stubs/fake-page.ts); ../../page/test runs it in a real browser.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import { Change_State, Change_SuppressionReason, Change_TriggerKind } from '@ziyixi/proto/watch/ui/v1/change_pb';
import {
  BlockSource_Kind,
  FailureReason,
  NumberTrigger_Direction,
  Watch_State,
  type BlockSource,
  type BlockSourceSchema,
  WatchHealth_Outcome,
  type WatchSchema,
  type WatchSourceSchema,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import type { BlockKind, PageBlock } from '../../src/page-types.ts';
import { page } from '../fake-sites.ts';
import { printOf, type FakeParts } from '../stubs/fake-page.ts';
import {
  DAY,
  HOUR,
  MINUTE,
  op,
  privateClient,
  reasonOf,
  rejection,
  resetWatches,
  startHarness,
  T0,
  watchRow,
  type Harness,
} from './harness.ts';

let h: Harness;
let clock = T0;

beforeAll(async () => {
  h = await startHarness({ browser: true, evidence: true });
  h.browser.msUsed = 2_000;
});

afterEach(async () => {
  await resetWatches(h);
  h.browser.pages.clear();
  h.browser.parts.clear();
});

afterAll(async () => {
  await h.dispose();
});

const URL_ = 'https://rent.example.com/';
const PRICE = '#price';

/** The page, as its site sends it: the price at `id`. */
const rent = (price: string, id = 'price') =>
  page('Rent', `<h1>Flats</h1><p>The cheapest flat of the house</p><p id="${id}">${price}</p><p>Ask at the desk</p>`);

/** Sets what a plain request and the browser get at `url`, and what the program finds there. */
function serve(html: string, parts: FakeParts, url = URL_): void {
  h.sites.html(url, html);
  h.browser.pages.set(url, html);
  h.browser.parts.set(url, parts);
}

const price = (text: string): FakeParts => ({ block: { selector: PRICE, text } });

const SOURCE: MessageInitShape<typeof BlockSourceSchema> = {
  kind: BlockSource_Kind.NUMBER,
  fingerprint: JSON.stringify(printOf('number', 'Rent', '3,900 yuan')),
  selector: PRICE,
  text: '3,900 yuan',
};

const PRICE_BLOCK: MessageInitShape<typeof WatchSourceSchema> = { block: SOURCE };

/** A new watch of a block, on a day of its own, captured just before. */
async function watchOf(id: string, watch: Omit<MessageInitShape<typeof WatchSchema>, '$typeName'> = {}): Promise<void> {
  clock += 2 * DAY;
  await h.clock(clock);
  await h.api.capturePage({ uri: watch.uri ?? URL_ });
  await h.api.createWatch({
    watchId: id,
    requestId: op(),
    watch: { displayName: id, uri: URL_, source: PRICE_BLOCK, ...watch },
  });
}

/** Runs the scheduler at the watch's next check; the requests it made. */
async function next(id: string): Promise<{ http: number; browser: number }> {
  const row = await watchRow(h, id);
  clock = Math.max(clock, Number(row['next_check_at']));
  const [http, browser] = [h.sites.requestsTo(URL_).length, h.browser.calls.length];
  await h.clock(clock);
  await h.step(clock);
  return { http: h.sites.requestsTo(URL_).length - http, browser: h.browser.calls.length - browser };
}

const BY_REQUEST = { http: 1, browser: 0 };
const BY_BROWSER = { http: 0, browser: 1 };

/** Checks until the watch has read its block twice and waits for its regular time. */
async function settled(id: string): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await next(id);
    if (Number((await watchRow(h, id))['next_check_at']) - clock > 30 * MINUTE) return;
  }
  throw new Error('never settled');
}

async function changes(id: string) {
  return (await h.api.listChanges({ parent: `watches/${id}` })).changes;
}

const confirmed = async (id: string) => (await changes(id)).filter((change) => change.state === Change_State.CONFIRMED);

async function blockRow(id: string) {
  return (
    await h.sql<{ selector: string; via: string; look_at: number }>('SELECT * FROM blocks WHERE watch_id = ?', id)
  )[0];
}

const health = async (id: string) => (await h.api.getWatch({ name: `watches/${id}` })).health;

describe('a picked block', () => {
  it.each(['handoff', 'lost', 'real'])('checks a fall and rise after %s', async (id) => {
    const original = '100 yuan';
    serve(rent(original), price(original));
    await watchOf(id, {
      source: {
        block: { ...SOURCE, text: original, fingerprint: JSON.stringify(printOf('number', 'Rent', original)) },
      },
      trigger: { number: { direction: NumberTrigger_Direction.UP } },
    });
    await settled(id);
    serve(rent('50 yuan'), id === 'real' ? price('50 yuan') : {});
    expect(await next(id)).toEqual(BY_REQUEST);
    if (id === 'handoff') {
      serve(rent(original, 'from'), { how: 'matched', block: { selector: '#from', text: original } });
      expect(await next(id)).toEqual(BY_REQUEST);
      expect(await next(id)).toEqual(BY_BROWSER);
    } else {
      for (let i = 0; i < 12; i++) {
        await next(id);
        if ((await health(id))?.lastFailure === FailureReason.BLOCK_LOST) break;
      }
      if (id === 'lost') expect((await health(id))?.lastFailure).toBe(FailureReason.BLOCK_LOST);
      serve(rent(original), price(original));
    }
    for (let i = 0; i < 5; i++) await next(id);
    const told = await confirmed(id);
    if (id === 'real') expect(told).toMatchObject([{ previousValue: '50', currentValue: '100' }]);
    else expect(told).toEqual([]);
  });

  it('does not report a crossing when a lost pending block returns to the original value', async () => {
    const original = '100 yuan';
    serve(rent(original), price(original));
    await watchOf('again', { trigger: { number: { lowerThreshold: 110, upperThreshold: 140 } } });
    await settled('again');
    serve(rent('150 yuan'), {});
    await next('again');
    await next('again');
    expect((await health('again'))?.lastFailure).toBe(FailureReason.BLOCK_LOST);
    serve(rent(original), price(original));
    for (let i = 0; i < 5; i++) await next('again');
    expect(await confirmed('again')).toEqual([]);
  });

  it.each([
    ['rise', '100 yuan', '50 yuan', { number: { direction: NumberTrigger_Direction.UP } }],
    ['above', '100 yuan', '50 yuan', { number: { upperThreshold: 90 } }],
    ['earlier', '2027-03-18', '2027-04-10', { date: { earlier: true } }],
  ] as const)('does not use a different block as the previous value for %s', async (id, original, other, trigger) => {
    const kind = id === 'earlier' ? 'date' : 'number';
    serve(rent(original), { block: { selector: PRICE, text: original, kind } });
    await watchOf(id, {
      source: {
        block: {
          kind: kind === 'date' ? BlockSource_Kind.DATE : BlockSource_Kind.NUMBER,
          fingerprint: JSON.stringify(printOf(kind, 'Rent', original)),
          selector: PRICE,
          text: original,
        },
      },
      trigger,
    });
    await settled(id);
    serve(rent(other) + '<p id="from">' + original + '</p>', {
      how: 'matched',
      block: { selector: '#from', text: original, kind },
    });
    for (let i = 0; i < 12; i++) await next(id);
    expect(await blockRow(id)).toMatchObject({ selector: '#from' });
    expect(await confirmed(id)).toEqual([]);
  });

  it('keeps reading when the only picked line is ignored and reports a later real change', async () => {
    const original = 'Sold out for now';
    const ignored = original + '.';
    serve(rent(original), price(original));
    await watchOf('ignored', {
      source: {
        block: {
          kind: BlockSource_Kind.TEXT,
          fingerprint: JSON.stringify(printOf('text', 'Rent', original)),
          selector: PRICE,
          text: original,
        },
      },
      trigger: { anyChange: { minChangedLines: 1 } },
    });
    await settled('ignored');
    serve(rent(ignored), price(ignored));
    for (let i = 0; i < 4; i++) await next('ignored');
    expect((await changes('ignored'))[0]).toMatchObject({
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.FORMAT_ONLY,
    });
    const watch = await h.api.getWatch({ name: 'watches/ignored' });
    await h.api.updateWatch({
      watch: { name: watch.name, etag: watch.etag, normalize: { ignoredLines: [ignored] } },
      updateMask: { paths: ['normalize.ignored_lines', 'etag'] },
      requestId: op(),
    });
    for (let i = 0; i < 12; i++) await next('ignored');
    expect(await h.api.getWatch({ name: watch.name })).toMatchObject({
      state: Watch_State.ACTIVE,
      health: { lastFailure: FailureReason.UNSPECIFIED },
    });
    expect(await confirmed('ignored')).toEqual([]);
    serve(rent('Tickets are available again'), price('Tickets are available again'));
    for (let i = 0; i < 4; i++) await next('ignored');
    expect(await confirmed('ignored')).toHaveLength(1);
  });

  it('is read a minute after its capture, then by plain requests that read the same', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('plain');
    const created = clock;
    expect((await health('plain'))?.browserRead).toBe(true);
    expect(await next('plain')).toEqual(BY_BROWSER);
    expect(clock - created).toBe(MINUTE);
    expect(await blockRow('plain')).toMatchObject({ selector: PRICE, via: 'http' });
    expect((await health('plain'))?.browserRead).toBe(false);
    // Every change is looked for in the block only.
    serve(rent('3,900 yuan').replace('Ask at the desk', 'Ring twice'), price('3,900 yuan'));
    expect(await next('plain')).toMatchObject({ http: 0 });
    expect(await next('plain')).toEqual(BY_REQUEST);
    expect(await changes('plain')).toEqual([]);
  });

  it('tells its change once the browser saw it too', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('told');
    await settled('told');
    serve(rent('3,700 yuan'), price('3,700 yuan'));
    expect(await next('told')).toEqual(BY_REQUEST);
    expect((await changes('told'))[0]?.state).toBe(Change_State.PENDING_CONFIRMATION);
    const seen = clock;
    expect(await next('told')).toEqual(BY_BROWSER);
    expect(clock - seen).toBeLessThanOrEqual(2 * MINUTE);
    const [change] = await changes('told');
    expect(change).toMatchObject({
      state: Change_State.CONFIRMED,
      previousValue: '3,900 yuan',
      currentValue: '3,700 yuan',
      summary: '内容变了',
    });
    // Its picture before and after.
    const image = await h.api.getSnapshotImage({ name: `${change?.afterSnapshot ?? ''}/image` });
    expect(image.width).toBe(200);
    expect(await next('told')).toEqual(BY_REQUEST);
    expect(await changes('told')).toHaveLength(1);
  });

  it('stays with the browser when the page has it only after its scripts ran, every six hours at most', async () => {
    serve(rent(''), price('3,900 yuan'));
    await watchOf('scripted', { checkIntervalMinutes: 60 });
    await settled('scripted');
    expect((await blockRow('scripted'))?.via).toBe('browser');
    expect((await health('scripted'))?.browserRead).toBe(true);
    const last = clock;
    expect(await next('scripted')).toEqual(BY_BROWSER);
    expect(clock - last).toBeGreaterThan(5 * HOUR);
    // A week later it looks whether a plain request has the text now.
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    clock += 7 * DAY;
    await next('scripted');
    expect((await blockRow('scripted'))?.via).toBe('http');
    const flipped = clock;
    expect(await next('scripted')).toEqual(BY_REQUEST);
    expect(clock - flipped).toBeLessThan(2 * HOUR);
    expect(await changes('scripted')).toEqual([]);
  });

  it('is found again on a redesigned page, and nothing is told', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('moved');
    await settled('moved');
    serve(rent('3,900 yuan', 'from'), { how: 'matched', block: { selector: '#from', text: '3,900 yuan' } });
    // The plain request finds nothing at the old place: not a failure, the browser looks a minute later.
    expect(await next('moved')).toEqual(BY_REQUEST);
    expect((await health('moved'))?.consecutiveFailureCount).toBe(0);
    expect(await next('moved')).toEqual(BY_BROWSER);
    expect(await blockRow('moved')).toMatchObject({ selector: '#from', via: 'http' });
    expect(await next('moved')).toEqual(BY_REQUEST);
    expect(await changes('moved')).toEqual([]);
  });

  it('is not mistaken for what stands in its old place', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('swapped');
    await settled('swapped');
    // `#price` is another flat's now.
    serve(`${rent('5,600 yuan')}<p id="from">3,900 yuan</p>`, {
      how: 'matched',
      block: { selector: '#from', text: '3,900 yuan' },
    });
    expect(await next('swapped')).toEqual(BY_REQUEST);
    expect((await changes('swapped'))[0]?.state).toBe(Change_State.PENDING_CONFIRMATION);
    expect(await next('swapped')).toEqual(BY_BROWSER);
    const [change] = await changes('swapped');
    expect(change).toMatchObject({
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.FORMAT_ONLY,
      summary: '页面改版了，要盯的那一块没变',
    });
    expect(await next('swapped')).toEqual(BY_REQUEST);
    expect(await changes('swapped')).toHaveLength(1);
  });

  it('that is gone is a failure that says so, never a change, and it may come back', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('gone');
    await settled('gone');
    serve(rent('5,600 yuan'), {});
    expect(await next('gone')).toEqual(BY_REQUEST);
    expect(await next('gone')).toEqual(BY_BROWSER);
    expect((await health('gone'))?.lastFailure).toBe(FailureReason.BLOCK_LOST);
    const [change] = await changes('gone');
    expect(change).toMatchObject({ state: Change_State.SUPPRESSED, summary: '页面改版了，找不到要盯的那一块' });
    expect(await next('gone')).toEqual(BY_BROWSER);
    expect(await next('gone')).toEqual(BY_BROWSER);
    expect((await h.api.getWatch({ name: 'watches/gone' })).state).toBe(Watch_State.BROKEN);
    // Back at another price: a change like any other.
    serve(rent('3,700 yuan'), price('3,700 yuan'));
    expect(await next('gone')).toEqual(BY_BROWSER);
    await next('gone');
    expect((await h.api.getWatch({ name: 'watches/gone' })).state).toBe(Watch_State.ACTIVE);
    expect((await changes('gone'))[0]).toMatchObject({
      state: Change_State.CONFIRMED,
      previousValue: '3,900 yuan',
      currentValue: '3,700 yuan',
    });
  });

  it('is not looked for in the browser when the site refuses or is gone', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('refused');
    await settled('refused');
    for (const status of [404, 429, 500]) {
      h.sites.set(URL_, { status, headers: { 'content-type': 'text/html' }, body: page('No', '<p>Nothing here</p>') });
      expect(await next('refused'), String(status)).toEqual(BY_REQUEST);
      expect((await health('refused'))?.lastFailure, String(status)).not.toBe(FailureReason.UNSPECIFIED);
    }
    expect((await blockRow('refused'))?.via).toBe('http');
  });

  it('picked again is read anew, and its first state is no change', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('again');
    await settled('again');
    clock += HOUR;
    await h.clock(clock);
    const other = {
      ...SOURCE,
      selector: '#desk',
      text: 'Ask at the desk',
      kind: BlockSource_Kind.TEXT,
      fingerprint: JSON.stringify(printOf('text', '', 'Ask at the desk')),
    };
    serve(rent('3,900 yuan'), { block: { selector: '#desk', text: 'Ask at the desk' } });
    await h.api.capturePage({ uri: URL_, watch: 'watches/again', refresh: true });
    const current = await h.api.getWatch({ name: 'watches/again' });
    await h.api.updateWatch({
      watch: { name: current.name, etag: current.etag, source: { block: other } },
      updateMask: { paths: ['source'] },
      requestId: op(),
    });
    const changed = clock;
    // Due at once, a minute after the capture.
    expect(await next('again')).toEqual({ http: 0, browser: 0 });
    expect(await next('again')).toEqual(BY_BROWSER);
    expect(clock - changed).toBeLessThanOrEqual(2 * MINUTE);
    expect((await blockRow('again'))?.selector).toBe('#desk');
    expect(await changes('again')).toEqual([]);
  });

  it('picked again after it was lost waits for its first check, without the failures of the lost one', async () => {
    serve(rent('3,900 yuan'), price('3,900 yuan'));
    await watchOf('found');
    await settled('found');
    serve(rent('5,600 yuan'), {});
    for (let checks = 0; checks < 4; checks += 1) await next('found');
    const name = 'watches/found';
    const lost = await h.api.getWatch({ name });
    expect(lost).toMatchObject({ state: Watch_State.BROKEN, health: { lastFailure: FailureReason.BLOCK_LOST } });
    const save = (watch: MessageInitShape<typeof WatchSchema>, path: string) =>
      h.api.updateWatch({ watch: { name, ...watch }, updateMask: { paths: [path] }, requestId: op() });
    expect((await save({ displayName: 'Another name' }, 'display_name')).state).toBe(Watch_State.BROKEN);
    const picked = await save({ source: { block: { ...SOURCE, selector: '#rent' } } }, 'source');
    expect(picked).toMatchObject({
      state: Watch_State.ACTIVE,
      health: {
        lastCheckTime: lost.health?.lastCheckTime,
        lastOutcome: WatchHealth_Outcome.UNSPECIFIED,
        lastFailure: FailureReason.UNSPECIFIED,
        consecutiveFailureCount: 0,
      },
    });
    expect(picked.health?.failureStartTime).toBeUndefined();
  });
});

describe('a date', () => {
  it('is told when it is earlier than before, not when it is later', async () => {
    const parts = (text: string): FakeParts => ({ block: { selector: PRICE, text, kind: 'date' } });
    serve(rent('9 March 2027'), parts('9 March 2027'));
    await watchOf('date', { trigger: { date: { earlier: true } } });
    await settled('date');
    serve(rent('20 March 2027'), parts('20 March 2027'));
    await next('date');
    expect((await changes('date'))[0]).toMatchObject({
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.TRIGGER_NOT_MET,
      previousValue: '2027-03-09',
      currentValue: '2027-03-20',
    });
    serve(rent('2 January 2027'), parts('2 January 2027'));
    await next('date');
    await next('date');
    expect((await changes('date'))[0]).toMatchObject({
      state: Change_State.CONFIRMED,
      triggerKind: Change_TriggerKind.DATE,
      summary: '日期提前了',
      previousValue: '2027-03-20',
      currentValue: '2027-01-02',
    });
  });
});

describe('a picture', () => {
  const PICTURE = {
    source: {
      block: {
        kind: BlockSource_Kind.PICTURE,
        fingerprint: JSON.stringify(printOf('picture', 'Poster', '', 'FIGURE')),
        selector: '#poster',
      },
    },
    trigger: { picture: { minChangedPercent: 5 } },
  };
  const poster = (shade: number, moving = 0): FakeParts => ({
    block: { selector: '#poster', text: '', kind: 'picture' },
    shade,
    moving,
  });

  it('is told when enough of it differs in two looks a minute apart', async () => {
    serve(rent('1'), poster(10));
    await watchOf('poster', PICTURE);
    expect(await next('poster')).toEqual(BY_BROWSER);
    serve(rent('2'), poster(13));
    expect(await next('poster')).toEqual(BY_BROWSER);
    expect(await changes('poster')).toEqual([]);
    serve(rent('2'), poster(40));
    await next('poster');
    expect(await next('poster')).toEqual(BY_BROWSER);
    const [change, ...others] = await changes('poster');
    expect(others).toEqual([]);
    expect(change).toMatchObject({
      state: Change_State.CONFIRMED,
      triggerKind: Change_TriggerKind.PICTURE,
      summary: '画面变了（约 30%）',
      diffLines: [],
    });
    expect(await next('poster')).toEqual(BY_BROWSER);
    expect(await changes('poster')).toHaveLength(1);
  });

  it('reports a picture with no comparable area as self-changing and can compare the next still picture', async () => {
    serve(rent('1'), poster(10));
    await watchOf('film', PICTURE);
    await next('film');
    serve(rent('2'), poster(10, 100));
    await next('film');
    expect((await changes('film'))[0]).toMatchObject({
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.SELF_CHANGING,
    });
    expect((await watchRow(h, 'film'))['last_outcome']).not.toBe('unchanged');
    expect(await confirmed('film')).toEqual([]);
    serve(rent('3'), poster(50));
    clock += DAY;
    await next('film');
    await next('film');
    expect((await changes('film'))[0]?.state).toBe(Change_State.CONFIRMED);
  });

  it('that goes back a minute later is not told, nor one that is another one every time', async () => {
    serve(rent('1'), poster(10));
    await watchOf('slides', PICTURE);
    await next('slides');
    serve(rent('1'), poster(40));
    await next('slides');
    serve(rent('1'), poster(10));
    await next('slides');
    expect((await changes('slides'))[0]).toMatchObject({
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.FLICKER,
    });
    for (const shade of [30, 50, 70, 90]) {
      serve(rent('1'), poster(shade));
      await next('slides');
    }
    const all = await changes('slides');
    expect(all.filter((change) => change.state === Change_State.CONFIRMED)).toEqual([]);
    expect(all.some((change) => change.suppressionReason === Change_SuppressionReason.SELF_CHANGING)).toBe(true);
  });
});

describe('CapturePage', () => {
  const at = (
    index: number,
    kind: BlockKind,
    label: string,
    text: string,
    more: Partial<PageBlock> = {},
  ): PageBlock => ({
    rect: [40, 40 * index, 200, 24],
    parent: null,
    kind,
    text,
    selector: `#b${String(index)}`,
    print: printOf(kind, label, text),
    ...more,
  });
  const blocks = [
    at(0, 'text', '', 'Flats'),
    at(1, 'number', 'Rent', '3,900 yuan'),
    at(2, 'number', '', '12'),
    at(3, 'date', 'Opens', '9 March 2027'),
    at(4, 'picture', 'Poster', ''),
  ];

  it('answers the picture and every block with what a watch of it needs, once per quarter of an hour', async () => {
    serve(rent('3,900 yuan'), { ...price('3,900 yuan'), blocks });
    clock += DAY;
    await h.clock(clock);
    const calls = h.browser.calls.length;
    const answer = await h.api.capturePage({ uri: URL_ });
    expect(answer.failure).toBe(FailureReason.UNSPECIFIED);
    expect(answer).toMatchObject({ title: 'P', width: 1280, height: 900, truncated: false });
    expect(atob(answer.jpegBase64)).toHaveLength(5);
    expect(answer.blocks.map((block) => block.source?.kind)).toEqual([
      BlockSource_Kind.TEXT,
      BlockSource_Kind.NUMBER,
      BlockSource_Kind.NUMBER,
      BlockSource_Kind.DATE,
      BlockSource_Kind.PICTURE,
    ]);
    expect(answer.blocks[1]).toMatchObject({ left: 40, top: 40, width: 200, height: 24 });
    expect(answer.likelyBlocks).toEqual([1, 3]);
    expect(answer.fetch).toMatchObject({ httpStatus: 200, cached: false, mimeType: 'text/html' });
    const cached = await h.api.capturePage({ uri: URL_, refresh: true });
    expect(cached.fetch?.cached).toBe(true);
    expect({ ...cached, fetch: null }).toEqual({ ...answer, fetch: null });
    expect(h.browser.calls.length - calls).toBe(1);
    // The block as answered is a watch's source.
    const source = answer.blocks[1]?.source as BlockSource;
    await h.api.createWatch({
      watchId: 'answered',
      requestId: op(),
      watch: { displayName: 'answered', uri: URL_, source: { block: source } },
    });
    expect(await next('answered')).toEqual(BY_BROWSER);
    expect((await health('answered'))?.lastFailure).toBe(FailureReason.UNSPECIFIED);
    // Another app's caller, the owner's assistant say, is told which block it is but not the fingerprint.
    const watches = [
      await privateClient(h).getWatch({ name: 'watches/answered' }),
      ...(await privateClient(h).listWatches({})).watches,
    ];
    for (const { source: seen } of watches) expect(seen?.block).toEqual({ ...source, fingerprint: '' });
    expect((await h.api.getWatch({ name: 'watches/answered' })).source?.block?.fingerprint).toBe(source.fingerprint);
  });

  it('says where the block of a watch is now, for that watch only', async () => {
    serve(rent('3,900 yuan'), { ...price('3,900 yuan'), blocks, found: [1], how: 'matched' });
    await watchOf('where');
    clock += HOUR;
    await h.clock(clock);
    const found = await h.api.capturePage({ uri: URL_, watch: 'watches/where', refresh: true });
    expect(found).toMatchObject({ foundBlocks: [1], blockFound: true });
    expect(await h.api.capturePage({ uri: URL_, watch: 'watches/where' })).toMatchObject({ foundBlocks: [1] });
    expect(await h.api.capturePage({ uri: URL_ })).toMatchObject({ foundBlocks: [], blockFound: false });
    clock += HOUR;
    await h.clock(clock);
    serve(rent('3,900 yuan'), { blocks, found: [1, 2], how: 'ask' });
    const unsure = await h.api.capturePage({ uri: URL_, watch: 'watches/where', refresh: true });
    expect(unsure).toMatchObject({ foundBlocks: [1, 2], blockFound: false });
  });

  it('gives an answer that is no page to the preview, without another request', async () => {
    const url = 'https://feed.example.com/new.json';
    const body = JSON.stringify({ items: [{ title: 'One' }, { title: 'Two' }] });
    h.browser.pages.set(url, body);
    h.browser.parts.set(url, { type: 'application/json' });
    clock += DAY;
    await h.clock(clock);
    const answer = await h.api.capturePage({ uri: url });
    expect(answer.failure).toBe(FailureReason.WRONG_CONTENT_TYPE);
    expect(answer.fetch?.mimeType).toBe('application/json');
    expect(answer.jpegBase64).toBe('');
    const read = await h.api.previewWatch({
      watch: {
        displayName: 'json',
        uri: url,
        source: { json: { path: '$.items[*].title' } },
      },
    });
    expect(read.failure).toBe(FailureReason.UNSPECIFIED);
    expect(read.fetch?.cached).toBe(true);
    expect(read.extractedLines).toEqual(['One', 'Two']);
    expect(h.sites.requestsTo(url)).toEqual([]);
    expect((await h.api.capturePage({ uri: url })).fetch?.cached).toBe(true);
  });

  it('says that a file is no page, and what it is', async () => {
    const url = 'https://files.example.com/timetable.pdf';
    h.browser.pages.set(url, '');
    h.browser.parts.set(url, { type: 'application/pdf', saved: true });
    clock += DAY;
    await h.clock(clock);
    const answer = await h.api.capturePage({ uri: url });
    expect(answer.failure).toBe(FailureReason.WRONG_CONTENT_TYPE);
    expect(answer.fetch).toMatchObject({ httpStatus: 200, mimeType: 'application/pdf', finalUri: url });
    // An aborted navigation to a page is still one that failed.
    h.browser.parts.set(url, { saved: true });
    clock += DAY;
    await h.clock(clock);
    expect((await h.api.capturePage({ uri: url })).failure).toBe(FailureReason.NETWORK_ERROR);
  });

  it('keeps every rule of a check: robots.txt, addresses, and nothing of a block is previewed', async () => {
    clock += DAY;
    await h.clock(clock);
    h.sites.robots('https://closed.example.com', { body: 'User-agent: *\nDisallow: /' });
    const calls = h.browser.calls.length;
    const closed = await h.api.capturePage({ uri: 'https://closed.example.com/' });
    expect(closed.failure).toBe(FailureReason.ROBOTS_DISALLOWED);
    expect(closed.fetch?.robotsAllowed).toBe(false);
    expect(h.browser.calls).toHaveLength(calls);
    expect(reasonOf(await rejection(h.api.capturePage({ uri: 'https://127.0.0.1/' })))).toBe('INVALID_URI');
    const preview = h.api.previewWatch({
      watch: { displayName: 'x', uri: URL_, source: { block: SOURCE } },
    });
    expect(reasonOf(await rejection(preview))).toBe('INVALID_SOURCE');
  });
});
