/**
 * ShellApps: the private apps' rows of the shared app switcher (shell-rows.ts), for every owner Worker's `SHELL`
 * service binding, which writes them into the page it serves (@ziyixi/ui-shell/inject). It answers only from Home's
 * registration and throws when that is invalid, so a caller leaves its page as it was. No route reaches it, and the
 * rows hold only what the switcher shows (names, icons, hosts and paths). It also names the app behind each private
 * caller of the Model Router, for that app's own page.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { Env } from './env.ts';
import { homeCatalog, joinPrivateCatalog } from './private-catalog.ts';
import type { ShellRow } from './shell-rows.ts';

/** The rows of `env`'s registration; throws PRIVATE_CATALOG_INVALID for an invalid one. */
export function privateShellRows(env: Env): readonly ShellRow[] {
  return homeCatalog(joinPrivateCatalog(env)).shellApps;
}

/** Home's own page as every other app's: the same rows, without a binding. */
export function ownShellApps(env: Env): ShellAppsSource {
  return { privateApps: () => privateShellRows(env) };
}

export class ShellApps extends WorkerEntrypoint<Env> implements ShellAppsSource {
  privateApps(): readonly ShellRow[] {
    return privateShellRows(this.env);
  }

  /** The app behind each private caller of the Model Router (`{ caller: name }`), none without a registration. */
  callerNames(): Readonly<Record<string, string>> {
    return homeCatalog(joinPrivateCatalog(this.env)).callerNames;
  }
}
