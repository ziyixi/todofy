/** Unit tests for UTF-8 JSON daily account balances parser, validator, and chunker. Synthetic data only. */
import { AccountKind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { describe, expect, it } from 'vitest';
import { BalanceImportError, chunkBalanceEntries, parseBalanceImportJson } from './balance-import.ts';

const baseDoc = (balances: unknown[], overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: 'ledger-balances',
    version: 1,
    start_day: '2025-01-01',
    end_day: '2026-12-24',
    balances,
    ...overrides,
  });

describe('parseBalanceImportJson', () => {
  it('parses normal balances, BOM, missing days, negative balances, credit & loan as-is without flipping sign', () => {
    const json =
      '\uFEFF' +
      baseDoc([
        { date: '2025-01-01', account: 'Example Checking', account_mask: '0000', kind: 'checking', balance: 123.45 },
        { date: '2025-01-10', account: 'Example Checking', account_mask: '0000', kind: 'checking', balance: -50.25 },
        { date: '2025-01-01', account: 'Example Card', account_mask: '0011', kind: 'credit', balance: 850.5 },
        { date: '2025-01-01', account: 'Example Auto Loan', account_mask: '0022', kind: 'loan', balance: 18500 },
      ]);
    const parsed = parseBalanceImportJson(json);
    expect(parsed.startDay).toBe('2025-01-01');
    expect(parsed.endDay).toBe('2026-12-24');
    expect(parsed.entries).toEqual([
      {
        day: '2025-01-01',
        account: 'Example Checking',
        accountEnding: '0000',
        kind: AccountKind.CHECKING,
        balanceCents: 12_345,
      },
      {
        day: '2025-01-10',
        account: 'Example Checking',
        accountEnding: '0000',
        kind: AccountKind.CHECKING,
        balanceCents: -5_025,
      },
      {
        day: '2025-01-01',
        account: 'Example Card',
        accountEnding: '0011',
        kind: AccountKind.CREDIT,
        balanceCents: 85_050,
      },
      {
        day: '2025-01-01',
        account: 'Example Auto Loan',
        accountEnding: '0022',
        kind: AccountKind.LOAN,
        balanceCents: 1_850_000,
      },
    ]);
  });

  it('accepts empty account name, omitted account_mask, same name with different masks and same name+mask with different kinds', () => {
    const json = baseDoc([
      { date: '2025-01-01', account: '', kind: 'checking', balance: 10 },
      { date: '2025-01-01', account: '', account_mask: '0001', kind: 'checking', balance: 20 },
      { date: '2025-01-01', account: 'Example Bank', account_mask: '0001', kind: 'checking', balance: 100 },
      { date: '2025-01-01', account: 'Example Bank', account_mask: '0002', kind: 'checking', balance: 200 },
      { date: '2025-01-01', account: 'Example Bank', account_mask: '0001', kind: 'savings', balance: 300 },
      { date: '2025-01-01', account: 'Example Bank', account_mask: '0001', kind: 'loan', balance: 400 },
    ]);
    const parsed = parseBalanceImportJson(json);
    expect(parsed.entries).toHaveLength(6);
    expect(parsed.entries[0]).toMatchObject({
      account: '',
      accountEnding: '',
      kind: AccountKind.CHECKING,
      balanceCents: 1000,
    });
    expect(parsed.entries[5]).toMatchObject({
      account: 'Example Bank',
      accountEnding: '0001',
      kind: AccountKind.LOAN,
      balanceCents: 40_000,
    });
  });

  it('rejects invalid rows with exact 1-based row number and never echoes amounts or account names', () => {
    const validRow = {
      date: '2025-01-01',
      account: 'SecretAccountAlpha',
      account_mask: '0001',
      kind: 'checking',
      balance: 999.99,
    };
    const cases: [string, RegExp][] = [
      [baseDoc([validRow, { ...validRow, date: '2024-12-31' }]), /^第 2 条：date 不在 start_day 到 end_day 范围内$/],
      [baseDoc([validRow, { ...validRow, date: '2026-02-30' }]), /^第 2 条：date 必须是合法日期/],
      [baseDoc([validRow, { ...validRow, balance: 111.11 }]), /^第 2 条：与第 1 条重复/],
      [
        // Collides after trailing-digit normalization
        baseDoc([
          { date: '2025-01-01', account: 'SecretAccount (0001)', kind: 'checking', balance: 100 },
          { date: '2025-01-01', account: 'SecretAccount', account_mask: '0001', kind: 'checking', balance: 200 },
        ]),
        /^第 2 条：与第 1 条重复/,
      ],
      [baseDoc([validRow, { ...validRow, date: '2025-01-02', kind: 'credit_card' }]), /^第 2 条：不支持的账户类型/],
      [baseDoc([validRow, { ...validRow, date: '2025-01-02', kind: 'mystery' }]), /^第 2 条：不支持的账户类型/],
      [
        baseDoc([validRow, { ...validRow, date: '2025-01-02', balance: 12.345 }]),
        /^第 2 条：balance 最多保留两位小数$/,
      ],
      [baseDoc([validRow, { ...validRow, date: '2025-01-02', balance: '12.34' }]), /^第 2 条：balance 必须是有限数字$/],
      [
        baseDoc([validRow, { ...validRow, date: '2025-01-02', balance: 30_000_000 }]),
        /^第 2 条：balance 超出可存储范围$/,
      ],
    ];
    for (const [text, pattern] of cases) {
      let thrown: unknown;
      try {
        parseBalanceImportJson(text);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(BalanceImportError);
      const message = (thrown as Error).message;
      expect(message).toMatch(pattern);
      expect(message).not.toMatch(/SecretAccount|999\.99|111\.11|12\.345|credit_card|mystery/);
    }
  });

  it('rejects bad headers, empty arrays, and malformed JSON', () => {
    expect(() => parseBalanceImportJson('{bad')).toThrow(/UTF-8 JSON/);
    expect(() => parseBalanceImportJson(baseDoc([], { format: 'other' }))).toThrow(/ledger-balances/);
    expect(() => parseBalanceImportJson(baseDoc([], { version: 2 }))).toThrow(/version/);
    expect(() => parseBalanceImportJson(baseDoc([], { start_day: '2026-01-02', end_day: '2026-01-01' }))).toThrow(
      /不能晚于/,
    );
    expect(() => parseBalanceImportJson(baseDoc([]))).toThrow(/没有任何余额记录/);
  });

  it('parses and chunks 50,000 rows cleanly with contiguous rowOffset values', () => {
    const rows = Array.from({ length: 50_000 }, (_, index) => {
      const dayNum = Math.floor(index / 50);
      const acctNum = index % 50;
      const day = new Date(Date.UTC(2025, 0, 1 + dayNum)).toISOString().slice(0, 10);
      return {
        date: day,
        account: `Example Acct ${String(acctNum + 1)}`,
        account_mask: String(1000 + acctNum),
        kind: acctNum % 10 === 0 ? 'loan' : 'checking',
        balance: 100 + acctNum,
      };
    });
    const parsed = parseBalanceImportJson(baseDoc(rows, { start_day: '2025-01-01', end_day: '2028-12-31' }));
    expect(parsed.entries).toHaveLength(50_000);
    const chunks = chunkBalanceEntries(parsed.entries);
    expect(chunks.length).toBeGreaterThanOrEqual(25);
    let expectedOffset = 0;
    for (const chunk of chunks) {
      expect(chunk.rowOffset).toBe(expectedOffset);
      expect(chunk.entries.length).toBeGreaterThan(0);
      expect(chunk.entries.length).toBeLessThanOrEqual(2000);
      expectedOffset += chunk.entries.length;
    }
    expect(expectedOffset).toBe(50_000);
  });
});
