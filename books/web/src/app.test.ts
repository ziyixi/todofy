import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './app.ts';
import { HILL, LAKE, lake, manifest, shelf } from './test/library.ts';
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
  void new App(root).start();
  await shows(text);
  return asked;
}
const shows = (text: string): Promise<void> =>
  vi.waitFor(() => {
    expect(document.body.textContent).toContain(text);
  });
const field = (): HTMLInputElement =>
  document.querySelector<HTMLInputElement>('input[type=search]') ?? expect.unreachable();

beforeEach(() => {
  vi.setSystemTime(Date.UTC(2026, 11, 22, 18));
  vi.stubGlobal('scrollTo', () => undefined);
});

describe('the page', () => {
  it('opens on the shelf, with the book to go on with and what the other one waits for', async () => {
    await open('', '读到 Two，第 7 页');
    expect([...document.querySelectorAll('.tile b')].map((each) => each.textContent)).toEqual(['The Lake', '小山']);
    expect(document.querySelector<HTMLButtonElement>('[aria-label="打开《小山》"]')?.disabled).toBe(true);
    await shows('25 分钟');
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
    };
    await open('#settings', '每天自动备份', { 'GET /api/v1/shelf': { ...shelf, books: [...shelf.books, gone] } });
    expect(document.querySelector('.bin b')?.textContent).toBe('旧书');
    expect(document.querySelector('.bin')?.textContent).toContain('放回书架');
  });
});
