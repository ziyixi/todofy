// The stub of every bound app for the workerd suite (test/runtime/harness.ts): one Worker with an entrypoint per app, so
// a harness starts one isolate for them instead of one each. The harness fills in APPS ({app: {entrypoint, methods,
// defaults}}: the declared methods, the contracts/ops-v1 fixtures) and appends one export per entrypoint first.
// Only the methods of the app's ops-v1 services (proto/ops/v1/ops.proto) exist, so a call to anything else rejects in RPC.
// Scenarios (POST /__scenarios {app: {method: answer}}) set per-method answers: {value} or {throw: code} or a {sequence}
// of them, replacing the app's; every call is recorded (GET /__calls?app= drains the app's log).
import { WorkerEntrypoint } from 'cloudflare:workers';

const APPS = __APPS__;
const scenarios = {};
const calls = Object.fromEntries(Object.keys(APPS).map((app) => [app, []]));

function answer(app, method, args) {
  calls[app].push({ app, method, args });
  let entry = scenarios[app]?.[method];
  if (entry && Array.isArray(entry.sequence))
    entry = entry.sequence.length > 1 ? entry.sequence.shift() : entry.sequence[0];
  if (entry && typeof entry.throw === 'string') throw new Error(entry.throw);
  if (entry && 'value' in entry) return structuredClone(entry.value);
  const { defaults } = APPS[app];
  if (!(method in defaults)) throw new Error('unavailable');
  return structuredClone(defaults[method]);
}

/** The entrypoint class of `app` with `methods`; the harness's appended exports call it. */
function entrypoint(app, methods) {
  const Stub = class extends WorkerEntrypoint {};
  for (const method of methods)
    Object.defineProperty(Stub.prototype, method, {
      async value(...args) {
        return answer(app, method, args);
      },
      writable: true,
      configurable: true,
    });
  return Stub;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__scenarios' && request.method === 'POST') {
      Object.assign(scenarios, await request.json());
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__calls') return Response.json(calls[url.searchParams.get('app')].splice(0));
    return new Response('stub', { status: 404 });
  },
};
