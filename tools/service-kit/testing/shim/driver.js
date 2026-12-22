/** Calls a method of an entrypoint or a Durable Object of the Worker under test, or passes an entrypoint a request, as
 * another Worker of the account does. */
export default {
  async fetch(request, env) {
    const entrypoint = request.headers.get('service-test-entrypoint');
    if (entrypoint !== null) return env[`ENTRYPOINT_${entrypoint}`].fetch(request);
    const { binding, object, method, args } = await request.json();
    const target = object === undefined ? env[binding] : env[binding].get(env[binding].idFromName(object));
    try {
      const value = await target[method](...args);
      return Response.json({ ok: value === undefined ? null : value });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  },
};
