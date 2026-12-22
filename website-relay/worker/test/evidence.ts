/**
 * What GitHub and the website answer about one finished release run: invented, in the shapes the relay reads. Shared
 * with ../../faults, which serves it to the running Worker.
 */
export const requestId = '11111111-1111-4111-8111-111111111111';
export const identity = {
  codeSha: 'a'.repeat(40),
  contentHash: 'b'.repeat(64),
  configHash: 'c'.repeat(64),
  schemaVersion: 1,
};
export const run = (id = 12, overrides = {}) => ({
  id,
  run_attempt: 1,
  head_branch: 'main',
  status: 'completed',
  conclusion: 'success',
  created_at: '2026-10-04T10:17:00Z',
  updated_at: '2026-10-04T10:20:00Z',
  display_title: `Website release (manual) [${requestId}]`,
  ...overrides,
});
export const check = (id = 12, overrides = {}) => ({
  id,
  created_at: '2026-10-04T10:18:00Z',
  payload: {
    schema_version: 1,
    task: 'website-content-sync',
    run_id: id,
    run_attempt: 1,
    request_id: requestId,
    checked_at: '2026-10-04T10:18:00Z',
    decision: 'unchanged',
    identity,
    ...overrides,
  },
});
export const release = {
  id: 2,
  created_at: '2026-10-03T10:17:00Z',
  payload: {
    schemaVersion: 3,
    task: 'website-release',
    identity,
    workerVersionId: '22222222-2222-4222-8222-222222222222',
    workflowUrl: 'https://github.com/owner/site/actions/runs/2',
  },
};

export interface StatusRow {
  readonly state: string;
  readonly description?: string;
  readonly created_at?: string;
}
export interface Evidence {
  readonly runs?: readonly unknown[];
  readonly checks?: readonly unknown[];
  readonly releases?: readonly unknown[];
  readonly states?: Readonly<Record<string, StatusRow | readonly StatusRow[]>>;
}

const SETTLED: Readonly<Record<string, StatusRow>> = {
  2: { state: 'success', description: 'Deployed and verified', created_at: '2026-10-03T10:22:00Z' },
};
const UNCHANGED: StatusRow = { state: 'success', description: 'SYNC_UNCHANGED', created_at: '2026-10-04T10:20:00Z' };

/** GitHub's JSON for one address the relay reads, or undefined for an address it has no reason to read. */
export function githubAnswer(address: string, evidence: Evidence = {}): unknown {
  if (address.includes('/runs?')) return { workflow_runs: evidence.runs ?? [run()] };
  if (address.includes('task=website-content-sync')) return evidence.checks ?? [check()];
  if (address.includes('task=website-release')) return evidence.releases ?? [release];
  const deployment = /\/deployments\/(\d+)\/statuses/.exec(address)?.[1];
  if (deployment === undefined) return undefined;
  return [evidence.states?.[deployment] ?? SETTLED[deployment] ?? UNCHANGED].flat();
}
