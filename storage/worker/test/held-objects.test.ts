/**
 * What crosses the BackupObjects binding when a call fails (src/held-objects.ts): one reason, never an error's text,
 * and a log line that names only the kind of fault.
 */
import { Code } from '@ziyixi/proto/rpc-status';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { failure } from '../src/errors.ts';
import { callReason, reasonOnly } from '../src/held-objects.ts';

const logged: string[] = [];
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation((line: string) => void logged.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  logged.length = 0;
});

it("passes a refusal's reason on without a log line, and names a fault of its own code INTERNAL", () => {
  expect(reasonOnly(failure(Code.UNAVAILABLE, 'UNAVAILABLE')).message).toBe('UNAVAILABLE');
  expect(callReason(new Error('REVISION_CONFLICT')).message).toBe('REVISION_CONFLICT');
  expect(logged).toEqual([]);
  expect(reasonOnly(new TypeError('synthetic private text')).message).toBe('INTERNAL');
  expect(reasonOnly('synthetic private text').message).toBe('INTERNAL');
  expect(logged).toEqual([
    '{"event":"backup_objects_failed","error":"TypeError"}',
    '{"event":"backup_objects_failed","error":"none"}',
  ]);
});

it("names a failure of the Durable Object apart, with the runtime's marks and without its text", () => {
  const lost = Object.assign(new Error('Network connection lost.'), { retryable: true, remote: 'text' });
  expect(callReason(lost).message).toBe('STATE_LOST');
  expect(callReason(undefined).message).toBe('STATE_LOST');
  expect(logged).toEqual([
    '{"event":"backup_objects_state_lost","retryable":true,"overloaded":false,"remote":false}',
    '{"event":"backup_objects_state_lost","retryable":false,"overloaded":false,"remote":false}',
  ]);
});
