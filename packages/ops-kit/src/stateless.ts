/**
 * The status of an app that keeps no data (contracts/ops-v1): what it checks about its own configuration, one signal
 * for each check that fails. No counters, no guard, no backup.
 *
 *   export const Ops = opsEntrypoint<Env>({
 *     status: statelessStatus('demo', SIGNALS, { access_not_configured: service.accessProblems }),
 *   });
 *
 * Every code has its card in the app's app.toml (`[[signals]]`), and SIGNALS is what the catalog writes from them.
 */
import type * as wire from '@ziyixi/proto/ops/v1/ops_wire';
import { type Cards, flagMetrics, statusSignal, writeStatus } from './status.ts';

type Checked = boolean | readonly string[];
/**
 * Whether something the app needs is there: yes or no, or the names of what is wrong, none when nothing is; they are the
 * signal's metrics. A check that throws has failed.
 */
export type StatusCheck<E> = (env: E) => Checked | Promise<Checked>;

const MODES = { maintenance: false };

/** `status` for opsEntrypoint: the checks by the signal's code. */
export function statelessStatus<E extends { readonly PUBLIC_HOST?: string }, const C extends Cards>(
  app: string,
  cards: C,
  checks: Readonly<Partial<Record<NoInfer<keyof C & string>, StatusCheck<E>>>>,
): (env: E) => Promise<wire.OpsStatus> {
  const entries = Object.entries(checks) as [keyof C & string, StatusCheck<E>][];
  return async (env) => {
    const results = await Promise.all(
      entries.map(async ([code, check]) => {
        const found = await Promise.resolve(env)
          .then(check)
          .catch(() => false);
        const names = typeof found === 'boolean' ? [] : found;
        const passed = typeof found === 'boolean' ? found : names.length === 0;
        return passed ? [] : [statusSignal(code, flagMetrics(names))];
      }),
    );
    return writeStatus(
      { app, cards, now: Date.now(), host: env.PUBLIC_HOST ?? null, capabilities: [], knownModes: MODES },
      () => ({ modes: MODES, signals: results.flat(), counters: {} }),
    );
  };
}
