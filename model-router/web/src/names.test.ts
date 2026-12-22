import { describe, expect, it, vi } from 'vitest';

/** The page's names, read when it loads. */
async function named(callers?: Readonly<Record<string, string>>) {
  vi.resetModules();
  document.head.replaceChildren();
  if (callers !== undefined) {
    const meta = document.createElement('meta');
    meta.name = 'model-callers';
    meta.content = JSON.stringify(callers);
    document.head.append(meta);
  }
  return (await import('./names')).callerLabel;
}

describe('a caller’s name', () => {
  it('is the one its Worker was given, else the page’s own', async () => {
    const label = await named({ 'private-jobs': '甲应用' });
    expect([label('private-jobs'), label('private-app'), label('mailsort')]).toEqual([
      '甲应用',
      '私有应用',
      '邮件分拣',
    ]);
  });

  it('is the page’s own when Home did not answer, and the ID for one it does not know', async () => {
    const label = await named();
    expect([label('private-jobs'), label('someone'), label(undefined)]).toEqual([
      '私有批量任务',
      'someone',
      '来源未提供',
    ]);
  });
});
