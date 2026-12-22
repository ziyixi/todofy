/**
 * Entry module of the `todofy-core` Worker: hosts the TodofyCore Durable Object.
 *
 * The core has no public routes; the TypeScript gateway (`todofy`) calls the object's RPC methods
 * through its COORDINATOR binding.
 */
import '@ziyixi/tracing/worker';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { Env } from './env.ts';
import { notFound } from './runtime/http.ts';

export { TodofyCore } from './runtime/coordinator.ts';

export default class Default extends WorkerEntrypoint<Env> {
  override fetch(): Response {
    return notFound();
  }
}
