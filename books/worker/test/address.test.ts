/** What a web address says of the book behind it (src/address.ts). */
import { describe, expect, it } from 'vitest';
import { addressOf, bookAt, titleIn } from '../src/address.ts';
import { OWN_SUFFIXES } from '../src/deployment.ts';
import { ADDRESS_MAX, TITLE_MAX } from '../src/limits.ts';

describe('the address of a file', () => {
  it.each([
    ['https://example.net/a.pdf#page=3', 'https://example.net/a.pdf'],
    [' example.net/书.pdf ', 'https://example.net/%E4%B9%A6.pdf'],
    ['HTTP://Papers.example.net/a.pdf', 'http://papers.example.net/a.pdf'],
    ['arxiv.org/abs/2101.00001v2', 'https://arxiv.org/pdf/2101.00001v2'],
    ['https://www.arxiv.org/html/2101.00001', 'https://www.arxiv.org/pdf/2101.00001'],
    ['https://github.com/o/r/blob/main/docs/a.pdf', 'https://github.com/o/r/raw/main/docs/a.pdf'],
    ['https://www.dropbox.com/scl/fi/x/a.pdf?rlkey=k&dl=0', 'https://www.dropbox.com/scl/fi/x/a.pdf?rlkey=k&dl=1'],
  ])('%s leads to it', (given, address) => {
    expect(addressOf(given)).toBe(address);
    // The address of a file is its own.
    expect(addressOf(address)).toBe(address);
  });

  it.each([
    '',
    'word',
    'a book.pdf',
    'https://',
    'ftp://example.net/a.pdf',
    'https://10.0.0.1/a.pdf',
    `https://books.${OWN_SUFFIXES[0] ?? ''}/originals/x`,
    `https://example.net/${'a'.repeat(ADDRESS_MAX)}`,
  ])('%s is none the shelf asks', (given) => {
    expect(addressOf(given)).toBeNull();
  });
});

it('names a book by its address, as the page did before the service', async () => {
  expect(await bookAt('https://arxiv.org/pdf/2101.00001v2')).toBe('b-fb6695229c8909cd53d0');
});

it.each([
  ['https://example.net/docs/A_Small%20Book.pdf?x=1', 'A Small Book'],
  ['https://example.net/', 'example.net'],
  ['https://example.net/.pdf', 'example.net'],
  ['https://example.net/100%.pdf', '100%'],
  [`https://example.net/${'a'.repeat(TITLE_MAX + 1)}`, 'a'.repeat(TITLE_MAX)],
])('%s has a title until the file is read', (address, title) => {
  expect(titleIn(address)).toBe(title);
});
