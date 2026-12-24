import { canonicalHash, LEGACY_ANCHORS, parseHash, routeHash, TAB_VIEW } from './router';

describe('hash routes', () => {
  it('opens a restore confirmation for a single valid Storage target only', () => {
    const hash = '#/apps/storage/restore/tasks-copies:sample-1';
    expect(parseHash(hash)).toEqual({ view: 'apps', app: 'storage', batch: 'tasks-copies:sample-1' });
    expect(routeHash(parseHash(hash))).toBe(hash);
    for (const invalid of [
      '../file',
      'bad:short',
      'tasks-copies:%2fescape',
      'one:sample-1:two',
      'a'.repeat(64) + ':' + 'b'.repeat(64),
    ])
      expect(parseHash(`#/apps/storage/restore/${invalid}`)).not.toHaveProperty('batch');
    expect(parseHash('#/apps/home/restore/tasks-copies:sample-1')).not.toHaveProperty('batch');
    expect(parseHash('#/ops/storage/restore/tasks-copies:sample-1')).not.toHaveProperty('batch');
  });

  it('parses the pages and what they open', () => {
    expect(parseHash('')).toEqual({ view: 'home' });
    expect(parseHash('#/')).toEqual({ view: 'home' });
    expect(parseHash('#/items')).toEqual({ view: 'items' });
    expect(parseHash('#/items/M-17')).toEqual({ view: 'items', item: 'M-17' });
    expect(parseHash('#/items/state/shelved')).toEqual({ view: 'items', state: 'shelved' });
    expect(parseHash('#/items/group/mail')).toEqual({ view: 'items', domain: 'mail' });
    expect(parseHash('#/items/group/mail/state/closed')).toEqual({ view: 'items', domain: 'mail', state: 'closed' });
    expect(parseHash('#/apps')).toEqual({ view: 'apps' });
    expect(parseHash('#/apps/mail-hero')).toEqual({ view: 'apps', app: 'mail-hero' });
    expect(parseHash('#/usage')).toEqual({ view: 'usage' });
    expect(parseHash('#/usage/worker/todofy-core')).toEqual({ view: 'usage', script: 'todofy-core' });
    expect(parseHash('#/backups')).toEqual({ view: 'backups' });
    expect(parseHash('#/releases')).toEqual({ view: 'releases' });
    expect(parseHash('#/requests')).toEqual({ view: 'requests' });
    expect(parseHash('#/jobs')).toEqual({ view: 'jobs' });
    expect(parseHash('#/schedules')).toEqual({ view: 'schedules' });
    expect(parseHash('#/schedules/weekly')).toEqual({ view: 'schedules', rhythm: 'weekly' });
    expect(routeHash({ view: 'schedules', rhythm: 'once' })).toBe('#/schedules/once');
    expect(parseHash('#/flows')).toEqual({ view: 'flows' });
    expect(parseHash('#/flows/mail-to-task')).toEqual({ view: 'flows', flow: 'mail-to-task' });
    expect(parseHash('#/flows/mail-to-task/ingest')).toEqual({ view: 'flows', flow: 'mail-to-task', stage: 'ingest' });
  });

  it('falls back safely on anything else', () => {
    expect(parseHash('#/nothing')).toEqual({ view: 'home' });
    expect(parseHash('#/flows/Bad Id')).toEqual({ view: 'flows' });
    expect(parseHash('#/usage/worker/<x>')).toEqual({ view: 'usage' });
    expect(parseHash('#/flows/a/b/c')).toEqual({ view: 'flows' });
    expect(parseHash('#/schedules/hourly')).toEqual({ view: 'schedules' });
    expect(parseHash('#/schedules/weekly/more')).toEqual({ view: 'schedules' });
    // A bad stage keeps the flow; a bad app id opens the list of apps.
    expect(parseHash('#/flows/mail-to-task/Bad Stage')).toEqual({ view: 'flows', flow: 'mail-to-task' });
    expect(parseHash('#/apps/Mail Hero')).toEqual({ view: 'apps' });
    expect(parseHash('#/apps/a/b')).toEqual({ view: 'apps' });
    // An item that is not M-<n>, or a state no list shows (an open item stands on the page itself), opens the list.
    expect(parseHash('#/items/state/needs_owner')).toEqual({ view: 'items' });
    expect(parseHash('#/items/state/in_progress')).toEqual({ view: 'items' });
    expect(parseHash('#/items/17')).toEqual({ view: 'items' });
    expect(parseHash('#/items/M-0')).toEqual({ view: 'items' });
    expect(parseHash('#/items/state/pending')).toEqual({ view: 'items' });
    expect(parseHash('#/items/group/daily')).toEqual({ view: 'items' });
    expect(parseHash('#/items/group/mail/state/pending')).toEqual({ view: 'items', domain: 'mail' });
  });

  it('reads the earlier routes as the new ones and names their canonical hash', () => {
    expect(parseHash('#/cloudflare')).toEqual({ view: 'usage' });
    expect(parseHash('#/cloudflare/worker/home')).toEqual({ view: 'usage', script: 'home' });
    expect(parseHash('#/ops')).toEqual({ view: 'apps' });
    // The retired per-app path of the Codex detail opens its page.
    expect(parseHash('#/ops/codex-gateway')).toEqual({ view: 'apps', app: 'codex-gateway' });
    expect(canonicalHash('#/cloudflare/worker/home')).toBe('#/usage/worker/home');
    expect(canonicalHash('#/ops')).toBe('#/apps');
    expect(canonicalHash('#/usage')).toBeNull();
    expect(canonicalHash('#/apps/todofy')).toBeNull();
  });

  it('maps the v1 section anchors', () => {
    expect(parseHash('#apps')).toEqual({ view: 'apps' });
    expect(parseHash('#app-todofy')).toEqual({ view: 'apps', app: 'todofy' });
    expect(parseHash('#quota')).toEqual({ view: 'usage' });
    expect(parseHash('#canary')).toEqual({ view: 'flows', flow: 'mail-to-task' });
    expect(parseHash('#actions')).toEqual({ view: 'apps' });
    expect(parseHash('#digest')).toEqual({ view: 'apps' });
    for (const [anchor, target] of Object.entries(LEGACY_ANCHORS)) {
      expect(routeHash(parseHash(target))).toBe(target);
      expect(canonicalHash(anchor)).toBe(target);
    }
  });

  it('round-trips canonical hashes', () => {
    for (const hash of [
      '#/',
      '#/items',
      '#/items/M-17',
      '#/items/state/shelved',
      '#/items/group/platform',
      '#/items/group/platform/state/shelved',
      '#/apps',
      '#/apps/home',
      '#/usage',
      '#/usage/worker/home',
      '#/backups',
      '#/releases',
      '#/requests',
      '#/jobs',
      '#/schedules',
      '#/flows',
      '#/flows/daily-newsletter',
      '#/flows/daily-newsletter/fetch',
    ]) {
      expect(routeHash(parseHash(hash))).toBe(hash);
    }
  });

  it('gives every tab the view whose shell and badge it shows', () => {
    expect(TAB_VIEW).toEqual({
      home: 'home',
      items: 'home',
      apps: 'ops',
      releases: 'home',
      usage: 'cloudflare',
      backups: 'ops',
      requests: 'home',
      jobs: 'home',
      schedules: 'home',
      flows: 'flows',
    });
  });
});
