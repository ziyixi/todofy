import { beforeEach, expect, it, vi } from 'vitest';
import { LAKE, lake, shelf } from '../test/library.ts';
import { serve, type Asked } from '../test/server.ts';
import { Library } from './library.ts';
import { naming } from './menu.ts';

const SAVE = `PATCH /api/v1/books/${LAKE}?update_mask=title,author`;
let asked: Asked[];
let saved: (book: Response) => void;

const field = (nth: number): HTMLInputElement =>
  document.querySelectorAll<HTMLInputElement>('.naming input')[nth] ?? expect.unreachable();
const button = (): HTMLButtonElement =>
  document.querySelector<HTMLButtonElement>('.naming button') ?? expect.unreachable();
const saves = (): Asked[] => asked.filter(({ what }) => what.startsWith('PATCH'));

beforeEach(async () => {
  const promise = new Promise<Response>((resolve) => (saved = resolve));
  asked = serve({ 'GET /api/v1/shelf': shelf, [SAVE]: () => promise });
  const library = new Library();
  await library.load();
  naming(library, library.books.get(LAKE) ?? expect.unreachable());
});

it('asks for a title at its field, and sends nothing without one', () => {
  field(0).value = '  ';
  button().click();
  expect(document.querySelector('.naming [role=alert]')?.textContent).toBe('书名不能是空的');
  expect([field(0).getAttribute('aria-invalid'), saves()]).toEqual(['true', []]);
  field(0).value = 'Pond';
  field(0).dispatchEvent(new Event('input'));
  expect(document.querySelector('.naming [role=alert]')?.textContent).toBe('');
});

it('says that it saves, and does so once however often it is pressed', async () => {
  field(0).value = ' Pond ';
  button().click();
  expect([button().textContent, button().disabled]).toEqual(['正在保存', true]);
  button().click();
  button().form?.requestSubmit();
  saved(Response.json({ ...lake, title: 'Pond' }));
  await vi.waitFor(() => expect(document.querySelector('.naming')).toBeNull());
  expect(saves().map(({ body }) => body)).toMatchObject([{ title: 'Pond', author: 'A. Writer' }]);
});
