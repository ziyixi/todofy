import { describe, expect, it, vi } from 'vitest';
import { FULL_DATABASE_BYTES } from '../src/limits.ts';
import { Store } from '../src/store.ts';

describe('the answer to a call', () => {
  it('is kept until the database is full; then only its number is', () => {
    const exec = vi.fn(() => ({ toArray: () => [], rowsRead: 0, rowsWritten: 0 }));
    const kept = (databaseSize: number) => {
      exec.mockClear();
      new Store({ databaseSize, exec } as unknown as SqlStorage).keepAnswer(1, { status: 200, type: 'x', body: 'y' });
      return exec.mock.calls.length;
    };
    expect([kept(FULL_DATABASE_BYTES), kept(FULL_DATABASE_BYTES + 1)]).toEqual([1, 0]);
  });
});
