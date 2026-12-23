import { expect, it } from 'vitest';
import { agoWords, statusWords, type Standing } from './status.ts';

const words = (change: Partial<Standing>) =>
  statusWords({
    health: 'fresh',
    online: true,
    waiting: 0,
    lasting: true,
    failing: false,
    stocked: true,
    missing: 0,
    ...change,
  });

it('says in a word how it stands, and what is safe', () => {
  expect(words({})).toMatchObject({ short: '已同步', sign: 'cloud' });
  expect(words({ health: 'offline', online: false, waiting: 2 })).toMatchObject({
    short: '没有网络',
    sign: 'cloud-off',
  });
  expect(words({ health: 'offline', waiting: 2 })).toMatchObject({ short: '连不上云端' });
  expect(words({ health: 'offline', waiting: 2 }).long).toContain('有 2 份谱的改动还没传到云端，连上后会自己传。');
  expect(words({ health: 'signed-out' })).toMatchObject({ short: '要重新登录', urgent: true });
  expect(words({ health: 'signed-out' }).long).toContain('照常能用');
  expect(words({ lasting: false }).short).toBe('不会留下');
});

it('never says that both are the same while something waits', () => {
  expect(words({ waiting: 3 })).toEqual({
    sign: 'cloud-off',
    short: '还没传完',
    long: '有 3 份谱的改动还没传到云端，马上会自己传。',
  });
});

it('says first of all that nothing can be kept, and never that everything is here then', () => {
  for (const health of ['fresh', 'busy', 'offline', 'signed-out', 'refused'] as const) {
    const { short, long, urgent } = words({ health, failing: true, lasting: false });
    expect({ short, urgent }).toEqual({ short: '存不下了', urgent: true });
    expect(long).toContain('还是会传到云端');
    expect(long).not.toContain('都在这台设备上');
  }
});

it('says when what waits goes up, also from a device that keeps nothing', () => {
  const when = (health: Standing['health']): string => words({ health, failing: true, waiting: 1 }).long;
  expect(when('signed-out')).toContain('，登录后会自己传。');
  expect(when('offline')).toContain('，连上后会自己传。');
  expect(when('fresh')).toContain('，马上会自己传。');
});

it('does not say on a new device that the scores are here', () => {
  for (const health of ['offline', 'signed-out'] as const) {
    const { long } = words({ health, stocked: false });
    expect(long).toContain('这台设备上还没有谱');
    expect(long).not.toContain('都在这台设备上');
  }
});

it('counts the scores that are not here yet, and calls nothing synced before they are', () => {
  expect(words({ missing: 11 })).toEqual({
    sign: 'cloud',
    short: '还差 11 份谱',
    long: '还有 11 份谱没放到这台设备上，连着网打开练琴会自己取；取好的没有网也能练。',
  });
  for (const health of ['fresh', 'busy', 'offline', 'signed-out', 'refused'] as const) {
    const { short, long } = words({ health, missing: 1, waiting: 2 });
    expect(short).not.toBe('已同步');
    expect(long).toContain('还有 1 份谱没放到这台设备上');
    expect(long).not.toContain('都在这台设备上');
  }
  expect(words({ health: 'offline', missing: 1 }).long).toContain('，连上网后会自己取；');
  expect(words({ health: 'signed-out', missing: 1 }).long).toContain('，登录后会自己取；');
});

it('says how long ago', () => {
  const minute = 60_000;
  expect([0, 12, 200, 60 * 24 * 5].map((gone) => agoWords(0, gone * minute))).toEqual([
    '刚刚',
    '12 分钟前',
    '3 小时前',
    '5 天前',
  ]);
});
