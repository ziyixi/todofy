/**
 * Home's pages of the incident inbox through the real Worker in workerd (src/ops-home.ts, src/guardrails/gate.ts;
 * docs/design.md "Home's pages"): the owner API's inbox methods over the loopback dev bypass, on errors a stub app
 * reports, with a synthetic P-256 authenticator (test/passkey-authenticator.ts) answering the passkey ceremonies and
 * workerd's own WebCrypto verifying. Covered: an error that costs something now closed only with a proof for exactly
 * that decision (none, another decision's and a replayed one refused as PASSKEY_REQUIRED with their codes) and one that
 * does not set aside without, a switch down without and up only with a proof, a guardrails' refusal as OPS_REFUSED with
 * its code, the inbox read, a Storage batch restored, an app's record (GetAppRecord), and Origin and CSRF on every
 * mutation. The owner's answers to a repair run are in runtime/owner-way.test.ts. Synthetic values only.
 */
import {
  AppRecordSchema,
  DecideOpsItemResponseSchema,
  OpsInboxSchema,
  OpsItemSchema,
  RestoreStorageBatchResponseSchema,
  SetOpsSwitchResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type {
  AppRecord,
  DecideOpsItemResponse,
  OpsInbox,
  OpsItem,
  RestoreStorageBatchResponse,
  SetOpsSwitchResponse,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { afterEach, expect, it } from 'vitest';
import { expectWire } from '../wire-conformance.ts';
import { startFlows, type FlowHarness } from './flows.ts';
import { opsAgentPolicy } from './harness.ts';
import { HOUR, MIN, quiet, reports, signal } from './repairs.ts';

/** The owner API's instant (DEV_NOW): after any wall clock this suite runs on. */
const T = Date.parse('2030-01-01T12:00:00Z');
const DAY = 86_400_000;

const harnesses: FlowHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

let ids = 0;
const request = (): string => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`;

async function start(options: { queueProbe?: boolean; approved?: boolean } = {}): Promise<FlowHarness> {
  const home = await startFlows({
    ...(options.queueProbe === undefined ? {} : { queueProbe: options.queueProbe }),
    policy: await opsAgentPolicy(options.approved ? 'approved' : 'draft'),
    bindings: { CANARY_ENABLED: 'false', DEV_NOW: new Date(T).toISOString() },
  });
  harnesses.push(home);
  await quiet(home, T);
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

/** Whether a passkey challenge for `purpose` is refused before one is issued, and with what. */
const refusedPurpose = async (home: FlowHarness, purpose: Readonly<Record<string, string>>) =>
  refusal(await home.post('/api/v1/passkeyStatus:startPasskeyAssertion', { purpose }));

it('closes an error that costs something now only with a passkey proof for exactly that, and never twice with one', async () => {
  const home = await start({ approved: true });
  // Two errors of an app whose cards differ: a full store is lost mail now and the owner's to free, a late backup is not.
  const full95 = { ...signal('capacity_95', T - HOUR), severity: 'critical' as const, metrics: { percent: 97 } };
  await reports(home, 'mail-hero', full95, signal('backup_stale', T - HOUR));
  await home.tick(T - 30 * MIN);
  await home.tick(T);
  const inbox = async () => answer<OpsInbox>(await home.fetch('/api/v1/opsInbox'), OpsInboxSchema);
  const [full, late] = (await inbox()).items ?? [];
  if (full === undefined || late === undefined) throw new Error('no synthetic items');
  expect([full, late]).toMatchObject([
    { app: 'mail-hero', code: 'capacity_95', handler: 'owner', state: 'new' },
    { app: 'mail-hero', code: 'backup_stale', handler: 'home', state: 'new' },
  ]);
  const read = async (name: string) => answer<OpsItem>(await home.fetch(`/api/v1/${name}`), OpsItemSchema);
  const item = await read(full.name);
  expect(item).toMatchObject({
    decisions: ['owner_done', 'note', 'shelve', 'close'],
    passkey_decisions: ['close', 'shelve'],
    evidence: { metrics: { percent: 97 } },
  });
  const close = (proof?: string) =>
    home.post(`/api/v1/${full.name}:decide`, {
      etag: item.etag,
      kind: 'close',
      reason: 'fixed_elsewhere',
      request_id: request(),
      ...(proof === undefined ? {} : { proof }),
    });
  expect(await refusal(await close())).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'passkey_required' });
  const id = full.name.slice('opsItems/'.length);
  const other = await home.prove({ kind: 'decide', item: id, decision: 'shelve' });
  // No proof is started for what the item does not ask, nor for one that takes none.
  for (const purpose of [
    { kind: 'decide', item: id, decision: 'yes' },
    { kind: 'decide', item: late.name.slice('opsItems/'.length), decision: 'close' },
  ])
    expect(await refusedPurpose(home, purpose)).toEqual({
      status: 400,
      reason: 'PASSKEY_PRECONDITION',
      code: 'purpose_closed',
    });
  // A proof for another decision on the same item is refused and spent; replayed, it is used.
  expect(await refusal(await close(other))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'purpose_mismatch',
  });
  expect(await refusal(await close(other))).toEqual({ status: 403, reason: 'PASSKEY_REQUIRED', code: 'proof_used' });
  const proof = await home.prove({ kind: 'decide', item: id, decision: 'close' });
  expect(await answer<DecideOpsItemResponse>(await close(proof), DecideOpsItemResponseSchema)).toMatchObject({
    state: 'closed',
  });
  // A repeat on the version the page read is refused before any proof's turn.
  expect(await refusal(await close(proof))).toEqual({ status: 400, reason: 'OPS_REFUSED', code: 'item_changed' });
  const after = await read(full.name);
  expect(after).toMatchObject({ state: 'closed', reason: 'fixed_elsewhere', decisions: [] });
  expect(after.handler).toBeUndefined();
  // The passkey's proofs for this item are on its record too.
  expect(after.history.map((row) => [row.via, row.op, row.result]).slice(0, 7)).toEqual([
    ['home', 'close', 'item_changed'],
    ['home', 'close', 'ok'],
    ['home', 'passkey_proof', 'ok'],
    ['home', 'close', 'proof_used'],
    ['home', 'close', 'purpose_mismatch'],
    ['home', 'passkey_proof', 'ok'],
    ['home', 'close', 'passkey_required'],
  ]);

  // The late backup is set aside without a proof, as far ahead as the policy lets it.
  const shelve = (days: number) =>
    home.post(`/api/v1/${late.name}:decide`, {
      etag: late.etag,
      kind: 'shelve',
      until: new Date(T + days * DAY).toISOString(),
      request_id: request(),
    });
  expect(await read(late.name)).toMatchObject({
    decisions: ['note', 'shelve', 'close'],
    passkey_decisions: [],
    shelve_until_max: new Date(T + 6 * DAY).toISOString(),
  });
  expect(await refusal(await shelve(7))).toMatchObject({ status: 400, reason: 'BAD_REQUEST' });
  expect(await answer<DecideOpsItemResponse>(await shelve(3), DecideOpsItemResponseSchema)).toMatchObject({
    state: 'shelved',
  });
  // Both errors are still there on the next tick, and the owner's word holds.
  await home.tick(T + 30 * MIN);
  expect(await inbox()).toMatchObject({ items: [], states: { shelved: 1 } });
  const record = await answer<AppRecord>(await home.fetch('/api/v1/appRecords/mail-hero'), AppRecordSchema);
  expect(record.items.map((entry) => entry.name).sort()).toEqual([full.name, late.name].sort());
});

it('lowers a switch at once and raises it only with a proof, and answers a refusal with its code', async () => {
  const home = await start();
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
  const proof = await home.prove({ kind: 'switch', setting: 'agent_mode', value: 'read_only' });
  expect(
    (await answer<SetOpsSwitchResponse>(await set('read_only', proof), SetOpsSwitchResponseSchema)).ops_switch,
  ).toMatchObject({ value: 'read_only' });
  // The proof was for one step up only: the next one needs its own.
  expect(await refusal(await set('allow_t1', proof))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'proof_used',
  });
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
  expect(inbox).toMatchObject({
    name: 'opsInbox',
    policy: 'draft',
    items: [],
    changes: [],
    health: { agent_stopped: true },
  });
  expect(inbox.switches.map((entry) => [entry.name, entry.value, entry.stored])).toEqual([
    ['opsSwitches/agent_mode', 'read_only', 'read_only'],
    ['opsSwitches/mcp_command', 'read_only', null],
  ]);
});

it("checks Origin and the CSRF header on every mutation of the inbox's pages before reading its body", async () => {
  const home = await start();
  for (const path of [
    '/api/v1/opsItems/M-1:decide',
    '/api/v1/opsSwitches/agent_mode:set',
    '/api/v1/opsChanges/op-synthetic:undo',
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
  // The owner has a passkey: the policy is what refuses the challenge.
  await home.prove({ kind: 'quota_plan', value: 'paid' });
  expect(await refusedPurpose(home, { kind: 'restore_trash', batch: 'tasks-copies:sample-1' })).toMatchObject({
    status: 400,
    code: 'purpose_closed',
  });
});

it('queues one restore through Home only after proving that exact batch', async () => {
  const home = await start({ approved: true, queueProbe: true });
  const path = '/api/v1/opsInbox:restoreStorageBatch';
  const batch = 'tasks-copies:sample-1';
  const restore = (target: string, proof?: string, id = request()) =>
    home.post(path, { batch: target, request_id: id, ...(proof === undefined ? {} : { proof }) });
  expect((await home.post(path, { batch })).status).toBe(400);
  expect((await restore('tasks-copies:../other')).status).toBe(400);
  expect(await refusal(await restore(batch))).toMatchObject({ status: 403, reason: 'PASSKEY_REQUIRED' });
  const other = await home.prove({ kind: 'restore_trash', batch: 'tasks-copies:sample-2' });
  expect(await refusal(await restore(batch, other))).toMatchObject({ status: 403, code: 'purpose_mismatch' });
  const proof = await home.prove({ kind: 'restore_trash', batch });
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

it("reads an app's record: Home's declared operations; an unknown entry is NOT_FOUND", async () => {
  const home = await start();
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
  expect(record.items).toEqual([]);
  expect(record.items_omitted).toBe(0);
  expect(await refusal(await home.fetch('/api/v1/appRecords/no-such-app'))).toMatchObject({
    status: 404,
    reason: 'NOT_FOUND',
  });
});
