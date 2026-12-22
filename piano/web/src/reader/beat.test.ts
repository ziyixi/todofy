import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Silence } from '../test/sound.ts';
import { Metronome, tapped, type Walk } from './beat.ts';

const nothing = (): void => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', Silence);
  Silence.made = [];
});

/** A walk at a beat a second, and what it said. */
function walk(change: Partial<Walk> = {}): { readonly beat: Metronome; readonly said: string[] } {
  const said: string[] = [];
  const beat = new Metronome({ bpm: 60, beats: 4 });
  beat.start({
    order: [7, 8, 9],
    loops: true,
    onBar: (at) => said.push(`bar ${String(at)}`),
    onRound: (rounds) => said.push(`round ${String(rounds)}`),
    onEnd: () => said.push('end'),
    onCount: (left) => said.push(String(left)),
    onLost: () => said.push('lost'),
    ...change,
  });
  return { beat, said };
}
const seconds = (n: number): unknown => vi.advanceTimersByTime(n * 1000);
const sound = (): Silence => {
  const last = Silence.made.at(-1);
  if (last === undefined) throw new Error('no sound was made');
  return last;
};

describe('a walk', () => {
  it('counts a bar, passes the others in order, and begins again or ends', () => {
    const { said } = walk();
    seconds(16.5);
    expect(said).toEqual(['4', '3', '2', '1', 'bar 0', 'bar 1', 'bar 2', 'round 1', 'bar 0']);
    const once = walk({ loops: false });
    seconds(16.5);
    expect(once.said.slice(-3)).toEqual(['bar 2', 'round 1', 'end']);
    expect(once.beat.walking).toBe(false);
  });

  it('stays in its bar when the beats a bar change', () => {
    const { beat, said } = walk();
    seconds(13.5);
    expect(said.at(-1)).toBe('bar 2');
    said.length = 0;
    beat.beat.beats = 2;
    seconds(4);
    expect(said).toEqual(['round 1', 'bar 0', 'bar 1']);
  });
});

describe('the sound', () => {
  it('is let go a moment after the beat stops, and is there again for the first click', () => {
    const { beat } = walk();
    seconds(2.05);
    beat.stop();
    vi.advanceTimersByTime(200);
    expect(sound().state).toBe('running');
    seconds(1);
    expect(sound().state).toBe('suspended');
    const heard = sound().clicks.length;
    const now = sound().currentTime;
    beat.start({
      order: [1],
      loops: true,
      onBar: nothing,
      onRound: nothing,
      onEnd: nothing,
      onCount: nothing,
      onLost: nothing,
    });
    seconds(0.5);
    expect([Silence.made.length, sound().state]).toEqual([1, 'running']);
    expect(sound().clicks[heard]).toBeGreaterThan(now);
    beat.close();
    expect(sound().state).toBe('closed');
  });

  it('is asked for again when it was taken away, and the walk goes on where it was', () => {
    const { said } = walk();
    seconds(9);
    sound().become('interrupted');
    seconds(4);
    expect(said).not.toContain('lost');
    expect(said.at(-1)).toBe('bar 2');
  });

  it('that does not come back ends the walk, and says so once', () => {
    const { beat, said } = walk();
    seconds(9);
    sound().taken = true;
    sound().become('interrupted');
    seconds(10);
    expect(said.filter((word) => word === 'lost')).toHaveLength(1);
    expect(beat.walking).toBe(false);
  });
});

it('hears the speed of a few taps', () => {
  expect(tapped([0, 500])).toBeNull();
  expect(tapped([0, 500, 1000, 1500])).toBe(120);
});
