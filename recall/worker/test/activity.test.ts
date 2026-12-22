// GetActivity's answer (src/activity.ts, ../../docs/design.md §8.4) from synthetic visits in Node's SQLite: the hours
// counted from the asked start (a visit that began before it, one over an hour's edge), two devices at once counted
// once, a site's hours, the visits of a deleted page left out, the latest visits, and from when the counts hold.
import { timestampMs, type Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { activityMessage } from '../src/activity.ts';
import { HOUR, MINUTE } from '../src/limits.ts';
import { hostKey, type Store } from '../src/store.ts';
import { memoryStore } from './sqlite.ts';

/** A midnight half an hour off the UTC hours, as some zones have. */
const START = Date.parse('2026-10-08T18:30:00Z');
const NOW = START + 5 * HOUR + 10 * MINUTE;
const MAC = '5d0c3b52-8a5e-4f8e-9b8e-2d7c1a6f4e10';
const PHONE = '911e6d72-e917-4a44-a84e-1a6b3a8a0f11';

let made = 0;

/** A page of `host`; answers its rowid. */
function page(store: Store, host: string): number {
  made += 1;
  const id = made.toString(16).padStart(32, '0');
  store.insert('pages', { id, url: `https://${host}/${id}`, title: 'Synthetic', host_key: hostKey(host) });
  return Number(store.one<{ rowid: number }>(`SELECT rowid FROM pages WHERE id = ?`, id)?.rowid);
}

/** A visit with focus from and to these minutes after START. */
function visit(store: Store, rowid: number, spans: readonly (readonly [number, number])[], device = MAC): void {
  made += 1;
  const times = spans.map(([from, to]) => [START + from * MINUTE, START + to * MINUTE]);
  store.insert('visits', {
    id: `eeeeeeee-0000-4000-8000-${made.toString(16).padStart(12, '0')}`,
    seq: made,
    seq_ms: START,
    page_rowid: rowid,
    device_id: device,
    device_label: device === MAC ? 'MacBook' : 'iPhone',
    url: 'https://example.com/u',
    title: 'Synthetic',
    start_ms: times[0]?.[0] ?? 0,
    end_ms: times.at(-1)?.[1] ?? 0,
    focus_seconds: 0,
    spans: JSON.stringify(times),
    revision: 1,
  });
}

const at = (time: Timestamp | undefined) => (time === undefined ? null : timestampMs(time));

describe('the activity', () => {
  it('adds up the focus by the hours after the start, two devices at once counted once', () => {
    const store = memoryStore();
    const guide = page(store, 'docs.example.com');
    const news = page(store, 'news.example.com');
    visit(store, guide, [[-20, 10]]);
    visit(store, guide, [
      [50, 70],
      [130, 140],
    ]);
    visit(store, news, [[60, 90]], PHONE);
    const activity = activityMessage(store, START, NOW);
    expect(activity.focusSeconds).toEqual([1200, 1800, 600, 0, 0, 0]);
    expect(activity.devices.map((device) => [device.deviceLabel, device.focusSeconds])).toEqual([
      ['MacBook', [1200, 600, 600, 0, 0, 0]],
      ['iPhone', [0, 1800, 0, 0, 0, 0]],
    ]);
    expect(activity.sites.map(({ site, hours }) => [site, hours.map((h) => [h.hourOffset, h.focusSeconds])])).toEqual([
      [
        'docs.example.com',
        [
          [0, 1200],
          [1, 600],
          [2, 600],
        ],
      ],
      ['news.example.com', [[1, 1800]]],
    ]);
    expect(activity.recentVisits.map((each) => each.site)).toEqual([
      'news.example.com',
      'docs.example.com',
      'docs.example.com',
    ]);
    expect(at(activity.startTime)).toBe(START);
    expect(at(activity.recordStartTime)).toBe(START);
  });

  it('says from when it counts, and leaves out a deleted page', () => {
    const store = memoryStore();
    expect(at(activityMessage(store, START, NOW).recordStartTime)).toBeNull();
    const gone = page(store, 'gone.example.com');
    visit(store, gone, [[10, 20]]);
    store.run(`DELETE FROM pages WHERE rowid = ?`, gone);
    visit(store, page(store, 'docs.example.com'), [[100, 110]]);
    const activity = activityMessage(store, START, NOW);
    expect(at(activity.recordStartTime)).toBe(START + 100 * MINUTE);
    expect(activity.focusSeconds).toEqual([0, 600, 0, 0, 0, 0]);
    expect(activity.sites.map(({ site }) => site)).toEqual(['docs.example.com']);
  });
});
