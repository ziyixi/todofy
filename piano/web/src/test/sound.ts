/** An AudioContext that is not heard. Its clock goes with the test's, and stands still while the sound is off. */
const nothing = (): void => undefined;

export class Silence extends EventTarget {
  /** Every one that was made, the last one last. */
  static made: Silence[] = [];
  state = 'suspended';
  /** Another app has the sound: it does not come back when it is asked for. */
  taken = false;
  /** When the clicks sound, by its own clock. */
  readonly clicks: number[] = [];
  private passed = 0;
  private since = performance.now();

  constructor() {
    super();
    Silence.made.push(this);
  }

  get currentTime(): number {
    return (this.passed + (this.state === 'running' ? performance.now() - this.since : 0)) / 1000;
  }

  become(state: string): void {
    if (state === this.state) return;
    this.passed = this.currentTime * 1000;
    this.since = performance.now();
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }

  resume = (): Promise<void> => {
    if (this.taken) return Promise.reject(new Error('another app has the sound'));
    this.become('running');
    return Promise.resolve();
  };
  suspend = (): Promise<void> => Promise.resolve(this.become('suspended'));
  close = (): Promise<void> => Promise.resolve(this.become('closed'));
  createOscillator = (): object => ({
    frequency: {},
    connect: (next: unknown) => next,
    start: (at: number) => this.clicks.push(at),
    stop: nothing,
  });
  createGain = (): object => ({
    gain: { setValueAtTime: nothing, linearRampToValueAtTime: nothing, exponentialRampToValueAtTime: nothing },
    connect: (next: unknown) => next,
  });
}
