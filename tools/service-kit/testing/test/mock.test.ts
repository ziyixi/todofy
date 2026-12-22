/** The expectations of the test library: which one takes a call, how often, and what a test is told. */
import { expect, it } from 'vitest';
import { act, blackhole, fail, reply, replyError } from '../src/actions.ts';
import { atLeast, atMost, expectCall, matches, MockMethod, Mocks, onCall } from '../src/mock.ts';

interface Put {
  readonly key: string;
  readonly size?: number;
}

function bench() {
  const mocks = new Mocks();
  const put = new MockMethod<Put, string>('store.put', mocks);
  const call = (input: Put) => put.receive({ input, at: 0, headers: new Headers(), abandonedAfterMs: undefined });
  return { mocks, put, call };
}

it('matches what a pattern names, with regular expressions and functions inside it', () => {
  const value = { key: 'a/b', list: [1, 2], nested: { on: true } };
  expect(matches(value, { key: /^a/u, nested: { on: true } })).toBe(true);
  expect(matches(value, { list: (list: number[]) => list.length === 2 })).toBe(true);
  for (const pattern of [{ key: 'a' }, { list: [1] }, { nested: { off: true } }, { key: { a: 1 } }])
    expect(matches(value, pattern)).toBe(false);
});

it('gives the calls their actions in order, the newest expectation first, then the default', () => {
  const { mocks, put, call } = bench();
  onCall(put).willByDefault(reply('default'));
  expectCall(put).willOnce(reply('first')).willOnce(fail());
  expectCall(put, { key: 'b' }).willOnce(blackhole());
  expect(call({ key: 'a' })).toEqual({ do: 'reply', value: 'first' });
  expect(call({ key: 'b' })).toEqual({ do: 'blackhole' });
  expect(call({ key: 'b' }).do).toBe('fail');
  expect(call({ key: 'a' })).toEqual({ do: 'reply', value: 'default' });
  expect(() => {
    mocks.verify();
  }).not.toThrow();
});

it('decides an act from the call, inside other actions too', () => {
  const { put, call } = bench();
  expectCall(put).willRepeatedly(act(({ size = 0 }) => (size > 1 ? replyError('RESOURCE_EXHAUSTED') : reply('kept'))));
  expect(call({ key: 'a', size: 1 })).toEqual({ do: 'reply', value: 'kept' });
  expect(call({ key: 'a', size: 2 }).do).toBe('error');
});

it('tells the test about a call nobody expects, one too many and one that never came', () => {
  const { mocks, put, call } = bench();
  expect(call({ key: 'a' }).do).toBe('error');
  expectCall(put, { key: 'never' });
  expectCall(put, { key: 'b' }).times(1);
  call({ key: 'b' });
  call({ key: 'b' });
  expect(() => {
    mocks.verify();
  }).toThrow(
    /unexpected call: store\.put with \{"key":"a"\}\n.*was called 2 times, expected 1 time\(s\)\n.*was called 0 time\(s\), expected 1/su,
  );
});

it('counts at least and at most', () => {
  const { mocks, put, call } = bench();
  expectCall(put, { key: 'most' }).times(atMost(1));
  expectCall(put, { key: 'least' }).times(atLeast(2)).willRepeatedly(reply('ok'));
  call({ key: 'least' });
  expect(() => {
    mocks.verify();
  }).toThrow('expected at least 2 time(s)');
  call({ key: 'least' });
  expect(() => {
    mocks.verify();
  }).not.toThrow();
});

it('waits for calls, and says what it waited for', async () => {
  const { mocks, put, call } = bench();
  onCall(put).willByDefault(reply('ok'));
  const waiting = put.called(1);
  call({ key: 'a' });
  mocks.arrived();
  expect((await waiting).input.key).toBe('a');
  await expect(put.called(2, 5)).rejects.toThrow('store.put was called 1 time(s) in 5 ms, waited for 2');
});
