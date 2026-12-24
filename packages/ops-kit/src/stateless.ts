/**
 * The status of an app that keeps no data (contracts/ops-v1): what it checks about its own configuration, one critical
 * signal for each check that fails. No counters, no guard, no backup.
 *
 *   export const Ops = opsEntrypoint<Env>({
 *     status: statelessStatus('demo', { access_not_configured: service.accessProblems }),
 *   });
 *
 * Every code has its card in the app's app.toml (`[[signals]]`).
 */
import { Severity } from '@ziyixi/proto/ops/v1/ops_pb';
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { flagMetrics, statusSignal, writeStatus } from './status.ts';

type Checked = boolean | readonly string[];
/**
 * Whether something the app needs is there: yes or no, or the names of what is wrong, none when nothing is; they are the
 * signal's metrics. A check that throws has failed.
 */
export type StatusCheck<E> = (env: E) => Checked | Promise<Checked>;

const MODES = { maintenance: false };

/** `status` for opsEntrypoint: the checks by the signal's code. */
export function statelessStatus<E extends { readonly PUBLIC_HOST?: string }>(
  app: string,
  checks: Readonly<Record<string, StatusCheck<E>>>,
): (env: E) => Promise<wire.OpsStatus> {
  return async (env) => {
    const results = await Promise.all(
      Object.entries(checks).map(async ([code, check]) => {
        const found = await Promise.resolve(env)
          .then(check)
          .catch(() => false);
        const names = typeof found === 'boolean' ? [] : found;
        const passed = typeof found === 'boolean' ? found : names.length === 0;
        return passed ? [] : [statusSignal(code, Severity.CRITICAL, flagMetrics(names))];
      }),
    );
    return writeStatus(
      { app, now: Date.now(), host: env.PUBLIC_HOST ?? null, capabilities: [], knownModes: MODES },
      () => ({ modes: MODES, signals: results.flat(), counters: {} }),
    );
  };
}
