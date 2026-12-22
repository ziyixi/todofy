/**
 * flows: one page behind the owner's login (@ziyixi/worker-kit owner-service); `Ops` is Home's view of the app's own
 * configuration. An API is a proto service and `api: ownerApi(<its service>, { <one handler for each rpc> })`
 * (docs/service-kit.md "A new service").
 */
import '@ziyixi/tracing/worker';
import { opsEntrypoint } from '@ziyixi/ops-kit/entrypoint';
import { statelessStatus } from '@ziyixi/ops-kit/stateless';
import { ownerService, type OwnerServiceEnv } from '@ziyixi/worker-kit/owner-service';

type Env = OwnerServiceEnv;

const PAGE = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>自动化</title>
<h1>自动化</h1>
<p>几个应用之间的小流程：一步步画出来、自己跑、每次做了什么都查得到</p>
</html>
`;

const service = ownerService<Env>({
  app: 'flows',
  domain: 'flows.ziyixi.science',
  pages: () => ({
    fetch: () => Promise.resolve(new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })),
  }),
});

export const Ops = opsEntrypoint<Env>({
  status: statelessStatus('flows', { access_not_configured: service.configured }),
});

export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
