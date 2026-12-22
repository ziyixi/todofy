import '@ziyixi/tracing/worker';
import { withDependencies } from './dependencies.ts';
import { emailHandler } from './ingest.ts';
import { fetchHandler } from './owner.ts';
import type { Env } from './types.ts';

export { MailCoordinator } from './coordinator.ts';
export { MailIntake } from './mail-intake-entry.ts';
export { Ops } from './ops.ts';
// The page's API for the entry programs call (../../programs); it has no address.
export { MailHeroUiApi } from './owner.ts';

export default {
  fetch: fetchHandler,
  email: (message, env, ctx) => emailHandler(message, withDependencies(env), ctx),
} satisfies ExportedHandler<Env>;
