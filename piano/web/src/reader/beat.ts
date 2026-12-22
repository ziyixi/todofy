/** The beat: clicks at a steady speed and says which bar is played, for walking through a piece or a passage. */
export interface Beat {
  /** Beats a minute and beats a bar. */
  bpm: number;
  beats: number;
}

export interface Walk {
  /** The bars in the order they are played. */
  readonly order: readonly number[];
  readonly loops: boolean;
  /** A bar begins: its place in the order. */
  readonly onBar: (at: number) => void;
  /** The end of the order was reached: how often now. */
  readonly onRound: (rounds: number) => void;
  readonly onEnd: () => void;
  /** Beats counted before it begins. */
  readonly onCount: (left: number) => void;
  /** The sound was taken away and does not come back: the beat stands still. */
  readonly onLost: () => void;
}

const AHEAD = 0.12;
/** What was planned ahead is over by then, in milliseconds: the sound of the device is let go. */
const FADED = 400;
/** So long the sound may take to come, from a wireless speaker or back from another app, in milliseconds. */
const PATIENCE = 3000;

interface Session {
  type: string;
}

export class Metronome {
  readonly beat: Beat;
  /** Whether the clicks are heard; the walk goes on without them. */
  loud = true;
  private context: AudioContext | null = null;
  private walk: Walk | null = null;
  private timer = 0;
  private resting = 0;
  private next = 0;
  /** The bars since the walk began, the one counted before it below zero, and the beat of the bar that is next. */
  private bar = 0;
  private count = 0;

  constructor(beat: Beat) {
    this.beat = beat;
  }

  get walking(): boolean {
    return this.walk !== null;
  }

  start(walk: Walk): void {
    this.stop();
    window.clearTimeout(this.resting);
    const { audioSession } = navigator as Navigator & { audioSession?: Session };
    // Without this an iPad on silent plays no click.
    if (audioSession !== undefined) audioSession.type = 'playback';
    const context = this.context ?? this.open();
    this.walk = walk;
    this.bar = -1;
    this.count = 0;
    this.next = context.currentTime + 0.1;
    this.timer = window.setInterval(() => this.fill(), 30);
    this.wake(context);
  }

  stop(): void {
    if (this.walk === null) return;
    window.clearInterval(this.timer);
    this.walk = null;
    this.resting = window.setTimeout(() => void this.context?.suspend(), FADED);
  }

  /** The piece is closed. */
  close(): void {
    this.stop();
    window.clearTimeout(this.resting);
    void this.context?.close();
    this.context = null;
  }

  private open(): AudioContext {
    const context = new AudioContext();
    // A call or another app may take the sound away.
    context.addEventListener('statechange', () => {
      if (this.walk !== null && context.state !== 'running') this.wake(context);
    });
    this.context = context;
    return context;
  }

  /** Asks for the sound, and gives the walk up when it does not come: its time is the sound's. */
  private wake(context: AudioContext): void {
    const { walk } = this;
    context.resume().catch(() => undefined);
    window.setTimeout(() => {
      if (walk === null || this.walk !== walk || context.state === 'running') return;
      this.stop();
      walk.onLost();
    }, PATIENCE);
  }

  private fill(): void {
    const { context, walk } = this;
    if (context === null || walk === null) return;
    while (this.next < context.currentTime + AHEAD) {
      const { next: at, bar, count } = this;
      const left = this.beat.beats - count;
      if (this.loud) this.click(context, at, count === 0);
      window.setTimeout(() => this.step(walk, bar, count, left), Math.max(0, (at - context.currentTime) * 1000));
      // The beats a bar may be changed at any time: a bar that has enough of them is over.
      if (left > 1) this.count++;
      else [this.bar, this.count] = [bar + 1, 0];
      this.next += 60 / this.beat.bpm;
    }
  }

  private step(walk: Walk, bar: number, count: number, left: number): void {
    if (this.walk !== walk) return;
    if (bar < 0) walk.onCount(Math.max(1, left));
    if (bar < 0 || count > 0) return;
    const { length } = walk.order;
    if (bar > 0 && bar % length === 0) {
      walk.onRound(bar / length);
      if (!walk.loops) {
        this.stop();
        walk.onEnd();
        return;
      }
    }
    walk.onBar(bar % length);
  }

  private click(context: AudioContext, at: number, strong: boolean): void {
    const tone = context.createOscillator();
    const level = context.createGain();
    tone.frequency.value = strong ? 1660 : 1110;
    level.gain.setValueAtTime(0, at);
    level.gain.linearRampToValueAtTime(strong ? 0.5 : 0.28, at + 0.002);
    level.gain.exponentialRampToValueAtTime(0.0008, at + 0.055);
    tone.connect(level).connect(context.destination);
    tone.start(at);
    tone.stop(at + 0.07);
  }
}

/** The speed of a few taps, null until there are enough. */
export function tapped(times: readonly number[]): number | null {
  const recent = times.slice(-6);
  const first = recent[0];
  const last = recent.at(-1);
  if (recent.length < 3 || first === undefined || last === undefined) return null;
  return Math.round(Math.min(208, Math.max(20, 60000 / ((last - first) / (recent.length - 1)))));
}
