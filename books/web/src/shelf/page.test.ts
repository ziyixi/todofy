import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from '../outbox.ts';
import { HILL, LAKE, hill, shelf } from '../test/library.ts';
import { serve } from '../test/server.ts';
import { Library } from './library.ts';
import { ShelfPage } from './page.ts';

const GET = 'GET /api/v1/shelf';
const nothing = (): void => undefined;
const tile = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`.tile[data-id="${id}"]`) ?? expect.unreachable();
const more = (id: string): HTMLElement => tile(id).querySelector<HTMLElement>('.tile-more') ?? expect.unreachable();

let library: Library;
let percent: number;
let order: unknown[];

beforeEach(async () => {
  percent = 40;
  order = shelf.items;
  const answer = (): Record<string, unknown> => ({
    ...shelf,
    items: order,
    books: [shelf.books[0], { ...hill, progress_percent: percent }],
  });
  serve({ [GET]: answer });
  library = new Library();
  const page = new ShelfPage(library, new Outbox(), { book: nothing, folder: nothing, lost: nothing, add: nothing });
  library.onChange = () => page.draw();
  document.body.append(page.root);
  await library.load();
});
afterEach(() => vi.restoreAllMocks());

describe('the shelf while a book converts', () => {
  it('draws only the tile that changed, and leaves the keyboard where it is', async () => {
    const lake = tile(LAKE);
    more(LAKE).focus();
    percent = 55;
    await library.load();
    expect(tile(LAKE)).toBe(lake);
    expect(document.activeElement).toBe(more(LAKE));
    expect(tile(HILL).textContent).toContain('55%');
    more(HILL).focus();
    percent = 70;
    await library.load();
    expect(document.activeElement).toBe(more(HILL));
  });

  it('shows another order, and no book that is gone', async () => {
    const ids = (): (string | undefined)[] =>
      [...document.querySelectorAll<HTMLElement>('.tile')].map(({ dataset }) => dataset['id']);
    order = [...shelf.items].reverse();
    await library.load();
    expect(ids()).toEqual([HILL, LAKE]);
    order = [shelf.items[1]];
    await library.load();
    expect(ids()).toEqual([HILL]);
  });

  it('takes a book that is dropped where it was lifted for no change', async () => {
    const press = (type: string, x: number): void => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 0 });
      tile(HILL).dispatchEvent(Object.assign(event, { pointerType: 'mouse' }));
    };
    const arrange = vi.spyOn(library, 'arrange');
    document.elementFromPoint = () => tile(HILL);
    press('pointerdown', 0);
    press('pointermove', 60);
    const lifted = tile(HILL);
    percent = 90;
    await library.load();
    expect(tile(HILL)).toBe(lifted);
    press('pointermove', 0);
    press('pointerup', 0);
    expect(arrange).not.toHaveBeenCalled();
    // What came meanwhile is shown now.
    expect(tile(HILL).textContent).toContain('90%');
  });
});
