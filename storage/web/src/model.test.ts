/** What the pages draw from an overview: the days, the copies' cells, the totals, the room left and the requests. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BackupCopy_DrillState as Drill } from '@ziyixi/proto/storage/ui/v1/history_pb';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { bytes, DAY, percent, shortDay, utcDays } from './format.ts';
import {
  backupDay,
  copyCell,
  historyOf,
  lastWrite,
  modelOf,
  openingTotals,
  requestsOf,
  runway,
  weekGrowth,
  writtenOn,
  type DayRecord,
} from './model.ts';
import { appName, reasonOf } from './names.ts';
import { copying, drills, scanning, trash, writing } from './standing.ts';
import { NOW } from './test/now.ts';
import { dayOf, overviewOf } from './test/server.ts';

const GB = 1e9;
const record = (value: Partial<DayRecord>): DayRecord => ({
  start: null,
  files: null,
  bytes: 0,
  failures: 0,
  last: 0,
  ...value,
});

describe('amounts and days', () => {
  it('prints bytes in decimal units and small shares as less than one percent', () => {
    expect([0, 999, 1500, 12_345_678, 1.5e12].map(bytes)).toEqual(['0 B', '999 B', '1.5 KB', '12.3 MB', '1.5 TB']);
    expect([0, 0.004, 0.256, 1].map(percent)).toEqual(['0%', '不到 1%', '26%', '100%']);
  });

  it('counts UTC days, which turn in the afternoon of the owner', () => {
    expect(utcDays(Date.parse('2026-10-03T23:30:00-07:00'), 3)).toEqual(['2026-10-02', '2026-10-03', '2026-10-04']);
    expect(shortDay('2026-10-03')).toBe('10/3');
  });
});

describe('the days of every namespace', () => {
  const history = historyOf(
    overviewOf({
      days: [
        dayOf('a', 1, { startBytes: 10, objectCount: 2, writtenBytes: 5 }),
        dayOf('b', 1, { startBytes: 7 }),
        dayOf('b', 0, { objectCount: 0, writtenBytes: 0, failureCount: 3 }),
      ],
    }).days,
  );

  it('keeps a day nobody recorded apart from a day with nothing', () => {
    expect(openingTotals(history, ['2026-10-01', '2026-10-02', '2026-10-03'])).toEqual([null, 17, null]);
    expect(writtenOn(history, '2026-10-01')).toBeNull();
    expect(writtenOn(history, '2026-10-02')).toMatchObject({ files: 2, bytes: 5, failures: 0 });
    expect(writtenOn(history, '2026-10-03')).toMatchObject({ files: 0, failures: 3 });
  });

  it('takes the end of the day for the last write when only the day is known', () => {
    expect(lastWrite(history, 'a')).toBe(Date.parse('2026-10-03T00:00:00Z'));
    expect(lastWrite(history, 'b')).toBe(0);
  });
});

describe("a copy's day", () => {
  const cell = (value: DayRecord | undefined, day = '2026-10-01', first = '2026-09-28') =>
    copyCell(value, day, NOW, first);

  it('tells written, written after a retry, never written, nothing to write and unknown apart', () => {
    expect(cell(record({ files: 8, bytes: 2_000_000 }))).toEqual({ state: 'ok', text: '8 个文件，2 MB' });
    expect(cell(record({ files: 8, bytes: 2_000_000, failures: 2 }))).toEqual({
      state: 'warn',
      text: '8 个文件，2 MB；2 次没写成，重试后成功',
    });
    expect(cell(record({ files: 0, failures: 3 }))).toEqual({ state: 'danger', text: '3 次都没写成' });
    expect(cell(record({ start: 5 })).state).toBe('idle');
    expect(cell(undefined, '2026-09-20')).toEqual({ state: 'unknown', text: '没有记录' });
    expect(cell(undefined, '2026-10-01', '')).toEqual({ state: 'unknown', text: '没有记录' });
  });

  it('does not call today missed while it is still going', () => {
    expect(cell(undefined, '2026-10-03')).toEqual({ state: 'unknown', text: '今天还没写' });
    expect(cell(record({ files: 0, failures: 1 }), '2026-10-03').state).toBe('warn');
  });

  it('reads the day a drill restored from the backup name', () => {
    expect(backupDay('backups/2026-10-02T050000Z/')).toBe('2026-10-02');
    expect(backupDay('')).toBe('');
  });
});

describe('the room left', () => {
  const kept = (days: number, from: number) => [...Array<null>(5).fill(null), from, ...Array<number>(days).fill(from)];

  it('goes by the speed of the kept days', () => {
    expect(runway(kept(10, 100 * GB), 120 * GB, 500 * GB)).toEqual({
      number: '6',
      unit: '个月',
      sub: '按最近 10 天的速度（每天 +2 GB），到 500 GB',
    });
    expect(runway(kept(10, 100 * GB), 200 * GB, 500 * GB)).toMatchObject({ number: '30', unit: '天' });
    expect(runway(kept(10, 100 * GB), 100.1 * GB, 500 * GB).number).toBe('2 年以上');
  });

  it('says so when there is no speed yet, no growth or no room', () => {
    expect(runway(kept(2, 100 * GB), 120 * GB, 500 * GB).number).toBe('还算不出');
    expect(runway([null, null], 0, 500 * GB).number).toBe('还算不出');
    expect(runway(kept(10, 100 * GB), 90 * GB, 500 * GB).number).toBe('不会满');
    expect(runway(kept(10, 100 * GB), 500 * GB, 500 * GB).number).toBe('已经满了');
  });

  it('compares with the total seven days ago only when it was kept', () => {
    expect(weekGrowth([...Array<null>(20).fill(null), 100, 1, 1, 1, 1, 1, 1, 1], 130)).toBe(30);
    expect(weekGrowth([null, 100], 130)).toBeNull();
  });
});

describe('the requests', () => {
  it('counts absent files and conflicts as ordinary answers', () => {
    const counts = [1, 2, 3, 4, 5].map((outcome) => ({ outcome, operation: 5, requestCount: 1, objectCount: 1 }));
    expect(requestsOf(counts as never)).toMatchObject({ ok: 3, limited: 1, failed: 1, written: 5 });
  });
});

describe('names', () => {
  it('names a public app itself, a private one as Home does, and leaves the rest as they are', () => {
    const extra = [{ id: 'sample', name: '样例' }] as never;
    const asked = ['tasks-copies', 'recall', 'mail-hero', 'sample', 'sample-data', 'other'];
    expect(asked.map((name) => appName(name, extra))).toEqual([
      '任务',
      '浏览记录',
      '邮件 › 收件',
      '样例',
      '样例 data',
      'other',
    ]);
  });

  it('has a name for every app whose copies Storage keeps', () => {
    const { vars } = parse(readFileSync(join(import.meta.dirname, '../../wrangler.toml'), 'utf8')) as {
      readonly vars: Readonly<Record<string, string>>;
    };
    const kept = JSON.parse(vars.BACKUP_ROLLING_RETENTION ?? '[]') as string[];
    const written = Object.values(JSON.parse(vars.BACKUP_OBJECT_CALLERS ?? '{}') as Record<string, string>);
    expect(kept.length).toBeGreaterThan(10);
    expect([...kept, ...written].filter((namespace) => appName(namespace, []) === namespace)).toEqual([]);
  });

  it('tells a rate limit from an outage and shows a code it does not know', () => {
    expect(reasonOf('UNAVAILABLE', 429).title).toBe('被 Dropbox 限流');
    expect(reasonOf('UNAVAILABLE', 503).title).toBe('Dropbox 暂时不可用');
    expect(reasonOf('SOMETHING_NEW').title).toBe('请求失败（SOMETHING_NEW）');
  });
});

describe('how each step stands', () => {
  const model = (init: Parameters<typeof overviewOf>[0] = {}) => modelOf(overviewOf(init), NOW);

  it('says what happened today when nothing is wrong', () => {
    const usual = model();
    expect(writing(usual)).toEqual({ state: 'ok', text: '今天 7 个' });
    // The VPS copy never came.
    expect(copying(usual)).toEqual({ state: 'warn', text: '1 / 2 最近一天到齐' });
    expect(scanning(usual)).toEqual({ state: 'ok', text: '3 天前对过一遍' });
    expect(trash(usual)).toEqual({ state: 'ok', text: '1 批，10/8 起删除' });
    expect(drills(usual)).toEqual({ state: 'ok', text: '2 / 3 通过' });
  });

  it('says when the trash is emptied from the namespaces whose cleanup is on alone', () => {
    const { cleanupBatches, quota } = overviewOf();
    const [batch] = cleanupBatches;
    const later = {
      ...batch,
      namespace: 'vps-copies',
      manifestId: 'sample-2',
      purgeTime: timestampFromMs(NOW + 8 * DAY),
    };
    const batches = [batch as never, later as never];
    const on = (...names: string[]) =>
      model({
        cleanupBatches: batches,
        quota: { ...quota, namespaces: names.map((name) => ({ name, cleanupEnabled: true })) } as never,
      });
    expect(trash(on('namespaces/tasks-copies', 'namespaces/vps-copies')).text).toBe('2 批，10/8 起删除');
    expect(trash(on('namespaces/vps-copies')).text).toBe('2 批，10/11 起删除');
    expect(trash(on())).toEqual({ state: 'ok', text: '2 批，先不删' });
  });

  it('waits for the first day of counting before it calls a copy missing, and for the first backup of a new app', () => {
    expect(copying(model({ firstCountedDay: '' }))).toMatchObject({ state: 'unknown', text: '1 / 2 已经记到' });
    const { copies } = overviewOf();
    const fresh = { ...copies[0], drillState: Drill.FAILED, failureReason: 'no_backup', lastPassTime: undefined };
    expect(drills(model({ copies: [fresh as never] }))).toEqual({ state: 'unknown', text: '0 / 1 通过' });
    const lost = { ...fresh, lastPassTime: copies[0]?.drillTime };
    expect(drills(model({ copies: [lost as never] }))).toMatchObject({ state: 'danger' });
  });

  it('names what stops the writes: no connection, an error nothing answered yet, a full quota', () => {
    const settings = overviewOf().settings;
    expect(writing(model({ settings: { ...settings, connected: false } as never }))).toMatchObject({
      state: 'danger',
      text: '没连上 Dropbox',
    });
    // A full Dropbox still answers reads, so only a later write shows that it recovered.
    const full = {
      ...settings,
      lastProviderError: 'INSUFFICIENT_SPACE',
      lastProviderErrorTime: settings?.lastSuccessTime,
    };
    expect(writing(model({ settings: full as never }))).toMatchObject({ state: 'danger', text: 'Dropbox 空间不足' });
    const past = { ...full, lastProviderError: 'UNAVAILABLE', lastProviderErrorTime: settings?.lastWriteSuccessTime };
    expect(writing(model({ settings: past as never })).state).toBe('ok');
    const quota = { ...overviewOf().quota, state: 3 };
    expect(writing(model({ quota: quota as never }))).toMatchObject({ state: 'danger', text: '备份额度满了' });
  });

  it('warns before the account or the quota is full', () => {
    const { space, quota } = overviewOf();
    const account = { ...space, usedBytes: 0.9 * (space?.allocatedBytes ?? 0) };
    expect(writing(model({ space: account as never }))).toMatchObject({
      state: 'warn',
      text: 'Dropbox 快满了',
      title: 'Dropbox 已经用了 90%',
    });
    const nearly = { ...quota, state: 2, usedBytes: 400 * GB };
    expect(writing(model({ quota: nearly as never }))).toMatchObject({
      state: 'warn',
      text: '备份额度快满了',
      title: '备份额度已经用了 80%',
    });
  });

  it('says nothing is known before the first scan, copy or drill', () => {
    const empty = modelOf(overviewOf({ objectScan: undefined, copies: [], cleanupBatches: [] }), NOW);
    expect([scanning(empty), copying(empty), drills(empty)].map((each) => each.state)).toEqual(
      Array(3).fill('unknown'),
    );
    expect(trash(empty)).toEqual({ state: 'idle', text: '空的' });
  });
});
