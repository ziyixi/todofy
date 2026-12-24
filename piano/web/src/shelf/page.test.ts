import { toastRegion } from '@ziyixi/ui-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { blankPiece, dayOf, type Piece } from '../piece.ts';
import { Store } from '../store.ts';
import { Sync, type SyncTools } from '../sync/sync.ts';
import { fileOf, pieceOf } from '../test/pieces.ts';
import { ShelfPage } from './page.ts';

const DAY = 86_400_000;
const opened = vi.fn<(id: string) => void>();
let store: Store;
let sync: Sync;
let page: ShelfPage;

/** One element of the page, which has to be there. */
function one(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
}
const texts = (selector: string): string[] => [...document.querySelectorAll(selector)].map((node) => node.textContent);
const press = (node: HTMLElement): void => {
  node.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  node.click();
};
const put = (id: string, change: Partial<Piece> = {}): Promise<void> => store.add(pieceOf(id, change), [fileOf()]);
const typeTitle = (title: string): void => {
  one('.tile .tile-more').click();
  const field = one('.pc-pop input');
  if (field instanceof HTMLInputElement) field.value = title;
};

beforeEach(async () => {
  opened.mockClear();
  store = new Store();
  // Nothing here calls the server.
  sync = new Sync(store, { reading: 1 } as SyncTools);
  page = new ShelfPage(store, sync, opened, () => undefined);
  store.onChange = () => page.draw();
  document.body.replaceChildren(page.root, toastRegion());
  await put('waltz-001', { opened: Date.now() });
  await put('nocturne-1', { opened: Date.now() - DAY });
});

it('keeps a name that was typed when the panel is closed by a press beside it, which opens nothing', () => {
  typeTitle('A Better Name');
  press(one('.hero .opener'));
  expect(texts('.pc-pop')).toEqual([]);
  expect(texts('.tile b')).toEqual(['A Better Name']);
  expect(opened).not.toHaveBeenCalled();
  press(one('.hero .opener'));
  expect(opened).toHaveBeenCalledExactlyOnceWith('waltz-001');
});

it('keeps it on return and on its own button, and forgets it on Escape', () => {
  typeTitle('One');
  one('.pc-pop form').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(texts('.tile b')).toEqual(['One']);
  typeTitle('Two');
  press(one('.tile .tile-more'));
  expect(texts('.pc-pop')).toEqual([]);
  expect(texts('.tile b')).toEqual(['Two']);
  typeTitle('Three');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(texts('.tile b')).toEqual(['Two']);
});

it('keeps only what was typed: the composer may have come from another device meanwhile', () => {
  typeTitle('Typed Here');
  store.take('nocturne-1', (now) => ({ ...now, composer: 'From Elsewhere' }));
  one('.pc-pop form').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(store.piece('nocturne-1')).toMatchObject({ title: 'Typed Here', composer: 'From Elsewhere' });
  expect(store.pending('nocturne-1').fields).toEqual(['title']);
});

it('closes the panel when a piece opens over the shelf', () => {
  typeTitle('Half A Name');
  dispatchEvent(new Event('hashchange'));
  expect(texts('.pc-pop')).toEqual([]);
  expect(texts('.tile b')).toEqual(['Half A Name']);
});

it('makes no card anew for what the sync notes on a piece, and touches no other when one changed', async () => {
  await put('sonata-01', { opened: Date.now() - 2 * DAY });
  const cards = [...document.querySelectorAll('.hero, .lately, .tile')];
  const watcher = new MutationObserver(() => undefined);
  watcher.observe(page.root, { childList: true, subtree: true });
  store.take('sonata-01', (now) => ({ ...now, heard: 5, revision: 7 }));
  expect(watcher.takeRecords()).toEqual([]);
  store.change('nocturne-1', (now) => ({ ...now, title: 'Another' }));
  const [hero, , , last] = cards;
  const touched = watcher.takeRecords().flatMap(({ addedNodes, removedNodes }) => [...addedNodes, ...removedNodes]);
  expect(touched).not.toContain(hero);
  expect(touched).not.toContain(last);
  expect(texts('.tile b')).toEqual(['Another', 'Piece sonata-01']);
});

it('opens the piece that stands first now, also when the one before it looked the same', async () => {
  const unread = { title: 'Scanned Document', pages: blankPiece.pages, cover: '' };
  await put('scan-0001', { ...unread, opened: Date.now() + 1000 });
  await put('scan-0002', { ...unread, opened: Date.now() + 2000 });
  press(one('.hero .opener'));
  expect(opened).toHaveBeenCalledExactlyOnceWith('scan-0002');
});

it('looks for a piece once its Chinese name is typed, not for the letters it is typed with', async () => {
  await put('cradle-01', { title: '摇篮曲', opened: Date.now() - 2 * DAY });
  const field = one('.find input');
  const type = (value: string, event: Event): void => {
    if (field instanceof HTMLInputElement) field.value = value;
    field.dispatchEvent(event);
  };
  type('yao', new InputEvent('input', { isComposing: true }));
  page.draw();
  expect(texts('.tile b')).toEqual(['Piece nocturne-1', '摇篮曲']);
  type('摇', new CompositionEvent('compositionend'));
  expect(texts('.tile b')).toEqual(['摇篮曲']);
  // It opens: back on the shelf all others are there again.
  page.leave();
  page.draw();
  expect(texts('.tile b')).toHaveLength(2);
  expect(field).toHaveProperty('value', '');
});

it('leaves the button in place that a panel hangs on, and a card that did not change', () => {
  const [card, more] = [one('.tile'), one('.tile .tile-more')];
  page.draw();
  expect(one('.tile')).toBe(card);
  typeTitle('Typed Meanwhile');
  store.take('nocturne-1', (now) => ({ ...now, title: 'From Elsewhere' }));
  expect(more.isConnected).toBe(true);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(texts('.tile b')).toEqual(['From Elsewhere']);
});

it('counts what was practised on a piece in the bin', () => {
  store.change('nocturne-1', (now) => ({ ...now, mine: { bars: [], days: { [dayOf(Date.now())]: 2400 } } }));
  expect(texts('.big b')).toEqual(['40']);
  store.bring('nocturne-1', 'in');
  expect(texts('.tile')).toEqual([]);
  expect(texts('.big b')).toEqual(['40']);
});

it('does not say on a device that never heard the server that there is nothing', () => {
  store.forget('waltz-001');
  store.forget('nocturne-1');
  sync.health = 'offline';
  page.draw();
  expect(texts('.pc-empty-title')).toEqual(['还没连上云端']);
  store.synced = 1;
  page.draw();
  expect(texts('.pc-empty-title')).toEqual(['放第一份谱进来']);
});
