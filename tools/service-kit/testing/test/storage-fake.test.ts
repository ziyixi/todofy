/** The fake Storage keeps to the pages of the contract (proto/storage/objects/v1), so a caller must follow the cursor. */
import { fakeStorage } from '@ziyixi/service-test/storage';
import { expect, it } from 'vitest';
import { HttpFake } from '../src/http-fake.ts';
import { Mocks } from '../src/mock.ts';

it('lists as many objects as the caller asks for, and never over 100', async () => {
  const http = new HttpFake('storage', { mocks: new Mocks(), crash: () => Promise.resolve() });
  await http.listen();
  const { objects } = fakeStorage((_id, method, path) => http.route(method, path));
  for (let index = 0; index < 150; index += 1) objects.set(`a/${String(index).padStart(3, '0')}`, Buffer.from('x'));
  const list = async (page_size: number, cursor = '') => {
    const body = JSON.stringify({ prefix: 'a/', cursor, page_size });
    const answer = await fetch(`${http.origin}/api/storage/v1/list`, { method: 'POST', body });
    return (await answer.json()) as { objects: { key: string }[]; next_cursor: string };
  };
  const pages = await Promise.all([list(100), list(0), list(10), list(500), list(100, 'a/099')]);
  await http.close();
  expect(pages.map((page) => [page.objects.length, page.next_cursor])).toEqual([
    [100, 'a/099'],
    [100, 'a/099'],
    [10, 'a/009'],
    [100, 'a/099'],
    [50, ''],
  ]);
});
