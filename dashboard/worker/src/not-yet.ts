/**
 * What was never set up is not broken (docs/design.md §11 "Not set up yet"): the errors an app, or an address Home
 * probes, has reported ever since Home first read it open no item until it worked once. HomeState's tick keeps them in
 * one `state` document and gives them to the inbox's projection (items/project.ts `notYet`).
 *
 * - The first tick with this document counts every registered app as known, so only what is registered later can be new.
 * - An app not known yet: whatever is reported of it is `not yet`, until it answered once (its ops-v1 status, or its
 *   probe); from then on it is known, and an error that is new then is a failure like any other. What it reported until
 *   then stays `not yet` until it went away once.
 * - An app Home reads neither way, Home itself and Cloudflare are known from the start.
 */
import type { ProbeDoc, StatusDoc } from './docs.ts';
import { sourceOf } from './guardrails/rules.ts';
import { keyOf } from './items/cards.ts';
import type { RegistryDef } from './registry-types.ts';

/** The `state` document (HomeState). */
export const NOT_YET_KEY = 'not_yet';

export interface NotYetDoc {
  /** The registry entries that worked once, by id; one that left the registry for a while is still known after it. */
  readonly known: readonly string[];
  /** The errors (`<source>/<code>`) reported since before their app worked once, and never gone since. */
  readonly codes: readonly string[];
}

/** A present condition, by its source and code. */
interface Present {
  readonly source: string;
  readonly code: string;
}

export interface NotYetInput {
  readonly registry: Pick<RegistryDef, 'entries'>;
  readonly present: readonly Present[];
  /** An app's stored status, by entry id; absent: Home reads none. */
  readonly statuses: Readonly<Record<string, Pick<StatusDoc, 'status'>>>;
  /** A probed address's last result, by entry id; absent: Home probes none. */
  readonly probes: Readonly<Record<string, Pick<ProbeDoc, 'ok'> | null>>;
}

/** The document after a tick read `input`. */
export function nextNotYet(previous: NotYetDoc | null, input: NotYetInput): NotYetDoc {
  const { registry, statuses, probes } = input;
  const present = new Set(input.present.map(({ source, code }) => keyOf(source, code)));
  const entries = registry.entries.map((entry) => entry.id);
  const wasKnown = new Set(previous === null ? entries : previous.known);
  const worked = (id: string): boolean => {
    if (wasKnown.has(id)) return true;
    const status = statuses[id];
    const probe = probes[id];
    if (status !== undefined) return status.status !== null;
    return probe === undefined || probe?.ok === true;
  };
  const fresh = new Set(entries.filter((id) => !wasKnown.has(id)).map(sourceOf));
  const kept = (previous?.codes ?? []).filter((code) => present.has(code));
  const added = input.present.filter(({ source }) => fresh.has(source)).map(({ source, code }) => keyOf(source, code));
  const known = [...new Set([...(previous?.known ?? []), ...entries.filter(worked)])];
  return { known, codes: [...new Set([...kept, ...added])].sort() };
}

/** The stored errors by app and code (ops-home.ts); none without a document. */
export function storedNotYet(doc: unknown): { readonly app: string; readonly code: string }[] {
  return ((doc as NotYetDoc | null)?.codes ?? []).map((key) => {
    const at = key.indexOf('/');
    return { app: key.slice(0, at), code: key.slice(at + 1) };
  });
}
