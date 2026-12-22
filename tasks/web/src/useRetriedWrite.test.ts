import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { useRetriedWrite, type Attempt } from './useRetriedWrite';

afterEach(cleanup);

type Send = (form: string, original: { id: string } | undefined, requestId: string) => Promise<{ id: string }>;
const hook = (kept?: Attempt<string, { id: string }>) =>
  renderHook(() => useRetriedWrite<string, { id: string }>(kept)).result.current;
const lostAnswer = () => new TypeError('Synthetic lost answer');
function refusal(code: number, status: string) {
  const parsed = parseStatus(code, { error: { code, status, message: 'Synthetic refusal' } });
  if (!parsed) throw new Error('Synthetic refusal is invalid');
  return new RpcStatusError(parsed);
}

it('sends the same form again under its first request ID, and the next one under its own', async () => {
  const send = vi.fn<Send>().mockRejectedValueOnce(lostAnswer()).mockResolvedValue({ id: 'saved' });
  const retried = hook();
  await expect(retried.write('first', undefined, send)).rejects.toThrow('Synthetic lost answer');
  await retried.write('first', undefined, send);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(retried.lost()).toBeUndefined();
  await retried.write('first', undefined, send);
  expect(send.mock.calls[2]?.[2]).not.toBe(send.mock.calls[0]?.[2]);
});

it('asks for the lost write again before it writes a changed form over it, however often answers are lost', async () => {
  const saved = { id: 'saved' };
  const send = vi
    .fn<Send>()
    .mockRejectedValueOnce(lostAnswer())
    .mockRejectedValueOnce(refusal(503, 'UNAVAILABLE'))
    .mockResolvedValueOnce(saved)
    .mockRejectedValueOnce(lostAnswer())
    .mockResolvedValue({ id: 'changed' });
  const retried = hook();
  await expect(retried.write('first', undefined, send)).rejects.toThrow();
  await expect(retried.write('second', undefined, send)).rejects.toThrow();
  await expect(retried.write('second', undefined, send)).rejects.toThrow();
  await retried.write('second', undefined, send);
  expect(send.mock.calls.map(([form, original]) => [form, original])).toEqual([
    ['first', undefined],
    ['first', undefined],
    ['first', undefined],
    ['second', saved],
    ['second', saved],
  ]);
  const ids = send.mock.calls.map(([, , requestId]) => requestId);
  expect(ids[2]).toBe(ids[0]);
  expect(ids[3]).not.toBe(ids[0]);
  expect(ids[4]).toBe(ids[3]);
});

it('starts over after a refusal, which wrote nothing, and when the form is given up', async () => {
  const send = vi.fn<Send>().mockRejectedValueOnce(refusal(409, 'ABORTED')).mockRejectedValue(lostAnswer());
  const retried = hook();
  await expect(retried.write('first', undefined, send)).rejects.toThrow('Synthetic refusal');
  expect(retried.lost()).toBeUndefined();
  await expect(retried.write('second', undefined, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
  retried.forget();
  await expect(retried.write('third', undefined, send)).rejects.toThrow();
  expect(send.mock.calls.map(([form]) => form)).toEqual(['first', 'second', 'third']);
});

it('goes on with the lost write of a form that was closed and opened again', async () => {
  const send = vi.fn<Send>().mockResolvedValue({ id: 'saved' });
  await hook({ form: 'first', original: undefined, requestId: 'synthetic-request' }).write('first', undefined, send);
  expect(send.mock.calls).toEqual([['first', undefined, 'synthetic-request']]);
});
