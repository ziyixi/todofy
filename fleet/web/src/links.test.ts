import { describe, expect, it } from 'vitest';
import { openedHash, parseOpened, type Opened } from './links.ts';

describe('the window in the address', () => {
  it.each<Opened>([
    { kind: 'jobs' },
    { kind: 'job', key: 'sample-backup' },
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
  });
});
