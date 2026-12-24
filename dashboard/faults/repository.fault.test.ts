/**
 * The errors Home finds in the repository's workflows and in the account beside what the repository says of it: GitHub
 * and Cloudflare answer from a synthetic state that each test breaks.
 */
import {
  act,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  type RawReply,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import workflows from '../worker/src/actions-workflows.json' with { type: 'json' };
import { allHealthy, MINUTE, ready, shows } from './support.ts';

const DAY = 24 * 60 * MINUTE;

const json = (value: unknown, status = 200) => reply<unknown, RawReply>({ status, body: JSON.stringify(value) });

/** What GitHub says of the repository's workflows. */
interface Repository {
  /** How the newest run of every workflow ended, a while ago. */
  conclusion: 'success' | 'failure';
  /** Whether GitHub found a machine for its one job. */
  machine: boolean;
  /** The workflows somebody switched off. */
  disabled: readonly string[];
  answers: boolean;
}

/** Home beside a repository whose workflows all ran just before the test, which changes it as it goes. */
async function watching(context: ServiceTestContext, repository: Repository) {
  allHealthy(context);
  const ended = new Date().toISOString();
  const run = () => ({
    id: repository.conclusion === 'success' ? 1 : 2,
    workflow_id: 1,
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion: repository.conclusion,
    created_at: ended,
    updated_at: ended,
  });
  const job = () => ({
    name: 'synthetic',
    status: 'completed',
    conclusion: repository.machine ? 'failure' : 'cancelled',
    runner_id: repository.machine ? 1 : 0,
    steps: repository.machine ? [{ name: 'Test', conclusion: 'failure' }] : [],
    started_at: ended,
    completed_at: ended,
  });
  const listed = () =>
    workflows.enabled.map((file, id) => ({
      id: id + 1,
      path: `.github/workflows/${file}`,
      state: repository.disabled.includes(file) ? 'disabled_manually' : 'active',
    }));
  onCall(context.mockHost('https://api.github.com', 'GET', '/*')).willByDefault(
    act(({ path }) => {
      if (!repository.answers) return json({}, 503);
      if (path.endsWith('/actions/workflows')) return json({ workflows: listed() });
      if (path.endsWith('/runs')) return json({ workflow_runs: [run()] });
      if (path.endsWith('/jobs')) return json({ total_count: 1, jobs: [job()] });
      return json({}, 404);
    }),
  );
  const service = await context.start({ env: { GITHUB_ACTIONS_TOKEN: 'synthetic_token' } });
  await ready(service);
  return service;
}

const well = (): Repository => ({ conclusion: 'success', machine: true, disabled: [], answers: true });

/** The error of each workflow that failed on main; a new workflow needs a name here and a card. */
const FAILED = [
  'actions_ci_failed',
  'actions_deploy_failed',
  'actions_deploy_state_failed',
  'actions_reconcile_failed',
  'actions_infra_auto_apply_failed',
  'actions_private_ops_failed',
  'actions_content_config_failed',
  'actions_settings_failed',
  'actions_secrets_sync_failed',
  'actions_code_backup_failed',
  'actions_dependency_audit_failed',
  'actions_vps_drill_failed',
  'actions_account_drill_failed',
  'actions_branch_cleanup_failed',
  'actions_tasks_mac_failed',
];

serviceTest('names every workflow that failed on main', async (context) => {
  const service = await watching(context, { ...well(), conclusion: 'failure' });
  await shows(
    service,
    FAILED.map((code) => `dashboard/${code}`),
    30,
  );
});

serviceTest('says that GitHub found no machine for a run', async (context) => {
  const service = await watching(context, { ...well(), conclusion: 'failure', machine: false });
  await shows(service, ['dashboard/actions_no_runner'], 30);
});

serviceTest('says that a scheduled workflow no longer runs, or is switched off', async (context) => {
  const repository = well();
  const service = await watching(context, repository);
  repository.disabled = ['ci.yml'];
  await shows(service, ['dashboard/actions_workflow_disabled'], 20);
  await service.advanceClock(2 * DAY);
  await shows(service, ['dashboard/actions_schedule_missed'], 10);
});

serviceTest('says that it cannot read the workflows', async (context) => {
  const repository = well();
  const service = await watching(context, repository);
  repository.answers = false;
  await shows(service, ['dashboard/actions_unavailable'], 20);
});

/** Home beside an account whose every list is `result`, or that does not answer; at 03:00 UTC, when it compares. */
async function comparing(context: ServiceTestContext, answer: ReturnType<typeof json>) {
  allHealthy(context);
  onCall(context.mockHost('https://api.cloudflare.com', 'POST', '/client/v4/graphql')).willByDefault(json({}, 503));
  onCall(context.mockHost('https://api.cloudflare.com', 'GET', '/client/v4/*')).willByDefault(answer);
  const service = await context.start({ env: { CF_ANALYTICS_TOKEN: 'synthetic_token' } });
  await ready(service);
  await service.advanceClock(untilUtc('03:00'));
  return service;
}

serviceTest('says that the live account is not what the repository says', async (context) => {
  // None of the Workers is there.
  const service = await comparing(context, json({ success: true, errors: [], messages: [], result: [] }));
  await shows(service, ['dashboard/config_drift'], 20);
});

serviceTest('says that it could not compare the live account for days', async (context) => {
  const service = await comparing(context, json({}, 503));
  await shows(service, ['stage/ok']);
  await service.advanceClock(DAY);
  await shows(service, ['dashboard/drift_unavailable'], 6);
});
