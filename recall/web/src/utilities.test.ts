/**
 * The day, format, health and API helpers the views share: local days and their steps, dates, durations and counts in
 * the owner's words, the health thresholds, and the API's error mapping, retries and paging.
 */
import { HttpEncodeError, HttpResponseError, RpcStatusError } from '@ziyixi/proto/http-client';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { DeviceStatusSchema, ServiceStatusSchema } from '@ziyixi/proto/recall/ui/v1/status_pb';
import { Code, parseStatus, RpcError, statusBody } from '@ziyixi/proto/rpc-status';
import { ApiError, errorMessage, listAll, toApiError, withRetry } from './api.ts';
import { addDays, dayKey, dayStart, hourStart, parseDay } from './day.ts';
import { ago, clock, compact, count, dateText, dayTitle, duration, monthText, ms, shortWhen, span } from './format.ts';
import { backupLate, behindText, consumerName, late, statusParts, STORAGE_HIGH_MIB } from './health.ts';
import { HOUR, MINUTE, NOW } from './test/fakeServer.ts';

describe('day, format, health, and api helpers', () => {
  it('parses and steps local days, rejecting impossible calendar dates', () => {
    expect(parseDay(' 2026-10-09 ')).toBe('2026-10-09');
    expect(parseDay('2026/2/5')).toBe('2026-02-05');
    expect(parseDay('2024-02-29')).toBe('2024-02-29');
    expect(parseDay('2026-02-29')).toBeNull();
    expect(parseDay('2026-13-01')).toBeNull();
    expect(parseDay('not-a-date')).toBeNull();

    const start = dayStart('2026-10-09');
    expect(dayKey(start)).toBe('2026-10-09');
    expect(addDays('2026-10-09', 1)).toBe('2026-10-10');
    expect(addDays('2026-10-01', -1)).toBe('2026-09-30');
    expect(hourStart('2026-10-09', 14) - start).toBe(14 * HOUR);
  });

  it('formats dates, durations, spans, relative times, and compact counts', () => {
    const now = new Date(2026, 9, 9, 14, 20).getTime();
    const earlierToday = new Date(2026, 9, 9, 9, 5).getTime();
    const lastYear = new Date(2025, 2, 1, 10, 0).getTime();
    expect(ms(undefined)).toBeNull();
    expect(ms(timestampFromMs(now))).toBe(now);
    expect(dateText(earlierToday, now)).toBe('10月9日');
    expect(dateText(lastYear, now)).toBe('2025年3月1日');
    expect(dayTitle(earlierToday, now)).toBe('10月9日 周五');
    expect(clock(earlierToday)).toBe('09:05');
    expect(shortWhen(earlierToday, now)).toBe('今天 09:05');
    expect(shortWhen(lastYear, now)).toBe('2025年3月1日');
    expect(monthText(lastYear)).toBe('2025年3月');
    expect(duration(25)).toBe('25 秒');
    expect(duration(28 * 60)).toBe('28 分');
    expect(duration(2 * 3600)).toBe('2 小时');
    expect(duration(4 * 3600 + 12 * 60)).toBe('4 小时 12 分');
    expect(span(10_000)).toBe('1 分钟');
    expect(span(5 * HOUR)).toBe('5 小时');
    expect(span(72 * HOUR)).toBe('3 天');
    expect(ago(now - 30_000, now)).toBe('刚刚');
    expect(ago(now - 3 * MINUTE, now)).toBe('3 分钟前');
    expect(count(20_000)).toBe('20,000');
    expect(compact(9_876)).toBe('9,876');
    expect(compact(220_000)).toBe('22.0 万');
    expect(compact(1_234_567)).toBe('123 万');
  });

  it('truncates behindText at 500+, retires 30-day silent desktop devices, and warns at STORAGE_HIGH_MIB', () => {
    expect(behindText(12)).toBe('12 条');
    expect(behindText(500)).toBe('500+ 条');
    expect(behindText(999)).toBe('500+ 条');
    expect(consumerName('nas')).toBe('NAS');
    expect(consumerName('backup-disk')).toBe('backup-disk');
    expect(late(null, NOW)).toBe(false);
    expect(late(NOW - 25 * HOUR, NOW)).toBe(true);
    expect(backupLate(timestampFromMs(NOW - 48 * HOUR), timestampFromMs(NOW - 2 * HOUR), NOW)).toBe(false);
    expect(backupLate(timestampFromMs(NOW - 48 * HOUR), timestampFromMs(NOW - 30 * HOUR), NOW)).toBe(true);

    const retiredDesktop = create(DeviceStatusSchema, {
      deviceId: 'retired',
      label: 'Old Mac',
      stale: true,
      mobile: false,
      lastHeartbeatTime: timestampFromMs(NOW - 31 * 24 * HOUR),
    });
    const activeStaleDesktop = create(DeviceStatusSchema, {
      deviceId: 'active-stale',
      label: 'Work Mac',
      stale: true,
      mobile: false,
      lastHeartbeatTime: timestampFromMs(NOW - 2 * 24 * HOUR),
    });
    const statusWithRetired = create(ServiceStatusSchema, {
      devices: [retiredDesktop],
      dropboxBackup: { connected: true, pendingCount: 0 },
      storageUsedMib: STORAGE_HIGH_MIB,
    });
    const partsRetired = statusParts(statusWithRetired, NOW);
    expect(partsRetired.map((el) => [el.textContent, el.className])).toEqual([
      ['最近连接 31 天前', ''],
      ['Dropbox 已备份', ''],
      ['存储接近上限', 'problem'],
    ]);

    const statusWithActiveStale = create(ServiceStatusSchema, {
      devices: [retiredDesktop, activeStaleDesktop],
      dropboxBackup: {
        connected: true,
        pendingCount: 500,
        oldestPendingTime: timestampFromMs(NOW - 30 * HOUR),
        connectTime: timestampFromMs(NOW - 48 * HOUR),
      },
      storageUsedMib: STORAGE_HIGH_MIB - 1,
    });
    const partsStale = statusParts(statusWithActiveStale, NOW);
    expect(partsStale.map((el) => [el.textContent, el.className])).toEqual([
      ['Work Mac 2 天没有连接', 'problem'],
      ['Dropbox 落后 500+ 条', 'problem'],
    ]);
  });

  it('maps RPC, encode, and response failures via toApiError, retries transient errors, and paginates listAll', async () => {
    const existing = new ApiError(400, 'BAD_REQUEST', '已有错误');
    expect(toApiError(existing)).toBe(existing);
    expect(existing.transient).toBe(false);
    expect(errorMessage(existing)).toBe('已有错误');
    expect(errorMessage(new Error('other'))).toBe('出了点问题，请稍后重试');

    const etagStatus = parseStatus(
      409,
      statusBody(new RpcError(Code.ABORTED, 'ETAG_MISMATCH', 'stale'), {
        domain: 'recall.ziyixi.science',
        localized: { locale: 'zh-CN', message: '服务端文案' },
      }),
    )!;
    expect(toApiError(new RpcStatusError(etagStatus))).toMatchObject({
      status: 409,
      reason: 'ETAG_MISMATCH',
      message: '设置已在别处修改，已载入最新内容',
      transient: false,
    });

    const localizedStatus = parseStatus(
      400,
      statusBody(new RpcError(Code.FAILED_PRECONDITION, 'DEVICE_NOT_EMPTY', 'not empty'), {
        domain: 'recall.ziyixi.science',
        localized: { locale: 'zh-CN', message: '设备非空' },
      }),
    )!;
    expect(toApiError(new RpcStatusError(localizedStatus))).toMatchObject({
      status: 400,
      reason: 'DEVICE_NOT_EMPTY',
      message: '设备非空',
    });

    expect(toApiError(new HttpEncodeError('bad mask'))).toMatchObject({
      status: 400,
      reason: 'BAD_REQUEST',
      message: '输入有误',
      transient: false,
    });
    expect(toApiError(new HttpResponseError(502, '<html>'))).toMatchObject({
      status: 502,
      reason: 'BAD_RESPONSE',
      message: '服务返回了无法识别的响应（HTTP 502）',
      transient: true,
    });
    expect(toApiError('unexpected')).toMatchObject({ status: 0, reason: 'BAD_RESPONSE', transient: true });

    let attempts = 0;
    const recovered = await withRetry(() => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new ApiError(503, 'UNAVAILABLE', 'busy'));
      return Promise.resolve('ok');
    }, 1);
    expect([recovered, attempts]).toEqual(['ok', 2]);

    let badAttempts = 0;
    await expect(
      withRetry(() => {
        badAttempts += 1;
        return Promise.reject(new ApiError(500, 'INTERNAL', 'bug'));
      }, 1),
    ).rejects.toThrow('bug');
    expect(badAttempts).toBe(1);

    const pages: Record<string, { items: number[]; next: string }> = {
      '': { items: [1, 2], next: 'p2' },
      p2: { items: [3], next: 'p3' },
      p3: { items: [4], next: '' },
    };
    expect(await listAll((token) => Promise.resolve(pages[token]!), 2)).toEqual([1, 2, 3]);
    expect(await listAll((token) => Promise.resolve(pages[token]!), 5)).toEqual([1, 2, 3, 4]);
  });
});
