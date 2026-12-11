import { createAccessVerifier, ownerAppOrigins, ownerAppPolicy, verifyCsrf } from '@ziyixi/edge-auth';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import type { Env } from './env.ts';
const verifier = createAccessVerifier();
// The owner-app preset of packages/edge-auth (SPEC §5.4, the dashboard's parameters).
export function authenticate(request: Request, env: Env) {
  return verifier.verify(request, ownerAppPolicy(env));
}
export async function checkCsrf(request: Request, env: Env, bypassed: boolean): Promise<void> {
  const result = await verifyCsrf(request, {
    allowedOrigins: ownerAppOrigins(env.PUBLIC_HOST, new URL(request.url), bypassed),
  });
  if (!result.ok) throw new RpcError(Code.PERMISSION_DENIED, 'CSRF_FAILED', 'Refresh the page before making changes');
}
