/**
 * `settings.json` beside the archive (../../docs/design.md §7.4): what a rebuilt recall needs of the owner that no change
 * carries, so that nothing has to be entered or pasted again. It holds the owner's lists of what never to record, the
 * retention window, the digests of the machine tokens (never a token, so every extension's own keeps working) and which
 * devices are phones, as the store's meta table has them. It is recall's own file, no part of recall-archive-v1: a reader
 * of the archive leaves it alone. The archive's pass writes it when it changed (backup.ts).
 */
import { renewSettingsEtag, SETTINGS_META } from './settings.ts';
import type { Store } from './store.ts';
import { NAMED_TOKEN_KEY, takeNamedTokens, TOKEN_META } from './tokens.ts';

export const SETTINGS_FILE = 'settings.json';
const VERSION = 'recall-settings-v1';
/** The meta keys the file keeps, each with the value a new recall has (null: none). */
const KEPT: Readonly<Record<string, string | null>> = {
  ...SETTINGS_META,
  ...Object.fromEntries(TOKEN_META.map((key) => [key, null])),
};

const render = (meta: Readonly<Record<string, string>>, mobile: readonly string[]): string =>
  `${JSON.stringify({ version: VERSION, meta, mobile }, null, 2)}\n`;

/** The file of a recall whose owner set nothing yet. */
export const NEW_SETTINGS = render({}, []);

export function settingsText(store: Store): string {
  const meta: Record<string, string> = {};
  for (const [key, initial] of Object.entries(KEPT)) {
    const value = store.getMeta(key);
    if (value !== null && value !== initial) meta[key] = value;
  }
  const mobile = store.all<{ id: string }>(`SELECT id FROM devices WHERE mobile = 1 ORDER BY id`).map(({ id }) => id);
  return render(meta, mobile);
}

/**
 * Takes a lost recall's settings (inside the caller's transaction) and answers its phones. What the owner has set here
 * since stays; the named tokens of both work. A file that is not one of these changes nothing.
 */
export function takeSettings(store: Store, bytes: Uint8Array | null, now: number): string[] {
  let file: { version?: unknown; meta?: Record<string, unknown>; mobile?: unknown } | null;
  try {
    file = JSON.parse(bytes === null ? 'null' : new TextDecoder().decode(bytes)) as typeof file;
  } catch {
    return [];
  }
  if (file?.version !== VERSION) return [];
  for (const [key, initial] of Object.entries(KEPT)) {
    const value = file.meta?.[key];
    if (typeof value !== 'string') continue;
    if (key === NAMED_TOKEN_KEY) takeNamedTokens(store, value);
    else if (store.getMeta(key) === initial) store.setMeta(key, value);
  }
  renewSettingsEtag(store, now);
  return Array.isArray(file.mobile) ? file.mobile.filter((id): id is string => typeof id === 'string') : [];
}
