import { LedgerTransaction_Kind as Kind } from '@ziyixi/proto/money/feed/v1/ledger_feed_pb';
import { centsOf, ExportFileError, openDays, partsOf, readExport, type FileEntry } from './export-file.ts';

const HEADER = 'date,name,amount,status,category,parent category,excluded,type,account,account mask,note,recurring';
const file = (...lines: string[]) => [HEADER, ...lines].join('\n');

describe('readExport', () => {
  it('reads the columns the ledger keeps, sorted by day, and no note', () => {
    const entries = readExport(
      file(
        '2024-05-15,公司工资,"-3,100.00",posted,,,false,income,活期账户,2222,,',
        '2024-05-02,"街角超市, 二店",45.1,pending,买菜,吃,true,regular,日常信用卡,1111,私人备注,',
        '2024-06-01,转到券商账户,500,posted,,,false,internal transfer,活期账户,2222,,',
      ),
    );
    expect(entries[0]).toEqual({
      day: '2024-05-02',
      merchant: '街角超市, 二店',
      amountCents: 4_510,
      kind: Kind.SPENDING,
      category: '买菜',
      parentCategory: '吃',
      account: '日常信用卡',
      accountEnding: '1111',
      pending: true,
      excluded: true,
    });
    expect(entries.map((entry) => [entry.kind, entry.amountCents]).slice(1)).toEqual([
      [Kind.INCOME, -310_000],
      [Kind.TRANSFER, 50_000],
    ]);
  });

  it('recognizes a mixed-case exclusion flag', () => {
    expect(readExport(file('2026-02-11,Shop,1.25,posted,,,TrUe,regular,Card,1111,,'))[0]?.excluded).toBe(true);
  });

  it('finds the columns wherever they stand', () => {
    const text = '\uFEFFAccount,Type,Amount,Name,Date\n卡,regular,1.00,店,2024-01-02';
    expect(readExport(text)[0]).toMatchObject({ account: '卡', accountEnding: '', amountCents: 100, category: '' });
  });

  it('says what is wrong with a file it cannot use', () => {
    expect(() => readExport('')).toThrow(ExportFileError);
    expect(() => readExport('date,name\n2024-01-02,店')).toThrow('amount、type、account');
    expect(() => readExport(file('2024-01-02,店,一块,posted,,,false,regular,卡,1,,'))).toThrow('第 2 行');
  });
});

describe('centsOf', () => {
  it.each([
    ['12.5', 1_250],
    ['-0.07', -7],
    ['$1,234.560', 123_456],
    ['3', 300],
    ['1.005', null],
    ['', null],
    ['1e3', null],
  ])('%s', (text, cents) => {
    expect(centsOf(text)).toBe(cents);
  });
});

describe('openDays', () => {
  const ledger = { start: '2026-01-01', end: '2026-06-30', missing: [{ start: '2026-03-05', end: '2026-03-07' }] };

  it('leaves the days that were handed over alone', () => {
    expect(openDays({ start: '2024-02-01', end: '2026-07-04' }, ledger)).toEqual([
      { start: '2024-02-01', end: '2025-12-31' },
      { start: '2026-03-05', end: '2026-03-07' },
      { start: '2026-07-01', end: '2026-07-04' },
    ]);
    expect(openDays({ start: '2026-03-06', end: '2026-05-01' }, ledger)).toEqual([
      { start: '2026-03-06', end: '2026-03-07' },
    ]);
  });

  it('takes the whole file for an empty ledger', () => {
    const days = { start: '2024-02-01', end: '2024-02-03' };
    expect(openDays(days, { start: '', end: '', missing: [] })).toEqual([days]);
  });
});

describe('partsOf', () => {
  const [row] = readExport(file('2024-01-02,店,1,posted,,,false,regular,卡,1,,')) as [FileEntry];
  const on = (day: string, count: number) => Array.from({ length: count }, () => ({ ...row, day }));

  it('covers every day once, in calls of at most a year', () => {
    const parts = partsOf([], { start: '2022-03-01', end: '2024-05-10' });
    expect(parts.map(({ start, end }) => [start, end])).toEqual([
      ['2022-03-01', '2023-03-01'],
      ['2023-03-02', '2024-03-01'],
      ['2024-03-02', '2024-05-10'],
    ]);
  });

  it('never splits a day between two calls', () => {
    const entries = [...on('2024-01-02', 1_500), ...on('2024-01-03', 700), ...on('2024-01-04', 5)];
    const parts = partsOf(entries, { start: '2024-01-01', end: '2024-01-05' });
    expect(parts.map((part) => [part.start, part.end, part.entries.length])).toEqual([
      ['2024-01-01', '2024-01-02', 1_500],
      ['2024-01-03', '2024-01-05', 705],
    ]);
  });

  it('refuses a day no person has', () => {
    expect(() => partsOf(on('2024-01-02', 2_001), { start: '2024-01-02', end: '2024-01-02' })).toThrow(ExportFileError);
  });
});
