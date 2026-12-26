/**
 * 设置 while a change is being stored, against a fake API that answers when told to: the lists take one change at a
 * time, what is typed meanwhile stays, and the lists and the retention window wait for each other.
 */
import { chooseOption, kitTrigger, shownValue } from '@ziyixi/ui-dom/testing';
import { describe, expect, it, vi } from 'vitest';
import { FakeServer, page, settle } from './test/fakeServer.ts';
import { buttonNamed, open, press, toastText, type } from './test/helpers.ts';

const WINDOW = '正文和截图在云端保留';

/** 设置 with an API that answers a stored change when told to. */
async function slow() {
  const fake = new FakeServer();
  const root = await open(fake, '/settings');
  const answer = globalThis.fetch;
  let store = () => {};
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') await new Promise<void>((resolve) => (store = resolve));
    return answer(input, init);
  });
  const field = () => {
    const found = root.querySelector<HTMLInputElement>('input[aria-label="网站或网址前缀"]');
    if (found === null) throw new Error('no field');
    return found;
  };
  const stored = async () => {
    await settle();
    store();
    await settle();
  };
  return { fake, root, field, stored };
}

describe('while a change of the settings is being stored', () => {
  it('takes no second one of the lists: a second press and ✕ wait', async () => {
    const { fake, root, field, stored } = await slow();
    type(field(), 'one.example');
    buttonNamed(root, '添加').click();
    expect(buttonNamed(root, '添加').disabled).toBe(true);
    expect(buttonNamed(root, '移除 bank.example').disabled).toBe(true);
    field().focus();
    press('Enter');
    await stored();
    expect(fake.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    expect(toastText(root)).toContain('已添加 one.example');
    expect(field().value).toBe('');
    buttonNamed(root, '移除 bank.example').click();
    await stored();
    expect([fake.settings.siteOnlyPatterns, fake.settings.denylistPatterns]).toEqual([['one.example'], []]);
  });

  it('keeps what is typed meanwhile and the focus in it, also when the change was a ✕', async () => {
    const { fake, root, field, stored } = await slow();
    type(field(), 'one.example');
    buttonNamed(root, '添加').click();
    type(field(), 'two.example');
    await stored();
    expect([field().value, document.activeElement === field()]).toEqual(['two.example', true]);
    field().blur();
    buttonNamed(root, '移除 one.example').click();
    await stored();
    // Nothing was typed: a phone's keyboard stays closed.
    expect([field().value, document.activeElement === field()]).toEqual(['two.example', false]);
    buttonNamed(root, '移除 bank.example').click();
    field().focus();
    await stored();
    expect([field().value, document.activeElement === field()]).toEqual(['two.example', true]);
    expect([fake.settings.siteOnlyPatterns, fake.settings.denylistPatterns]).toEqual([[], []]);
  });

  it('stores a choice of the window after the lists, and the lists after the window', async () => {
    const { fake, root, field, stored } = await slow();
    type(field(), 'one.example');
    buttonNamed(root, '添加').click();
    chooseOption(root, WINDOW, '90 天');
    await settle();
    expect([fake.settings.siteOnlyPatterns, fake.settings.textRetentionDays]).toEqual([[], 7]);
    await stored();
    type(field(), 'two.example');
    buttonNamed(root, '添加').click();
    await stored();
    expect([fake.settings.siteOnlyPatterns, fake.settings.textRetentionDays]).toEqual([['one.example'], 90]);
    await stored();
    expect(fake.settings.siteOnlyPatterns).toEqual(['one.example', 'two.example']);
    expect(shownValue(kitTrigger(root, WINDOW))).toBe('90 天');
  });

  it('shows the window that was chosen also where the counts were drawn again meanwhile', async () => {
    const { fake, root, stored } = await slow();
    fake.settings = Object.assign(fake.settings, { siteOnlyPatterns: ['forum.example.org'] });
    fake.pages = [page('a', { site: 'forum.example.org' })];
    root.querySelector<HTMLAnchorElement>('a[href="/"]')?.click();
    await settle();
    root.querySelector<HTMLAnchorElement>('a[href="/settings"]')?.click();
    await settle();
    chooseOption(root, WINDOW, '90 天');
    const before = kitTrigger(root, WINDOW);
    buttonNamed(root, '删除这个网站的记录').click();
    await settle();
    expect(before.isConnected).toBe(false);
    await stored();
    expect(shownValue(kitTrigger(root, WINDOW))).toBe('90 天');
  });

  it('does not turn an extension into an unconfirmed shortening after a conflicting list write', async () => {
    const { fake, root, field, stored } = await slow();
    type(field(), 'one.example');
    buttonNamed(root, '添加').click();
    chooseOption(root, WINDOW, '90 天');
    await settle();
    // Another tab changed the original seven days while both local actions were outstanding.
    fake.settings = Object.assign(fake.settings, { textRetentionDays: 365, etag: 's9' });
    await stored();
    await stored();
    expect(fake.settings.textRetentionDays).toBe(365);
    expect(shownValue(kitTrigger(root, WINDOW))).toBe('1 年');
    expect(fake.calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
  });

  it('keeps what another tab added while the lists wait for a refused choice of the window', async () => {
    const { fake, root, field, stored } = await slow();
    fake.settings = Object.assign(fake.settings, { denylistPatterns: ['bank.example', 'other.example'], etag: 's9' });
    chooseOption(root, WINDOW, '90 天');
    type(field(), 'one.example');
    buttonNamed(root, '添加').click();
    await stored();
    expect(buttonNamed(root, '添加').disabled).toBe(true);
    await stored();
    expect(fake.settings.denylistPatterns).toEqual(['bank.example', 'other.example']);
    expect(fake.settings.siteOnlyPatterns).toEqual(['one.example']);
    expect(buttonNamed(root, '添加').disabled).toBe(false);
  });
});
