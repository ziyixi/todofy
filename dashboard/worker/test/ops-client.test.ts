/**
 * The cross-app contract from the dashboard's side: it calls only the methods of the generated services each app
 * implements (proto/ops/v1/ops.proto), sends only inputs the contract's rules accept, handles every declared error code
 * (plus timeouts, foreign rejections and bad outputs) for every method, and reads answers exactly as the contract's
 * rules allow a consumer: every valid fixture passes, every invalid output fixture is refused, except where the
 * contract's consumer rules tolerate it.
 */
import { describe, expect, it } from 'vitest';
import { OpsStatusSchema } from '@ziyixi/proto/ops/v1/ops_pb';
import type { OpsApp } from '../src/api-types.ts';
import { REGISTRY } from '../src/registry.ts';
import type { SignalCard } from '../src/signal-cards.ts';
import mailHeroOk from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-ok.json';
import mailHeroDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-degraded.json';
import mailHeroMaintenance from '../../../contracts/ops-v1/fixtures/OpsStatus/mail-hero-maintenance.json';
import todofyOk from '../../../contracts/ops-v1/fixtures/OpsStatus/todofy-ok.json';
import todofyDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/todofy-degraded.json';
import watchOk from '../../../contracts/ops-v1/fixtures/OpsStatus/watch-ok.json';
import fleetOk from '../../../contracts/ops-v1/fixtures/OpsStatus/fleet-ok.json';
import notionPublishOk from '../../../contracts/ops-v1/fixtures/OpsStatus/notion-publish-ok.json';
import newsletterOk from '../../../contracts/ops-v1/fixtures/OpsStatus/newsletter-ok.json';
import codexGatewayOk from '../../../contracts/ops-v1/fixtures/OpsStatus/codex-gateway-ok.json';
import recallOk from '../../../contracts/ops-v1/fixtures/OpsStatus/recall-ok.json';
import tasksOk from '../../../contracts/ops-v1/fixtures/OpsStatus/tasks-ok.json';
import linksOk from '../../../contracts/ops-v1/fixtures/OpsStatus/links-ok.json';
import personalMcpOk from './fixtures/personal-mcp-ok.json';
import storageOk from './fixtures/storage-ok.json';
import newsletterConsoleOk from './fixtures/newsletter-console-ok.json';
import watchDegraded from '../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json';
import statusUnavailable from '../../../contracts/ops-v1/fixtures/OpsStatus/status-unavailable.json';
import guardNormal from '../../../contracts/ops-v1/fixtures/GuardState/normal.json';
import guardShedMail from '../../../contracts/ops-v1/fixtures/GuardState/shed-mail-hero.json';
import guardShedTodofy from '../../../contracts/ops-v1/fixtures/GuardState/shed-todofy.json';
import guardShedWatch from '../../../contracts/ops-v1/fixtures/GuardState/shed-watch.json';
import startQueued from '../../../contracts/ops-v1/fixtures/StartCanaryResult/queued.json';
import startPausedBlocked from '../../../contracts/ops-v1/fixtures/StartCanaryResult/paused-endpoint-blocked.json';
import startPausedSend from '../../../contracts/ops-v1/fixtures/StartCanaryResult/paused-send-paused.json';
import startMaintenance from '../../../contracts/ops-v1/fixtures/StartCanaryResult/unavailable-maintenance.json';
import startNoEndpoint from '../../../contracts/ops-v1/fixtures/StartCanaryResult/unavailable-no-endpoint.json';
import deliveryDelivered from '../../../contracts/ops-v1/fixtures/CanaryDelivery/delivered.json';
import deliveryFailedWindow from '../../../contracts/ops-v1/fixtures/CanaryDelivery/failed-window.json';
import deliveryFailed from '../../../contracts/ops-v1/fixtures/CanaryDelivery/failed.json';
import deliveryPausedBlocked from '../../../contracts/ops-v1/fixtures/CanaryDelivery/paused-endpoint-blocked.json';
import deliveryPaused from '../../../contracts/ops-v1/fixtures/CanaryDelivery/paused.json';
import deliveryPendingFirst from '../../../contracts/ops-v1/fixtures/CanaryDelivery/pending-first-attempt.json';
import deliveryPendingRetry from '../../../contracts/ops-v1/fixtures/CanaryDelivery/pending-retrying.json';
import deliveryUnknown from '../../../contracts/ops-v1/fixtures/CanaryDelivery/unknown.json';
import resultFailed from '../../../contracts/ops-v1/fixtures/CanaryResult/failed.json';
import resultNotSeen from '../../../contracts/ops-v1/fixtures/CanaryResult/not-seen.json';
import resultOk from '../../../contracts/ops-v1/fixtures/CanaryResult/ok.json';
import resultProcessingPaused from '../../../contracts/ops-v1/fixtures/CanaryResult/processing-paused.json';
import resultProcessing from '../../../contracts/ops-v1/fixtures/CanaryResult/processing.json';
import { getOpRun, runOp } from '../src/op-catalog-client.ts';
import { contractErrors, declaredMethods } from './contract.ts';
import {
  CALLED_METHODS,
  OPS_APPS,
  OPS_ERROR_CODES,
  asCanaryDelivery,
  asCanaryResult,
  asEntryStatus,
  asGuardState,
  asStartCanaryResult,
  asStatus,
  callOps,
  calledMethods,
  conform,
  opsCanaryDelivery,
  opsCanaryResult,
  opsSetGuard,
  opsStartCanary,
  opsStatus,
  type Bindings,
  type OpsCall,
} from '../src/ops-client.ts';

const EVENT_ID = '6d3b2f0e-4c1a-4b7e-8a52-0c9e7f1d2a31';

type Calls = { app: OpsApp; method: string; args: unknown[] }[];

/** A binding that records every property called on it and answers from `answers`. */
function recordingEnv(answers: Record<string, () => unknown>): { env: Bindings; calls: Calls } {
  const calls: Calls = [];
  const binding = (app: OpsApp): unknown =>
    new Proxy(
      {},
      {
        get(_target, method) {
          if (typeof method !== 'string' || method === 'then') return undefined;
          return (...args: unknown[]) => {
            calls.push({ app, method, args });
            const answer = answers[method];
            return answer
              ? Promise.resolve().then(answer)
              : Promise.reject(new Error('The RPC receiver does not implement the method'));
          };
        },
      },
    );
  // Each ops_v1 entry's binding, as its registry entry names it.
  const env = Object.fromEntries(
    REGISTRY.entries.flatMap((entry) =>
      entry.status.type === 'ops_v1' ? [[entry.status.binding, binding(entry.id as OpsApp)]] : [],
    ),
  );
  return { env: env as Bindings, calls };
}

const guardInput = { level: 'shed', reason: 'quota_d1_rows_read', until: '2026-09-30T00:10:00.000Z' } as const;
// ops.catalog.v1 on the Ops entrypoints that answer it (src/op-catalog-client.ts): a status with the capability,
// one run.
const RUN_ID = 'op-2026-09-29-3f9c1a2b';
const catalogStatus = { capabilities: ['op_catalog'] };

interface Wrapper {
  app: OpsApp;
  method: string;
  call: (env: Bindings) => Promise<OpsCall<unknown, string>>;
  valid: unknown;
}
const status = (app: OpsApp, valid: unknown): Wrapper => ({
  app,
  method: 'status',
  call: (env) => opsStatus(env, app, REGISTRY.signals),
  valid,
});
const setGuard = (app: OpsApp, valid: unknown): Wrapper => ({
  app,
  method: 'setGuard',
  call: (env) => opsSetGuard(env, app, guardInput),
  valid,
});
/** An app's operation `op` asked for `reason`, started and read back while it is queued. */
function runs(app: OpsApp, op = 'backup_now', reason = 'backup_stale', counters = {}): Wrapper[] {
  const input = { run_id: RUN_ID, op, target: null, until: null, reason, via: 'agent' } as const;
  const now = Date.parse('2026-09-29T12:00:00Z');
  const valid = {
    run_id: RUN_ID,
    op,
    state: 'queued',
    code: null,
    started_at: '2026-09-29T12:00:00.000Z',
    finished_at: null,
    effect_until: null,
    counters,
  };
  return [
    { app, method: 'runOp', call: (env) => runOp(env, app, input, catalogStatus, { now }), valid },
    { app, method: 'getOpRun', call: (env) => getOpRun(env, app, RUN_ID, catalogStatus), valid },
  ];
}
const WRAPPERS: readonly Wrapper[] = [
  status('fleet', fleetOk),
  status('notion-publish', notionPublishOk),
  status('codex-gateway', codexGatewayOk),
  status('newsletter', newsletterOk),
  status('newsletter-console', newsletterConsoleOk),
  status('recall', recallOk),
  ...runs('recall', 'archive_sync_now', 'archive_behind'),
  status('tasks', tasksOk),
  ...runs('tasks'),
  status('model-router', { ...tasksOk, app: 'model-router', ui_url: 'https://models.example.com/' }),
  ...runs('model-router'),
  status('links', linksOk),
  ...runs('links'),
  status('storage', storageOk),
  ...runs('storage', 'scan_sizes', 'scan_stale'),
  status('personal-mcp', personalMcpOk),
  ...runs('personal-mcp'),
  status('mail-hero', mailHeroOk),
  setGuard('mail-hero', guardShedMail),
  {
    app: 'mail-hero',
    method: 'startCanary',
    call: (env) => opsStartCanary(env, { run_id: 'canary-2026-09-29' }),
    valid: startQueued,
  },
  {
    app: 'mail-hero',
    method: 'canaryDelivery',
    call: (env) => opsCanaryDelivery(env, EVENT_ID),
    valid: deliveryDelivered,
  },
  ...runs('mail-hero'),
  status('todofy', todofyOk),
  setGuard('todofy', guardShedTodofy),
  { app: 'todofy', method: 'canaryResult', call: (env) => opsCanaryResult(env, EVENT_ID), valid: resultOk },
  ...runs('todofy', 'retry_stuck_events', 'attention', { events: 2 }),
  status('watch', watchOk),
  setGuard('watch', guardShedWatch),
  ...runs('watch'),
  ...runs('mailsort'),
];
/** The contract's type of each method's input. */
const INPUTS: Readonly<Record<string, Parameters<typeof contractErrors>[0]>> = {
  setGuard: 'SetGuardInput',
  startCanary: 'StartCanaryInput',
  canaryDelivery: 'EventId',
  canaryResult: 'EventId',
  runOp: 'RunOpInput',
  getOpRun: 'OpRunId',
};
const INVALID_INPUT = { ok: false, code: 'invalid_input' };

describe('only the methods of the services each app implements', () => {
  it("calls exactly the registry's ops_v1 entries (OpsStatus.app is open on the wire, OpsApp is this list)", () => {
    const entries = REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1').map((entry) => entry.id);
    expect(OPS_APPS).toEqual(entries);
    expect(OPS_APPS).toEqual(
      expect.arrayContaining([
        'codex-gateway',
        'fleet',
        'links',
        'mail-hero',
        'mailsort',
        'model-router',
        'newsletter',
        'newsletter-console',
        'notion-publish',
        'personal-mcp',
        'recall',
        'storage',
        'tasks',
        'todofy',
        'watch',
      ] satisfies readonly OpsApp[]),
    );
    // CALLED_METHODS lists no app Home does not call (one it omits has OpsService alone: calledMethods).
    expect(Object.keys(CALLED_METHODS).filter((app) => !(OPS_APPS as readonly string[]).includes(app))).toEqual([]);
  });

  it('calls each app through the binding its registry entry names', async () => {
    for (const app of OPS_APPS) {
      const { env, calls } = recordingEnv({});
      await opsStatus(env, app, REGISTRY.signals);
      expect(calls.map((call) => [call.app, call.method])).toEqual([[app, 'status']]);
    }
  });

  it('never forwards a guard mutation to an entry the registry does not guard', async () => {
    const { env, calls } = recordingEnv({});
    const unguarded = REGISTRY.entries.flatMap((entry) =>
      entry.status.type === 'ops_v1' && !entry.status.guard ? [entry.id as OpsApp] : [],
    );
    expect(unguarded).toEqual(
      expect.arrayContaining([
        'fleet',
        'newsletter',
        'codex-gateway',
        'notion-publish',
        'mailsort',
        'recall',
        'tasks',
        'model-router',
        'storage',
        'newsletter-console',
      ]),
    );
    for (const app of unguarded) {
      expect(await opsSetGuard(env, app, guardInput)).toEqual(INVALID_INPUT);
    }
    expect(calls).toEqual([]);
  });

  it('reads the status of an app that joined later, but keeps only the answer of the app it called', () => {
    const newer = { ...(watchOk as Record<string, unknown>), app: 'newer-app' };
    expect(conform(OpsStatusSchema, newer)).toEqual(newer);
    for (const app of OPS_APPS) expect(asStatus(app, REGISTRY.signals)(newer)).toBeNull();
  });

  it('takes how bad an error is from its card, whatever the app says of it or if it says nothing', () => {
    const cards: SignalCard[] = [
      { source: 'watch', code: 'missed_now', name: '现在就少', loss: 'now', repair: 'claude' },
      { source: '*', code: 'missed_later', name: '拖久了才少', loss: 'later', repair: 'claude' },
      { source: 'watch', code: 'costs_nothing', name: '不少什么', loss: 'nothing', repair: 'self' },
      { source: 'mail-hero', code: 'elsewhere', name: '别的应用的', loss: 'now', repair: 'claude' },
    ];
    const signals = [
      { code: 'missed_now', metrics: {} },
      { code: 'missed_later', severity: 'critical', metrics: {} },
      { code: 'costs_nothing', severity: 'critical', metrics: {} },
      { code: 'elsewhere', severity: 'info', metrics: {} },
    ];
    const read = asStatus('watch', cards)({ ...(watchOk as Record<string, unknown>), health: 'degraded', signals });
    expect(read?.signals.map(({ code, severity }) => [code, severity])).toEqual([
      ['missed_now', 'critical'],
      ['missed_later', 'warning'],
      ['costs_nothing', 'info'],
      // No card of this app has it: Home counts it as something missed later and has the card written.
      ['elsewhere', 'warning'],
    ]);
    // Probed apps (`body: 'ops_v1'`) use asEntryStatus and likewise accept signals with no severity field.
    const probed = asEntryStatus(
      'watch',
      cards,
    )({
      ...(watchOk as Record<string, unknown>),
      health: 'degraded',
      signals: [
        { code: 'missed_now', metrics: {} },
        { code: 'costs_nothing', metrics: {} },
      ],
    });
    expect(probed?.signals.map(({ code, severity }) => [code, severity])).toEqual([
      ['missed_now', 'critical'],
      ['costs_nothing', 'info'],
    ]);
  });

  it('lists exactly the declared methods per app', () => {
    for (const app of OPS_APPS) expect([...calledMethods(app)].sort()).toEqual(declaredMethods(app));
  });

  it("calls each wrapper's declared method on the right app, with contract-valid input", async () => {
    for (const wrapper of WRAPPERS) {
      const { env, calls } = recordingEnv({ [wrapper.method]: () => wrapper.valid });
      const result = await wrapper.call(env);
      expect(result).toEqual({ ok: true, value: wrapper.valid });
      expect(calls.map((c) => [c.app, c.method])).toEqual([[wrapper.app, wrapper.method]]);
      expect(calledMethods(wrapper.app).includes(wrapper.method)).toBe(true);
      const [arg] = calls[0]?.args ?? [];
      const input = INPUTS[wrapper.method];
      if (input !== undefined) expect(contractErrors(input, arg), wrapper.method).toEqual([]);
    }
    // Every declared method is covered.
    const covered = (app: OpsApp) => WRAPPERS.filter((w) => w.app === app).map((w) => w.method);
    for (const app of ['mail-hero', 'todofy', 'watch'] as const)
      expect(covered(app).sort()).toEqual(declaredMethods(app));
    // Storage's and the console's, but setGuard, which Home never sends an unguarded entry.
    expect(covered('storage').sort()).toEqual(declaredMethods('storage').filter((m) => m !== 'setGuard'));
    expect(covered('newsletter-console')).toEqual(['status']);
  });

  it('never sends an input the contract refuses: the call answers invalid_input, as the app would', async () => {
    const { env, calls } = recordingEnv({});
    expect(
      await opsSetGuard(env, 'mail-hero', { level: 'shed', reason: 'Free text', until: '2026-09-30T00:00:00Z' }),
    ).toEqual(INVALID_INPUT);
    expect(
      await opsSetGuard(env, 'todofy', { level: 'normal', reason: 'ok', until: '2026-09-30T00:00:00Z' } as never),
    ).toEqual(INVALID_INPUT);
    expect(await opsStartCanary(env, { run_id: 'canary 1' })).toEqual(INVALID_INPUT);
    expect(await opsCanaryDelivery(env, 'not-an-event')).toEqual(INVALID_INPUT);
    expect(await opsCanaryResult(env, EVENT_ID.toUpperCase())).toEqual(INVALID_INPUT);
    expect(calls).toEqual([]);
  });
});

describe('error handling for every method', () => {
  it('keeps every OpsErrorCode the contract declares', async () => {
    for (const wrapper of WRAPPERS) {
      for (const code of OPS_ERROR_CODES) {
        const { env } = recordingEnv({
          [wrapper.method]: () => {
            throw new Error(code);
          },
        });
        expect(await wrapper.call(env)).toEqual({ ok: false, code });
      }
    }
  });

  it('maps foreign rejections, unknown methods, missing bindings, bad outputs and timeouts', async () => {
    for (const wrapper of WRAPPERS) {
      const code = async (answers: Record<string, () => unknown>) => wrapper.call(recordingEnv(answers).env);
      const throwing = (error: unknown) => ({
        [wrapper.method]: () => {
          throw error;
        },
      });
      const unavailable = { ok: false, code: 'unavailable' };
      expect(await code(throwing(new TypeError('binding exploded')))).toEqual(unavailable);
      // Not an Error, though its text is a code.
      expect(await code(throwing('busy'))).toEqual(unavailable);
      // An older release without the method: the RPC receiver rejects.
      expect(await code({})).toEqual(unavailable);
      expect(await wrapper.call({} as Bindings)).toEqual({ ok: false, code: 'not_configured' });
      const invalid = { ok: false, code: 'invalid_output' };
      expect(await code({ [wrapper.method]: () => ({ unexpected: true }) })).toEqual(invalid);
      const huge = { ...(wrapper.valid as object), padding: 'x'.repeat(40_000) };
      expect(await code({ [wrapper.method]: () => huge })).toEqual(invalid);
    }
    expect(await callOps(() => new Promise(() => undefined), asGuardState, 20)).toEqual({ ok: false, code: 'timeout' });
  });
});

describe("answers are read with the contract's rules", () => {
  it('accepts every valid fixture unchanged', () => {
    for (const status of [mailHeroOk, mailHeroDegraded, mailHeroMaintenance])
      expect(asStatus('mail-hero', REGISTRY.signals)(status)).toEqual(status);
    for (const status of [todofyOk, todofyDegraded, statusUnavailable])
      expect(asStatus('todofy', REGISTRY.signals)(status)).toEqual(status);
    expect(asStatus('todofy', REGISTRY.signals)(mailHeroOk)).toBeNull();
    for (const status of [watchOk, watchDegraded]) expect(asStatus('watch', REGISTRY.signals)(status)).toEqual(status);
    expect(asStatus('watch', REGISTRY.signals)(todofyOk)).toBeNull();
    for (const guard of [guardNormal, guardShedMail, guardShedTodofy, guardShedWatch])
      expect(asGuardState(guard)).toEqual(guard);
    for (const result of [startQueued, startPausedBlocked, startPausedSend, startMaintenance, startNoEndpoint]) {
      expect(asStartCanaryResult(result)).toEqual(result);
    }
    for (const d of [
      deliveryDelivered,
      deliveryFailedWindow,
      deliveryFailed,
      deliveryPausedBlocked,
      deliveryPaused,
      deliveryPendingFirst,
      deliveryPendingRetry,
      deliveryUnknown,
    ]) {
      expect(asCanaryDelivery(d)).toEqual(d);
    }
    for (const r of [resultFailed, resultNotSeen, resultOk, resultProcessingPaused, resultProcessing])
      expect(asCanaryResult(r)).toEqual(r);
  });

  // Every invalid fixture of an output type. The contract's consumer rules (README "Versioning")
  // tolerate exactly these: unknown fields are dropped, and new codes of an additive enum are read.
  const invalid = import.meta.glob('../../../contracts/ops-v1/fixtures/invalid/*/*.json', {
    import: 'default',
    eager: true,
  });
  const OUTPUTS: Readonly<Record<string, (value: unknown) => unknown>> = {
    OpsStatus: asStatus('mail-hero', REGISTRY.signals),
    GuardState: asGuardState,
    StartCanaryResult: asStartCanaryResult,
    CanaryDelivery: asCanaryDelivery,
    CanaryResult: asCanaryResult,
  };
  const without = (field: string) => (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).filter(([key]) => key !== field));
  const TOLERATED: Readonly<Record<string, (value: Record<string, unknown>) => unknown>> = {
    'OpsStatus/extra-field-subject.json': without('subject'),
    'CanaryResult/ok-with-summary.json': without('summary'),
    'StartCanaryResult/unknown-reason.json': (value) => value,
  };

  it('refuses every invalid output fixture the consumer rules do not tolerate', () => {
    const seen: string[] = [];
    for (const [path, value] of Object.entries(invalid)) {
      const name = /invalid\/([^/]+)\/([^/]+)$/.exec(path);
      const type = name?.[1] ?? '';
      const read = OUTPUTS[type];
      // Inputs (SetGuardInput, StartCanaryInput) are ours; the digest's OpsReport and its receipt are no longer sent.
      if (read === undefined) continue;
      const key = `${type}/${name?.[2] ?? ''}`;
      seen.push(key);
      const tolerated = TOLERATED[key];
      if (tolerated === undefined) {
        expect(read(value), key).toBeNull();
      } else {
        const expected = tolerated(value as Record<string, unknown>);
        expect(read(value), key).toEqual(expected);
      }
    }
    // Every OpsStatus leak fixture is covered (address as a counter, free text, extra field, http URL, ...).
    expect(seen.filter((key) => key.startsWith('OpsStatus/')).length).toBeGreaterThanOrEqual(10);
    expect(Object.keys(TOLERATED).every((key) => seen.includes(key))).toBe(true);
  });

  it('never stores a field the schema does not declare, at any depth', () => {
    const leaky = {
      ...mailHeroOk,
      subject: 'Quarterly report',
      guard: { ...guardNormal, note: 'owner@example.com' },
      signals: [{ code: 'send_paused', severity: 'warning', metrics: {}, text: 'Mail from owner@example.com' }],
    };
    const read = asStatus('mail-hero', REGISTRY.signals)(leaky);
    expect(read).not.toBeNull();
    expect(JSON.stringify(read)).not.toContain('owner@');
    expect(read).toEqual({ ...mailHeroOk, signals: [{ code: 'send_paused', severity: 'info', metrics: {} }] });
  });

  it('reads a new waiting_code or start reason (additive within ops-v1) but never free text', () => {
    expect(asCanaryResult({ state: 'processing', waiting_code: 'gemini_cooldown' })).toEqual({
      state: 'processing',
      waiting_code: 'gemini_cooldown',
    });
    expect(asCanaryResult({ state: 'processing', waiting_code: 'Waiting for Gemini' })).toBeNull();
    expect(asStartCanaryResult({ event_id: null, state: 'paused', reason: 'new_pause' })).toEqual({
      event_id: null,
      state: 'paused',
      reason: 'new_pause',
    });
    expect(asStartCanaryResult({ event_id: null, state: 'paused', reason: 'owner@example.com' })).toBeNull();
    // Open only for a consumer: a producer (a strict read, the generated JSON Schema) keeps to the list.
    expect(contractErrors('CanaryResult', { state: 'processing', waiting_code: 'gemini_cooldown' })).not.toEqual([]);
    // A new value of a closed enum (a state, a health) is refused: the flows branch on it.
    expect(asStatus('mail-hero', REGISTRY.signals)({ ...mailHeroOk, health: 'fine' })).toBeNull();
    expect(asCanaryDelivery({ state: 'retrying', attempts: 1 })).toBeNull();
  });

  it('refuses null for every REQUIRED enum and message (non_null), so no flow meets a state it cannot branch on', async () => {
    // Every null the codec used to let through on a lenient read (the pre-move dashboard refused each one).
    expect(asCanaryDelivery({ state: null, attempts: 0 })).toBeNull();
    expect(
      asCanaryDelivery({ state: null, attempts: 3, error_code: 'x', delivered_at: '2026-09-29T22:30:04Z' }),
    ).toBeNull();
    expect(asCanaryResult({ state: null })).toBeNull();
    expect(asStartCanaryResult({ event_id: null, state: null })).toBeNull();
    expect(asGuardState({ ...guardNormal, level: null })).toBeNull();
    expect(asStatus('mail-hero', REGISTRY.signals)({ ...mailHeroOk, health: null })).toBeNull();
    expect(asStatus('mail-hero', REGISTRY.signals)({ ...mailHeroOk, guard: null })).toBeNull();
    // So the canary's tick never reads a delivery or a result without a state (applyDelivery's switch has no default).
    expect(await callOps(() => Promise.resolve({ state: null, attempts: 0 }), asCanaryDelivery)).toEqual({
      ok: false,
      code: 'invalid_output',
    });
    expect(await callOps(() => Promise.resolve({ state: null }), asCanaryResult)).toEqual({
      ok: false,
      code: 'invalid_output',
    });
  });
});

describe('where the bindings are used', () => {
  it('only ops-client.ts touches MAIL_HERO, TODOFY and WATCH', () => {
    const sources = import.meta.glob('../src/*.ts', { query: '?raw', import: 'default', eager: true });
    const users = Object.entries(sources)
      .filter(([, text]) => /\.(MAIL_HERO|TODOFY|WATCH)\b/.test(text))
      .map(([path]) => path.replace('../src/', ''));
    expect(users).toEqual(['ops-client.ts']);
  });

  it('creates no task in Tasks: nothing binds or calls its create-only TaskInbox', () => {
    const sources = import.meta.glob('../src/*.ts', { query: '?raw', import: 'default', eager: true });
    for (const text of Object.values(sources)) expect(text).not.toMatch(/TASK_INBOX|createInboxTask|tasks\/inbox\/v1/);
  });
});
