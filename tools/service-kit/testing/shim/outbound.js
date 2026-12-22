/** The internet as the Worker under test sees it: the declared HTTP dependencies and the mocked hosts, each a fake on the
 * loopback. It is a Worker, so a call the service gives up on, a reset and a cut answer pass through as they happen. */
export default {
  fetch(request, env) {
    const { origin, pathname, search } = new URL(request.url);
    const fake = env.FAKES[origin];
    if (fake !== undefined) return fetch(new Request(`${fake}${pathname}${search}`, request), { redirect: 'manual' });
    console.error(`service test: an undeclared request to ${origin} was refused`);
    return new Response('undeclared dependency', { status: 599 });
  },
};
