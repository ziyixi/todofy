import type { ShellAppsSource } from '@ziyixi/ui-shell/inject';
import type { FleetState } from './state.ts';
export interface Env {
  readonly FLEET: DurableObjectNamespace<FleetState>;
  readonly ASSETS: Fetcher;
  /** Home's ShellApps entrypoint: the private apps' rows of the app switcher, for the page this Worker serves. */
  readonly SHELL?: ShellAppsSource;
  readonly PUBLIC_HOST: string;
  readonly ACCESS_ISSUER: string;
  readonly ACCESS_AUDIENCE: string;
  readonly HOST_KEY: string;
  readonly HOST_EPOCH: string;
  readonly BUILD_SHA?: string;
  readonly ACCESS_OWNER?: string;
  readonly ACCESS_OWNER_ALIASES?: string;
  readonly REPORT_HMAC_KEY?: string;
  /** While the report key changes: the key being replaced, also accepted. One space (cleared) or unset otherwise. */
  readonly REPORT_HMAC_KEY_PREVIOUS?: string;
  readonly DEV_AUTH_BYPASS?: string;
  readonly DEV_NOW?: string;
}
