/**
 * The names this console shows for its private callers. This repository holds only their generic IDs (catalog.ts);
 * Home knows the app behind each from the private catalogue and answers `{ caller: name }` (its `ShellApps`
 * entrypoint, the `SHELL` binding). They are written into the page as `<meta name="model-callers">`, as the switcher's
 * private rows are, and the page keeps its own words for a caller without one.
 */
import { keptAnswer, withPageMeta, type ShellAppsSource } from '@ziyixi/ui-shell/inject';

/** The page's `<meta name>` that carries the names (web/src reads it). */
export const CALLER_NAMES_META = 'model-callers';
const NAMES_MAX = 16;
const CALLER = /^[a-z][a-z0-9-]{0,63}$/;
const NAME = /^[^\p{Cc}<>&"']{1,40}$/u;

/** Home's `ShellApps` entrypoint as this Worker asks it; a Home that does not name callers yet has no such method. */
export interface CallerNamesSource extends ShellAppsSource {
  callerNames?(): unknown;
}

/** The names Home answered, or undefined for anything but a short map of callers to names. */
export function callerNames(answer: unknown): Readonly<Record<string, string>> | undefined {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return undefined;
  const rows: [string, unknown][] = Object.entries(answer);
  const valid = rows.every(([caller, name]) => CALLER.test(caller) && typeof name === 'string' && NAME.test(name));
  return valid && rows.length <= NAMES_MAX ? (Object.fromEntries(rows) as Record<string, string>) : undefined;
}

const names = keptAnswer((source: CallerNamesSource) => source.callerNames?.(), callerNames);

/** `response` with the private callers' names in its `<head>` when it is a page and Home answered. */
export async function withCallerNames(response: Response, source: CallerNamesSource | undefined): Promise<Response> {
  return source === undefined ? response : withPageMeta(response, CALLER_NAMES_META, () => names.read(source));
}
