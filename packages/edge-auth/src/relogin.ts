/**
 * Re-login for a page load that Cloudflare Access let through but this app's own check refused (SPEC.md §5.6).
 *
 * Every owner host is behind Access, and every Worker verifies Access's token again (§2). When the two disagree (a
 * token Access still honours that the Worker's stricter check refuses), a page load used to end on the owner API's raw
 * JSON error. Instead, for such a page load only:
 *
 * 1. the first refusal answers 303 back to the same URL, expiring the CF_Authorization cookie (host-only and with
 *    Domain=<host>) and setting a two-minute marker cookie. Without the cookie Access's edge starts its own login, with
 *    its own state: silently when the Access team session is still valid, else on its login page. That login sets a fresh
 *    cookie and returns to the URL;
 * 2. a refusal while the marker is set (the fresh login did not help) answers a small HTML page with what happened, the
 *    check that refused, the request ID, a retry link and Access's logout. The page expires the marker, so a retry starts
 *    over; nothing reloads by itself, so a lasting refusal never loops.
 *
 * Everything else keeps the app's own answer: fetch and XHR calls, prefetches and prerenders (Sec-Purpose), every method
 * but GET, and the failures other than missing_token and invalid_token.
 */
import { ACCESS_TOKEN_COOKIE, type AccessFailure, type AccessFailureDetail } from './access.ts';
import { readCookie } from './cookies.ts';
import { privateHeaders } from './headers.ts';

/** The marker of a re-login in progress: `__Host-` (Secure, Path=/, no Domain); Lax, so Access's cross-site return sends it. */
export const RELOGIN_COOKIE = '__Host-access-relogin';
/** How long the marker lasts: an Access login that comes back later than this is a new attempt. */
export const RELOGIN_WINDOW_SECONDS = 120;

/** A refused verification, as `AccessVerifier.verify` returns it. */
export interface AccessRefusal {
  readonly failure: AccessFailure;
  readonly detail?: AccessFailureDetail | undefined;
}

/** What the page says each detail means; the code itself is shown too. */
const DETAIL_TEXT: Readonly<Record<AccessFailureDetail, string>> = {
  no_token: '没有收到 Access 登录凭据',
  oversize: 'Access 登录凭据过长',
  malformed: 'Access 登录凭据格式不对',
  unknown_key: 'Access 登录凭据的签名密钥不在当前密钥列表里',
  signature: 'Access 登录凭据的签名不对',
  issuer: 'Access 登录凭据不是本团队签发的',
  audience: 'Access 登录凭据属于另一个应用',
  expired: 'Access 登录凭据已过期',
  not_yet_valid: 'Access 登录凭据的时间还没到（时钟偏差）',
  claims: 'Access 登录凭据缺少必要信息',
  not_owner: '登录的账号不是本应用的所有者',
};

/**
 * A top-level page load a person started: GET, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document` and no
 * `Sec-Purpose` (a prefetch or prerender). A browser that sends no Fetch Metadata is not one: it gets the app's answer.
 */
export function isPageLoad(request: Request): boolean {
  const headers = request.headers;
  return (
    request.method === 'GET' &&
    headers.get('sec-fetch-mode') === 'navigate' &&
    headers.get('sec-fetch-dest') === 'document' &&
    !headers.has('sec-purpose')
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function expire(name: string, attributes: string): string {
  return `${name}=; Max-Age=0; ${attributes}`;
}

/** The first refusal: back to the same URL without the Access cookie, marking the attempt. */
function reloginRedirect(url: URL): Response {
  const headers = new Headers(privateHeaders());
  // Absolute and same-origin: a path such as //host/x must not become a protocol-relative Location.
  headers.set('location', url.href);
  headers.append('set-cookie', expire(ACCESS_TOKEN_COOKIE, 'Path=/; Secure; HttpOnly; SameSite=None'));
  headers.append(
    'set-cookie',
    expire(ACCESS_TOKEN_COOKIE, `Domain=${url.hostname}; Path=/; Secure; HttpOnly; SameSite=None`),
  );
  headers.append(
    'set-cookie',
    `${RELOGIN_COOKIE}=1; Max-Age=${RELOGIN_WINDOW_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Lax`,
  );
  return new Response(null, { status: 303, headers });
}

/** The page after a re-login that did not help (§5.6): 401, HTML, no script. */
export function reloginPage(url: URL, refusal: AccessRefusal, requestId?: string): string {
  const detail = refusal.detail;
  const reason = detail === undefined ? '未知原因' : `${DETAIL_TEXT[detail]}（${detail}）`;
  const retry = escapeHtml(url.href);
  const id = requestId === undefined || requestId === '' ? '' : ` · 请求编号 ${escapeHtml(requestId)}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要重新登录</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f1ec;color:#1d2126;font:16px/1.6 system-ui,-apple-system,"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif}
main{max-width:34rem;margin:1.5rem;padding:1.5rem 1.75rem;background:#fcfbf8;border:1px solid #dcd7cc;border-radius:12px}
h1{margin:0 0 .5rem;font-size:1.25rem}
p{margin:.5rem 0}
a{color:#2b5c8a}
small{color:#5a5f66}
</style>
</head>
<body>
<main>
<h1>需要重新登录</h1>
<p>Cloudflare Access 放行了这次访问，但本应用没能确认你的登录，自动重新登录一次后仍然不行。</p>
<p>原因：${escapeHtml(reason)}</p>
<p><a href="${retry}">重试</a> · <a href="/cdn-cgi/access/logout">退出 Access 后重新登录</a></p>
<p><small>${escapeHtml(url.host)}${id}</small></p>
</main>
</body>
</html>
`;
}

/**
 * The answer to a refused page load (module comment), or null when the app should answer as it does for any other
 * request: not a page load, or a failure other than missing_token and invalid_token. The response carries the private
 * headers (STRICT_CSP); the app may set its own over them.
 */
export function accessRelogin(request: Request, refusal: AccessRefusal, requestId?: string): Response | null {
  if (refusal.failure !== 'missing_token' && refusal.failure !== 'invalid_token') return null;
  if (!isPageLoad(request)) return null;
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (readCookie(request, RELOGIN_COOKIE, 'last') === null) return reloginRedirect(url);
  const headers = new Headers(privateHeaders());
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.append('set-cookie', expire(RELOGIN_COOKIE, 'Path=/; Secure; HttpOnly; SameSite=Lax'));
  return new Response(reloginPage(url, refusal, requestId), { status: 401, headers });
}
