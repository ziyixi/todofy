import { describe, expect, it } from 'vitest';
import type { StoredGrant } from '../src/grants.ts';
import { Ledger, type AskedCall, type KeptAnswer } from '../src/ledger.ts';
import { CHANGES_PER_MINUTE, READS_PER_MINUTE } from '../src/limits.ts';
import type { AnswerRow, CallRow, Store } from '../src/store.ts';

const NOTHING = { read_apps: [], change_apps: [], methods: [] };
const READ = 'watch/watch.ui.v1.WatchUiService.ListWatches';
const CHANGE = 'watch/watch.ui.v1.WatchUiService.CreateWatch';
const NOON = Date.UTC(2026, 0, 5, 12);
const DONE: KeptAnswer = { status: 200, type: 'application/json', body: '{}' };

/** A ledger over two programs whose key is `digest` and who may do `granted`; the calls noted, the newest last. */
function ledgerWith(granted: StoredGrant) {
  const may = { granted };
  const noted: Pick<CallRow, 'program' | 'refusal'>[] = [];
  const answers = new Map<string, Partial<AnswerRow>>();
  const store = {
    program: (id: string) =>
      id === 'one' || id === 'two' ? { id, digest: 'digest', stopped: false, granted: may.granted } : undefined,
    addCall: ({ program, refusal = '' }: Parameters<Store['addCall']>[0]) => noted.push({ program, refusal }),
    endCall: () => undefined,
    answer: (program: string, key: string) => answers.get(`${program} ${key}`),
    expectAnswer: (program: string, key: string, call: object) =>
      answers.set(`${program} ${key}`, { ...call, status: 0 }),
    keepAnswer: (call: number, kept: KeptAnswer) => {
      for (const row of answers.values()) if (row.call === call) Object.assign(row, kept);
    },
  };
  return { ledger: new Ledger(store as unknown as Store), may, noted };
}

let numbers = 0;
const call = (method: string, id = 'one'): AskedCall => ({
  caller: { id, digest: 'digest' },
  method,
  numbered: method === READ ? null : { key: `number-${String((numbers += 1))}`, fingerprint: 'the same' },
});

describe('a program', () => {
  it('may read and change so often in a minute of the clock, and is told when the next one begins', () => {
    const { ledger, noted } = ledgerWith({ ...NOTHING, change_apps: ['watch'] });
    const at = NOON + 14_500;
    const admitted = (method: string, times: number) =>
      Array.from({ length: times }, () => ledger.admit(call(method), at)).filter((answer) => 'call' in answer).length;
    expect(admitted(READ, READS_PER_MINUTE + 1)).toBe(READS_PER_MINUTE);
    expect(admitted(CHANGE, CHANGES_PER_MINUTE + 1)).toBe(CHANGES_PER_MINUTE);
    expect(ledger.admit(call(READ), at)).toEqual({ refused: 'RATE_LIMITED', retryAfterSeconds: 46 });
    expect(noted.filter(({ refusal }) => refusal !== '')).toEqual([{ program: 'one', refusal: 'RATE_LIMITED' }]);
    expect(ledger.admit(call(READ, 'two'), at)).toHaveProperty('call');
    expect(ledger.admit(call(READ), NOON + 59_999)).toEqual({ refused: 'RATE_LIMITED', retryAfterSeconds: 1 });
    expect(ledger.admit(call(READ), NOON + 60_000)).toHaveProperty('call');
    expect(ledger.admit(call(CHANGE), NOON + 60_000)).toHaveProperty('call');
  });

  it('gets no kept answer after what made it was taken back', () => {
    const { ledger, may } = ledgerWith({ ...NOTHING, change_apps: ['watch'] });
    const change = call(CHANGE);
    const first = ledger.admit(change, NOON);
    if (!('call' in first)) throw new Error('not admitted');
    ledger.settle({ call: first.call, status: 200, durationMs: 1, answer: DONE });
    expect(ledger.admit(change, NOON)).toEqual({ replay: DONE });
    may.granted = { ...NOTHING, read_apps: ['watch'] };
    expect(ledger.admit(change, NOON)).toEqual({ refused: 'NOT_GRANTED' });
  });
});
