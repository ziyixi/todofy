import { describe, expect, it } from 'vitest';
import { fold, folderOf, moveInto, putBefore, putInside, rename, type Item } from './arrange.ts';

const folder = { id: 'f-1', title: '数学', books: ['c', 'd'] };
const items: readonly Item[] = ['a', folder, 'b'];

describe('the order of the shelf', () => {
  it('moves a book into a folder, out of it, and drops a folder left empty', () => {
    expect(moveInto(items, 'a', 'f-1')).toEqual([{ ...folder, books: ['c', 'd', 'a'] }, 'b']);
    expect(moveInto(items, 'c', 'f-1')).toEqual(items);
    const one = moveInto(items, 'c', null);
    expect(one).toEqual(['a', { ...folder, books: ['d'] }, 'b', 'c']);
    expect(moveInto(one, 'd', null)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('makes a folder where the book it was dropped on stands', () => {
    const made = { id: 'f-2', title: '新文件夹' };
    expect(fold(items, 'b', 'a', made)).toEqual([{ ...made, books: ['a', 'b'] }, folder]);
    expect(fold(items, 'a', 'a', made)).toEqual([{ ...made, books: ['a'] }, folder, 'b']);
  });

  it('makes a folder of one book that stands in another folder', () => {
    const made = { id: 'f-2', title: '新文件夹' };
    expect(fold(items, 'c', 'c', made)).toEqual(['a', { ...folder, books: ['d'] }, 'b', { ...made, books: ['c'] }]);
  });

  it('puts books and folders before one another, or last', () => {
    expect(putBefore(items, 'b', 'a')).toEqual(['b', 'a', folder]);
    expect(putBefore(items, 'f-1', null)).toEqual(['a', 'b', folder]);
    expect(putBefore(items, 'a', 'a')).toEqual(items);
    expect(putInside(items, 'f-1', 'd', 'c')).toEqual(['a', { ...folder, books: ['d', 'c'] }, 'b']);
    expect(putInside(items, 'f-1', 'c', null)).toEqual(['a', { ...folder, books: ['d', 'c'] }, 'b']);
  });

  it('knows the folder of a book and renames it', () => {
    expect(folderOf(items, 'd')).toEqual(folder);
    expect(folderOf(items, 'a')).toBeNull();
    expect(rename(items, 'f-1', '代数')).toEqual(['a', { ...folder, title: '代数' }, 'b']);
  });
});
