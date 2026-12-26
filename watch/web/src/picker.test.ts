/** The picker's rules (picker/) and its page (`/new`), against the fake owner API. Synthetic data only. */
import { beforeEach, vi } from 'vitest';
import { kitTrigger } from '@ziyixi/ui-dom/testing';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_TriggerKind } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { SnapshotImageSchema, SnapshotSchema } from '@ziyixi/proto/watch/ui/v1/snapshot_pb';
import {
  BlockSource_Kind,
  FailureReason,
  TriggerSchema,
  Watch_NotifyPolicy,
  WatchHealth_Outcome,
  WatchHealthSchema,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { CapturePageResponseSchema, type CapturePageResponse } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  conditionOf,
  conditionText,
  missing,
  numberIn,
  triggerOf,
  WHENS,
  type Condition,
} from './picker/conditions.ts';
import {
  glassOf,
  hit,
  larger,
  placing,
  shotOf,
  spring,
  stay,
  type Edge,
  type Edges,
  type Kind,
} from './picker/geometry.ts';
import { kindsOf, maskOf, narrowed, pickInit, pickOf, widened } from './picker/picks.ts';
import { button, buttons, change, FakeServer, mount, NOW, settle, until, watch } from './test/fakeServer.ts';

/** jsdom has no layout: nothing is ever resized, all is in view, there is nothing to scroll, and nobody wants motion. */
beforeEach(() => {
  class NeverResized {
    observe = (): void => undefined;
    disconnect = (): void => undefined;
  }
  class AlwaysSeen {
    disconnect = (): void => undefined;
    private readonly tell: (entries: readonly { readonly isIntersecting: boolean }[]) => void;
    constructor(tell: AlwaysSeen['tell']) {
      this.tell = tell;
    }
    observe(): void {
      queueMicrotask(() => this.tell([{ isIntersecting: true }]));
    }
  }
  vi.stubGlobal('ResizeObserver', NeverResized);
  vi.stubGlobal('IntersectionObserver', AlwaysSeen);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('prefers-reduced-motion') }));
  Element.prototype.scrollTo = () => undefined;
  Element.prototype.scrollIntoView = () => undefined;
});

const { NUMBER, DATE, TEXT, PICTURE } = BlockSource_Kind;
type Place = readonly [left: number, top: number, width: number, height: number];

const block = (
  [left, top, width, height]: Place,
  kind: BlockSource_Kind,
  [title, text]: readonly [string, string],
  parent?: number,
) => ({
  ...{ left, top, width, height, title },
  ...(parent === undefined ? {} : { parent }),
  source: { kind, text, fingerprint: `mark of ${text}`, selector: `#${title}` },
});

/** A page with a list of flats: the page's frame, a row with a price and a date, and a photo. */
const PAGE: MessageInitShape<typeof CapturePageResponseSchema> = {
  fetch: { httpStatus: 200, robotsAllowed: true, fetchTime: timestampFromMs(NOW - 60_000) },
  title: 'Flats',
  jpegBase64: '/9j/',
  width: 1280,
  height: 900,
  blocks: [
    block([0, 0, 1280, 880], TEXT, ['Flats', 'Flats']),
    block([100, 100, 600, 80], TEXT, ['Lowest rent', 'Lowest rent 3,900 yuan 2027-01-10'], 0),
    block([120, 120, 120, 30], NUMBER, ['Lowest rent', '3,900 yuan'], 1),
    block([400, 120, 160, 30], DATE, ['Next viewing', '2027-01-10'], 1),
    block([100, 300, 300, 200], PICTURE, ['Elm Road', ''], 0),
  ],
  likelyBlocks: [2, 3],
};
const [ROW, RENT, VIEWING] = [1, 2, 3];
const page = (more: MessageInitShape<typeof CapturePageResponseSchema> = {}): CapturePageResponse =>
  create(CapturePageResponseSchema, { ...PAGE, ...more } as MessageInitShape<typeof CapturePageResponseSchema>);
const SHOT = shotOf(page());

describe('where the glass goes', () => {
  it('is over the smallest block at the pointer, and never over what is most of the page', () => {
    expect(hit(SHOT, [130, 130])).toBe(RENT);
    expect(hit(SHOT, [300, 130])).toBe(ROW);
    expect(hit(SHOT, [900, 700])).toBe(-1);
    expect(larger(SHOT, RENT)).toBe(ROW);
    expect(larger(SHOT, ROW)).toBe(-1);
  });

  it('stays while the pointer leaves the letters but not the glass, and goes to a block beside at once', () => {
    expect(stay(SHOT, RENT, ROW, [245, 135])).toBe(RENT);
    expect(stay(SHOT, RENT, -1, [245, 135])).toBe(RENT);
    expect(stay(SHOT, RENT, ROW, [300, 135])).toBe(ROW);
    expect(stay(SHOT, RENT, VIEWING, [410, 130])).toBe(VIEWING);
    expect(stay(SHOT, ROW, RENT, [130, 130])).toBe(RENT);
  });

  it('is large enough for a finger, and on the page', () => {
    const tiny = shotOf(page({ blocks: [block([0, 0, 10, 10], TEXT, ['x', 'x'])] }));
    const [left, top, right, bottom] = glassOf(tiny, 0);
    expect([left, top]).toEqual([3, 3]);
    expect([right, bottom]).toEqual([33, 26]);
    const [l, t, r, b] = glassOf(SHOT, RENT);
    expect([r - l, b - t]).toEqual([158, 58]);
  });

  it('gets there and rests; the edges in front are ahead on the way', () => {
    const from = glassOf(SHOT, RENT);
    const to = glassOf(SHOT, VIEWING);
    let edges: Edge[] = from.map((at) => ({ at, speed: 0 }));
    edges = spring(edges, to, 0.016);
    for (let frame = 0; frame < 3; frame += 1) edges = spring(edges, to, 0.016);
    const way = (index: 0 | 2) => ((edges[index]?.at ?? 0) - from[index]) / (to[index] - from[index]);
    expect(way(2)).toBeGreaterThan(way(0));
    for (let frame = 0; frame < 120; frame += 1) edges = spring(edges, to, 0.016);
    expect(edges.map(({ at }) => at)).toEqual([...to] satisfies number[]);
    expect(edges.every(({ speed }) => speed === 0)).toBe(true);
  });

  it('a crop shows the block in the middle and never past the page', () => {
    const corner: Edges = [0, 0, 100, 40];
    const box = { left: corner[0], top: corner[1], width: corner[2], height: corner[3] };
    expect(placing(SHOT, box, [300, 120], { room: 30, most: 1 })).toEqual({ scale: 1, x: 0, y: 0 });
    const middle = placing(SHOT, { left: 600, top: 400, width: 80, height: 40 }, [300, 120], { room: 30, most: 1 });
    expect(middle).toEqual({ scale: 1, x: -490, y: -360 });
  });
});

describe('when to tell', () => {
  const told = (condition: Condition, text = '3,900 yuan') => {
    const trigger = triggerOf(condition, text);
    return trigger === undefined ? undefined : create(TriggerSchema, trigger);
  };

  it('every condition comes back from the trigger it is stored as', () => {
    const args: Readonly<Record<string, string>> = {
      reach: '3000',
      before: '2027-01-05',
      appears: 'let',
      gone: 'free',
    };
    for (const kind of ['number', 'date', 'text', 'picture'] satisfies Kind[])
      for (const [when, words] of WHENS[kind]) {
        const condition = { kind, when, arg: args[when] ?? '' };
        expect(conditionOf(kind, told(condition))).toEqual(condition);
        expect(conditionText(condition)).toContain(words);
      }
  });

  it('a number to reach is above or below the one of now', () => {
    const at = (arg: string) => told({ kind: 'number', when: 'reach', arg })?.number;
    expect(at('4,200')).toMatchObject({ upperThreshold: 4200 });
    expect(at('4,200')?.lowerThreshold).toBeUndefined();
    expect(at('3500.5')).toMatchObject({ lowerThreshold: 3500.5 });
  });

  it('a number is read as the Worker reads it', () => {
    const numbers = { '12,50 €': 12.5, '1,5': 1.5, '−3.5 %': -3.5, '¥1,299.00': 1299, '３，９００ yuan': 3900 };
    for (const [words, value] of Object.entries(numbers)) expect(numberIn(words)).toBe(value);
    expect(numberIn('soon')).toBeNull();
    expect(told({ kind: 'number', when: 'reach', arg: '15' }, '12,50 €')?.number).toMatchObject({ upperThreshold: 15 });
  });

  it('a condition kept as it is stored stays out of the save, whatever the number is now', () => {
    const stored = conditionOf('number', create(TriggerSchema, { number: { lowerThreshold: 3000 } }));
    for (const now of ['2,800 yuan', '3,000 yuan'])
      for (const arg of ['3000', '3,000']) {
        expect(triggerOf({ ...stored, arg }, now, stored)).toBeUndefined();
        expect(missing({ ...stored, arg }, now, stored)).toBeNull();
      }
    expect(triggerOf({ ...stored, arg: '2500' }, '2,800 yuan', stored)).toEqual({ number: { lowerThreshold: 2500 } });
    expect(triggerOf({ kind: 'text', when: 'any', arg: '' }, '', conditionOf('picture', undefined))).toBeDefined();
  });

  it('says what is missing', () => {
    const of = (when: Condition['when'], arg: string) => missing({ kind: 'number', when, arg }, '3,900 yuan');
    expect(of('any', '')).toBeNull();
    expect(of('reach', 'soon')).toBe('填一个数字');
    expect(of('reach', '3900')).toBe('现在就是这个数，换一个');
    expect(of('reach', '3000')).toBeNull();
    expect(of('before', '')).toBe('选一天');
    expect(of('gone', '  ')).toBe('填一个词');
  });

  it('a stored condition without words here is kept as it is', () => {
    const stored = create(TriggerSchema, { number: { changePercent: 10 } });
    const condition = conditionOf('number', stored);
    expect(condition.when).toBeNull();
    expect(triggerOf(condition, '1')).toBeUndefined();
    expect(conditionText(condition)).toBe('按原来的条件');
    expect(conditionOf('picture', create(TriggerSchema, { anyChange: {} })).when).toBe('slight');
    // 变了就说 would hide the floors that the assistant set.
    for (const floor of [{ minChangedLines: 5 }, { minChangedPercent: 20 }])
      expect(conditionOf('text', create(TriggerSchema, { anyChange: floor })).when).toBeNull();
    expect(conditionOf('text', create(TriggerSchema, { anyChange: { minChangedLines: 1 } })).when).toBe('any');
  });
});

describe('a picked block', () => {
  it('made larger is still the number it was, while that comes first in the larger one', () => {
    const rent = { ...pickOf(SHOT, RENT), condition: { kind: 'number', when: 'down', arg: '' } } as const;
    const row = widened(SHOT, rent);
    if (row === null) throw new Error('no larger block');
    expect(row).toMatchObject({ index: ROW, condition: { kind: 'number', when: 'down' }, inner: [RENT] });
    expect(kindsOf(SHOT, row)).toEqual(['number', 'text', 'picture']);
    expect(widened(SHOT, row)).toBeNull();
    expect(narrowed(SHOT, row)).toMatchObject({ index: RENT, condition: { when: 'down' }, inner: [] });
    // The date is not the first number of the row, so a watch of the row would not read it.
    const viewing = widened(SHOT, pickOf(SHOT, VIEWING));
    expect(viewing?.condition.kind).toBe('text');
  });

  it('is named after its label, or after its page when its own words are all there is', () => {
    const nameOf = (title: string, own: readonly [string, string], taken: readonly string[] = []) =>
      pickOf(shotOf(page({ title, blocks: [block([0, 0, 90, 30], TEXT, own)] })), 0, taken).name;
    expect(nameOf('Get Python | Python.org', ['Lowest rent', '3,900 yuan'])).toBe('Lowest rent');
    expect(nameOf('Get Python | Python.org', ['Download', 'Download Python 3.15.3'])).toBe('Get Python');
    expect(nameOf('Cloud Status', ['No major incidents', 'No major incidents. All is well'])).toBe('Cloud Status');
    expect(nameOf('Cloud Status', ['No major incidents', 'No major incidents.'], ['Cloud Status'])).toBe(
      'No major incidents',
    );
    expect(nameOf('半山公寓_租房', ['', '有房'])).toBe('半山公寓');
    expect(nameOf('Resource Center for Every Interest Rate', ['', 'x'])).toBe('Resource Center for');
    expect(nameOf('', ['Download', 'Download 3'])).toBe('Download');
    expect(nameOf('Kettle 1.7L, steel | Shop', ['', 'x'])).toBe('Kettle 1.7L steel');
  });

  it('becomes the source as it came, watched as what the owner chose', () => {
    const init = pickInit(SHOT, { ...pickOf(SHOT, RENT), condition: { kind: 'picture', when: 'clear', arg: '' } });
    expect(init.source).toMatchObject({ block: { kind: PICTURE, fingerprint: 'mark of 3,900 yuan' } });
    expect(init.trigger).toEqual({ picture: { minChangedPercent: 5 } });
    expect(maskOf(init)).toEqual(['display_name', 'source', 'trigger', 'etag']);
  });
});

/** Opens `/new` with a page in the box and presses 打开网页. */
async function opened(server: FakeServer): Promise<HTMLElement> {
  const root = await mount(server, `/new#u=${encodeURIComponent('https://flats.example.com/list')}`);
  button(root, '打开网页').click();
  await until(() => root.querySelector('.glass, .warn') !== null);
  return root;
}

/** Clicks the page's picture at a point of the page (jsdom has no layout: one pixel is one pixel). */
function clickPage(root: HTMLElement, clientX: number, clientY: number): void {
  root.querySelector('.glass')?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX, clientY }));
}

const toasted = (words: string) => (document.getElementById('toast')?.textContent ?? '').includes(words);
const text = (root: ParentNode) => root.textContent ?? '';
const named = (root: ParentNode) => root.querySelector<HTMLInputElement>('.pick-card input[aria-label="名字"]');
const creates = (server: FakeServer) =>
  server.mutations('/api/v1/watches').map(({ path, body }) => ({ id: path.split('request_id=')[1], body }));

describe('picking on a page (/new)', () => {
  it('opens nothing until 打开网页 is pressed, and the shared address leaves the address bar', async () => {
    const server = new FakeServer();
    const root = await mount(server, `/new#u=${encodeURIComponent('https://flats.example.com/list?id=1')}`);
    for (let i = 0; i < 20; i += 1) await settle();
    expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe(
      'https://flats.example.com/list?id=1',
    );
    expect(root.querySelector('.shared strong')?.textContent).toBe('flats.example.com');
    expect(server.mutations()).toEqual([]);
    expect(window.location.href).not.toContain('flats');
  });

  it('opens an address without encryption only while it is one', async () => {
    const server = new FakeServer();
    const asked: unknown[] = [];
    server.capture = (request) => {
      asked.push([request.uri, request.fetchPolicy?.allowHttp]);
      return page();
    };
    const root = await mount(server, `/new#u=${encodeURIComponent('http://flats.example.com/')}`);
    root.querySelector<HTMLElement>('.pick-address [role="checkbox"], .pick-address input[type="checkbox"]')?.click();
    button(root, '打开网页').click();
    await until(() => asked.length === 1 && !button(root, '打开网页').disabled);
    const uri = root.querySelector<HTMLInputElement>('input[type="url"]');
    if (!uri) throw new Error('no address');
    uri.value = 'https://flats.example.com/';
    uri.dispatchEvent(new Event('input'));
    button(root, '打开网页').click();
    await until(() => asked.length === 2);
    expect(asked).toEqual([
      ['http://flats.example.com/', true],
      ['https://flats.example.com/', false],
    ]);
  });

  it('keeps 盯它 in the part of the picture that is seen, on a phone too', async () => {
    const server = new FakeServer();
    server.capture = () => page();
    const root = await opened(server);
    const [view, glass, tag] = ['.pick-view', '.glass', '.glass-tag'].map((each) => root.querySelector(each));
    if (!(view instanceof HTMLElement) || !glass || !(tag instanceof HTMLElement)) throw new Error('no picture');
    Object.defineProperties(view, { clientWidth: { value: 360 }, clientHeight: { value: 400 } });
    Object.defineProperty(glass, 'clientWidth', { value: 1280 });
    Object.defineProperties(tag, { offsetWidth: { value: 200 }, offsetHeight: { value: 36 } });
    const place = () => /translate\((.+)px, (.+)px\)/.exec(tag.style.transform)?.slice(1).map(Number);
    // The row is from 100 to 700 across: its middle is past the view.
    clickPage(root, 110, 170);
    await until(() => place() !== undefined);
    expect(place()).toEqual([154, expect.any(Number)]);
    view.scrollLeft = 500;
    view.scrollTop = 200;
    view.dispatchEvent(new Event('scroll'));
    expect(place()).toEqual([506, 206]);
  });

  it('makes a watch of each picked block, with its own condition', async () => {
    const server = new FakeServer();
    server.capture = () => page();
    const root = await opened(server);
    expect(text(root)).toContain('这一页里像是会变的');
    expect(button(root, '开始盯').disabled).toBe(true);
    clickPage(root, 130, 130);
    expect(named(root)?.value).toBe('Lowest rent');
    button(root, '变小了').click();
    const slow = [...root.querySelectorAll<HTMLElement>('.pick-foot .pick-note')];
    expect(slow.map(({ hidden, textContent }) => [hidden, textContent])).toEqual([[true, '画面最快每 6 小时看一次。']]);
    clickPage(root, 200, 400);
    expect(slow[0]?.hidden).toBe(false);
    expect(root.querySelectorAll('.glass-pin')).toHaveLength(2);
    expect(text(root)).toContain('数字，变小了');
    button(root, '明显变了').click();
    button(root, '每天').click();
    expect(slow[0]?.hidden).toBe(true);
    button(root, '放进任务').click();
    button(root, '开始盯这 2 块').click();
    await until(() => window.location.pathname === '/watches');
    expect(creates(server).map(({ body }) => body)).toMatchObject([
      {
        display_name: 'Lowest rent',
        uri: 'https://flats.example.com/list',
        source: { block: { kind: 'number', fingerprint: 'mark of 3,900 yuan', text: '3,900 yuan' } },
        trigger: { number: { direction: 'down' } },
        check_interval_minutes: 1440,
        notify_policy: 'digest',
      },
      { display_name: 'Elm Road', trigger: { picture: { min_changed_percent: 5 } } },
    ]);
  });

  it('a block picked twice is one watch, one not finished is not saved, and one taken off is gone', async () => {
    const server = new FakeServer();
    server.capture = () => page();
    const root = await opened(server);
    clickPage(root, 130, 130);
    clickPage(root, 130, 130);
    expect(root.querySelectorAll('.glass-pin')).toHaveLength(1);
    button(root, '到某个数').click();
    button(root, '开始盯').click();
    expect(toasted('还差一步：填一个数字')).toBe(true);
    expect(creates(server)).toEqual([]);
    root.querySelector<HTMLButtonElement>('button[aria-label="不盯这一块"]')?.click();
    expect(root.querySelectorAll('.glass-pin')).toHaveLength(0);
    expect(button(root, '开始盯').disabled).toBe(true);
  });

  it('a watch whose answer was lost is asked for again with the same request, and made once', async () => {
    const server = new FakeServer();
    server.capture = () => page();
    const root = await opened(server);
    clickPage(root, 410, 130);
    server.loseNextResponse = '/api/v1/watches';
    button(root, '开始盯').click();
    await until(() => window.location.pathname.startsWith('/watches/w'));
    const sent = creates(server);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.id).toBe(sent[1]?.id);
    expect(server.watches.size).toBe(1);
  });

  it('says why there is no picture, and offers the page of whole pages with the address and its kind in it', async () => {
    const server = new FakeServer();
    const fetch = { httpStatus: 200, mimeType: 'application/rss+xml' };
    server.capture = () => page({ failure: FailureReason.WRONG_CONTENT_TYPE, jpegBase64: '', blocks: [], fetch });
    const root = await opened(server);
    expect(text(root)).toContain('不是网页，是一份数据');
    button(root, '当成数据来盯').click();
    await until(() => window.location.pathname === '/new/whole');
    expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('https://flats.example.com/list');
    expect(kitTrigger(root, '数据来源').textContent).toContain('订阅源');
    expect(window.location.hash).toBe('');
  });

  it('says that a file is no page, and offers no way that reads it either', async () => {
    for (const mimeType of ['application/pdf', 'text/calendar', 'text/csv']) {
      const server = new FakeServer();
      const fetch = { httpStatus: 200, mimeType };
      server.capture = () => page({ failure: FailureReason.WRONG_CONTENT_TYPE, jpegBase64: '', blocks: [], fetch });
      const root = await opened(server);
      expect(text(root)).toContain('不是网页，是一个文件');
      expect(root.querySelectorAll('.pick-refusal button')).toHaveLength(0);
    }
  });

  it('opens an address typed without https:// as one with it', async () => {
    const server = new FakeServer();
    const asked: string[] = [];
    server.capture = ({ uri }) => {
      asked.push(uri);
      return page();
    };
    const root = await mount(server, '/new');
    const uri = root.querySelector<HTMLInputElement>('input[type="url"]');
    if (!uri) throw new Error('no address');
    uri.value = 'flats.example.com/list';
    button(root, '打开网页').click();
    await until(() => asked.length === 1);
    expect([asked, uri.value]).toEqual([['https://flats.example.com/list'], 'https://flats.example.com/list']);
  });
});

describe('重新拍', () => {
  /** A page whose picture may be taken again, with the rent picked and named; `later` answers every picture after it. */
  async function picked(later: (server: FakeServer) => CapturePageResponse, confirm = true) {
    const server = new FakeServer();
    const fetch = { httpStatus: 200, robotsAllowed: true, nextFetchTime: timestampFromMs(NOW - 60_000) };
    const shots: boolean[] = [];
    server.capture = ({ refresh }) => {
      shots.push(refresh);
      return shots.length > 1 ? later(server) : page({ fetch });
    };
    const asked: string[] = [];
    const root = await mount(server, `/new#u=${encodeURIComponent(FLAT.uri)}`, undefined, undefined, (question) => {
      asked.push(question.body ?? '');
      return Promise.resolve(confirm);
    });
    button(root, '打开网页').click();
    await until(() => root.querySelector('.glass') !== null);
    clickPage(root, 130, 130);
    const name = named(root);
    if (!name) throw new Error('nothing picked');
    name.value = 'Lowest';
    name.dispatchEvent(new Event('input'));
    button(root, '每天').click();
    button(root, '放进任务').click();
    button(root, '重新拍').click();
    return { root, server, shots, asked };
  }

  it('that does not work leaves the picture and what was picked', async () => {
    const late = () => page({ failure: FailureReason.TIMEOUT, jpegBase64: '', blocks: [] });
    const { root, server, shots } = await picked(late);
    await until(() => toasted('网页太慢'));
    expect([shots, named(root)?.value]).toEqual([[false, true], 'Lowest']);
    server.loseNextResponse = 'watches:capture';
    button(root, '重新拍').click();
    await until(() => toasted('网络异常'));
    expect(named(root)?.value).toBe('Lowest');
  });

  it('that ends after another address was opened, or the page was left, changes and says nothing', async () => {
    document.getElementById('toast')?.replaceChildren();
    const held: { answer?: () => void; drop?: () => void } = {};
    const late = (server: FakeServer) => {
      server.slow = () =>
        new Promise((resolve, reject) => {
          Object.assign(held, { answer: resolve, drop: () => reject(new TypeError('dropped')) });
        });
      return page({ failure: FailureReason.TIMEOUT, jpegBase64: '', blocks: [] });
    };
    const other = await picked(late);
    await until(() => held.answer !== undefined);
    Object.assign(other.server, { slow: () => Promise.resolve(), capture: () => page({ title: 'Another page' }) });
    button(other.root, '打开网页').click();
    await until(() => text(other.root).includes('Another page'));
    held.answer?.();
    await settle();
    expect([text(other.root).includes('Another page'), named(other.root)]).toEqual([true, null]);
    Object.assign(held, { drop: undefined });
    const left = await picked(late);
    await until(() => held.drop !== undefined);
    button(left.root, '盯整页、订阅或数据接口').click();
    await until(() => window.location.pathname === '/new/whole');
    held.drop?.();
    await settle();
    expect([toasted('网页太慢'), toasted('网络异常')]).toEqual([false, false]);
  });

  it('asks before it drops what was picked, and only then', async () => {
    const kept = await picked(() => page(), false);
    await until(() => kept.asked.length === 1);
    expect(kept.asked[0]).toContain('选好的 1 块');
    expect([kept.shots.length, named(kept.root)?.value]).toEqual([1, 'Lowest']);
    button(kept.root, '打开网页').click();
    await until(() => kept.asked.length === 2 && !button(kept.root, '打开网页').disabled);
    expect([kept.shots.length, named(kept.root)?.value]).toEqual([1, 'Lowest']);
    const again = await picked(() => page({ fetch: { httpStatus: 200 } }));
    await until(() => again.shots.length === 2 && named(again.root) === null);
    expect(button(again.root, '每天').getAttribute('aria-pressed')).toBe('true');
    expect(button(again.root, '放进任务').getAttribute('aria-pressed')).toBe('true');
    button(again.root, '重新拍').click();
    await until(() => again.shots.length === 3);
    expect(again.asked).toHaveLength(1);
  });
});

const FLAT = {
  displayName: 'My flat',
  uri: 'https://flats.example.com/list',
  source: { block: { kind: NUMBER, fingerprint: 'mark of old', selector: '#old', text: '4,100 yuan' } },
  trigger: { number: { direction: 2 } },
  checkIntervalMinutes: 60,
  notifyPolicy: Watch_NotifyPolicy.DIGEST,
  latestSnapshot: 'watches/flat/snapshots/s1',
} as const;

describe('a watch of a picked block', () => {
  it('is picked again where the page still has it, and keeps its name, condition and what was not touched', async () => {
    const lost = create(WatchHealthSchema, { lastFailure: FailureReason.BLOCK_LOST });
    const server = new FakeServer([watch('flat', { ...FLAT, health: lost })]);
    server.capture = ({ watch: name }) =>
      page(name === 'watches/flat' ? { foundBlocks: [RENT], blockFound: true } : {});
    const root = await mount(server, '/watches/flat');
    button(root, '重新选').click();
    await until(() => named(root) !== null);
    expect(named(root)?.value).toBe('My flat');
    expect(root.querySelector('.pick-card [aria-pressed="true"]')?.textContent).toBe('数字');
    expect(text(root)).not.toContain('像是会变的');
    button(root, '就盯这一块').click();
    await until(() => window.location.pathname === '/watches/flat');
    const [saved] = server.mutations('/watches/flat');
    expect(new URLSearchParams(saved?.path.split('?')[1]).get('update_mask')).toBe(
      'check_interval_minutes,notify_policy,display_name,source,etag',
    );
    expect(server.watches.get('watches/flat')).toMatchObject({
      displayName: 'My flat',
      source: { block: { fingerprint: 'mark of 3,900 yuan' } },
      notifyPolicy: Watch_NotifyPolicy.DIGEST,
    });
  });

  it('that was picked again waits for its first check, and shows by itself what that found', async () => {
    // As the Worker leaves it: what the checks of the lost block found is over.
    const picked = { lastCheckTime: timestampFromMs(NOW - 3_600_000), nextCheckTime: timestampFromMs(NOW) };
    const server = new FakeServer([watch('flat', { ...FLAT, health: create(WatchHealthSchema, picked) })]);
    let check: () => void = () => undefined;
    const wait = () =>
      new Promise<void>((resolve) => {
        check = resolve;
      });
    const root = await mount(server, '/watches/flat', wait);
    await until(() => text(root).includes('正在检查…'));
    expect(text(root)).toContain('换了一块，等下一次检查');
    server.write({
      ...server.existing('watches/flat'),
      health: create(WatchHealthSchema, {
        lastCheckTime: timestampFromMs(NOW),
        nextCheckTime: timestampFromMs(NOW + 3_600_000),
        lastOutcome: WatchHealth_Outcome.UNCHANGED,
      }),
    });
    check();
    await until(() => text(root).includes('检查：无变化') && text(root).includes('立即检查'));
  });

  it('keeps the box of its settings that has the focus when it is read again', async () => {
    const root = await mount(new FakeServer([watch('flat', FLAT)]), '/watches/flat');
    await until(() => root.querySelector('.block-settings input') !== null);
    const box = root.querySelector<HTMLInputElement>('.block-settings input');
    box?.focus();
    button(root, '暂停').click();
    await until(() => buttons(root, '恢复').length === 1);
    expect(document.activeElement === box).toBe(true);
  });

  it('whose page does not open now offers the way back to it, and no second watch', async () => {
    const server = new FakeServer([watch('flat', FLAT)]);
    server.capture = () => page({ failure: FailureReason.TIMEOUT, jpegBase64: '', blocks: [] });
    const root = await mount(server, '/new?watch=flat');
    await until(() => root.querySelector('.pick-refusal') !== null);
    expect(buttons(root, '改成盯整页文字')).toHaveLength(0);
    button(root, '回到这个监视').click();
    await until(() => window.location.pathname === '/watches/flat');
    await until(() => buttons(root, '重新选').length === 1);
    server.loseNextResponse = 'watches:capture';
    button(root, '重新选').click();
    await until(() => text(root).includes('网络异常'));
    button(root, '回到这个监视').click();
    await until(() => window.location.pathname === '/watches/flat');
  });

  it('that is gone meanwhile leaves the way to the others', async () => {
    const root = await mount(new FakeServer([watch('flat', FLAT)]), '/new?watch=gone');
    await until(() => text(root).includes('NOT_FOUND'));
    button(root, '看所有监视').click();
    await until(() => window.location.pathname === '/watches');
  });

  it('offers the likely ones when the page has changed too much to be sure', async () => {
    const server = new FakeServer([watch('flat', FLAT)]);
    server.capture = () => page({ foundBlocks: [RENT, VIEWING], blockFound: false });
    const root = await mount(server, '/new?watch=flat');
    expect(text(root)).toContain('可能是这几块，点一下就接上');
    expect(named(root)).toBeNull();
    root.querySelector<HTMLButtonElement>('.pick-line')?.click();
    expect(named(root)?.value).toBe('My flat');
    clickPage(root, 200, 400);
    expect(root.querySelectorAll('.glass-pin')).toHaveLength(1);
    expect(root.querySelector('.pick-card [aria-label="什么时候说"] [aria-pressed="true"]')?.textContent).toBe(
      '有一点变就说',
    );
  });

  describe('waiting for a number picked again', () => {
    /** The flats and one more rent, away from the glass of the others. */
    const blocks = [...(PAGE.blocks ?? []), block([800, 120, 120, 30], NUMBER, ['Other rent', '2,500 yuan'], 0)];
    const reopened = async (number: { lowerThreshold: number }, sure: boolean) => {
      const server = new FakeServer([watch('flat', { ...FLAT, trigger: { number } })]);
      server.capture = () => page({ blocks, foundBlocks: sure ? [RENT] : [RENT, VIEWING], blockFound: sure });
      const root = await mount(server, '/new?watch=flat');
      const saved = async () => {
        button(root, '就盯这一块').click();
        await until(() => window.location.pathname === '/watches/flat');
        const { upperThreshold: up, lowerThreshold: down } = server.existing('watches/flat').trigger?.number ?? {};
        return { up, down };
      };
      const other = () => clickPage(root, 810, 130);
      return { root, server, saved, other };
    };

    it('keeps its side on its own block, made larger too, and after another block was tried', async () => {
      const own = await reopened({ lowerThreshold: 4000 }, true);
      expect(await own.saved()).toEqual({ down: 4000 });
      const around = await reopened({ lowerThreshold: 4000 }, true);
      button(around.root, '大一点').click();
      expect(await around.saved()).toEqual({ down: 4000 });
      const back = await reopened({ lowerThreshold: 4000 }, true);
      back.other();
      clickPage(back.root, 130, 130);
      expect(await back.saved()).toEqual({ down: 4000 });
    });

    it('takes its side from another block, also where the page was not sure of its own', async () => {
      for (const sure of [true, false]) {
        const { saved, other } = await reopened({ lowerThreshold: 3000 }, sure);
        other();
        expect(await saved()).toEqual({ up: 3000 });
      }
    });

    it('asks for another number when another block says that number now', async () => {
      const { root, server, other } = await reopened({ lowerThreshold: 2500 }, true);
      other();
      button(root, '就盯这一块').click();
      expect(toasted('还差一步：现在就是这个数，换一个')).toBe(true);
      expect(server.mutations('/watches/flat')).toEqual([]);
    });
  });

  it('keeps an edited condition when the page becomes visible with the settings folded', async () => {
    const server = new FakeServer([watch('flat', FLAT)]);
    let now = NOW;
    const root = await mount(server, '/watches/flat', undefined, () => now);
    const settings = root.querySelector<HTMLDetailsElement>('.more-settings')!;
    button(settings, '变大了').click();
    await settle();
    const initial = server.calls.length;
    now += 10 * 60_000;
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    try {
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(settings.isConnected).toBe(true);
      expect(server.calls).toHaveLength(initial);
      button(settings, '保存设置').click();
      await until(() => server.watches.get('watches/flat')?.trigger?.number?.direction === 1);
    } finally {
      visible.mockRestore();
    }
  });

  it('has its own settings: they save what they show, and never its block', async () => {
    const server = new FakeServer([watch('flat', FLAT)]);
    const root = await mount(server, '/watches/flat');
    expect(text(root)).toContain('数字，选的时候是 4,100 yuan');
    const settings = root.querySelector('.more-settings') ?? root;
    expect(text(settings)).not.toContain('抓取方式');
    expect(settings.querySelector<HTMLElement>('.pick-note')?.hidden).toBe(true);
    button(settings, '变大了').click();
    button(settings, '保存设置').click();
    await until(() => toasted('已保存'));
    const stored = server.watches.get('watches/flat');
    expect(stored?.trigger?.number?.direction).toBe(1);
    expect(stored?.source?.block?.fingerprint).toBe('mark of old');
    expect(stored?.notifyPolicy).toBe(Watch_NotifyPolicy.DIGEST);
  });

  it('keeps waiting for a fall below its number when only its name is saved after the fall', async () => {
    const trigger = { number: { lowerThreshold: 4000 } };
    const server = new FakeServer([watch('flat', { ...FLAT, trigger })]);
    const name = FLAT.latestSnapshot;
    for (const markdown of ['3,900 yuan', '4,000 yuan']) {
      server.snapshots.set(name, create(SnapshotSchema, { name, contentAvailable: true, markdown }));
      const root = await mount(server, '/watches/flat');
      const settings = root.querySelector('.more-settings') ?? root;
      const input = settings.querySelector<HTMLInputElement>('input[maxlength="80"]');
      if (input === null) throw new Error('no name');
      input.value = `Rent at ${markdown}`;
      button(settings, '保存设置').click();
      await until(() => server.watches.get('watches/flat')?.displayName === input.value);
      const kept = server.watches.get('watches/flat')?.trigger?.number;
      expect(kept).toMatchObject({ lowerThreshold: 4000 });
      expect(kept?.upperThreshold).toBeUndefined();
    }
  });

  it('lists the lines it ignores, and takes one back without losing what is typed', async () => {
    const normalize = { ignoredLines: ['Visitors 121', 'Visitors 122'] };
    const server = new FakeServer([watch('flat', { ...FLAT, normalize })]);
    const root = await mount(server, '/watches/flat');
    const settings = root.querySelector('.more-settings') ?? root;
    const input = settings.querySelector<HTMLInputElement>('input[maxlength="80"]');
    if (input === null) throw new Error('no name');
    input.value = 'typed here';
    input.dispatchEvent(new Event('input'));
    const lines = () => [...settings.querySelectorAll('ul.ignored .text')].map((line) => line.textContent);
    expect(lines()).toEqual(normalize.ignoredLines);
    button(settings, '取消忽略').click();
    await until(() => lines().length === 1);
    expect(server.watches.get('watches/flat')?.normalize?.ignoredLines).toEqual(['Visitors 122']);
    expect(input.isConnected && input.value).toBe('typed here');
  });

  it('says what it reads now in words, and what it was picked as when there is no reading', async () => {
    const server = new FakeServer([watch('flat', FLAT)]);
    const name = FLAT.latestSnapshot;
    const markdown = '## [3,900 yuan](https://flat.example.com/rent/2)';
    server.snapshots.set(name, create(SnapshotSchema, { name, contentAvailable: true, markdown }));
    const root = await mount(server, '/watches');
    await until(() => root.querySelector('.block-value') !== null);
    expect(root.querySelector('.block-now')?.textContent).toBe('3,900 yuan');
    expect(root.querySelector('.block-now img')).toBeNull();
    const gone = await mount(new FakeServer([watch('flat', FLAT)]), '/watches/flat');
    await until(() => gone.querySelector('.block-value') !== null);
    expect(gone.querySelector('.block-now')?.textContent).toBe('选的时候是4,100 yuan');
  });

  it('of a picture says how often it is looked at when that is less than was chosen', async () => {
    const source = { block: { ...FLAT.source.block, kind: PICTURE } };
    const trigger = { picture: { minChangedPercent: 5 } };
    const root = await mount(new FakeServer([watch('flat', { ...FLAT, source, trigger })]), '/watches/flat');
    const settings = root.querySelector('.more-settings') ?? root;
    const note = settings.querySelector<HTMLElement>('.pick-note');
    expect(note?.hidden).toBe(false);
    button(settings, '每 6 小时').click();
    expect(note?.hidden).toBe(true);
  });

  it('shows a changed picture as its two pictures', async () => {
    const at = { beforeSnapshot: 'watches/flat/snapshots/s0', afterSnapshot: 'watches/flat/snapshots/s1' };
    const server = new FakeServer(
      [watch('flat', { ...FLAT, latestSnapshot: '' })],
      [change('flat', 'c1', { triggerKind: Change_TriggerKind.PICTURE, summary: '画面变了约 18%', ...at })],
    );
    const image = { name: 'watches/flat/snapshots/s1/image', available: true, jpegBase64: '/9j/' };
    server.images.set(image.name, create(SnapshotImageSchema, image));
    const root = await mount(server, '/watches/flat');
    await until(() => root.querySelector('.change-pictures img') !== null);
    const [before, after] = root.querySelectorAll('.change-pictures figure');
    expect(before?.textContent).toBe('图已经清掉了变化前');
    expect(after?.querySelector('img')?.alt).toBe('变化后的样子');
    expect(root.querySelector('.change .diff')).toBeNull();
  });
});
