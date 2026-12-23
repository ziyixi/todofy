import { describe, expect, it } from 'vitest';
import { dayAfter, dayKey, dayStart, openedHash, parseOpened, type Opened } from './links.ts';

describe('the window in the address', () => {
  it.each<Opened>([
    { kind: 'jobs' },
    { kind: 'job', key: 'sample-backup' },
    { kind: 'job', key: 'sample-backup', day: '2026-10-02' },
    { kind: 'app', key: '-' },
    { kind: 'metric', metric: 'cpu' },
    { kind: 'moment', at: 1_790_985_900_000 },
  ])('opens the same window again from its own address: $kind', (opened) => {
    expect(parseOpened(openedHash(opened))).toEqual(opened);
  });
  it('opens nothing for the page itself, another page or a malformed address', () => {
    for (const hash of ['', '#/', '#/resources', '#/job/', '#/job/UPPER', '#/metric/heat', '#/at/soon', '#/x/y']) {
      expect(parseOpened(hash)).toBeNull();
    }
    for (const day of ['', 'soon', '2026-2-1', '2026-13-01', '2026-02-30'])
      expect(parseOpened(`#/job/sample-backup/${day}`)).toBeNull();
  });
  it('writes the day of a moment, which ends where the next begins', () => {
    const noon = new Date(2026, 9, 31, 12).getTime();
    expect(dayKey(noon)).toBe('2026-10-31');
    expect(dayStart('2026-10-31')).toBe(new Date(2026, 9, 31).getTime());
    expect(dayAfter(dayStart('2026-10-31'))).toBe(new Date(2026, 10, 1).getTime());
  });
});
