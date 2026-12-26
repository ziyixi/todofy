import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './app.ts';
import { keep } from './device.ts';
import { network } from './network.ts';
import { withCaches } from './test/caches.ts';
import { hill, HILL, lake, LAKE, manifest, shelf } from './test/library.ts';
import { refusal, serve, type Answer, type Asked } from './test/server.ts';

const DAYS = `GET /api/v1/shelf:queryReadingDays?start_day=2026-11-23&end_day=2026-12-22`;
const FOUND = {
  books: [
    {
      book: lake.name,
      match_count: 2,
      letters: [12, 60],
      matches: [
        { block: 'b1', chapter: 0, page: 3, letter: 12, text_before: 'the ', text: 'water', text_after: ' was' },
      ],
    },
  ],
};
const ANSWERS: Record<string, Answer> = {
  'GET /api/v1/shelf': shelf,
  [DAYS]: { reading_days: [{ day: '2026-12-21', book: lake.name, read_seconds: 1500, letter_count: 900 }] },
  [`GET /files/${LAKE}/2/book.json`]: manifest,
  [`GET /api/v1/books/${LAKE}/reading`]: { name: `books/${LAKE}/reading` },
  'GET /api/v1/passages:search?query=water': FOUND,
  'GET /api/v1/backupStatus': { name: 'backupStatus', state: 'succeeded', last_backup_time: '2026-12-22T07:29:00Z' },
};

/** Opens the page at an address and waits until `text` is on it. */
async function open(at: string, text: string, answers: Record<string, Answer> = {}): Promise<Asked[]> {
  const asked = serve({ ...ANSWERS, ...answers });
  history.replaceState(null, '', `/${at}`);
  const root = document.createElement('div');
  document.body.append(root);
  page = new App(root);
  void page.start();
  await shows(text);
  return asked;
}
let page: App;
const shows = (text: string): Promise<void> =>
  vi.waitFor(() => {
    expect(document.body.textContent).toContain(text);
  });
const field = (): HTMLInputElement =>
  document.querySelector<HTMLInputElement>('input[type=search]') ?? expect.unreachable();

/** What the page of a test listens to: it would follow the address of the next one. */
const listening: Parameters<typeof removeEventListener>[] = [];
beforeEach(() => {
  const listen = window.addEventListener.bind(window);
  vi.stubGlobal('addEventListener', (...to: Parameters<typeof addEventListener>) => {
    listening.push(to);
    listen(...to);
  });
  vi.setSystemTime(Date.UTC(2026, 11, 22, 18));
  vi.stubGlobal('scrollTo', () => undefined);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  network.state = 'here';
});
afterEach(() => {
  for (const to of listening.splice(0)) removeEventListener(...to);
});

describe('the page', () => {
  it('opens on the shelf, with the book to go on with and what the other one waits for', async () => {
    await open('', '读到 Two，第 7 页');
    expect([...document.querySelectorAll('.tile b')].map((each) => each.textContent)).toEqual(['The Lake', '小山']);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="打开《小山》"]')?.disabled).toBe(true);
    await shows('25 分钟');
  });

  it('is the page 书架 of 阅读, whose tab leads back to the whole shelf and whose name comes back after a book', async () => {
    await open('#settings', '每天自动备份');
    const tab = document.querySelector<HTMLAnchorElement>('.pc-tab[aria-current]') ?? expect.unreachable();
    expect([tab.textContent, tab.getAttribute('href'), document.title]).toEqual(['书架', '/', '书架 · 阅读']);
    tab.click();
    await shows('每天读了多久');
    expect(location.hash).toBe('');
    document.title = 'The Lake'; // as an open book names the page
    location.hash = 'book/b-9';
    await shows('书架上没有这本书');
    expect(document.title).toBe('书架 · 阅读');
  });

  it('says why the shelf does not open, and offers to try again', async () => {
    await open('', '正在从备份恢复', { 'GET /api/v1/shelf': refusal(503, 'RESTORE_RUNNING') });
    expect(document.body.textContent).toContain('再试一次');
  });

  it('shows how to add the first book', async () => {
    await open('', '书架还是空的', { 'GET /api/v1/shelf': { name: 'shelf', etag: 'v0' } });
  });

  it('searches every book, keeps the words in the address, and one step back is the shelf', async () => {
    await open('', '读到');
    field().value = 'water';
    field().dispatchEvent(new Event('input'));
    await shows('1 本书里有 2 处');
    expect(location.hash).toBe('#search/water');
    expect(document.querySelector('mark')?.textContent).toBe('water');
    field().value = '';
    field().dispatchEvent(new Event('input'));
    await shows('每天读了多久');
    expect(location.hash).toBe('');
  });

  it('opens a search from its address', async () => {
    await open('#search/water', '1 本书里有 2 处');
    expect(field().value).toBe('water');
  });

  it('goes back to the shelf from a book that cannot be read yet, and from one it does not know', async () => {
    await open(`#book/${HILL}`, '这本书还没有转好');
    await vi.waitFor(() => expect(location.hash).toBe(''));
    location.hash = 'book/b-9';
    await shows('书架上没有这本书');
  });

  it('shows in the settings what is backed up and what a deleted book still offers', async () => {
    const gone = {
      ...lake,
      name: 'books/b-5',
      title: '旧书',
      delete_time: lake.create_time,
      purge_time: '2027-01-10T20:00:00Z',
      read_page_count: 96,
      read_cost_microusd: 91_000,
    };
    await open('#settings', '每天自动备份', { 'GET /api/v1/shelf': { ...shelf, books: [...shelf.books, gone] } });
    expect(document.querySelector('.bin b')?.textContent).toBe('旧书');
    expect(document.querySelector('.bin')?.textContent).toContain('放回书架');
    expect(document.body.textContent).toContain('认过 96 页，一共花了 0.09 美元');
  });
});

describe('opening a book', () => {
  const press = (): void => document.querySelector<HTMLButtonElement>('[aria-label="打开《The Lake》"]')?.click();
  const opening = (): string => document.querySelector('.opening')?.textContent ?? '';

  it('is told once it takes longer than a moment, and no more when it failed', async () => {
    let answer: (file: Response) => void = () => undefined;
    const coming = new Promise<Response>((resolve) => (answer = resolve));
    await open('', '每天读了多久', { [`GET /files/${LAKE}/2/book.json`]: () => coming });
    press();
    await vi.waitFor(() => expect(opening()).toBe('正在打开《The Lake》…'));
    answer(refusal(404, 'NOT_FOUND'));
    await vi.waitFor(() => expect(document.querySelector('.pc-toast')).not.toBeNull());
    expect([opening(), location.hash]).toEqual(['', '']);
  });

  it('is not told any more when the owner turned to something else', async () => {
    await open('', '每天读了多久', { [`GET /files/${LAKE}/2/book.json`]: () => new Promise(() => undefined) });
    press();
    await vi.waitFor(() => expect(opening()).not.toBe(''));
    location.hash = 'settings';
    await shows('把 PDF 转成书');
    expect(opening()).toBe('');
  });
});

describe('a folder', () => {
  const inside = { folder: { folder_id: 'f-water', title: '水', books: [lake.name] } };
  const withFolder = { 'GET /api/v1/shelf': { ...shelf, items: [inside, { book: `books/${HILL}` }] } };
  const tiles = (): (string | null)[] => [...document.querySelectorAll('.tile b')].map((each) => each.textContent);

  it('has an address, so that one step back is the whole shelf', async () => {
    await open('', '每天读了多久', withFolder);
    const before = history.length;
    document.querySelector<HTMLButtonElement>('[aria-label="打开文件夹“水”"]')?.click();
    await vi.waitFor(() => expect(tiles()).toEqual(['The Lake']));
    expect([location.hash, history.length]).toEqual(['#folder/f-water', before + 1]);
    history.back();
    await vi.waitFor(() => expect(tiles()).toHaveLength(2));
  });

  it('keeps the folder name focused while Enter chooses an input method candidate', async () => {
    await open('#folder/f-water', '全部的书', withFolder);
    const name = document.querySelector<HTMLInputElement>('[aria-label="文件夹的名字"]')!;
    name.focus();
    for (const field of [{ keyCode: 229 }, { isComposing: true }]) {
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...field }));
      expect(document.activeElement).toBe(name);
    }
    name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(document.activeElement).not.toBe(name);
  });

  it('is what a book that does not open leads back to', async () => {
    await open('#folder/f-water', '全部的书', withFolder);
    location.hash = 'book/b-9';
    await shows('书架上没有这本书');
    expect(location.hash).toBe('#folder/f-water');
  });

  it('that is gone leads to the shelf', async () => {
    await open('#folder/f-gone', '每天读了多久', withFolder);
    expect(location.hash).toBe('');
  });
});

it('says of a file that did not get there whole how it goes on', async () => {
  const coming = { ...hill, name: 'books/b-1f', title: 'new', state: 'uploading', progress_percent: 0 };
  const book = { ...coming, part_size_bytes: 8, update_time: '2026-12-22T17:59:59Z' };
  const answers: Record<string, Answer> = {
    ...ANSWERS,
    'GET /api/v1/shelf': { ...shelf, items: [...shelf.items, { book: book.name }], books: [...shelf.books, book] },
    'PUT /upload/b-1f/0': () => refusal(403, 'CSRF_FAILED'),
  };
  const words = (): string => document.querySelector('.tile[data-id="b-1f"] small')?.textContent ?? '';
  await open('', '正在上传 0%', answers);
  serve(new Proxy(answers, { get: (all, key: string) => (key.startsWith('POST /api/v1/books?') ? book : all[key]) }));
  const input = document.querySelector<HTMLInputElement>('input[type=file]') ?? expect.unreachable();
  Object.defineProperty(input, 'files', { value: [new File(['%PDF-1.7 0123'], 'new.pdf')] });
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(words()).toBe('没有传完，再选一次这个文件会接着传'));
});

describe('without a network', () => {
  const shelved = { 'GET /api/v1/shelf': shelf, [DAYS]: ANSWERS[DAYS] ?? {} };
  const without = (...paths: string[]): Record<string, Answer> =>
    Object.fromEntries(paths.map((path) => [path, () => Promise.reject(new TypeError('no network'))]));
  const openable = (title: string): boolean | undefined =>
    document.querySelector<HTMLButtonElement>(`[aria-label="打开《${title}》"].tile-open`)?.disabled === false;

  it('shows the shelf as it was, and opens the books on this device only', async () => {
    withCaches();
    const other = { ...lake, name: 'books/b-7', title: 'Afar' };
    const both = { ...shelf, items: [{ book: lake.name }, { book: other.name }], books: [lake, other] };
    await open('', '每天读了多久', { 'GET /api/v1/shelf': both });
    document.body.replaceChildren();
    keep('files', [{ id: LAKE, revision: 2, bytes: 5, used: 1 }]);
    await open('', '这是上次的样子', without(...Object.keys(shelved)));
    expect([openable('The Lake'), openable('Afar')]).toEqual([true, false]);
    expect(document.body.textContent).toContain('连上网才能打开');
    await shows('25 分钟');
  });

  it('shows how far this device has read, which the service does not know yet', async () => {
    withCaches();
    await open('', '读到 Two，第 7 页');
    document.body.replaceChildren();
    const place = { block: 'b0', offset: 0, chapter: 0, page: 4, letter: 20, finished: false, device: 'iPhone·2' };
    keep('files', [{ id: LAKE, revision: 2, bytes: 5, used: 1 }]);
    keep('outbox', [
      { kind: 'read', book: LAKE, day: '2026-12-22', place: { ...place, at: Date.now() }, spans: [], seconds: 9 },
    ]);
    await open('', '读到 One，第 2 页', without('GET /api/v1/shelf'));
    expect(document.querySelector('.tile small')?.textContent).toBe('20%');
  });

  it('goes to renew a login that ran out, and offers it when that did not help', async () => {
    withCaches();
    await open('', '每天读了多久');
    document.body.replaceChildren();
    const left = vi.fn();
    network.leave = left;
    await open('', '登录过期了', { 'GET /api/v1/shelf': refusal(401, 'UNAUTHORIZED') });
    expect(left).toHaveBeenCalledOnce();
    document.querySelector<HTMLButtonElement>('.notice button')?.click();
    expect(left).toHaveBeenCalledTimes(2);
  });

  it('shows the answer that came after the last one stood in for it', async () => {
    await open('', '每天读了多久');
    const renamed = { ...shelf, books: [{ ...lake, title: 'The Other Lake' }] };
    serve({ ...ANSWERS, 'GET /api/v1/shelf': renamed });
    network.onLate('/api/v1/shelf');
    await shows('The Other Lake');
  });

  it('says in the settings which books are on this device, and takes one away', async () => {
    withCaches().all.set(`books-text-${LAKE}-2`, new Map());
    keep('files', [{ id: LAKE, revision: 2, bytes: 4_200_000, used: 1 }]);
    await open('#settings', '这台设备上有 1 本，4.2 MB');
    document.querySelector<HTMLButtonElement>('[aria-label="从这台设备拿掉《The Lake》"]')?.click();
    await vi.waitFor(() => expect(document.querySelector('.here')).toBeNull());
  });
});

describe('a newer version of the page', () => {
  const look = (state: DocumentVisibilityState): void => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it('takes over while nobody looks, and not in the middle of a word', async () => {
    await open('', '每天读了多久');
    const apply = vi.fn();
    page.renew(apply);
    expect(apply).not.toHaveBeenCalled();
    field().focus();
    look('hidden');
    expect(apply).not.toHaveBeenCalled();
    field().blur();
    look('visible');
    look('hidden');
    expect(apply).toHaveBeenCalledOnce();
  });
});
