/**
 * The one call that starts the owner's repair task: Home sends it for a repair (wake.ts) and when Home itself stopped
 * (../home-down.ts), which GitHub looks for too. This module imports nothing, so that check runs it without Home's
 * dependencies. The task and the token are the caller's and are never part of an answer.
 */
const ORIGIN = 'https://api.anthropic.com';
const TOKEN = /^[A-Za-z0-9_-]{20,512}$/;
const TASK = /^[A-Za-z0-9_-]{8,80}$/;
export const WAKE_TIMEOUT_MS = 10_000;

/** How a wake ended (wakeRepair). */
export type WakeCode = 'ok' | 'uncertain' | `wake_http_${string}`;
export type WakeFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Whether `token` can be one; a setting that is missing or something else wakes nobody. */
export const isWakeToken = (token: string | undefined): token is string => token !== undefined && TOKEN.test(token);
/** Whether `task` can be a task's id: it becomes a part of the address. */
export const isWakeTask = (task: unknown): task is string => typeof task === 'string' && TASK.test(task);

/**
 * Starts `task` with `text`, which the run reads beside its own prompt: `ok`, `uncertain` (no clear answer, so a run may
 * have started) or `wake_http_<status>`, which started nothing.
 */
export async function wakeRepair(
  task: string,
  token: string,
  text: string,
  fetcher: WakeFetch = (url, init) => globalThis.fetch(url, init),
): Promise<WakeCode> {
  let response: Response;
  try {
    response = await fetcher(`${ORIGIN}/v1/claude_code/routines/${task}/fire`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
    });
  } catch {
    return 'uncertain';
  }
  // Never read: the session's link and an error's text stay out of the caller's records.
  await response.body?.cancel();
  if (response.ok) return 'ok';
  // Only a 4xx says for sure that nothing started.
  return response.status >= 400 && response.status < 500 ? `wake_http_${String(response.status)}` : 'uncertain';
}
