import { createAccessVerifier, ownerAppOrigins, ownerAppPolicy, verifyCsrf } from '@ziyixi/edge-auth';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { Env } from './env.ts';
const verifier = createAccessVerifier();
// The owner-app preset of packages/edge-auth (SPEC §5.4, the dashboard's parameters), plus the Tasks Mac app's own
// Access service token while its client ID is listed in ACCESS_SERVICE_TOKENS (SPEC #38; infra/access.tf tasks_mac).
export function authenticate(request: Request, env: Env) {
  const policy = ownerAppPolicy(env);
  const serviceTokens = [env.ACCESS_SERVICE_TOKENS, policy.serviceTokens].filter(Boolean).join(',');
  return verifier.verify(request, { ...policy, serviceTokens });
}
/** Whether a signed-in program is the Tasks Mac app: the owner's own client, not the owner's agent. */
export function isMacApp(program: string, env: Env): boolean {
  return (env.ACCESS_SERVICE_TOKENS ?? '').split(',').some((listed) => listed.trim() === program && program !== '');
}
export async function checkCsrf(request: Request, env: Env, bypassed: boolean): Promise<void> {
  const result = await verifyCsrf(request, {
    allowedOrigins: ownerAppOrigins(env.PUBLIC_HOST, new URL(request.url), bypassed),
  });
  if (!result.ok) throw new RpcError(Code.PERMISSION_DENIED, 'CSRF_FAILED', 'Refresh the page before making changes');
}
