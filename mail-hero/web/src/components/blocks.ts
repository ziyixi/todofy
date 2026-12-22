/** Why a target takes nothing, by the code its block carries (Endpoint.blocked_reason). */

/** The target's address answered as if nothing were there: the Worker tries again by itself some hours later. */
export function isRouteBlock(code: string): boolean {
  return code === 'http_404' || code === 'http_405' || /^http_3\d\d$/.test(code);
}

/** The reason in a few words; the target's own page says what to do about it. */
export function blockWords(code: string): string {
  if (code === 'http_401' || code === 'http_403') return '目标拒绝了凭据';
  if (isRouteBlock(code)) return '目标地址不对';
  if (code === 'credential_or_target_invalid') return '凭据或目标地址无效';
  return `目标不收信（${code}）`;
}
