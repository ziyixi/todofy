/** GitHub's deployments as the relay reads them: the receipts of the content checks, and what a release was built from. */
import type { Env } from './env.ts';
import { githubJson, id, object, utc } from './github.ts';

export const SHA = /^[0-9a-f]{40}$/;
export const VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a finished content check left: when it read the content, and what it decided. */
export interface Receipt {
  deploymentId: number;
  runId: number;
  attempt: number;
  checkedAt: string | null;
  decision: 'changed' | 'unchanged' | 'not_checked';
}
export async function deployments(
  env: Env,
  task: string,
  environment: string,
  limit: number,
  signal: AbortSignal,
): Promise<(Record<string, unknown> & { id: number })[]> {
  const rows = await githubJson(env, `/deployments?task=${task}&environment=${environment}&per_page=${limit}`, signal);
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('github_response_invalid');
  return rows.map(object).filter((row): row is Record<string, unknown> & { id: number } => !!row && id(row.id));
}
export function buildIdentity(value: unknown): Record<string, unknown> | null {
  const identity = object(value);
  return identity &&
    typeof identity.codeSha === 'string' &&
    SHA.test(identity.codeSha) &&
    typeof identity.contentHash === 'string' &&
    /^[0-9a-f]{64}$/.test(identity.contentHash) &&
    typeof identity.configHash === 'string' &&
    /^[0-9a-f]{64}$/.test(identity.configHash) &&
    Number.isSafeInteger(identity.schemaVersion) &&
    Number(identity.schemaVersion) > 0
    ? identity
    : null;
}
/** Validates every recent payload (fail closed) without fetching a status per receipt. */
export async function receipts(env: Env, signal: AbortSignal): Promise<Receipt[]> {
  const rows = await deployments(env, 'website-content-sync', 'website-content-sync', 25, signal);
  const valid = rows.flatMap((row): Receipt[] => {
    const payload = object(row.payload);
    if (
      !payload ||
      payload.task !== 'website-content-sync' ||
      payload.schema_version !== 1 ||
      !id(payload.run_id) ||
      !id(payload.run_attempt)
    )
      return [];
    const checkedAt = utc(payload.checked_at) ? payload.checked_at : null;
    const decision = payload.decision;
    if (decision !== 'changed' && decision !== 'unchanged' && decision !== 'not_checked') return [];
    if (
      decision === 'not_checked'
        ? payload.checked_at !== null || payload.identity !== null
        : !checkedAt || !buildIdentity(payload.identity)
    )
      throw new Error('github_response_invalid');
    if (typeof payload.request_id !== 'string' || (payload.request_id !== '' && !VERSION.test(payload.request_id)))
      throw new Error('github_response_invalid');
    return [
      {
        deploymentId: row.id,
        runId: payload.run_id,
        attempt: payload.run_attempt,
        checkedAt,
        decision,
      },
    ];
  });
  if (new Set(valid.map((row) => `${row.runId}:${row.attempt}`)).size !== valid.length)
    throw new Error('github_response_invalid');
  return valid;
}
