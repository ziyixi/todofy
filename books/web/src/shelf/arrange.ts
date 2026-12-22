/** The order of the shelf as plain data: a book, or a folder of books. Every change answers a new order. */

export interface FolderItem {
  readonly id: string;
  readonly title: string;
  readonly books: readonly string[];
}
/** A book by its id, or a folder. */
export type Item = string | FolderItem;

export const isFolder = (item: Item): item is FolderItem => typeof item !== 'string';
export const itemId = (item: Item): string => (isFolder(item) ? item.id : item);
/** Folders' ids begin so, and no book's does: the page makes both. */
export const FOLDER = 'f-';

export const folderOf = (items: readonly Item[], book: string): FolderItem | null =>
  items.filter(isFolder).find(({ books }) => books.includes(book)) ?? null;

/** Takes a book out of wherever it stands; a folder left empty goes. */
function lift(items: readonly Item[], book: string): Item[] {
  return items
    .map((item) => (isFolder(item) ? { ...item, books: item.books.filter((each) => each !== book) } : item))
    .filter((item) => (isFolder(item) ? item.books.length > 0 : item !== book));
}

/** Puts a book into a folder, or, without one, last among the books outside. */
export function moveInto(items: readonly Item[], book: string, folder: string | null): Item[] {
  if (folder === null) return [...lift(items, book), book];
  if (folderOf(items, book)?.id === folder) return [...items];
  const moved = lift(items, book).map((item) =>
    isFolder(item) && item.id === folder ? { ...item, books: [...item.books, book] } : item,
  );
  return moved;
}

/** Makes a folder of two books where the second one stands, or of one book at its own place. */
export function fold(items: readonly Item[], book: string, onto: string, folder: Omit<FolderItem, 'books'>): Item[] {
  const made: FolderItem = { ...folder, books: book === onto ? [book] : [onto, book] };
  const place = folderOf(items, onto) === null ? items : [...lift(items, onto), onto];
  return (book === onto ? place : lift(place, book)).map((item) => (item === onto ? made : item));
}

/** Puts a book or a folder before another item, or last. */
export function putBefore(items: readonly Item[], id: string, before: string | null): Item[] {
  if (id === before) return [...items];
  const moved = items.find((item) => itemId(item) === id) ?? id;
  const rest = isFolder(moved) ? items.filter((item) => itemId(item) !== id) : lift(items, id);
  const at = before === null ? -1 : rest.findIndex((item) => itemId(item) === before);
  return at < 0 ? [...rest, moved] : [...rest.slice(0, at), moved, ...rest.slice(at)];
}

/** Puts a book before another one of the same folder. */
export function putInside(items: readonly Item[], folder: string, book: string, before: string | null): Item[] {
  return items.map((item) => {
    if (!isFolder(item) || item.id !== folder || book === before) return item;
    const rest = item.books.filter((each) => each !== book);
    const at = before === null ? -1 : rest.indexOf(before);
    return { ...item, books: at < 0 ? [...rest, book] : [...rest.slice(0, at), book, ...rest.slice(at)] };
  });
}

export const rename = (items: readonly Item[], folder: string, title: string): Item[] =>
  items.map((item) => (isFolder(item) && item.id === folder ? { ...item, title } : item));
