import { beforeEach, describe, expect, it, vi } from 'vitest';
import { network } from '../network.ts';
import { LAKE, lake } from '../test/library.ts';
import { refusal, serve, type Asked } from '../test/server.ts';
import { addMenu } from './add.ts';
import { Library } from './library.ts';
import { costWords, failureWords, stateWords } from './words.ts';

describe('the window for an address', () => {
  let library: Library;
  let asked: Asked[];
  const pick = vi.fn();
  const field = () => document.querySelector<HTMLInputElement>('dialog input') ?? expect.unreachable();
  const shows = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));

  /** Opens the choice, and by it the window; the service answers a new book with `made`. */
  function open(made: () => Response): void {
    document.body.replaceChildren();
    const answers = { 'GET /api/v1/shelf': { name: 'shelf', etag: 'v1', items: [], books: [lake] } };
    asked = serve(
      new Proxy<Record<string, () => Response>>(
        {},
        {
          get: (_, key: string) => (key.startsWith('POST') ? made : () => Response.json(answers['GET /api/v1/shelf'])),
        },
      ),
    );
    const anchor = document.createElement('button');
    document.body.append(anchor);
    addMenu(library, anchor, pick);
    [...document.querySelectorAll<HTMLElement>('.pc-menu-row')].find((row) => row.textContent === '用网址加')?.click();
  }
  function send(typed: string): void {
    field().value = typed;
    field().closest('form')?.requestSubmit();
  }

  beforeEach(() => {
    network.state = 'here';
    library = new Library();
    // jsdom draws no window; the page's own check in a browser does (ui_check).
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.remove();
    };
  });

  it('gives the shelf the address as it was typed', async () => {
    const made = () => Response.json({ ...lake, state: 'uploading', source_uri: 'https://arxiv.org/pdf/1' });
    open(made);
    send(' arxiv.org/abs/1 ');
    // The new book, then the shelf with it; the window closes.
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    await vi.waitFor(() => expect(document.querySelector('dialog')).toBeNull());
    // No ID: the shelf takes the one its address gives.
    expect(asked[0]?.what).toBe('POST /api/v1/books?book_id=');
    expect(asked[0]?.body).toEqual({ title: '', size_bytes: 0, source_uri: 'arxiv.org/abs/1' });
    expect(library.books.get(LAKE)?.title).toBe('The Lake');
  });

  it('stays open and says why when the address is none, or refused', async () => {
    open(() => refusal(400, 'ADDRESS_REFUSED'));
    send('no address');
    await shows('这不像一个网址');
    expect(asked).toHaveLength(0);
    send('https://10.0.0.1/a.pdf');
    await shows('这个网址取不了');
    expect(field().closest('.pc-field')?.hasAttribute('data-invalid')).toBe(true);
  });
});

it('says in words where such a book is', async () => {
  const library = new Library();
  const from = { source_uri: 'https://example.net/a', revision: 0 };
  const states = [
    { state: 'uploading' },
    { state: 'uploading', progress_percent: 40 },
    { state: 'failed', failure: 'not_a_pdf' },
    { state: 'failed', failure: 'not_fetched' },
  ];
  const books = states.map((state, i) => ({ ...lake, ...from, ...state, name: `books/b-0000000${String(i)}` }));
  serve({ 'GET /api/v1/shelf': { name: 'shelf', etag: 'v1', books } });
  await library.load();
  expect([...library.books.values()].map((book) => stateWords(book, true) || failureWords(book))).toEqual([
    '正在下载',
    '正在下载 40%',
    '这个网址打开的不是 PDF',
    '这个网址没有给出文件',
  ]);
});

it('says of an upload that no part came of for a while that it broke off', async () => {
  const library = new Library();
  const heard = [Date.now() - 1000, Date.now() - 3_600_000].map((time, i) => ({
    ...lake,
    name: `books/b-0000000${String(i)}`,
    state: 'uploading',
    revision: 0,
    progress_percent: 40,
    update_time: new Date(time).toISOString(),
  }));
  serve({ 'GET /api/v1/shelf': { name: 'shelf', etag: 'v1', books: heard } });
  await library.load();
  const words = () => [...library.books.values()].map((book) => stateWords(book, library.arrives(book)));
  expect(words()).toEqual(['正在上传 40%', '没有传完，再选一次这个文件会接着传']);
  library.bringing.set('b-00000001', true);
  expect(words()[1]).toBe('正在上传 40%');
});

it('says what reading the pictures of a book cost', () => {
  expect([850, 9_999, 10_000, 312_400].map(costWords)).toEqual([
    '不到 0.01 美元',
    '不到 0.01 美元',
    '0.01 美元',
    '0.31 美元',
  ]);
});
