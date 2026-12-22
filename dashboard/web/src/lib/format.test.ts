import {
  formatUsedOf,
  browserTimeZone,
  formatBytesBinary,
  formatBytesDecimal,
  formatClock,
  formatCpu,
  formatDayHour,
  formatDayTime,
  formatUtcDay,
  formatDuration,
  formatPercent,
  formatQuantity,
  formatRelative,
  formatTime,
  utcDayBefore,
} from './format';
import { httpsUrl } from './url';

const now = new Date('2026-09-29T17:00:00.000Z');

describe('format', () => {
  it('uses the browser time zone (Asia/Shanghai in tests)', () => {
    expect(browserTimeZone()).toBe('Asia/Shanghai');
    expect(formatTime('2026-09-29T16:30:00.000Z', now)).toBe('9月30日 00:30');
    // 16:00 UTC on 12-31 is already 2026-01-01 in Shanghai: the current year, so no year is shown.
    expect(formatTime('2025-12-31T16:00:00Z', now)).toBe('1月1日 00:00');
    expect(formatTime('2025-12-31T15:00:00Z', now)).toBe('2025年12月31日 23:00');
    expect(formatClock('2026-09-29T16:05:00Z')).toBe('00:05');
  });

  it('formats relative times and durations in words', () => {
    expect(formatRelative('2026-09-29T16:30:00Z', now)).toBe('30分钟前');
    expect(formatRelative('2026-09-29T19:00:00Z', now)).toBe('2小时后');
    expect(formatRelative('2026-09-29T16:59:40Z', now)).toBe('刚刚');
    // A day or more apart: calendar days in the browser's zone (now is 01:00 on 9-30 in Asia/Shanghai), as the date reads.
    expect(formatRelative('2026-09-28T16:00:00Z', now)).toBe('昨天'); // 9-29 00:00, 25 hours back
    expect(formatRelative('2026-09-27T16:30:00Z', now)).toBe('前天'); // 9-28 00:30
    // 9-26 23:34 is 3 days and an hour back, but four calendar days: 4天前, not 3天前.
    expect(formatRelative('2026-09-26T15:34:00Z', now)).toBe('4天前');
    expect(formatRelative('2026-09-28T15:30:00Z', now)).toBe('前天'); // 9-28 23:30, 25.5 hours back
    expect(formatRelative('2026-09-27T15:30:00Z', now)).toBe('3天前'); // 9-27 23:30
    expect(formatRelative('2026-10-01T17:00:00Z', now)).toBe('后天'); // 10-2 01:00
    // Under a day stays in hours, also across midnight.
    expect(formatRelative('2026-09-29T15:30:00Z', now)).toBe('1小时前');
    expect(formatRelative('2026-09-28T18:00:00Z', now)).toBe('23小时前');
    expect(formatDuration(42_000)).toBe('42 秒');
    expect(formatDuration(3 * 60_000)).toBe('3 分钟');
    expect(formatDuration(65 * 60_000)).toBe('1 小时 5 分钟');
    expect(formatDuration(2 * 3600_000)).toBe('2 小时');
    expect(formatDuration(51 * 3600_000)).toBe('2 天 3 小时');
  });

  it('formats quota amounts in their units', () => {
    expect(formatQuantity(12345, 'requests')).toBe('12,345 次');
    expect(formatQuantity(4_200_000, 'rows')).toBe('4,200,000 行');
    expect(formatQuantity(410.54, 'gb_seconds')).toBe('410.5 GB·s');
    expect(formatQuantity(5_000_000_000, 'bytes')).toBe('5 GB');
    expect(formatQuantity(9_700, 'neurons')).toBe('9,700 neurons');
    expect(formatQuantity(0.44, 'neurons')).toBe('0.4 neurons');
    expect(formatBytesDecimal(999)).toBe('999 B');
    expect(formatBytesDecimal(1_300_000_000)).toBe('1.3 GB');
    expect(formatBytesBinary(5_368_709_120)).toBe('5 GiB');
    expect(formatPercent(81.54)).toBe('81.5%');
  });

  it('links only https URLs', () => {
    expect(httpsUrl('https://mail.example.com/')).toBe('https://mail.example.com/');
    expect(httpsUrl('http://mail.example.com/')).toBeNull();
    expect(httpsUrl('javascript:alert(1)')).toBeNull();
    expect(httpsUrl('/relative')).toBeNull();
    expect(httpsUrl(null)).toBeNull();
  });

  it('names days relative to the browser today and keeps tick-precise times to the hour', () => {
    // now is 01:00 on 9-30 in Asia/Shanghai.
    expect(formatDayTime('2026-09-29T16:06:00Z', now)).toBe('今天 00:06');
    expect(formatDayTime('2026-09-29T03:20:00Z', now)).toBe('昨天 11:20');
    expect(formatDayTime('2026-09-30T16:00:00Z', now)).toBe('明天 00:00');
    expect(formatDayTime('2026-09-27T03:20:00Z', now)).toBe('9月27日 11:20');
    expect(formatDayHour('2026-09-29T22:00:00Z', now)).toBe('今天 06 时');
    expect(formatDayHour('2026-09-26T22:00:00Z', now)).toBe('9月27日 06 时');
  });

  it('says an amount next to its limit in a few letters, for a row of the usage chart', () => {
    expect(formatUsedOf(712, 100_000, 'requests')).toBe('712 / 10万 次');
    expect(formatUsedOf(12_345, 10_000_000, 'requests')).toBe('1.2万 / 1000万 次');
    expect(formatUsedOf(837_000_000, 10_000_000_000, 'bytes')).toBe('837 MB / 10 GB');
    expect(formatUsedOf(null, 10_000, 'neurons')).toBe('无数据 / 1万 neurons');
  });

  it('formats UTC days and CPU times', () => {
    expect(formatUtcDay('2026-09-22')).toBe('9月22日');
    expect(formatUtcDay('bad')).toBe('bad');
    expect(utcDayBefore('2026-10-01', 1)).toBe('2026-09-30');
    expect(formatCpu(4_800)).toBe('4.8 ms');
    expect(formatCpu(10_000)).toBe('10 ms');
  });
});
