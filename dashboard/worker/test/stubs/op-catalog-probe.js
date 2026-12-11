// Home's ops.catalog.v1 client (src/op-catalog-client.ts) as a worker of the workerd suite (test/runtime/harness.ts,
// option `catalogClient`), over the same service bindings "home" has: nothing in "home" calls the client yet.
// POST {method, app, input | runId, status, now} answers the client's result as JSON.
import { getOpRun, runOp } from '../../src/op-catalog-client.ts';

export default {
  async fetch(request, env) {
    const call = await request.json();
    const result =
      call.method === 'runOp'
        ? await runOp(env, call.app, call.input, call.status, call.now)
        : await getOpRun(env, call.app, call.runId, call.status);
    return Response.json(result);
  },
};
