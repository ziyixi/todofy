/**
 * CPU per request inside workerd, against Workers Free's 10 ms (../../../docs/design.md §8), measured and calibrated by
 * the shared meter (tools/workerd-cpu/workerd-cpu.mts): a sampled CPU profile of the Worker's isolate around each
 * request, and the machine's speed from a fixed workload run in the same isolate. The bounds are milliseconds of the
 * reference machine (an Apple M1 Max).
 *
 * What matters most is the redirect, the request everyone makes: one D1 read and a 302, about a millisecond on a cold
 * isolate and a fraction of one warm, and with the owner's Access cookie one RS256 verification more (the keys cached
 * in the isolate). The owner API's heaviest requests run on the largest data the store allows (LINKS_MAX links, a full
 * page of LIST_PAGE or EXPORT_PAGE, an import of IMPORT_LINES_MAX lines). No dev bypass: Access is verified as in
 * production.
 *
 * The daily backup's Alarm runs (the LinksBackup object, in the same isolates after the requests) on LINKS_MAX links
 * with three revisions each: the plan, export steps of STEP_BYTES of rows (D1's JSON, gzip and SHA-256), the last step
 * (the parts checked, the manifest, retention), the first step of its second copy into a fake BackupObjects (ten parts
 * read, hashed and streamed) and an idle run that only reads state.json. An Alarm may use 30 s of CPU
 * on Workers Free. The test keeps each step below the old cron trigger's 10 ms budget, with a separate warm bound
 * for export. A manual job (backup_now) runs the same steps. Then Home's ops.catalog.v1 calls through the Ops
 * entrypoint, within the owner API's bounds: backup_now refused after its read of state.json (the longest refusal: the
 * ledger, one R2 read and a refused row) and getOpRun (the ledger alone).
 *
 * The whole session runs in COLD_ISOLATES fresh isolates (a new harness each, measureInIsolates): every number is
 * divided by its own isolate's speed (never below 1), and the bounds hold each number's median across the isolates,
 * so one first run on a busy moment cannot fail the test alone. A median speed above MAX_SPEED fails it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  COLD_ISOLATES,
  connectCpuMeter,
  CPU_TEST_TIMEOUT_MS,
  FREE_CPU_MS,
  measureInIsolates,
  type Isolate,
  type Measurement,
} from '../../../../tools/workerd-cpu/workerd-cpu.mts';
import { STATE, type BackupState } from '../../src/backup-runner.ts';
import { EXPORT_PAGE, IMPORT_LINES_MAX, LINKS_MAX, LIST_PAGE } from '../../src/limits.ts';
import { accessClaims, testIssuer } from '../../../../tools/worker-test/jwt.mts';
import { op, startHarness, SYNTHETIC_BINDINGS, type Harness } from './harness.ts';

/**
 * A redirect, in reference milliseconds. Measured (2026-10-01, three runs): the isolate's very first request 1.25-1.56 ms,
 * every other first run 0.4-1.95 ms (1.95 with the owner's cookie: the first RS256 verification), warm medians 0-0.4 ms
 * (the sampler's resolution). So a redirect several times slower fails, long before Free's 10 ms.
 */
const REDIRECT_COLD_BOUND_MS = 0.3 * FREE_CPU_MS;
const REDIRECT_BOUND_MS = 0.15 * FREE_CPU_MS;
/**
 * The isolate's first owner API request (a one-link list page), in reference milliseconds: the first run of the
 * transcoder, the codec and the handlers' modules, measured on its own so that this one-off cost does not eat the
 * headroom of the heaviest request that happens to come first (a full list page measured 4.9-5.3 ms with it, and
 * 16.3 ms against a bound of 14.7 once on a loaded machine). Its bound keeps room for that one-off cost's noise
 * (3.8-4.8 ms per isolate on the reference machine, 3.2-4.3 on GitHub runners), still below Free's 10 ms.
 */
const API_INIT_BOUND_MS = 0.9 * FREE_CPU_MS;
/**
 * The owner API's heaviest requests, in reference milliseconds, each path's first run after the isolate's first API
 * request. Measured: see ../../../docs/design.md section 8.
 */
const API_COLD_BOUND_MS = 0.7 * FREE_CPU_MS;
const API_BOUND_MS = 0.5 * FREE_CPU_MS;
/**
 * Export advances the cursor between samples. Its warm upper median needs the same headroom as its first run.
 */
const BACKUP_EXPORT_WARM_BOUND_MS = 0.7 * FREE_CPU_MS;
/**
 * A step of the second copy (one run: its median is its first), in reference milliseconds. It measured 4.6-5.9 ms per
 * isolate on the reference machine, and its median of three read 7.13-7.37 on GitHub runners four times between
 * 2026-12-08 and 2026-12-11, against the owner API's 7 ms first-run bound: the cold reading on a runner, about 1.3 times
 * the reference (tools/workerd-cpu/README.md), puts 5.9 ms at 7.7. Allow 8.5 ms: an injected 5 ms of work still fails
 * (4.6 + 5 > 8.5), and an Alarm's step stays below the old cron trigger's 10 ms.
 */
const COPY_STEP_BOUND_MS = 0.85 * FREE_CPU_MS;
const RUNS = 11;
const ISSUER = SYNTHETIC_BINDINGS['ACCESS_ISSUER'] ?? '';
const AUDIENCE = SYNTHETIC_BINDINGS['ACCESS_AUDIENCE'] ?? '';

const REDIRECT_COLD = "GET /<key> as the isolate's first request";
const API_INIT = "GET /_/api/v1/links?page_size=1 as the isolate's first API request";

let token = '';
const owner = { 'cf-access-jwt-assertion': '' };
let issuerJwks: unknown;

beforeAll(async () => {
  const issuer = await testIssuer();
  token = await issuer.sign(accessClaims(ISSUER, AUDIENCE, 'owner@example.com'));
  owner['cf-access-jwt-assertion'] = token;
  issuerJwks = issuer.jwks;
});

/** A fresh isolate: a new harness with LINKS_MAX links, its meter connected. */
interface LinksIsolate extends Isolate {
  readonly h: Harness;
}

async function startIsolate(): Promise<LinksIsolate> {
  // Port 0: the OS picks a free port, which the meter reads back from Miniflare.
  const h = await startHarness({
    inspectorPort: 0,
    backups: true,
    copies: true,
    bindings: { DEV_AUTH_BYPASS: 'false' },
    routes: new Map([[`${ISSUER}/cdn-cgi/access/certs`, () => Response.json(issuerJwks)]]),
  });
  try {
    // LINKS_MAX links with every field near its largest: what the export and a full list page read.
    const now = Date.now();
    const rows = Array.from({ length: LINKS_MAX }, (_, n) => ({
      k: `key-${String(n).padStart(4, '0')}`,
      t: `https://example.com/a/fairly/long/path/to/some/document/${String(n)}?with=query&and=more#section`,
      v: n % 2 === 0 ? 'public' : 'private',
      d: `A synthetic description of link ${String(n)}, about as long as a real one gets in a launcher list.`,
      g: JSON.stringify(['tag-one', 'tag-two', `t${String(n % 7)}`]),
    }));
    await h.sql(
      `INSERT INTO links (key, target, path_mode, visibility, description, tags, expire_time, create_time, update_time, delete_time, purge_time, revision, revision_time, etag)
       SELECT j.value->>'k', j.value->>'t', 'append', j.value->>'v', j.value->>'d', j.value->>'g', NULL, ?, ?, NULL, NULL, 1, ?, 'etag' FROM json_each(?) AS j`,
      now,
      now,
      now,
      JSON.stringify(rows),
    );
    // Three kept revisions per link, each about as long as its link: what the backup's export steps read.
    await h.sql(
      `INSERT INTO link_revisions (key, revision, create_time, target, path_mode, visibility, description, tags, expire_time)
       SELECT l.key, r.value, l.create_time, l.target, l.path_mode, l.visibility, l.description, l.tags, l.expire_time
       FROM links l, json_each('[1,2,3]') r`,
    );
    // A backup state with nothing due, so the Alarm the owner's first request arms only reads it.
    await putState(h, { next_run: Date.parse('2099-01-01T00:00:00Z') });
    const meter = await connectCpuMeter(h.mf, 'links');
    return {
      h,
      meter,
      async dispose() {
        meter.close();
        await h.dispose();
      },
    };
  } catch (error) {
    await h.dispose();
    throw error;
  }
}

/** Writes state.json with no job, `fields` over a never-run backup. */
async function putState(h: Harness, fields: Partial<BackupState>): Promise<void> {
  const state: BackupState = {
    since: Date.now(),
    next_run: 0,
    failed_jobs: 0,
    status: 'never',
    last_backup_at: null,
    last_key: '',
    error_code: '',
    job: null,
    ...fields,
  };
  await (await h.mf.getR2Bucket('BACKUPS', 'links')).put(STATE, JSON.stringify(state));
}

async function expectStatus(h: Harness, path: string, status: number, init: RequestInit = {}): Promise<void> {
  const response = await h.fetch(path, init);
  await response.text();
  if (response.status !== status) throw new Error(`${path}: ${String(response.status)}`);
}

/** One isolate's session: its very first request, the redirects, its first API request, the heaviest API requests. */
async function session({ h, meter }: LinksIsolate): Promise<Measurement[]> {
  const cookie = { cookie: `CF_Authorization=${token}` };
  // The isolate's very first request: an anonymous redirect of a public link.
  const cold = await meter.measure(REDIRECT_COLD, () => expectStatus(h, '/key-0000/x', 302), 1);
  const redirects: Measurement[] = [
    await meter.measure(
      'GET /<public key>/<rest> (anonymous, APPEND)',
      () => expectStatus(h, '/key-0002/a/b%20c', 302),
      RUNS,
    ),
    await meter.measure(
      'GET /<private key> (anonymous: the continuation)',
      () => expectStatus(h, '/key-0001', 302),
      RUNS,
    ),
    await meter.measure('GET /<unknown key> (anonymous)', () => expectStatus(h, '/no-such-key', 302), RUNS),
    await meter.measure(
      'GET /<private key> (the owner: Access cookie verified)',
      () => expectStatus(h, '/key-0001', 302, { headers: cookie }),
      RUNS,
    ),
    await meter.measure('GET /<key>+ (preview)', () => expectStatus(h, '/key-0002+', 200), RUNS),
  ];

  // The CSRF token for the import, outside the measurements.
  const csrf = await h.fetch('/_/api/csrf', { headers: owner });
  const csrfToken = (await csrf.json<{ token: string }>()).token;
  const csrfCookie = (csrf.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const lines = Array.from({ length: IMPORT_LINES_MAX }, (_, n) =>
    JSON.stringify({
      name: `links/new-${String(n)}`,
      target: `https://example.org/${String(n)}`,
      description: 'Imported synthetic link',
      tags: ['imported'],
    }),
  ).join('\n');
  const importOnce = async () => {
    // Each run imports into an empty slice of keys: delete the previous run's links first (outside D1's limit).
    await h.sql("DELETE FROM links WHERE key LIKE 'new-%'");
    await h.sql("DELETE FROM link_revisions WHERE key LIKE 'new-%'");
  };
  // The isolate's first API request, alone: what every later API request no longer pays.
  const apiInit = await meter.measure(
    API_INIT,
    () => expectStatus(h, '/_/api/v1/links?page_size=1', 200, { headers: owner }),
    1,
  );
  const api: Measurement[] = [
    await meter.measure(
      `GET /_/api/v1/links (a full page of ${String(LIST_PAGE)})`,
      () => expectStatus(h, '/_/api/v1/links', 200, { headers: owner }),
      RUNS,
    ),
    await meter.measure(
      'GET /_/api/v1/links, filtered (2 literals over every link)',
      () => expectStatus(h, `/_/api/v1/links?filter=${encodeURIComponent('tag-two t3')}`, 200, { headers: owner }),
      RUNS,
    ),
    await meter.measure(
      `GET /_/api/v1/links:export (a full page of ${String(EXPORT_PAGE)})`,
      () => expectStatus(h, '/_/api/v1/links:export', 200, { headers: owner }),
      RUNS,
    ),
    await meter.measure(
      `POST /_/api/v1/links:import (${String(IMPORT_LINES_MAX)} lines)`,
      async () => {
        await importOnce();
        await expectStatus(h, '/_/api/v1/links:import', 200, {
          method: 'POST',
          headers: {
            ...owner,
            'content-type': 'application/json',
            origin: `https://${SYNTHETIC_BINDINGS['PUBLIC_HOST'] ?? ''}`,
            'x-csrf-token': csrfToken,
            cookie: csrfCookie,
          },
          body: JSON.stringify({ content: lines, request_id: op() }),
        });
      },
      RUNS,
    ),
  ];
  // The owner's first request armed the Alarm, whose run found nothing due. Then a job is due at once, and each run is
  // brought forward to now (arm(true)) instead of waiting STEP_MS.
  await h.alarmRun(1);
  let runs = 1;
  await putState(h, { next_run: 0 });
  const tick = async () => {
    await h.arm(true);
    await h.alarmRun(++runs);
  };
  const step = async () => {
    const object = await h.mf.getR2Bucket('BACKUPS', 'links').then((bucket) => bucket.get(STATE));
    const state = (await object?.json()) as
      { job: { planned: boolean; cursors: { done: boolean }[] } | null } | undefined;
    return !state?.job
      ? 'idle'
      : !state.job.planned
        ? 'plan'
        : state.job.cursors.some((cursor) => !cursor.done)
          ? 'export'
          : 'finish';
  };
  const backup: Measurement[] = [await meter.measure(BACKUP_PLAN, tick, 1)];
  if ((await step()) !== 'export') throw new Error('the plan did not open the export');
  backup.push(await meter.measure(BACKUP_EXPORT, tick, EXPORT_STEPS));
  while ((await step()) === 'export') await tick();
  backup.push(await meter.measure(BACKUP_FINISH, tick, 1));
  if ((await step()) !== 'idle') throw new Error('the backup did not finish');
  // Its second copy (second-copy.ts): the Alarm's own runs a second apart (bringing one forward would find its step not
  // due yet), the first measured, the rest until the copy completed.
  const copyRun = async () => {
    await h.alarmRun(++runs);
  };
  backup.push(await meter.measure(COPY_STEP, copyRun, 1));
  const copied = async () => {
    const answer = await h.ops('status');
    return (
      'ok' in answer && (answer.ok as { counters: Record<string, number> }).counters.second_copy_at_ms !== undefined
    );
  };
  for (let steps = 0; !(await copied()); steps++) {
    if (steps === 50) throw new Error('the second copy did not end');
    await copyRun();
  }
  backup.push(await meter.measure(BACKUP_IDLE, tick, RUNS));
  // The backup just finished: backup_now is refused with recent_backup once it read state.json.
  let opRuns = 0;
  const runOp = async () => {
    const run_id = `op-cpu-${String(++opRuns).padStart(8, '0')}`;
    const answer = await h.ops('runOp', {
      run_id,
      op: 'backup_now',
      target: null,
      until: null,
      reason: 'backup_stale',
      via: 'agent',
    });
    if (!('ok' in answer) || (answer.ok as { code?: unknown }).code !== 'recent_backup')
      throw new Error(`runOp: ${JSON.stringify(answer)}`);
  };
  const getOpRun = async () => {
    const answer = await h.ops('getOpRun', 'op-cpu-00000001');
    if (!('ok' in answer)) throw new Error(`getOpRun: ${answer.error}`);
  };
  const ops: Measurement[] = [await meter.measure(OPS_RUN, runOp, RUNS), await meter.measure(OPS_GET, getOpRun, RUNS)];
  return [cold, ...redirects, apiInit, ...api, ...backup, ...ops];
}

const BACKUP_PLAN = 'Alarm: the backup plan';
/** LINKS_MAX links and their revisions fill more export steps than this, so every measured one reads STEP_BYTES. */
const EXPORT_STEPS = 3;
const BACKUP_EXPORT = 'Alarm: a backup export step';
const BACKUP_FINISH = 'Alarm: the backup check, manifest and retention';
const BACKUP_IDLE = 'Alarm: idle (reads state.json)';
const COPY_STEP = 'Alarm: a step of the second copy (ten parts)';
const OPS_RUN = 'Ops.runOp: backup_now refused after reading state.json';
const OPS_GET = 'Ops.getOpRun (the run ledger)';

/** The redirects measured after the isolate's first request (each is bounded by the redirect bounds). */
const REDIRECTS = new Set([
  'GET /<public key>/<rest> (anonymous, APPEND)',
  'GET /<private key> (anonymous: the continuation)',
  'GET /<unknown key> (anonymous)',
  'GET /<private key> (the owner: Access cookie verified)',
  'GET /<key>+ (preview)',
]);

describe('CPU per request (Workers Free: 10 ms)', () => {
  it(
    'a redirect costs about a millisecond, and the heaviest owner requests stay well below the limit',
    { timeout: CPU_TEST_TIMEOUT_MS },
    async () => {
      const { reference } = await measureInIsolates(COLD_ISOLATES, startIsolate, session);
      console.log(
        `cpu bounds (reference ms, medians of ${String(COLD_ISOLATES)} isolates): redirect first < ${REDIRECT_COLD_BOUND_MS.toFixed(2)}, ` +
          `median < ${REDIRECT_BOUND_MS.toFixed(2)}; API's first request < ${API_INIT_BOUND_MS.toFixed(2)}, API first < ${API_COLD_BOUND_MS.toFixed(2)}, ` +
          `median < ${API_BOUND_MS.toFixed(2)}; backup export warm median < ${BACKUP_EXPORT_WARM_BOUND_MS.toFixed(2)}; ` +
          `second copy step < ${COPY_STEP_BOUND_MS.toFixed(2)}`,
      );
      for (const { label, first, median } of reference.values()) {
        if (label === REDIRECT_COLD) expect(first, label).toBeLessThan(REDIRECT_COLD_BOUND_MS);
        else if (label === API_INIT) expect(first, label).toBeLessThan(API_INIT_BOUND_MS);
        else if (REDIRECTS.has(label)) {
          expect(first, `${label}: first run`).toBeLessThan(REDIRECT_COLD_BOUND_MS);
          expect(median, `${label}: warm median`).toBeLessThan(REDIRECT_BOUND_MS);
        } else if (label === COPY_STEP) {
          expect(first, `${label}: first run`).toBeLessThan(COPY_STEP_BOUND_MS);
        } else {
          expect(first, `${label}: first run`).toBeLessThan(API_COLD_BOUND_MS);
          const warmBound = label === BACKUP_EXPORT ? BACKUP_EXPORT_WARM_BOUND_MS : API_BOUND_MS;
          expect(median, `${label}: warm median`).toBeLessThan(warmBound);
        }
      }
      expect(reference.size).toBe(2 + REDIRECTS.size + 4 + 5 + 2);
    },
  );
});
