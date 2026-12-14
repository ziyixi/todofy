/** The Worker's bindings: the committed vars (../../wrangler.toml) and the owner's identity, which the deploy writes. */
import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';

export interface Env {
  /** The built library site (../../web/dist), served only after the login check (`run_worker_first`). */
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  readonly PUBLIC_HOST: string;
  readonly ACCESS_ISSUER: string;
  /** Absent until "Infra apply" creates the app's Access application: every owner request is then UNAVAILABLE. */
  readonly ACCESS_AUDIENCE?: string;
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  readonly BUILD_SHA?: string;
  /** `true` only in local development (`.dev.vars`): a loopback request is the owner without a login. */
  readonly DEV_AUTH_BYPASS?: string;
}
