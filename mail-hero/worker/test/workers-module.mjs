// Loaded before every test (BUILD.bazel): Node has no `cloudflare:workers`, so a test that makes a Durable Object by hand
// gets the two base classes the Worker extends, with the fields workerd sets.
import { registerHooks } from 'node:module';

const MODULE = 'cloudflare:workers';
const SOURCE = `
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
`;

registerHooks({
  resolve: (name, context, next) => (name === MODULE ? { url: MODULE, shortCircuit: true } : next(name, context)),
  load: (url, context, next) =>
    url === MODULE ? { format: 'module', source: SOURCE, shortCircuit: true } : next(url, context),
});
