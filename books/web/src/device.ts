/** What stays on this device: how its pages are set, the colour used last, its name, and small notes of the page. */

export type Paper = 'white' | 'warm' | 'straw' | 'leaf';
export type MarkColour = 'amber' | 'green' | 'blue' | 'rose';

export interface Setting {
  /** The letters' height in CSS pixels. */
  readonly size: number;
  readonly line: number;
  /** How wide the margins are, from narrow to wide. */
  readonly margin: 0 | 1 | 2;
  readonly face: 'serif' | 'sans';
  readonly paper: Paper;
  readonly justify: boolean;
  /** Chinese from top to bottom, columns from right to left. */
  readonly upright: boolean;
}

export const FIRST_SETTING: Setting = {
  size: 19,
  line: 1.7,
  margin: 1,
  face: 'serif',
  paper: 'warm',
  justify: false,
  upright: false,
};
export const SIZES = { from: 14, to: 30 } as const;
export const LINES = { from: 1.3, to: 2.2 } as const;

/** A value kept under `books.<key>`, or null when there is none or the browser keeps nothing. */
export function kept<T>(key: string): T | null {
  try {
    const text = localStorage.getItem(`books.${key}`);
    return text === null ? null : (JSON.parse(text) as T);
  } catch {
    return null;
  }
}

/** Keeps a value and says whether it did; a full or closed store changes nothing the page needs. */
export function keep(key: string, value: unknown): boolean {
  try {
    if (value === null) localStorage.removeItem(`books.${key}`);
    else localStorage.setItem(`books.${key}`, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export const setting = (): Setting => ({ ...FIRST_SETTING, ...kept<Partial<Setting>>('setting') });
export function changeSetting(change: Partial<Setting>): void {
  keep('setting', { ...setting(), ...change });
}

export const lastColour = (): MarkColour => kept<MarkColour>('colour') ?? 'amber';

const KINDS: readonly (readonly [RegExp, string])[] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Macintosh/, 'Mac'],
  [/Windows/, 'Windows'],
];

/** What this device calls itself beside a place: its kind, and letters that tell two of a kind apart. */
export function deviceName(): string {
  const known = kept<string>('device');
  if (known !== null) return known;
  const agent = navigator.userAgent;
  // An iPad's browser calls itself a Mac.
  const tablet = agent.includes('Macintosh') && navigator.maxTouchPoints > 1;
  const kind = tablet ? 'iPad' : (KINDS.find(([pattern]) => pattern.test(agent))?.[1] ?? '浏览器');
  const name = `${kind}·${crypto.randomUUID().slice(0, 4)}`;
  keep('device', name);
  return name;
}

/** A device's name as the owner reads it. */
export const deviceKind = (name: string): string => name.split('·')[0] ?? name;
