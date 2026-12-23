/**
 * Home's pages of the incident inbox through the real Worker in workerd (src/ops-home.ts, src/guardrails/gate.ts;
 * docs/design.md "Home's pages"): the owner API's inbox methods over the loopback dev bypass, with the ops agent's
 * connection (OpsAgentApi, harness.ts OPS_BINDINGS) writing Home's self-test item under a draft policy, and a
 * synthetic P-256 authenticator (test/passkey-authenticator.ts) answering the passkey ceremonies with workerd's own
 * WebCrypto verifying. Covered: an approval only with a proof for exactly that option (none, another purpose's, and a
 * replayed one refused as PASSKEY_REQUIRED with their codes), a switch down without and up only with a proof, an
 * incident (seeded through HomeState's probe) cleared only with a proof for exactly it (none, another incident's and a
 * replayed one refused) while it holds its switch down, a guardrails' refusal as OPS_REFUSED with its code, the inbox
 * read, an app's record (GetAppRecord), and Origin and CSRF on every new mutation. Synthetic values only.
 */
import {
  AppRecordSchema,
  ClearOpsIncidentResponseSchema,
  DecideOpsItemResponseSchema,
  FinishPasskeyRegistrationResponseSchema,
  OpsInboxSchema,
  OpsItemSchema,
  RestoreStorageBatchResponseSchema,
  SetOpsSwitchResponseSchema,
  StartPasskeyAssertionResponseSchema,
  StartPasskeyRegistrationResponseSchema,
  VerifyPasskeyAssertionResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type {
  AppRecord,
  DecideOpsItemResponse,
  OpsInbox,
  OpsItem,
  PasskeyPurpose,
  RestoreStorageBatchResponse,
  SetOpsSwitchResponse,
  StartPasskeyAssertionResponse,
  StartPasskeyRegistrationResponse,
  VerifyPasskeyAssertionResponse,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { afterEach, expect, it } from 'vitest';
import { SyntheticAuthenticator } from '../passkey-authenticator.ts';
import { expectWire } from '../wire-conformance.ts';
import { startFlows, type FlowHarness } from './flows.ts';
import { opsAgentPolicy, SYNTHETIC_BINDINGS } from './harness.ts';

const HOST = SYNTHETIC_BINDINGS['PUBLIC_HOST'] ?? '';
const ORIGIN = `https://${HOST}`;
/**
 * The owner API's instant (DEV_NOW): after any wall clock this suite runs on, so that the round the agent's connection
 * ran (by HomeState's own clock) is long past its lease when the owner decides.
 */
const T = '2030-01-01T12:00:00Z';
const PLAN = {
  conclusion: '合成：自检。',
  root_cause: 'Synthetic: the self-test path.',
  consequence: 'Synthetic: nothing happens.',
  recommendation: {
    type: 'code_change',
    target: 'dashboard',
    scope: ['synthetic/app/step.ts'],
    summary: 'Synthetic: edit nothing.',
  },
};

const harnesses: FlowHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

let ids = 0;
const request = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

async function start(options: { queueProbe?: boolean; approved?: boolean } = {}): Promise<FlowHarness> {
  const home = await startFlows({
    ...options,
    opsAgent: true,
    policy: await opsAgentPolicy(options.approved ? 'approved' : 'draft'),
    bindings: {
      CANARY_ENABLED: 'false',
      DEV_NOW: T,
      PASSKEY_REGISTRATION_UNTIL: '2030-01-01T13:00:00Z',
    },
  });
  harnesses.push(home);
  return home;
}

async function answer<T>(response: Response, schema: DescMessage): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(expectWire(schema, text)) as T;
}

async function refusal(
  response: Response,
): Promise<{ status: number; reason: string | undefined; code: string | undefined }> {
  const status = parseStatus(response.status, await response.json());
  return { status: response.status, reason: status?.reason, code: status?.metadata['code'] };
}

/** The ops agent's call that must succeed. */
async function agent(home: FlowHarness, method: string, input: unknown): Promise<Record<string, unknown>> {
  const answered = await home.ops('AGENT', method, input);
  if (answered.error !== undefined) throw new Error(`synthetic AGENT.${method} rejected: ${answered.error}`);
  return answered.ok as Record<string, unknown>;
}

/** Home's self-test item with a code change for the owner, written by the agent in a round it ended. */
async function needsOwner(home: FlowHarness): Promise<string> {
  const round = await agent(home, 'checkin', { action: 'start' });
  const lease = { lease_id: String(round.lease_id), token: String(round.token) };
  const self = (await agent(home, 'resetSelftest', { request_id: request(), scenario: 'needs_owner', ...lease }))
    .item as { id: string; etag: string };
  const started = (
    await agent(home, 'writeItem', { ...lease, item_id: self.id, etag: self.etag, event: { kind: 'start' } })
  ).item as { etag: string };
  const escalated = await agent(home, 'writeItem', {
    ...lease,
    item_id: self.id,
    etag: started.etag,
    rule_id: 'R-selftest-4',
    event: { kind: 'escalate', plan: PLAN },
  });
  expect(escalated).toMatchObject({ ok: true, item: { state: 'needs_owner' } });
  expect(await agent(home, 'checkin', { action: 'end', ...lease, outcome: 'ok' })).toMatchObject({ ok: true });
  return self.id;
}

async function registered(home: FlowHarness): Promise<SyntheticAuthenticator> {
  const authenticator = await SyntheticAuthenticator.create();
  const started = await answer<StartPasskeyRegistrationResponse>(
    await home.post('/api/v1/passkeyStatus:startPasskeyRegistration', {}),
    StartPasskeyRegistrationResponseSchema,
  );
  const fields = await authenticator.register(started.options.challenge, ORIGIN, HOST);
  await answer(
    await home.post('/api/v1/passkeyStatus:finishPasskeyRegistration', { ...fields, label: 'phone' }),
    FinishPasskeyRegistrationResponseSchema,
  );
  return authenticator;
}

/** A proof for `purpose` from `authenticator`. */
async function proofFor(
  home: FlowHarness,
  authenticator: SyntheticAuthenticator,
  purpose: PasskeyPurpose,
): Promise<string> {
  const started = await answer<StartPasskeyAssertionResponse>(
    await home.post('/api/v1/passkeyStatus:startPasskeyAssertion', { purpose }),
    StartPasskeyAssertionResponseSchema,
  );
  const verified = await answer<VerifyPasskeyAssertionResponse>(
    await home.post(
      '/api/v1/passkeyStatus:verifyPasskeyAssertion',
      await authenticator.assert(started.options.challenge, ORIGIN, HOST),
    ),
    VerifyPasskeyAssertionResponseSchema,
  );
  return verified.proof.proof;
}

it("approves Home's item only with a passkey proof for exactly that option, and never twice with one", async () => {
  const home = await start();
  const authenticator = await registered(home);
  const id = await needsOwner(home);
  const item = await answer<OpsItem>(await home.fetch(`/api/v1/opsItems/${id}`), OpsItemSchema);
  expect(item).toMatchObject({
    name: `opsItems/${id}`,
    state: 'needs_owner',
    decisions: ['approve', 'reject', 'shelve', 'close', 'owner_done'],
  });
  const option = item.plan?.options[0];
  if (option === undefined) throw new Error('no synthetic option');
  expect(option).toMatchObject({
    type: 'code_change',
    approvable: true,
    home_only: false,
    scope: ['synthetic/app/step.ts'],
  });
  const decide = (proof?: string) =>
    home.post(`/api/v1/opsItems/${id}:decide`, {
      etag: item.etag,
      kind: 'approve',
      plan_id: option.plan_id,
      fingerprint: option.fingerprint,
      request_id: request(),
      ...(proof === undefined ? {} : { proof }),
    });
  expect(await refusal(await decide())).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'passkey_required' });
  // No proof is started for what the option cannot take (it is not Home-only).
  expect(
    await refusal(
      await home.post('/api/v1/passkeyStatus:startPasskeyAssertion', {
        purpose: { kind: 'home_op', item: id, plan_id: option.plan_id, fingerprint: option.fingerprint },
      }),
    ),
  ).toEqual({ status: 400, reason: 'PASSKEY_PRECONDITION', code: 'purpose_closed' });
  // A proof for another purpose is refused and spent; replayed, it is used.
  const other = await proofFor(home, authenticator, { kind: 'quota_plan', value: 'paid' });
  expect(await refusal(await decide(other))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'purpose_mismatch',
  });
  expect(await refusal(await decide(other))).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'proof_used' });
  const proof = await proofFor(home, authenticator, {
    kind: 'approve',
    item: id,
    plan_id: option.plan_id,
    fingerprint: option.fingerprint,
  });
  const approved = await answer<DecideOpsItemResponse>(await decide(proof), DecideOpsItemResponseSchema);
  expect(approved).toMatchObject({ state: 'approved_pending_fix', run_id: null });
  // A repeat on the version the page read is refused before any proof's turn.
  expect(await refusal(await decide(proof))).toMatchObject({
    status: 400,
    reason: 'OPS_REFUSED',
    code: 'item_changed',
  });
  const after = await answer<OpsItem>(await home.fetch(`/api/v1/opsItems/${id}`), OpsItemSchema);
  expect(after).toMatchObject({
    state: 'approved_pending_fix',
    decisions: [],
    approved: { plan_id: option.plan_id, type: 'code_change' },
  });
  // The proof for exactly this item is on its record too.
  expect(after.history.map((row) => [row.via, row.op, row.result]).slice(0, 6)).toEqual([
    ['home', 'approve', 'item_changed'],
    ['home', 'approve', 'ok'],
    ['home', 'passkey_proof', 'ok'],
    ['home', 'approve', 'proof_used'],
    ['home', 'approve', 'purpose_mismatch'],
    ['home', 'approve', 'passkey_required'],
  ]);
});

it('lowers a switch at once and raises it only with a proof, and answers a refusal with its code', async () => {
  const home = await start();
  const authenticator = await registered(home);
  const set = (value: string, proof?: string) =>
    home.post('/api/v1/opsSwitches/agent_mode:set', {
      value,
      request_id: request(),
      ...(proof === undefined ? {} : { proof }),
    });
  const lowered = await answer<SetOpsSwitchResponse>(await set('off'), SetOpsSwitchResponseSchema);
  expect(lowered.ops_switch).toMatchObject({
    name: 'opsSwitches/agent_mode',
    value: 'off',
    stored: 'off',
    changed_via: 'home',
    reason: 'owner',
  });
  expect(await refusal(await set('read_only'))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'passkey_required',
  });
  const proof = await proofFor(home, authenticator, { kind: 'switch', setting: 'agent_mode', value: 'read_only' });
  expect(
    (await answer<SetOpsSwitchResponse>(await set('read_only', proof), SetOpsSwitchResponseSchema)).ops_switch,
  ).toMatchObject({ value: 'read_only' });
  expect(await refusal(await home.post('/api/v1/opsIncidents/out_of_window:clear', { request_id: request() }))).toEqual(
    { status: 400, reason: 'OPS_REFUSED', code: 'incident_not_found' },
  );
  expect(await refusal(await home.post('/api/v1/opsChanges/op-synthetic:undo', { request_id: request() }))).toEqual({
    status: 400,
    reason: 'OPS_REFUSED',
    code: 'change_not_found',
  });
  // Without a request id, a mutation is refused before HomeState.
  expect((await refusal(await home.post('/api/v1/opsSwitches/agent_mode:set', { value: 'off' }))).reason).toBe(
    'BAD_REQUEST',
  );
  const inbox = await answer<OpsInbox>(await home.fetch('/api/v1/opsInbox'), OpsInboxSchema);
  expect(inbox).toMatchObject({ name: 'opsInbox', policy: 'draft', needs_owner: [], incidents: [], changes: [] });
  expect(inbox.switches.map((entry) => [entry.name, entry.value, entry.stored])).toEqual([
    ['opsSwitches/agent_mode', 'read_only', 'read_only'],
    ['opsSwitches/mcp_command', 'read_only', null],
  ]);
});

it('clears an incident only with a proof for exactly it, once, and the switch it holds down goes up after', async () => {
  const home = await start({ queueProbe: true });
  const authenticator = await registered(home);
  const set = (value: string, proof?: string) =>
    home.post('/api/v1/opsSwitches/agent_mode:set', {
      value,
      request_id: request(),
      ...(proof === undefined ? {} : { proof }),
    });
  await answer(await set('off'), SetOpsSwitchResponseSchema);
  const up = await proofFor(home, authenticator, { kind: 'switch', setting: 'agent_mode', value: 'read_only' });
  // An `/ops` call outside its windows, as the guardrails record it (guardrails/switches.ts INCIDENTS_KEY).
  const at = Date.parse(T) - 3_600_000;
  await (
    await home.queue()
  ).probeSelect(
    'INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)',
    'ops_incidents',
    JSON.stringify({ out_of_window: { first_at: at, last_at: at, count: 1 } }),
    at,
  );
  const clear = (proof?: string) =>
    home.post('/api/v1/opsIncidents/out_of_window:clear', {
      request_id: request(),
      ...(proof === undefined ? {} : { proof }),
    });
  const startProof = async (purpose: PasskeyPurpose) =>
    refusal(await home.post('/api/v1/passkeyStatus:startPasskeyAssertion', { purpose }));
  // While the incident holds the agent mode down no proof starts for raising it, nor for clearing an incident not open.
  expect(await startProof({ kind: 'switch', setting: 'agent_mode', value: 'read_only' })).toEqual({
    status: 400,
    reason: 'PASSKEY_PRECONDITION',
    code: 'purpose_closed',
  });
  expect(await startProof({ kind: 'clear_incident', incident: 'agent_cap' })).toMatchObject({
    code: 'purpose_closed',
  });
  // The incident holds the agent mode down before any proof's turn: the switch's proof, made before it, stays unspent.
  expect(await refusal(await set('read_only', up))).toEqual({
    status: 400,
    reason: 'OPS_REFUSED',
    code: 'incident_open',
  });
  expect(await refusal(await clear())).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'passkey_required' });
  // A proof for another purpose is refused and spent; replayed, it is used.
  const other = await proofFor(home, authenticator, { kind: 'quota_plan', value: 'paid' });
  expect(await refusal(await clear(other))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'purpose_mismatch',
  });
  expect(await refusal(await clear(other))).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'proof_used' });
  const proof = await proofFor(home, authenticator, { kind: 'clear_incident', incident: 'out_of_window' });
  expect(await answer(await clear(proof), ClearOpsIncidentResponseSchema)).toEqual({
    name: 'opsIncidents/out_of_window',
  });
  // Once cleared, a repeat is answered before any proof's turn.
  expect(await refusal(await clear(proof))).toEqual({ status: 400, reason: 'OPS_REFUSED', code: 'incident_not_found' });
  expect((await answer<OpsInbox>(await home.fetch('/api/v1/opsInbox'), OpsInboxSchema)).incidents).toEqual([]);
  expect(
    (await answer<SetOpsSwitchResponse>(await set('read_only', up), SetOpsSwitchResponseSchema)).ops_switch,
  ).toMatchObject({ value: 'read_only', blocked_by: [] });
  expect(await refusal(await set('allow_t1', up))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'proof_used',
  });
});

it("checks Origin and the CSRF header on every mutation of the inbox's pages before reading its body", async () => {
  const home = await start();
  for (const path of [
    '/api/v1/opsItems/M-1:decide',
    '/api/v1/opsSwitches/agent_mode:set',
    '/api/v1/opsChanges/op-synthetic:undo',
    '/api/v1/opsIncidents/agent_cap:clear',
    '/api/v1/opsInbox:restoreStorageBatch',
  ]) {
    const bare = await home.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await refusal(bare), path).toMatchObject({ status: 403, reason: 'CSRF_FAILED' });
    const foreign = await home.fetch(path, {
      method: 'POST',
      headers: { origin: 'https://elsewhere.example.com', 'x-csrf-token': '1', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await refusal(foreign), path).toMatchObject({ status: 403, reason: 'CSRF_FAILED' });
  }
  expect((await answer<OpsInbox>(await home.fetch('/api/v1/opsInbox'), OpsInboxSchema)).switches[0]).toMatchObject({
    stored: null,
  });
});

it('does not offer a passkey challenge for a Storage restore under a draft policy', async () => {
  const home = await start();
  await registered(home);
  const challenge = await home.post('/api/v1/passkeyStatus:startPasskeyAssertion', {
    purpose: { kind: 'restore_trash', batch: 'tasks-copies:sample-1' },
  });
  expect(await refusal(challenge)).toMatchObject({ status: 400, code: 'purpose_closed' });
});

it('queues one restore through Home only after proving that exact batch', async () => {
  const home = await start({ approved: true, queueProbe: true });
  const authenticator = await registered(home);
  const path = '/api/v1/opsInbox:restoreStorageBatch';
  const batch = 'tasks-copies:sample-1';
  const restore = (target: string, proof?: string, id = request()) =>
    home.post(path, { batch: target, request_id: id, ...(proof === undefined ? {} : { proof }) });
  expect((await home.post(path, { batch })).status).toBe(400);
  expect((await restore('tasks-copies:../other')).status).toBe(400);
  expect(await refusal(await restore(batch))).toMatchObject({ status: 403, reason: 'PASSKEY_REQUIRED' });
  const other = await proofFor(home, authenticator, { kind: 'restore_trash', batch: 'tasks-copies:sample-2' });
  expect(await refusal(await restore(batch, other))).toMatchObject({ status: 403, code: 'purpose_mismatch' });
  const proof = await proofFor(home, authenticator, { kind: 'restore_trash', batch });
  const id = request();
  const first = await restore(batch, proof, id);
  expect(first.status).toBe(200);
  const run = await answer<RestoreStorageBatchResponse>(first, RestoreStorageBatchResponseSchema);
  expect(run.run_id).toMatch(/^op-/);
  expect(await (await restore(batch, proof, id)).json()).toEqual(run);
  expect(await refusal(await restore('tasks-copies:sample-2', proof, id))).toMatchObject({ code: 'request_conflict' });
  expect(await refusal(await restore(batch, proof))).toMatchObject({ code: 'proof_used' });
  const queue = await home.queue();
  expect(
    await queue.probeSelect(
      "SELECT run_id, target, via, tier FROM ops_runs WHERE app = 'storage' AND op = 'restore_trash'",
    ),
  ).toEqual([{ run_id: run.run_id, target: batch, via: 'home', tier: 'T2' }]);
  const record = await answer<AppRecord>(await home.fetch('/api/v1/appRecords/storage'), AppRecordSchema);
  expect(record.operations.find(({ id: op }) => op === 'restore_trash')?.runs).toMatchObject([
    { via: 'home', state: 'queued', item: null },
  ]);
});

it("reads an app's record: Home's declared operations and items, never the self-test's; an unknown entry is NOT_FOUND", async () => {
  const home = await start();
  await needsOwner(home);
  const record = await answer<AppRecord>(await home.fetch('/api/v1/appRecords/home'), AppRecordSchema);
  expect(record.name).toBe('appRecords/home');
  expect(record.operations.map((operation) => operation.id)).toEqual([
    'refresh',
    'canary_run',
    'website_sync',
    'switch_quota_plan',
    'usage_window',
    'backup_verify',
  ]);
  expect(record.operations.find((operation) => operation.id === 'switch_quota_plan')).toMatchObject({
    tier: 'T2',
    home_only: true,
    runs: [],
  });
  // The self-test item and its synthetic operations' runs belong to no page of an app.
  expect(record.items).toEqual([]);
  expect(record.items_omitted).toBe(0);
  expect(await refusal(await home.fetch('/api/v1/appRecords/no-such-app'))).toMatchObject({
    status: 404,
    reason: 'NOT_FOUND',
  });
});
