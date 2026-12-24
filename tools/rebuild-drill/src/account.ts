/**
 * What the drill knows of one app: how its data gets in, what the owner does once its copy is back, and how to tell that
 * it works. The rows themselves the drill compares by its own means (state.ts).
 */
import { createHash } from 'node:crypto';
import { ORIGIN, type Cloud } from './cloud.ts';
import type { Service } from './outside.ts';
import type { Excuse, Tables } from './state.ts';

/** The same selection controls fixtures and their expected local bookkeeping. */
export const chosen = (variable: string): ((name: string) => boolean) => {
  const names = (process.env[variable] ?? '').split(',').filter((name) => name !== '');
  return (name) => names.length === 0 || names.includes(name);
};

export interface AppRebuild {
  /** The app's name in the report; a Worker's is its own name. */
  readonly name: string;
  /** Its namespace in Dropbox. */
  readonly namespace: string;
  /** The bucket the copy returns to. Default BACKUPS. Null for an archive read directly from its own folder. */
  readonly bucket?: string | null;
  /** Compare every row but omit sample contents from logs and the report. */
  readonly omitSamples?: boolean;
  /** Release variables that differ from the fault tests, and loopback services that survive both accounts. */
  readonly vars?: Readonly<Record<string, string>>;
  readonly outside?: Readonly<Record<string, Service>>;
  /** Puts data in the way the app gets it: through its own interfaces, every value invented. */
  readonly fill: (account: Cloud) => Promise<unknown>;
  /** Finish time-sensitive steps before the old account advances another twenty minutes. */
  readonly beforeJump?: (account: Cloud) => Promise<void>;
  /** Finish due work that changes the old account's rows before recording them for comparison. */
  readonly beforeSnapshot?: (account: Cloud) => Promise<void>;
  /**
   * What comes to the app on the new account by itself, before Dropbox is connected: a program's daily call, a device
   * that syncs. It must not stand in the way of the data that comes back.
   */
  readonly early?: (account: Cloud) => Promise<unknown>;
  /** For a non-Worker service: its new machine starts before Dropbox is connected, without leaving an empty store. */
  readonly arrive?: (account: Cloud) => Promise<unknown>;
  /**
   * The owner's own step on the new account once `backup` (backups/<job start>/) is in the new bucket. The drill takes
   * it once and never again, as a person following the runbook would. An app that restores itself has none. A part that
   * is no Worker has no bucket to wait for: its step comes right after Dropbox is connected. `copies` is the namespace's
   * folder in Dropbox, for a step that starts with downloading it.
   */
  readonly restore?: (account: Cloud, backup: string, copies: ReadonlyMap<string, Uint8Array>) => Promise<unknown>;
  /** Whether the restore is over and the app serves again. */
  readonly restored: (account: Cloud) => Promise<boolean>;
  /** Uses the app on the data that came back; throws when it does not work. */
  readonly works: (account: Cloud) => Promise<unknown>;
  /** Exercises that change rows under comparison run after reading the restored account. */
  readonly afterSnapshot?: (account: Cloud) => Promise<void>;
  /**
   * What does not come back and why that is right, by `<store> <table>` as state.ts names them. Name the columns that
   * change, or the rows that may go, when only those do: then the drill still compares the rest. The report lists a table
   * named here that came back unchanged (`cameBack`): that may depend on the hour the drill started. `copied` is when
   * the copy that comes back was begun.
   */
  readonly lost?:
    Readonly<Record<string, Excuse>> | ((before: Tables, copied: Date) => Readonly<Record<string, Excuse>>);
  /** The newest complete copy among the namespace's keys, for a layout other than the backup kit's. */
  readonly newest?: (keys: readonly string[]) => { readonly backup: string; readonly time: number } | undefined;
  /** For a part that is no Worker (a VPS service): what it holds now. Called before its machine is gone. */
  readonly tables?: (account: Cloud) => Promise<Tables>;
  /** Such a part's machine and everything on it is gone. */
  readonly end?: () => Promise<unknown>;
}

export const utcDay = (time: Date): string => time.toISOString().slice(0, 10);

/** The status every app gives Home (ops-v1), as far as the drill reads it. */
export interface OpsAnswer {
  readonly health: string;
  readonly modes: Readonly<Record<string, boolean>>;
  readonly signals: readonly { readonly code: string; readonly metrics: Readonly<Record<string, number>> }[];
  readonly counters: Readonly<Record<string, number>>;
  readonly last_backup_at: string | null;
}

export const statusOf = async (account: Cloud, worker: string): Promise<OpsAnswer> =>
  (await account.call({ worker, entrypoint: 'Ops' }, 'status')) as OpsAnswer;

/** Repeats a call until the app takes it: a new one first asks Storage whether it holds a backup of it. */
export async function taken<T>(account: Cloud, call: () => Promise<T>): Promise<T> {
  for (let minute = 0; minute < 120; minute++) {
    try {
      return await call();
    } catch {
      await account.advance(60_000);
    }
  }
  return call();
}

/** A part of a file, as a page of the app sends it; the HTTP status. */
export async function sendPart(account: Cloud, worker: string, path: string, body: Uint8Array): Promise<number> {
  const digest = createHash('sha256').update(body).digest('hex');
  const headers = {
    origin: ORIGIN,
    'x-csrf-token': '1',
    'x-part-sha256': digest,
    'content-length': String(body.length),
  };
  return (await account.fetch(worker, path, { method: 'PUT', headers, body: body as BodyInit })).status;
}

/** The backup kit's layout: `backups/<job start>/`, complete once its manifest is there. */
export function newestBackup(keys: readonly string[]): { readonly backup: string; readonly time: number } | undefined {
  const backup = keys
    .filter((key) => /^backups\/[^/]+\/manifest\.json$/u.test(key))
    .map((key) => key.slice(0, -'manifest.json'.length))
    .sort()
    .at(-1);
  if (backup === undefined) return undefined;
  const time = Date.parse(backup.replace(/^backups\/(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2})Z\/$/u, '$1:$2:$3Z'));
  return { backup, time };
}
