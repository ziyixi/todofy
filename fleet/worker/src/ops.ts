/** Fleet's status and, one binding each, the status of every app it reports for. Host metadata never crosses as content. */
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { answersFor, type App } from './apps.ts';
import type { Env } from './env.ts';
import { OBJECT_NAME } from './state.ts';

const status = (env: Env, app: App) => env.FLEET.get(env.FLEET.idFromName(OBJECT_NAME)).status(app, Date.now());

export const Ops = opsEntrypoint<Env>({ status: (env) => status(env, 'fleet') });

/**
 * Any VPS app's status, by the binding's props `{ app }` (Home's binding, generated from the app.toml files): an app
 * Fleet does not report for is refused, so a new VPS app needs no class here.
 */
export const VpsOps = opsEntrypoint<Env>({
  status: async (env, props) => {
    const app = typeof props === 'object' && props !== null && 'app' in props ? props.app : undefined;
    if (!answersFor(app)) throw new Error('unknown_app');
    return status(env, app);
  },
});
