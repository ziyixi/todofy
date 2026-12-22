/**
 * How books stand on the shelf (../../docs/design.md "Shelf"): an order of books and folders, kept as the page last
 * sent it. What is read is always whole: a book the order does not name stands first, the newest before the others; a
 * name without a book, a book named twice and an empty folder are left out. A deleted book keeps its name in the kept
 * order, so that it comes back to where it stood.
 */

/** A book's ID, or a folder of them. */
export type Item = string | Folder;

export interface Folder {
  readonly id: string;
  readonly title: string;
  readonly books: readonly string[];
}

/** The order `kept` with exactly the books of `ids` (the newest first). */
export function arranged(kept: readonly Item[], ids: readonly string[]): Item[] {
  const left = new Set(ids);
  const take = (id: string): boolean => left.delete(id);
  const items: Item[] = [];
  for (const item of kept) {
    if (typeof item === 'string') {
      if (take(item)) items.push(item);
      continue;
    }
    const books = item.books.filter(take);
    if (books.length > 0) items.push({ ...item, books });
  }
  return [...left, ...items];
}

/** The order a page sent, with the names it does not know (deleted books) where the kept one had them, after their neighbour. */
export function rearranged(sent: readonly Item[], kept: readonly Item[], hidden: ReadonlySet<string>): Item[] {
  const items: Item[] = [...sent];
  let before: string | null = null;
  for (const item of kept) {
    const id: string = typeof item === 'string' ? item : item.id;
    if (typeof item === 'string' && hidden.has(id)) {
      const at = items.findIndex((other) => (typeof other === 'string' ? other : other.id) === before);
      items.splice(at + 1, 0, id);
    } else if (typeof item !== 'string') {
      const lost = item.books.filter((book) => hidden.has(book));
      const at = items.findIndex((other) => typeof other !== 'string' && other.id === id);
      const folder = items[at];
      if (lost.length > 0 && folder !== undefined && typeof folder !== 'string')
        items[at] = { ...folder, books: [...folder.books, ...lost] };
    }
    before = id;
  }
  return items;
}
