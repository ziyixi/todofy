/**
 * Home's passkeys through the real Worker in workerd (src/passkeys.ts, src/webauthn.ts; docs/design.md "Passkeys"):
 * the owner API's passkey methods over the loopback dev bypass at DEV_NOW (flows.ts), answered by a synthetic P-256
 * authenticator made in the test (test/passkey-authenticator.ts), with workerd's own WebCrypto verifying. A
 * registration only while the deployment's window is open, every one after the first with a registered passkey's proof
 * unless the deployment's recovery is on; an assertion's single-use proof for its purpose; the refusals as reasons with
 * their closed codes; a removal only with a proof and never of the last passkey; a new VPS operations
 * signing key only with a proof for exactly the key in place (src/platform-ops-key.ts); the CSRF check of every
 * ceremony; and bodies within the owner API's limit. Synthetic values only.
 */
import {
  FinishPasskeyRegistrationResponseSchema,
  PasskeyStatusSchema,
  PlatformOpsKeySchema,
  RemovePasskeyResponseSchema,
  StartPasskeyAssertionResponseSchema,
  StartPasskeyRegistrationResponseSchema,
  VerifyPasskeyAssertionResponseSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type {
  FinishPasskeyRegistrationResponse,
  PasskeyPurpose,
  PasskeyStatus,
  PlatformOpsKey,
  RemovePasskeyResponse,
  StartPasskeyAssertionResponse,
  StartPasskeyRegistrationResponse,
  VerifyPasskeyAssertionResponse,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { afterEach, expect, it } from 'vitest';
import {
  FLAGS,
  SyntheticAuthenticator,
  type AssertionOverrides,
  type RegistrationOverrides,
} from '../passkey-authenticator.ts';
import { expectWire } from '../wire-conformance.ts';
import { startFlows, type FlowHarness } from './flows.ts';
import { SYNTHETIC_BINDINGS } from './harness.ts';

const HOST = SYNTHETIC_BINDINGS['PUBLIC_HOST'] ?? '';
const ORIGIN = `https://${HOST}`;
/** An hour after the requests' DEV_NOW (flows.ts NOW). */
const WINDOW_END = '2026-10-01T13:00:00Z';
const PATHS = {
  status: '/api/v1/passkeyStatus',
  startRegistration: '/api/v1/passkeyStatus:startPasskeyRegistration',
  finishRegistration: '/api/v1/passkeyStatus:finishPasskeyRegistration',
  startAssertion: '/api/v1/passkeyStatus:startPasskeyAssertion',
  verifyAssertion: '/api/v1/passkeyStatus:verifyPasskeyAssertion',
  remove: (name: string) => `/api/v1/${name}:remove`,
  platformOpsKey: '/api/v1/platformOpsKey',
  rotate: '/api/v1/platformOpsKey:rotate',
  inbox: '/api/v1/opsInbox',
} as const;
/** A synthetic plan option of an item the harness does not have: its approval cannot take a proof now. */
const APPROVE: PasskeyPurpose = {
  kind: 'approve',
  item: 'M-3',
  plan_id: 'plan-synthetic-1',
  fingerprint: '0123456789abcdef',
};
/** A purpose whose action can always take a proof (a switch of the quota plan). */
const PLAN: PasskeyPurpose = { kind: 'quota_plan', value: 'paid' };

const harnesses: FlowHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

async function start(window = WINDOW_END): Promise<FlowHarness> {
  const home = await startFlows({ bindings: { PASSKEY_REGISTRATION_UNTIL: window } });
  harnesses.push(home);
  return home;
}

/** A 200 answer read strictly as `schema` (byte for byte, test/wire-conformance.ts). */
async function answer<T>(response: Response, schema: DescMessage): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(expectWire(schema, text)) as T;
}

/** A refusal's HTTP status, reason and ErrorInfo metadata code. */
async function refusal(
  response: Response,
): Promise<{ status: number; reason: string | undefined; code: string | undefined }> {
  const status = parseStatus(response.status, await response.json());
  return { status: response.status, reason: status?.reason, code: status?.metadata['code'] };
}

async function status(home: FlowHarness): Promise<PasskeyStatus> {
  return answer<PasskeyStatus>(await home.fetch(PATHS.status), PasskeyStatusSchema);
}

/**
 * Registers `authenticator` through the two calls (the attestation changed by `overrides`), with the proof of the
 * registered passkey `by` when given: the finishing answer.
 */
async function register(
  home: FlowHarness,
  authenticator: SyntheticAuthenticator,
  overrides: RegistrationOverrides = {},
  by: SyntheticAuthenticator | null = null,
): Promise<Response> {
  const proof =
    by === null
      ? {}
      : {
          proof: (
            await answer<VerifyPasskeyAssertionResponse>(
              await assert(home, by, { kind: 'register_passkey' }),
              VerifyPasskeyAssertionResponseSchema,
            )
          ).proof.proof,
        };
  const started = await answer<StartPasskeyRegistrationResponse>(
    await home.post(PATHS.startRegistration, proof),
    StartPasskeyRegistrationResponseSchema,
  );
  const fields = await authenticator.register(started.options.challenge, ORIGIN, HOST, overrides);
  return home.post(PATHS.finishRegistration, { ...fields, label: 'laptop' });
}

/** Asserts `purpose` with `authenticator` (its answer changed by `overrides`): the verifying answer. */
async function assert(
  home: FlowHarness,
  authenticator: SyntheticAuthenticator,
  purpose: PasskeyPurpose,
  overrides: AssertionOverrides = {},
): Promise<Response> {
  const started = await answer<StartPasskeyAssertionResponse>(
    await home.post(PATHS.startAssertion, { purpose }),
    StartPasskeyAssertionResponseSchema,
  );
  expect(started.options.rp_id).toBe(HOST);
  expect(started.options.allow_credentials).toContain(authenticator.id);
  return home.post(
    PATHS.verifyAssertion,
    await authenticator.assert(started.options.challenge, ORIGIN, HOST, overrides),
  );
}

it('registers a passkey only while the window is open, and answers a single-use proof for the purpose asserted', async () => {
  const home = await start();
  expect(await status(home)).toEqual({
    name: 'passkeyStatus',
    registration_open_until: '2026-10-01T13:00:00.000Z',
    max_passkeys: 4,
    passkeys: [],
  });
  // No passkey yet: nothing can assert.
  expect(await refusal(await home.post(PATHS.startAssertion, { purpose: APPROVE }))).toEqual({
    status: 400,
    reason: 'NO_PASSKEYS',
    code: undefined,
  });

  const authenticator = await SyntheticAuthenticator.create();
  const started = await answer<StartPasskeyRegistrationResponse>(
    await home.post(PATHS.startRegistration, {}),
    StartPasskeyRegistrationResponseSchema,
  );
  expect(started.options).toMatchObject({
    rp_id: HOST,
    timeout_ms: 120_000,
    exclude_credentials: [],
    expires_at: '2026-10-01T12:03:00.000Z',
  });
  const fields = await authenticator.register(started.options.challenge, ORIGIN, HOST);
  // The largest request of the API stays well inside its body limit (src/http.ts MAX_BODY_BYTES).
  expect(JSON.stringify({ ...fields, label: 'laptop' }).length).toBeLessThan(1024);
  const finished = await answer<FinishPasskeyRegistrationResponse>(
    await home.post(PATHS.finishRegistration, { ...fields, label: 'laptop' }),
    FinishPasskeyRegistrationResponseSchema,
  );
  const name = `passkeys/${authenticator.id}`;
  expect(finished).toEqual({
    passkey: { name, label: 'laptop', created_at: '2026-10-01T12:00:00.000Z', last_used_at: null },
  });
  // The same answer again: its challenge is spent.
  expect(await refusal(await home.post(PATHS.finishRegistration, { ...fields, label: 'laptop' }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REFUSED',
    code: 'challenge_used',
  });
  // Another registration takes a registered passkey's proof; the authenticator's passkey cannot register twice.
  expect(await refusal(await home.post(PATHS.startRegistration, {}))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'passkey_required',
  });
  expect(await refusal(await register(home, authenticator, {}, authenticator))).toEqual({
    status: 409,
    reason: 'PASSKEY_EXISTS',
    code: undefined,
  });

  const verified = await answer<VerifyPasskeyAssertionResponse>(
    await assert(home, authenticator, PLAN),
    VerifyPasskeyAssertionResponseSchema,
  );
  expect(verified.proof).toMatchObject({ purpose: PLAN, expires_at: '2026-10-01T12:02:00.000Z' });
  expect(verified.proof.proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const listed = await status(home);
  expect(listed.passkeys).toEqual([
    { name, label: 'laptop', created_at: '2026-10-01T12:00:00.000Z', last_used_at: '2026-10-01T12:00:00.000Z' },
  ]);
  // No proof is started for an action that cannot take it now (here, an item Home does not have).
  expect(await refusal(await home.post(PATHS.startAssertion, { purpose: APPROVE }))).toEqual({
    status: 400,
    reason: 'PASSKEY_PRECONDITION',
    code: 'purpose_closed',
  });
  // Another purpose comes back as asked; the fields of another kind are refused by the API's strict read.
  const raise: PasskeyPurpose = { kind: 'quota_plan', value: 'free' };
  expect(
    (
      await answer<VerifyPasskeyAssertionResponse>(
        await assert(home, authenticator, raise),
        VerifyPasskeyAssertionResponseSchema,
      )
    ).proof.purpose,
  ).toEqual(raise);
  for (const purpose of [
    { ...APPROVE, setting: 'synthetic_switch' },
    { kind: 'switch', setting: 'synthetic_switch' },
    { ...APPROVE, item: '3' },
    { kind: 'unknown' },
  ]) {
    expect((await refusal(await home.post(PATHS.startAssertion, { purpose }))).reason, JSON.stringify(purpose)).toBe(
      'BAD_REQUEST',
    );
  }
});

it('answers each defect of a ceremony as PASSKEY_REFUSED with its code, spending the challenge', async () => {
  const home = await start();
  const authenticator = await SyntheticAuthenticator.create();
  for (const [code, overrides] of [
    ['origin_mismatch', { origin: 'https://evil.example.com' }],
    ['rp_id_mismatch', { rpId: 'evil.example.com' }],
    ['user_not_verified', { flags: FLAGS.UP | FLAGS.AT }],
    ['attestation_unsupported', { fmt: 'packed' }],
  ] as const) {
    expect(await refusal(await register(home, authenticator, overrides)), code).toEqual({
      status: 403,
      reason: 'PASSKEY_REFUSED',
      code,
    });
  }
  expect((await status(home)).passkeys).toEqual([]);
  expect((await register(home, authenticator)).status).toBe(200);
  for (const [code, overrides] of [
    ['origin_mismatch', { origin: 'https://evil.example.com' }],
    ['user_not_present', { flags: FLAGS.UV }],
    ['signature_invalid', { tamper: true }],
  ] as const) {
    expect(await refusal(await assert(home, authenticator, PLAN, overrides)), code).toEqual({
      status: 403,
      reason: 'PASSKEY_REFUSED',
      code,
    });
  }
  // Once the passkey counted, a count that goes back (a cloned authenticator) is refused.
  expect((await assert(home, authenticator, PLAN)).status).toBe(200);
  expect(await refusal(await assert(home, authenticator, PLAN, { signCount: 0 }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REFUSED',
    code: 'counter_regression',
  });
  // A credential that is not registered.
  const stranger = await SyntheticAuthenticator.create();
  const started = await answer<StartPasskeyAssertionResponse>(
    await home.post(PATHS.startAssertion, { purpose: PLAN }),
    StartPasskeyAssertionResponseSchema,
  );
  const unknown = await home.post(
    PATHS.verifyAssertion,
    await stranger.assert(started.options.challenge, ORIGIN, HOST),
  );
  expect(await refusal(unknown)).toEqual({ status: 403, reason: 'PASSKEY_REFUSED', code: 'passkey_unknown' });
  // Over a field's bound, before HomeState: the API's strict read refuses it.
  const oversized = await home.post(PATHS.verifyAssertion, {
    ...(await authenticator.assert(started.options.challenge, ORIGIN, HOST)),
    client_data_json: 'A'.repeat(700),
  });
  expect((await refusal(oversized)).reason).toBe('BAD_REQUEST');
});

it('closes the window by deployment, then removes a passkey only with a proof for that removal', async () => {
  const home = await start();
  const phone = await SyntheticAuthenticator.create();
  const laptop = await SyntheticAuthenticator.create();
  expect((await register(home, phone)).status).toBe(200);
  const only = `passkeys/${phone.id}`;
  // The only passkey is never removed, and no proof is started for its removal.
  expect(await refusal(await home.post(PATHS.remove(only), {}))).toEqual({
    status: 400,
    reason: 'PASSKEY_PRECONDITION',
    code: 'last_passkey',
  });
  expect(
    await refusal(await home.post(PATHS.startAssertion, { purpose: { kind: 'remove_passkey', passkey: only } })),
  ).toEqual({ status: 400, reason: 'PASSKEY_PRECONDITION', code: 'last_passkey' });
  expect((await register(home, laptop, {}, phone)).status).toBe(200);
  // The deploy variable closes the window (deploy/deploy-vars.mjs sends `closed`).
  await home.redeploy({ PASSKEY_REGISTRATION_UNTIL: 'closed' });
  expect((await status(home)).registration_open_until).toBeNull();
  expect(await refusal(await home.post(PATHS.startRegistration, {}))).toEqual({
    status: 400,
    reason: 'PASSKEY_REGISTRATION_CLOSED',
    code: undefined,
  });

  const name = `passkeys/${phone.id}`;
  expect(await refusal(await home.post(PATHS.remove(name), {}))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'passkey_required',
  });
  expect(await refusal(await home.post(PATHS.remove('passkeys/c3ludGhldGlj'), {}))).toEqual({
    status: 404,
    reason: 'NOT_FOUND',
    code: undefined,
  });
  // A proof for another purpose is refused, and spent.
  const approval = await answer<VerifyPasskeyAssertionResponse>(
    await assert(home, phone, PLAN),
    VerifyPasskeyAssertionResponseSchema,
  );
  expect(await refusal(await home.post(PATHS.remove(name), { proof: approval.proof.proof }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'purpose_mismatch',
  });
  expect(await refusal(await home.post(PATHS.remove(name), { proof: approval.proof.proof }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'proof_used',
  });
  // The laptop's passkey proves the phone's removal.
  const removal = await answer<VerifyPasskeyAssertionResponse>(
    await assert(home, laptop, { kind: 'remove_passkey', passkey: name }),
    VerifyPasskeyAssertionResponseSchema,
  );
  const removed = await answer<RemovePasskeyResponse>(
    await home.post(PATHS.remove(name), { proof: removal.proof.proof }),
    RemovePasskeyResponseSchema,
  );
  expect(removed.passkey_status.passkeys.map((passkey) => passkey.name)).toEqual([`passkeys/${laptop.id}`]);
  expect((await status(home)).passkeys).toHaveLength(1);
});

it('registers without a proof while the deployment’s recovery is on, and lists every passkey event on the inbox', async () => {
  const home = await start();
  const phone = await SyntheticAuthenticator.create();
  expect((await register(home, phone)).status).toBe(200);
  // The deploy variable turns the recovery on (deploy/deploy-vars.mjs sends `off` or `reset`).
  await home.redeploy({ PASSKEY_REGISTRATION_UNTIL: WINDOW_END, PASSKEY_RECOVERY: 'reset' });
  expect((await status(home)).recovery).toBe(true);
  const key = await SyntheticAuthenticator.create();
  expect((await register(home, key)).status).toBe(200);
  // Off again: a registration takes a registered passkey's proof once more.
  await home.redeploy({ PASSKEY_REGISTRATION_UNTIL: WINDOW_END, PASSKEY_RECOVERY: 'off' });
  expect(await refusal(await home.post(PATHS.startRegistration, {}))).toMatchObject({ code: 'passkey_required' });
  expect((await assert(home, key, PLAN)).status).toBe(200);
  const inbox = (await (await home.fetch(PATHS.inbox)).json()) as {
    passkey_activity: { event: string; label: string | null; purpose: string | null }[];
  };
  expect(inbox.passkey_activity.map(({ event, label, purpose }) => [event, label, purpose])).toEqual([
    ['registered', 'laptop', null],
    ['registered', 'laptop', null],
    ['proof', 'laptop', 'quota_plan'],
  ]);
});

it('replaces the VPS operations signing key only with a proof for exactly the key in place, once per request id', async () => {
  const home = await start();
  const authenticator = await SyntheticAuthenticator.create();
  expect((await register(home, authenticator)).status).toBe(200);
  const first = await answer<PlatformOpsKey>(await home.fetch(PATHS.platformOpsKey), PlatformOpsKeySchema);
  const proofFor = async (purpose: PasskeyPurpose): Promise<string> =>
    (
      await answer<VerifyPasskeyAssertionResponse>(
        await assert(home, authenticator, purpose),
        VerifyPasskeyAssertionResponseSchema,
      )
    ).proof.proof;
  const rotation: PasskeyPurpose = { kind: 'rotate_platform_ops_key', key_id: first.key_id ?? '' };
  const rotate = (body: object) =>
    home.post(PATHS.rotate, { request_id: '00000000-0000-4000-8000-00000000000a', ...body });

  // No proof, a proof for another action (spent), the same proof again: the key stays.
  expect(await refusal(await rotate({}))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'passkey_required',
  });
  const approval = await proofFor(PLAN);
  expect(await refusal(await rotate({ proof: approval }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'purpose_mismatch',
  });
  expect(await refusal(await rotate({ proof: approval }))).toEqual({
    status: 403,
    reason: 'PASSKEY_REQUIRED',
    code: 'proof_used',
  });
  expect(await answer<PlatformOpsKey>(await home.fetch(PATHS.platformOpsKey), PlatformOpsKeySchema)).toEqual(first);

  // A proof for this key: a new pair, made with workerd's WebCrypto; the request again answers it and rotates nothing.
  const proof = await proofFor(rotation);
  const second = await answer<PlatformOpsKey>(await rotate({ proof }), PlatformOpsKeySchema);
  expect(second.key_id).toMatch(/^home_[0-9a-f]{12}$/);
  expect(second.key_id).not.toBe(first.key_id);
  expect(second.public_key).not.toBe(first.public_key);
  expect(await answer<PlatformOpsKey>(await rotate({ proof }), PlatformOpsKeySchema)).toEqual(second);
  expect(await answer<PlatformOpsKey>(await home.fetch(PATHS.platformOpsKey), PlatformOpsKeySchema)).toEqual(second);
  // A page that still shows the first key starts no proof: none could replace anything.
  expect(await refusal(await home.post(PATHS.startAssertion, { purpose: rotation }))).toEqual({
    status: 400,
    reason: 'PASSKEY_PRECONDITION',
    code: 'purpose_closed',
  });
  expect(await answer<PlatformOpsKey>(await home.fetch(PATHS.platformOpsKey), PlatformOpsKeySchema)).toEqual(second);
});

it('checks Origin and the CSRF header on every ceremony before reading its body', async () => {
  const home = await start();
  for (const path of [
    PATHS.startRegistration,
    PATHS.finishRegistration,
    PATHS.startAssertion,
    PATHS.verifyAssertion,
    PATHS.remove('passkeys/c3ludGhldGlj'),
  ]) {
    const response = await home.fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await refusal(response), path).toMatchObject({ status: 403, reason: 'CSRF_FAILED' });
  }
  // A body over the limit is refused unread.
  const large = await home.post(PATHS.finishRegistration, { label: 'laptop', client_data_json: 'A'.repeat(2100) });
  expect((await refusal(large)).reason).toBe('BAD_REQUEST');
  expect((await status(home)).passkeys).toEqual([]);
});
