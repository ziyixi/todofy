/** The bytes a request is frozen as, and what every answer TaskInbox may give means: created, refused or a retry. */
import { describe, expect, it } from 'vitest';
import { backoffMs, freezeTask, outcomeOf } from '../src/index.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-10-01T14:00:05Z');
const ID = '00000000-0000-4000-8000-000000000001';

describe('freezeTask', () => {
  it('keeps a request TaskInbox takes, byte for byte', () => {
    const request = { request_id: ID, title: 'Synthetic', subtasks: [{ title: 'One', description: 'x' }] };
    expect(freezeTask(request)).toBe(JSON.stringify(request));
    expect(freezeTask({ request_id: ID, title: 'x'.repeat(500), description: 'x'.repeat(16000) })).not.toBeNull();
  });

  it('answers null for one it would refuse', () => {
    const subtasks = (count: number) => Array.from({ length: count }, () => ({ title: 'Synthetic' }));
    expect(freezeTask({ request_id: ID, title: 'x', subtasks: subtasks(30) })).not.toBeNull();
    for (const request of [
      { request_id: 'not-a-uuid', title: 'x' },
      { request_id: ID, title: '  ' },
      { request_id: ID, title: 'x'.repeat(501) },
      { request_id: ID, title: 'x', description: 'x'.repeat(16001) },
      { request_id: ID, title: 'x', subtasks: subtasks(31) },
      { request_id: ID, title: 'x', subtasks: [{ title: '' }] },
    ])
      expect(freezeTask(request), JSON.stringify(request).slice(0, 80)).toBeNull();
  });
});

describe("TaskInbox's answers", () => {
  it('maps every outcome', () => {
    expect(outcomeOf({ answer: { task_id: 't1', subtask_ids: [], replayed: false } }, 1, NOW)).toEqual({
      kind: 'done',
      code: 'created',
    });
    expect(outcomeOf({ answer: { task_id: 't1', subtask_ids: ['s1'], replayed: true } }, 2, NOW)).toEqual({
      kind: 'done',
      code: 'replayed',
    });
    expect(outcomeOf({ answer: 'created' }, 2, NOW)).toEqual({
      kind: 'retry',
      code: 'unreadable',
      afterMs: 10 * MINUTE,
      unrecorded: false,
    });
    expect(outcomeOf({ error: new Error('invalid_input') }, 1, NOW)).toEqual({
      kind: 'refused',
      code: 'invalid_input',
    });
    // Nothing was created: the next UTC day, and another reminder may take the row over.
    expect(outcomeOf({ error: new Error('daily_limit') }, 1, NOW)).toEqual({
      kind: 'retry',
      code: 'daily_limit',
      afterMs: Date.parse('2026-10-02T00:00:00Z') - NOW,
      unrecorded: true,
    });
    expect(outcomeOf({ error: new Error('daily_limit') }, 1, Date.parse('2026-10-01T23:59:59Z'))).toMatchObject({
      afterMs: 5 * MINUTE,
    });
    for (const error of [new Error('unavailable'), new TypeError('binding'), 'not an error']) {
      expect(outcomeOf({ error }, 3, NOW)).toEqual({
        kind: 'retry',
        code: 'unavailable',
        afterMs: 20 * MINUTE,
        unrecorded: false,
      });
    }
  });

  it('backs off from 5 minutes to 6 hours', () => {
    expect([0, 1, 2, 3, 4, 8, 50].map(backoffMs)).toEqual([
      5 * MINUTE,
      5 * MINUTE,
      10 * MINUTE,
      20 * MINUTE,
      40 * MINUTE,
      6 * HOUR,
      6 * HOUR,
    ]);
  });
});
