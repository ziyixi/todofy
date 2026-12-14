/**
 * The page's half of the private rows (rows.ts): the `<meta name="pc-shell-apps">` its Worker wrote, kept in the
 * page's own storage for a load that has none (Home did not answer in time). A page without a Worker in front (a
 * local build) has neither and lists the public apps.
 */
import type { ShellApp } from './apps.ts';
import { SHELL_APPS_META } from './inject.ts';
import { SHELL_APPS_STORAGE_KEY, shellAppRows } from './rows.ts';

function parse(text: string | null | undefined): readonly ShellApp[] | undefined {
  if (text === null || text === undefined) return undefined;
  try {
    return shellAppRows(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function stored(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** The rows this page was given, else the rows an earlier load of this app kept, else none. */
export function pageApps(doc: Document = document): readonly ShellApp[] {
  const meta = doc.querySelector<HTMLMetaElement>(`meta[name="${SHELL_APPS_META}"]`);
  const given = parse(meta?.content);
  const storage = stored();
  if (given !== undefined) {
    try {
      storage?.setItem(SHELL_APPS_STORAGE_KEY, JSON.stringify(given));
    } catch {
      // A full or refused storage only loses the copy for the next load.
    }
    return given;
  }
  try {
    return parse(storage?.getItem(SHELL_APPS_STORAGE_KEY)) ?? [];
  } catch {
    return [];
  }
}
