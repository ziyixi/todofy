/**
 * Installs the runtime's tracer: `import '@ziyixi/tracing/worker'` in a Worker's entry module, and nowhere else, so
 * every other module stays importable from Node tests.
 *
 * The API is in open beta. It is read off the module's namespace, so a runtime that dropped or renamed it leaves the
 * Worker untraced instead of failing to start on a missing import.
 */
import * as runtime from 'cloudflare:workers';
import { install, type Tracer } from './index.ts';

install((runtime as { readonly tracing?: Tracer }).tracing ?? null);
