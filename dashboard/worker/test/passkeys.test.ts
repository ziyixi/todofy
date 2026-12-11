/**
 * Home's passkeys in Node (src/webauthn.ts, src/passkeys.ts) on HomeState's passkey tables in node:sqlite
 * (test/backup-fixture.ts), with a synthetic P-256 authenticator made in the test (test/passkey-authenticator.ts):
 * base64url, the CBOR subset and DER signatures; a known-answer registration and assertion made outside the repository;
 * a registration and an assertion end to end; and every refusal: the window, the cap, the origin, the RP ID, UP and UV,
 * the attestation format and key, a replayed, expired or foreign challenge, an unknown credential, a counter
 * regression, a bad signature, oversized input, and a proof's single use, expiry and purpose; a later registration's
 * proof and the recovery that waives it; the last passkey kept; a purpose its action cannot take now; the audit of
 * every registration, removal and proof; and the deployment's registration window and recovery variables. Synthetic
 * values only.
 */
import {
  FinishPasskeyRegistrationRequestSchema,
  PasskeyCreationOptionsSchema,
  PasskeyRequestOptionsSchema,
  PasskeyStatusSchema,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { fieldRules } from '@ziyixi/proto/wire-json';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHALLENGE_TTL_MS,
  MAX_CHALLENGES,
  MAX_PASSKEYS,
  PASSKEY_LABELS,
  PASSKEY_SCHEMA,
  PASSKEY_TABLES,
  PROOF_TTL_MS,
  Passkeys,
  USER_HANDLE,
  hashProof,
  passkeyConfig,
  passkeyRecovery,
  passkeyRegistrationUntil,
  purposeKey,
  type AssertionInput,
  type PasskeyAuditEvent,
  type PasskeyConfig,
  type PasskeyHooks,
  type PasskeyPurpose,
} from '../src/passkeys.ts';
import { EXCLUDED_TABLES } from '../src/backup.ts';
import { publicHost } from '../src/config.ts';
import { SCHEMA } from '../src/state.ts';
import {
  CborError,
  checkAssertion,
  decodeCbor,
  derToRaw,
  fromBase64Url,
  MAX_CLIENT_DATA_BYTES,
  readAttestation,
  readClientData,
  toBase64Url,
} from '../src/webauthn.ts';
import { sqliteStore } from './backup-fixture.ts';
import {
  cbor,
  clientData,
  FLAGS,
  rawToDer,
  SyntheticAuthenticator,
  type CborInput,
  type Registration,
} from './passkey-authenticator.ts';

const HOST = 'home.example.com';
const ORIGIN = `https://${HOST}`;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const OPEN: PasskeyConfig = { host: HOST, registrationUntil: NOW + 60 * MINUTE };
const APPROVE: PasskeyPurpose = {
  kind: 'approve',
  item: 'M-17',
  plan_id: 'plan-synthetic-1',
  fingerprint: 'abcdef0123456789',
};
const REGISTER: PasskeyPurpose = { kind: 'register_passkey' };

type Store = ReturnType<typeof sqliteStore>;
const opened: Store[] = [];
afterEach(() => {
  for (const { database } of opened.splice(0)) database.close();
});

/** The passkey tables alone in node:sqlite, closed after the test. */
function passkeyStore(): Store {
  const created = sqliteStore(PASSKEY_SCHEMA);
  opened.push(created);
  return created;
}

function store(
  config: PasskeyConfig = OPEN,
  hooks: PasskeyHooks = {},
): {
  passkeys: Passkeys;
  rows: (table: string) => Record<string, unknown>[];
} {
  const { storage, database } = passkeyStore();
  return {
    passkeys: new Passkeys(storage, config, hooks),
    rows: (table) => database.prepare(`SELECT * FROM ${table}`).all(),
  };
}

/** The first passkey each store registered through registered(): its proof opens every later registration. */
const owners = new WeakMap<Passkeys, SyntheticAuthenticator>();

/** A passkey registered through the store's two calls, with the store's first passkey's proof once there is one. */
async function registered(passkeys: Passkeys, at = NOW): Promise<SyntheticAuthenticator> {
  const authenticator = await SyntheticAuthenticator.create();
  await registeredAs(passkeys, authenticator, at);
  return authenticator;
}

/** Registers `authenticator` (made elsewhere) in `passkeys`, as registered() does. */
async function registeredAs(passkeys: Passkeys, authenticator: SyntheticAuthenticator, at = NOW): Promise<void> {
  const owner = owners.get(passkeys);
  const started = await passkeys.startRegistration(
    at,
    owner === undefined ? '' : await proofFrom(passkeys, owner, REGISTER, at),
  );
  if (!started.ok) throw new Error(started.code);
  const finished = await passkeys.finishRegistration(
    { ...(await authenticator.register(started.options.challenge, ORIGIN, HOST)), label: 'phone' },
    at,
  );
  if (!finished.ok) throw new Error(finished.code);
  if (owner === undefined) owners.set(passkeys, authenticator);
}

async function challengeFor(passkeys: Passkeys, purpose: PasskeyPurpose = APPROVE, at = NOW): Promise<string> {
  const started = await passkeys.startAssertion(purpose, at);
  if (!started.ok) throw new Error(started.code);
  return started.options.challenge;
}

/** A proof of `authenticator` for `purpose`. */
async function proofFrom(
  passkeys: Passkeys,
  authenticator: SyntheticAuthenticator,
  purpose: PasskeyPurpose = APPROVE,
  at = NOW,
): Promise<string> {
  const verified = await passkeys.verifyAssertion(
    await authenticator.assert(await challengeFor(passkeys, purpose, at), ORIGIN, HOST),
    at,
  );
  if (!verified.ok) throw new Error(verified.code);
  return verified.proof.proof;
}

describe('the WebAuthn building blocks', () => {
  it('reads canonical unpadded base64url only, within its bound', () => {
    const bytes = new Uint8Array([0xfb, 0xff, 0x00, 0x7f]);
    expect(toBase64Url(bytes)).toBe('-_8Afw');
    expect(fromBase64Url('-_8Afw', 4)).toEqual(bytes);
    expect(fromBase64Url('-_8Afw', 3)).toBeNull();
    for (const text of ['-_8Afw==', '+/8Afw', '-_8Af', 'a b', '-_8Afx'])
      expect(fromBase64Url(text, 16), text).toBeNull();
    expect(fromBase64Url('', 4)).toEqual(new Uint8Array(0));
  });

  it('decodes the CBOR subset and refuses the rest', () => {
    const map = new Map<number | string, CborInput>([
      [1, 2],
      ['fmt', 'none'],
      [-7, new Uint8Array([1, 2])],
    ]);
    expect(decodeCbor(cbor(map))).toEqual(map);
    expect(decodeCbor(cbor([1, [2, [3]], 'x', 70_000]))).toEqual([1, [2, [3]], 'x', 70_000]);
    const refused = [
      new Uint8Array([0x1b, 0, 0, 0, 0, 0, 0, 0, 1]), // a 64-bit integer
      new Uint8Array([0xf5]), // true
      new Uint8Array([0xf9, 0, 0]), // a float
      new Uint8Array([0xc0, 0x00]), // a tag
      new Uint8Array([0x5f, 0xff]), // an indefinite byte string
      new Uint8Array([0xa2, 0x01, 0x00, 0x01, 0x00]), // a duplicate key
      new Uint8Array([0xa1, 0x40, 0x00]), // a byte-string key
      new Uint8Array([0x63, 0x61]), // truncated text
      new Uint8Array([0x61, 0xff]), // not UTF-8
      new Uint8Array([0x00, 0x00]), // bytes after the item
      cbor([[[[[[1]]]]]]), // too deep
      cbor(Array.from({ length: 17 }, () => 0)), // too wide
    ];
    for (const bytes of refused) expect(() => decodeCbor(bytes), String([...bytes])).toThrow(CborError);
  });

  it('turns a DER signature into r‖s and refuses a malformed one', () => {
    const raw = new Uint8Array(64);
    raw.fill(0x80, 0, 32); // r with its high bit set takes a leading zero in DER
    raw[63] = 0x01; // s = 1
    const der = rawToDer(raw);
    expect(der[3]).toBe(33);
    expect(derToRaw(der)).toEqual(raw);
    expect(derToRaw(der.slice(0, -1))).toBeNull();
    expect(derToRaw(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x81, 0x02, 0x01, 0x01]))).toBeNull(); // a negative r
    expect(derToRaw(new Uint8Array(80))).toBeNull();
  });

  it('checks clientDataJSON’s type, exact origin, frame and challenge', () => {
    const challenge = toBase64Url(new Uint8Array(32).fill(7));
    const ok = readClientData(clientData('webauthn.get', challenge, ORIGIN), 'webauthn.get', ORIGIN);
    expect(ok).toEqual({ ok: true, challenge: new Uint8Array(32).fill(7) });
    // A refusal after the challenge was read names it, for the caller to spend.
    expect(
      readClientData(clientData('webauthn.get', challenge, 'https://evil.example.com'), 'webauthn.get', ORIGIN),
    ).toEqual({ ok: false, code: 'origin_mismatch', challenge: new Uint8Array(32).fill(7) });
    const code = (bytes: Uint8Array) => {
      const read = readClientData(bytes, 'webauthn.get', ORIGIN);
      return read.ok ? 'ok' : read.code;
    };
    expect(code(clientData('webauthn.create', challenge, ORIGIN))).toBe('client_data_type');
    for (const origin of [
      `${ORIGIN}:443`,
      'https://HOME.example.com',
      'http://home.example.com',
      'https://evil.example.com',
      `${ORIGIN}/`,
    ]) {
      expect(code(clientData('webauthn.get', challenge, origin)), origin).toBe('origin_mismatch');
    }
    expect(code(clientData('webauthn.get', challenge, ORIGIN, { crossOrigin: true }))).toBe('cross_origin');
    expect(
      code(clientData('webauthn.get', challenge, ORIGIN, { extra: { topOrigin: 'https://evil.example.com' } })),
    ).toBe('cross_origin');
    expect(code(clientData('webauthn.get', toBase64Url(new Uint8Array(16)), ORIGIN))).toBe('malformed');
    expect(code(new TextEncoder().encode('[1]'))).toBe('malformed');
    expect(code(new Uint8Array(MAX_CLIENT_DATA_BYTES + 1).fill(0x20))).toBe('input_too_large');
  });

  it('canonicalizes a purpose and refuses a malformed one', () => {
    expect(purposeKey(APPROVE)).toBe('["approve","M-17","plan-synthetic-1","abcdef0123456789"]');
    expect(purposeKey({ kind: 'switch', setting: 'synthetic_switch', value: 'synthetic_level' })).toBe(
      '["switch","synthetic_switch","synthetic_level"]',
    );
    expect(purposeKey({ kind: 'remove_passkey', passkey: 'passkeys/AAAA' })).toBe('["remove_passkey","passkeys/AAAA"]');
    expect(purposeKey({ kind: 'clear_incident', incident: 'synthetic_incident' })).toBe(
      '["clear_incident","synthetic_incident"]',
    );
    expect(purposeKey({ kind: 'rotate_platform_ops_key', key_id: 'home_0123456789ab' })).toBe(
      '["rotate_platform_ops_key","home_0123456789ab"]',
    );
    expect(purposeKey(REGISTER)).toBe('["register_passkey"]');
    expect(purposeKey({ kind: 'quota_plan', value: 'paid' })).toBe('["quota_plan","paid"]');
    expect(purposeKey({ kind: 'guard_clear', app: 'mail-hero' })).toBe('["guard_clear","mail-hero"]');
    expect(purposeKey({ kind: 'undo', change: 'op-synthetic-1' })).toBe('["undo","op-synthetic-1"]');
    expect(purposeKey({ kind: 'decide', item: 'M-17', decision: 'shelve' })).toBe('["decide","M-17","shelve"]');
    for (const purpose of [
      { ...APPROVE, item: '17' },
      { ...APPROVE, fingerprint: 'XYZ' },
      { ...APPROVE, plan_id: '' },
      { ...APPROVE, extra: 1 },
      { kind: 'switch', setting: 'Bad Name', value: 'x' },
      { kind: 'switch', setting: 'synthetic_switch' },
      { kind: 'remove_passkey', passkey: 'AAAA' },
      { kind: 'remove_passkey', passkey: 'passkeys/AAAA', item: 'M-1' },
      { kind: 'clear_incident', incident: 'Bad Name' },
      { kind: 'clear_incident', incident: 'synthetic_incident', setting: 'x' },
      { kind: 'rotate_platform_ops_key', key_id: '' },
      { kind: 'rotate_platform_ops_key', key_id: 'home_0123' },
      { kind: 'rotate_platform_ops_key', key_id: 'home_0123456789ab', passkey: 'passkeys/AAAA' },
      { kind: 'register_passkey', passkey: 'passkeys/AAAA' },
      { kind: 'quota_plan' },
      { kind: 'quota_plan', value: 'Paid Plan' },
      { kind: 'guard_clear', app: 'Mail Hero' },
      { kind: 'undo', change: '' },
      { kind: 'decide', item: 'M-17', decision: 'approve' },
      { kind: 'decide', item: '17', decision: 'close' },
      { kind: 'decide', item: 'M-17' },
      { kind: 'other' },
      { kind: 'toString' },
      null,
      [],
    ])
      expect(purposeKey(purpose), JSON.stringify(purpose)).toBeNull();
  });
});

/**
 * Fixed bytes made once outside this repository, not by test/passkey-authenticator.ts: a P-256 key from node:crypto
 * (its private half was not kept), the COSE key, authenticator data and attestationObject written by hand in hex, and
 * two DER signatures from node:crypto's sign('sha256', …) over the assertion, of 72 bytes (r and s each with a leading
 * zero) and 70 bytes (neither). They pin the byte layouts webauthn.ts reads against another implementation's.
 */
describe('a known-answer vector', () => {
  const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
  const text = (json: string) => Uint8Array.from(new TextEncoder().encode(json));
  const RP_ID = 'kat.example.org';
  const KAT_ORIGIN = `https://${RP_ID}`;
  const X = 'bf5f5f0ebde2aa56f3dfee6b6acbe18d44b6fecdb792c6c9a9a9521b89222c96';
  const Y = 'e80af444a253855ea86927dbbe452fb02e0d75ead4e57cfabb92528efe7b42cd';
  /** SHA-256 of RP_ID. */
  const RP_ID_HASH = '068013bf26881c6a77cce64993394d852dad28782e619d56ac03c296e6e55693';
  /** "kat-credential-1" */
  const CREDENTIAL_ID = '6b61742d63726564656e7469616c2d31';
  const COSE_KEY = `a5010203262001215820${X}225820${Y}`;
  // rpIdHash, flags UP|UV|AT, sign count 0, a zero AAGUID, the credential ID's length and ID, then the COSE key.
  const REGISTRATION_AUTH_DATA = `${RP_ID_HASH}45${'00'.repeat(4)}${'00'.repeat(16)}0010${CREDENTIAL_ID}${COSE_KEY}`;
  // {"fmt": "none", "attStmt": {}, "authData": h'…' (148 bytes)}: 178 bytes.
  const ATTESTATION_OBJECT = `a363666d74646e6f6e656761747453746d74a06861757468446174615894${REGISTRATION_AUTH_DATA}`;
  const REGISTRATION_CLIENT_DATA =
    '{"type":"webauthn.create","challenge":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8","origin":"https://kat.example.org","crossOrigin":false}';
  const ASSERTION_CLIENT_DATA =
    '{"type":"webauthn.get","challenge":"__79_Pv6-fj39vX08_Lx8O_u7ezr6uno5-bl5OPi4eA","origin":"https://kat.example.org","crossOrigin":false}';
  // rpIdHash, flags UP|UV, sign count 7.
  const ASSERTION_AUTH_DATA = `${RP_ID_HASH}0500000007`;
  const SIGNATURE_72 =
    '30460221008ae131644dea83dc5c609f076598819c49dd1d415a90110f71c68965aff27707022100cc36221879e5972c480342bca8ed83df611e1fab909991531ff2ba953d4d4dc2';
  const SIGNATURE_70 =
    '3044022061ec998eba19f253c18cee109ee82cfd88beca9babe89840a19ba05a65143c6a0220423a665c62e9cfb8d3d07dff28a101486eee312368e0565f59a6b7bb3d701355';

  it('reads the registration: its client data, the key and the sign count', async () => {
    expect(bytes(ATTESTATION_OBJECT)).toHaveLength(178);
    expect(readClientData(text(REGISTRATION_CLIENT_DATA), 'webauthn.create', KAT_ORIGIN)).toEqual({
      ok: true,
      challenge: Uint8Array.from({ length: 32 }, (_, index) => index),
    });
    expect(await readAttestation(bytes(ATTESTATION_OBJECT), bytes(CREDENTIAL_ID), RP_ID)).toEqual({
      ok: true,
      publicKey: bytes(`04${X}${Y}`),
      signCount: 0,
    });
    expect(await readAttestation(bytes(ATTESTATION_OBJECT), bytes(CREDENTIAL_ID), HOST)).toEqual({
      ok: false,
      code: 'rp_id_mismatch',
    });
  });

  it('verifies both DER signatures of the assertion and refuses a changed byte', async () => {
    const publicKey = bytes(`04${X}${Y}`);
    expect(readClientData(text(ASSERTION_CLIENT_DATA), 'webauthn.get', KAT_ORIGIN)).toEqual({
      ok: true,
      challenge: Uint8Array.from({ length: 32 }, (_, index) => 0xff - index),
    });
    const assertion = (signature: Uint8Array, authenticatorData = ASSERTION_AUTH_DATA) => ({
      authenticatorData: bytes(authenticatorData),
      clientDataJson: text(ASSERTION_CLIENT_DATA),
      signature,
    });
    for (const [hex, length] of [
      [SIGNATURE_72, 72],
      [SIGNATURE_70, 70],
    ] as const) {
      expect(bytes(hex)).toHaveLength(length);
      expect(await checkAssertion(assertion(bytes(hex)), publicKey, 0, RP_ID), hex).toEqual({ ok: true, signCount: 7 });
      const changed = bytes(hex);
      changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 0x01;
      expect(await checkAssertion(assertion(changed), publicKey, 0, RP_ID), hex).toEqual({
        ok: false,
        code: 'signature_invalid',
      });
    }
    // The signature does not cover another sign count; x and y swapped are off the curve; the stored count must grow.
    expect(
      await checkAssertion(assertion(bytes(SIGNATURE_72), `${RP_ID_HASH}0500000008`), publicKey, 0, RP_ID),
    ).toEqual({ ok: false, code: 'signature_invalid' });
    expect(await checkAssertion(assertion(bytes(SIGNATURE_72)), bytes(`04${Y}${X}`), 0, RP_ID)).toEqual({
      ok: false,
      code: 'key_unsupported',
    });
    expect(await checkAssertion(assertion(bytes(SIGNATURE_72)), publicKey, 7, RP_ID)).toEqual({
      ok: false,
      code: 'counter_regression',
    });
  });
});

describe('registration', () => {
  it('registers a passkey while the window is open and lists it', async () => {
    const { passkeys, rows } = store();
    expect(passkeys.status(NOW)).toEqual({
      name: 'passkeyStatus',
      registration_open_until: '2026-12-01T13:00:00.000Z',
      max_passkeys: MAX_PASSKEYS,
      passkeys: [],
      recovery: false,
    });
    const started = await passkeys.startRegistration(NOW);
    if (!started.ok) throw new Error(started.code);
    expect(started.options).toMatchObject({
      rp_id: HOST,
      user_handle: USER_HANDLE,
      timeout_ms: 120_000,
      exclude_credentials: [],
      expires_at: '2026-12-01T12:03:00.000Z',
    });
    expect(fromBase64Url(started.options.challenge, 32)).toHaveLength(32);
    // Only the challenge's hash is stored.
    expect(rows('passkey_challenges').map((row) => row['challenge_hash'])).not.toContain(started.options.challenge);
    const authenticator = await SyntheticAuthenticator.create();
    const finished = await passkeys.finishRegistration(
      { ...(await authenticator.register(started.options.challenge, ORIGIN, HOST)), label: 'laptop' },
      NOW + MINUTE,
    );
    expect(finished).toEqual({
      ok: true,
      passkey: {
        name: `passkeys/${authenticator.id}`,
        label: 'laptop',
        created_at: '2026-12-01T12:01:00.000Z',
        last_used_at: null,
      },
    });
    expect(rows('passkeys')).toEqual([
      expect.objectContaining({ credential_id: authenticator.id, sign_count: 0, label: 'laptop' }),
    ]);
    const next = await passkeys.startRegistration(NOW, await proofFrom(passkeys, authenticator, REGISTER));
    expect(next.ok && next.options.exclude_credentials).toEqual([authenticator.id]);
  });

  it('takes a registered passkey’s proof for every registration after the first, checked again when it finishes', async () => {
    const { passkeys } = store();
    // A challenge the first passkey's window opened without a proof ...
    const stale = await passkeys.startRegistration(NOW);
    if (!stale.ok) throw new Error(stale.code);
    const owner = await registered(passkeys);
    // ... no longer finishes once a passkey is registered in between.
    const late = await SyntheticAuthenticator.create();
    expect(
      await passkeys.finishRegistration(
        { ...(await late.register(stale.options.challenge, ORIGIN, HOST)), label: 'laptop' },
        NOW,
      ),
    ).toEqual({ ok: false, code: 'passkey_required' });
    expect(await passkeys.startRegistration(NOW)).toEqual({ ok: false, code: 'passkey_required' });
    // A proof for another purpose is spent and refused; an unusable one is unknown.
    const approval = await proofFrom(passkeys, owner, APPROVE);
    expect(await passkeys.startRegistration(NOW, approval)).toEqual({ ok: false, code: 'purpose_mismatch' });
    expect(await passkeys.startRegistration(NOW, 'not a proof')).toEqual({ ok: false, code: 'proof_unknown' });
    const proof = await proofFrom(passkeys, owner, REGISTER);
    const started = await passkeys.startRegistration(NOW, proof);
    if (!started.ok) throw new Error(started.code);
    // The proof opened one challenge only.
    expect(await passkeys.startRegistration(NOW, proof)).toEqual({ ok: false, code: 'proof_used' });
    expect(
      await passkeys.finishRegistration(
        { ...(await late.register(started.options.challenge, ORIGIN, HOST)), label: 'laptop' },
        NOW,
      ),
    ).toMatchObject({ ok: true, passkey: { label: 'laptop' } });
    expect(passkeys.status(NOW).passkeys).toHaveLength(2);
  });

  it('registers without a proof while the deployment’s recovery is on, and audits every registration', async () => {
    const audited: PasskeyAuditEvent[] = [];
    const audit = (event: PasskeyAuditEvent) => audited.push(event);
    const { storage } = passkeyStore();
    const normal = new Passkeys(storage, OPEN, { audit });
    await registered(normal);
    await registered(normal);
    const recovery = new Passkeys(storage, { ...OPEN, recovery: true }, { audit });
    expect(recovery.status(NOW).recovery).toBe(true);
    const started = await recovery.startRegistration(NOW);
    if (!started.ok) throw new Error(started.code);
    const authenticator = await SyntheticAuthenticator.create();
    expect(
      await recovery.finishRegistration(
        { ...(await authenticator.register(started.options.challenge, ORIGIN, HOST)), label: 'security_key' },
        NOW,
      ),
    ).toMatchObject({ ok: true });
    // A recovery challenge does not finish once the recovery is off again.
    const pending = await recovery.startRegistration(NOW);
    if (!pending.ok) throw new Error(pending.code);
    const other = await SyntheticAuthenticator.create();
    expect(
      await normal.finishRegistration(
        { ...(await other.register(pending.options.challenge, ORIGIN, HOST)), label: 'phone' },
        NOW,
      ),
    ).toEqual({ ok: false, code: 'passkey_required' });
    expect(audited.filter((event) => event.op === 'passkey_registered')).toEqual([
      { op: 'passkey_registered', item: null, params: { label: 'phone', how: 'first' } },
      { op: 'passkey_registered', item: null, params: { label: 'phone', how: 'proof' } },
      { op: 'passkey_registered', item: null, params: { label: 'security_key', how: 'recovery' } },
    ]);
  });

  it('refuses outside the window, without a host, at the cap and twice for one credential', async () => {
    const closed = store({ host: HOST, registrationUntil: null }).passkeys;
    expect(await closed.startRegistration(NOW)).toEqual({ ok: false, code: 'registration_closed' });
    expect(closed.status(NOW).registration_open_until).toBeNull();
    const ended = store({ host: HOST, registrationUntil: NOW }).passkeys;
    expect(await ended.startRegistration(NOW)).toEqual({ ok: false, code: 'registration_closed' });
    expect(await store({ host: null, registrationUntil: NOW + MINUTE }).passkeys.startRegistration(NOW)).toEqual({
      ok: false,
      code: 'not_configured',
    });

    // A challenge from an open window cannot finish after it closed.
    const { storage } = passkeyStore();
    const open = new Passkeys(storage, OPEN);
    const started = await open.startRegistration(NOW);
    if (!started.ok) throw new Error(started.code);
    const late = new Passkeys(storage, { host: HOST, registrationUntil: NOW + MINUTE });
    const authenticator = await SyntheticAuthenticator.create();
    expect(
      await late.finishRegistration(
        { ...(await authenticator.register(started.options.challenge, ORIGIN, HOST)), label: 'phone' },
        NOW + MINUTE,
      ),
    ).toEqual({ ok: false, code: 'registration_closed' });

    const { passkeys } = store();
    const first = await registered(passkeys);
    for (let i = 1; i < MAX_PASSKEYS; i++) await registered(passkeys);
    expect(await passkeys.startRegistration(NOW)).toEqual({ ok: false, code: 'passkey_limit' });
    // No proof for a registration that could not start is asked for.
    expect(await passkeys.startAssertion(REGISTER, NOW)).toEqual({ ok: false, code: 'purpose_closed' });
    expect(passkeys.status(NOW).passkeys).toHaveLength(MAX_PASSKEYS);

    const again = store().passkeys;
    await registeredAs(again, first);
    const challenge = await again.startRegistration(NOW, await proofFrom(again, first, REGISTER));
    if (!challenge.ok) throw new Error(challenge.code);
    expect(
      await again.finishRegistration(
        { ...(await first.register(challenge.options.challenge, ORIGIN, HOST)), label: 'phone' },
        NOW,
      ),
    ).toEqual({ ok: false, code: 'passkey_exists' });
  });

  it('refuses each defect of the attestation, and spends the challenge on the first attempt', async () => {
    const authenticator = await SyntheticAuthenticator.create();
    const attempt = async (make: (challenge: string) => Promise<Registration>, label = 'phone') => {
      const { passkeys } = store();
      const started = await passkeys.startRegistration(NOW);
      if (!started.ok) throw new Error(started.code);
      const result = await passkeys.finishRegistration({ ...(await make(started.options.challenge)), label }, NOW);
      return { code: result.ok ? 'ok' : result.code, passkeys, challenge: started.options.challenge };
    };
    const cases: [string, (challenge: string) => Promise<Registration>][] = [
      ['origin_mismatch', (c) => authenticator.register(c, 'https://evil.example.com', HOST)],
      ['client_data_type', (c) => authenticator.register(c, ORIGIN, HOST, { type: 'webauthn.get' })],
      ['rp_id_mismatch', (c) => authenticator.register(c, ORIGIN, 'evil.example.com')],
      ['user_not_present', (c) => authenticator.register(c, ORIGIN, HOST, { flags: FLAGS.UV | FLAGS.AT })],
      ['user_not_verified', (c) => authenticator.register(c, ORIGIN, HOST, { flags: FLAGS.UP | FLAGS.AT })],
      ['malformed', (c) => authenticator.register(c, ORIGIN, HOST, { flags: FLAGS.UP | FLAGS.UV })],
      ['attestation_unsupported', (c) => authenticator.register(c, ORIGIN, HOST, { fmt: 'packed' })],
      ['malformed', (c) => authenticator.register(c, ORIGIN, HOST, { attStmt: new Map([['sig', new Uint8Array(8)]]) })],
      ['key_unsupported', (c) => authenticator.register(c, ORIGIN, HOST, { alg: -8 })],
      [
        'credential_mismatch',
        (c) => authenticator.register(c, ORIGIN, HOST, { attestedId: new Uint8Array(32).fill(1) }),
      ],
      ['challenge_unknown', () => authenticator.register(toBase64Url(new Uint8Array(32)), ORIGIN, HOST)],
    ];
    for (const [expected, make] of cases) expect((await attempt(make)).code, expected).toBe(expected);
    expect((await attempt((c) => authenticator.register(c, ORIGIN, HOST), 'my phone')).code).toBe('label_invalid');

    // A failed attempt spends the challenge: the correct registration after it is a replay.
    const failed = await attempt((c) => authenticator.register(c, ORIGIN, 'evil.example.com'));
    const retry = await failed.passkeys.finishRegistration(
      { ...(await authenticator.register(failed.challenge, ORIGIN, HOST)), label: 'phone' },
      NOW,
    );
    expect(retry).toEqual({ ok: false, code: 'challenge_used' });
  });

  it('refuses oversized and malformed fields before decoding them', async () => {
    const { passkeys } = store();
    const authenticator = await SyntheticAuthenticator.create();
    const started = await passkeys.startRegistration(NOW);
    if (!started.ok) throw new Error(started.code);
    const good = await authenticator.register(started.options.challenge, ORIGIN, HOST);
    const code = async (fields: Partial<Registration>) => {
      const result = await passkeys.finishRegistration({ ...good, ...fields, label: 'phone' }, NOW);
      return result.ok ? 'ok' : result.code;
    };
    expect(await code({ attestation_object: 'A'.repeat(2000) })).toBe('input_too_large');
    expect(await code({ client_data_json: 'A'.repeat(1400) })).toBe('input_too_large');
    expect(await code({ credential_id: 'A'.repeat(400) })).toBe('input_too_large');
    expect(await code({ credential_id: 'not base64url!' })).toBe('malformed');
    // None of them spent the challenge: they were refused before it was read.
    expect(await code({})).toBe('ok');
  });

  it('refuses an expired challenge and one of the other ceremony', async () => {
    const { passkeys } = store();
    const authenticator = await SyntheticAuthenticator.create();
    const started = await passkeys.startRegistration(NOW);
    if (!started.ok) throw new Error(started.code);
    const late = await passkeys.finishRegistration(
      { ...(await authenticator.register(started.options.challenge, ORIGIN, HOST)), label: 'phone' },
      NOW + CHALLENGE_TTL_MS,
    );
    expect(late).toEqual({ ok: false, code: 'challenge_expired' });
    const owner = await registered(passkeys);
    const assertion = await challengeFor(passkeys);
    const foreign = await passkeys.finishRegistration(
      { ...(await owner.register(assertion, ORIGIN, HOST)), label: 'phone' },
      NOW,
    );
    expect(foreign).toEqual({ ok: false, code: 'challenge_unknown' });
  });
});

describe('assertion and proof', () => {
  it('verifies an assertion bound to a purpose and answers a single-use proof the guardrails consume', async () => {
    const { passkeys, rows } = store();
    const authenticator = await registered(passkeys);
    const started = await passkeys.startAssertion(APPROVE, NOW);
    if (!started.ok) throw new Error(started.code);
    expect(started.options).toMatchObject({
      rp_id: HOST,
      allow_credentials: [authenticator.id],
      expires_at: '2026-12-01T12:03:00.000Z',
    });
    const verified = await passkeys.verifyAssertion(
      await authenticator.assert(started.options.challenge, ORIGIN, HOST),
      NOW + MINUTE,
    );
    if (!verified.ok) throw new Error(verified.code);
    expect(verified.proof).toMatchObject({ purpose: APPROVE, expires_at: '2026-12-01T12:03:00.000Z' });
    expect(rows('passkeys')[0]).toMatchObject({ sign_count: 1, last_used_at: NOW + MINUTE });
    const hash = await hashProof(verified.proof.proof);
    if (hash === null) throw new Error('unhashable proof');
    // Only its hash is stored.
    expect(JSON.stringify(rows('passkey_challenges'))).not.toContain(verified.proof.proof);
    expect(passkeys.consumeProof(hash, APPROVE, NOW + MINUTE)).toBe('ok');
    expect(passkeys.consumeProof(hash, APPROVE, NOW + MINUTE)).toBe('proof_used');
    expect(await hashProof('not a proof')).toBeNull();
    expect(passkeys.consumeProof('0'.repeat(64), APPROVE, NOW)).toBe('proof_unknown');
  });

  it('answers each kind of purpose with its proof, as asked', async () => {
    const { passkeys } = store();
    const authenticator = await registered(passkeys);
    const spare = await registered(passkeys);
    for (const purpose of [
      APPROVE,
      { ...APPROVE, kind: 'home_op' as const },
      { kind: 'switch' as const, setting: 'synthetic_switch', value: 'synthetic_level' },
      { kind: 'remove_passkey' as const, passkey: `passkeys/${spare.id}` },
      { kind: 'clear_incident' as const, incident: 'synthetic_incident' },
      { kind: 'rotate_platform_ops_key' as const, key_id: 'home_0123456789ab' },
      REGISTER,
      { kind: 'quota_plan' as const, value: 'paid' },
      { kind: 'guard_clear' as const, app: 'mail-hero' },
      { kind: 'undo' as const, change: 'op-synthetic-1' },
      { kind: 'decide' as const, item: 'M-17', decision: 'close' as const },
    ]) {
      const verified = await passkeys.verifyAssertion(
        await authenticator.assert(await challengeFor(passkeys, purpose), ORIGIN, HOST),
        NOW,
      );
      if (!verified.ok) throw new Error(verified.code);
      expect(verified.proof.purpose).toEqual(purpose);
      expect(await passkeys.verifyProof(verified.proof.proof, purpose, NOW)).toBe('ok');
    }
  });

  it('refuses a proof for another purpose (spending it) and an expired one', async () => {
    const { passkeys } = store();
    const authenticator = await registered(passkeys);
    const proofOf = async (purpose: PasskeyPurpose) => {
      const verified = await passkeys.verifyAssertion(
        await authenticator.assert(await challengeFor(passkeys, purpose), ORIGIN, HOST),
        NOW,
      );
      if (!verified.ok) throw new Error(verified.code);
      return verified.proof.proof;
    };
    for (const other of [
      { ...APPROVE, fingerprint: 'abcdef0123456780' },
      { ...APPROVE, plan_id: 'plan-synthetic-2' },
      { ...APPROVE, item: 'M-18' },
      { ...APPROVE, kind: 'home_op' as const },
      { kind: 'switch' as const, setting: 'synthetic_switch', value: 'synthetic_level' },
      { kind: 'clear_incident' as const, incident: 'synthetic_incident' },
    ]) {
      const proof = await proofOf(APPROVE);
      expect(await passkeys.verifyProof(proof, other, NOW), JSON.stringify(other)).toBe('purpose_mismatch');
      expect(await passkeys.verifyProof(proof, APPROVE, NOW)).toBe('proof_used');
    }
    const late = await proofOf(APPROVE);
    expect(await passkeys.verifyProof(late, APPROVE, NOW + PROOF_TTL_MS)).toBe('proof_expired');
  });

  it('refuses each defect of an assertion, spending its challenge', async () => {
    const { passkeys } = store();
    const authenticator = await registered(passkeys);
    const stranger = await SyntheticAuthenticator.create();
    const code = async (make: (challenge: string) => Promise<AssertionInput>) => {
      const challenge = await challengeFor(passkeys);
      const result = await passkeys.verifyAssertion(await make(challenge), NOW);
      const replay = await passkeys.verifyAssertion(await authenticator.assert(challenge, ORIGIN, HOST), NOW);
      expect(replay).toEqual({ ok: false, code: 'challenge_used' });
      return result.ok ? 'ok' : result.code;
    };
    expect(await code((c) => authenticator.assert(c, 'https://evil.example.com', HOST))).toBe('origin_mismatch');
    expect(await code((c) => authenticator.assert(c, ORIGIN, 'evil.example.com'))).toBe('rp_id_mismatch');
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { flags: FLAGS.UV }))).toBe('user_not_present');
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { flags: FLAGS.UP }))).toBe('user_not_verified');
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { tamper: true }))).toBe('signature_invalid');
    expect(await code((c) => stranger.assert(c, ORIGIN, HOST))).toBe('passkey_unknown');
    expect(
      await code((c) =>
        authenticator.assert(c, ORIGIN, HOST, { userHandle: toBase64Url(new TextEncoder().encode('someone')) }),
      ),
    ).toBe('passkey_unknown');
    expect(
      await code(async (c) => ({ ...(await stranger.assert(c, ORIGIN, HOST)), credential_id: authenticator.id })),
    ).toBe('signature_invalid');
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { flags: FLAGS.UP | FLAGS.UV | FLAGS.AT }))).toBe(
      'malformed',
    );
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { type: 'webauthn.create' }))).toBe(
      'client_data_type',
    );
    expect(await code((c) => authenticator.assert(c, ORIGIN, HOST, { crossOrigin: true }))).toBe('cross_origin');
    expect(
      await code(async (c) => ({
        ...(await authenticator.assert(c, ORIGIN, HOST)),
        signature: toBase64Url(new Uint8Array(70)),
      })),
    ).toBe('signature_invalid');
  });

  it('refuses a sign count that does not grow', async () => {
    const { passkeys } = store();
    const authenticator = await registered(passkeys);
    const code = async (signCount: number) => {
      const result = await passkeys.verifyAssertion(
        await authenticator.assert(await challengeFor(passkeys), ORIGIN, HOST, { signCount }),
        NOW,
      );
      return result.ok ? 'ok' : result.code;
    };
    expect(await code(5)).toBe('ok');
    expect(await code(5)).toBe('counter_regression');
    expect(await code(3)).toBe('counter_regression');
    expect(await code(0)).toBe('counter_regression');
    expect(await code(6)).toBe('ok');
  });

  it('accepts a passkey that always reports 0, as synced passkeys do', async () => {
    const { passkeys } = store();
    const authenticator = await registered(passkeys);
    for (let i = 0; i < 2; i++) {
      const verified = await passkeys.verifyAssertion(
        await authenticator.assert(await challengeFor(passkeys), ORIGIN, HOST, { signCount: 0 }),
        NOW,
      );
      expect(verified.ok).toBe(true);
    }
  });

  it('refuses an expired challenge, a registration challenge, oversized fields, no passkey and a bad purpose', async () => {
    const { passkeys } = store();
    expect(await passkeys.startAssertion(APPROVE, NOW)).toEqual({ ok: false, code: 'no_passkeys' });
    const authenticator = await registered(passkeys);
    expect(await passkeys.startAssertion({ ...APPROVE, item: 'X-1' }, NOW)).toEqual({
      ok: false,
      code: 'purpose_invalid',
    });
    const challenge = await challengeFor(passkeys);
    expect(
      await passkeys.verifyAssertion(await authenticator.assert(challenge, ORIGIN, HOST), NOW + CHALLENGE_TTL_MS),
    ).toEqual({ ok: false, code: 'challenge_expired' });
    const registration = await passkeys.startRegistration(NOW, await proofFrom(passkeys, authenticator, REGISTER));
    if (!registration.ok) throw new Error(registration.code);
    expect(
      await passkeys.verifyAssertion(await authenticator.assert(registration.options.challenge, ORIGIN, HOST), NOW),
    ).toEqual({ ok: false, code: 'challenge_unknown' });
    const good = await authenticator.assert(await challengeFor(passkeys), ORIGIN, HOST);
    for (const fields of [
      { signature: 'A'.repeat(100) },
      { authenticator_data: 'A'.repeat(400) },
      { user_handle: 'A'.repeat(90) },
      { client_data_json: 'A'.repeat(1400) },
    ]) {
      expect(await passkeys.verifyAssertion({ ...good, ...fields }, NOW), JSON.stringify(Object.keys(fields))).toEqual({
        ok: false,
        code: 'input_too_large',
      });
    }
    // None of them spent the challenge: they were refused before it was read.
    expect(await passkeys.verifyAssertion(good, NOW)).toMatchObject({ ok: true });
  });

  it('starts no assertion for a purpose its action cannot take now', async () => {
    const asked: PasskeyPurpose[] = [];
    const actionable = (purpose: PasskeyPurpose) => {
      asked.push(purpose);
      return purpose.kind !== 'undo';
    };
    const { storage } = passkeyStore();
    const passkeys = new Passkeys(storage, OPEN, { actionable });
    const authenticator = await registered(passkeys);
    const only = { kind: 'remove_passkey' as const, passkey: `passkeys/${authenticator.id}` };
    expect(await passkeys.startAssertion(only, NOW)).toEqual({ ok: false, code: 'last_passkey' });
    expect(await passkeys.startAssertion({ kind: 'remove_passkey', passkey: 'passkeys/AAAA' }, NOW)).toEqual({
      ok: false,
      code: 'purpose_closed',
    });
    expect(await passkeys.startAssertion({ kind: 'undo', change: 'op-synthetic-1' }, NOW)).toEqual({
      ok: false,
      code: 'purpose_closed',
    });
    expect((await passkeys.startAssertion(APPROVE, NOW)).ok).toBe(true);
    // The passkeys' own purposes are theirs to judge; the hook judges the others.
    expect(asked).toEqual([{ kind: 'undo', change: 'op-synthetic-1' }, APPROVE]);
    // Another passkey's registration: only in the window, and only while it takes a proof.
    expect((await passkeys.startAssertion(REGISTER, NOW)).ok).toBe(true);
    expect(await passkeys.startAssertion(REGISTER, OPEN.registrationUntil ?? 0)).toEqual({
      ok: false,
      code: 'purpose_closed',
    });
    const recovery = new Passkeys(storage, { ...OPEN, recovery: true });
    expect(await recovery.startAssertion(REGISTER, NOW)).toEqual({ ok: false, code: 'purpose_closed' });
  });

  it('audits each proof: the purpose’s kind, its item and fields, and the label of the passkey that answered', async () => {
    const audited: PasskeyAuditEvent[] = [];
    const { storage } = passkeyStore();
    const passkeys = new Passkeys(storage, OPEN, { audit: (event) => audited.push(event) });
    const authenticator = await registered(passkeys);
    const spare = await registered(passkeys);
    audited.length = 0;
    await proofFrom(passkeys, authenticator, APPROVE);
    await proofFrom(passkeys, spare, { kind: 'decide', item: 'M-17', decision: 'close' });
    await proofFrom(passkeys, authenticator, { kind: 'remove_passkey', passkey: `passkeys/${spare.id}` });
    await proofFrom(passkeys, authenticator, { kind: 'quota_plan', value: 'paid' });
    expect(audited).toEqual([
      {
        op: 'passkey_proof',
        item: 17,
        params: { purpose: 'approve', label: 'phone', plan_id: 'plan-synthetic-1', fingerprint: 'abcdef0123456789' },
      },
      { op: 'passkey_proof', item: 17, params: { purpose: 'decide', label: 'phone', decision: 'close' } },
      { op: 'passkey_proof', item: null, params: { purpose: 'remove_passkey', label: 'phone', removes: 'phone' } },
      { op: 'passkey_proof', item: null, params: { purpose: 'quota_plan', label: 'phone', value: 'paid' } },
    ]);
    // A refused assertion audits nothing.
    const challenge = await challengeFor(passkeys);
    await passkeys.verifyAssertion(await authenticator.assert(challenge, ORIGIN, HOST, { tamper: true }), NOW);
    expect(audited).toHaveLength(4);
  });

  it('keeps at most MAX_CHALLENGES challenges, dropping the oldest, and prunes expired ones', async () => {
    const { passkeys, rows } = store();
    const authenticator = await registered(passkeys);
    const first = await challengeFor(passkeys, APPROVE, NOW);
    for (let i = 1; i <= MAX_CHALLENGES; i++) await challengeFor(passkeys, APPROVE, NOW + i);
    expect(rows('passkey_challenges')).toHaveLength(MAX_CHALLENGES);
    expect(await passkeys.verifyAssertion(await authenticator.assert(first, ORIGIN, HOST), NOW + 10)).toEqual({
      ok: false,
      code: 'challenge_unknown',
    });
    await challengeFor(passkeys, APPROVE, NOW + CHALLENGE_TTL_MS + 100);
    expect(rows('passkey_challenges')).toHaveLength(1);
  });
});

describe('removal', () => {
  it('takes a proof for that removal, window or not, and never removes the last passkey', async () => {
    const audited: PasskeyAuditEvent[] = [];
    const { storage } = passkeyStore();
    const open = new Passkeys(storage, OPEN, { audit: (event) => audited.push(event) });
    const authenticator = await registered(open);
    const name = `passkeys/${authenticator.id}`;
    // The only passkey stays, with a proof or without, while the window is open too.
    expect(await open.remove(name, '', NOW)).toEqual({ ok: false, code: 'last_passkey' });
    const spare = await registered(open);
    const closed = new Passkeys(
      storage,
      { host: HOST, registrationUntil: null },
      { audit: (event) => audited.push(event) },
    );
    expect(await open.remove(name, '', NOW)).toEqual({ ok: false, code: 'passkey_required' });
    expect(await closed.remove(name, '', NOW)).toEqual({ ok: false, code: 'passkey_required' });
    expect(await closed.remove('passkeys/AAAA', '', NOW)).toEqual({ ok: false, code: 'passkey_unknown' });
    // A proof for another purpose, then the right one.
    const approval = await proofFrom(closed, authenticator, APPROVE);
    expect(await closed.remove(name, approval, NOW)).toEqual({ ok: false, code: 'purpose_mismatch' });
    const removal = await proofFrom(closed, spare, { kind: 'remove_passkey', passkey: name });
    expect(await closed.remove(name, 'not a proof', NOW)).toEqual({ ok: false, code: 'proof_unknown' });
    audited.length = 0;
    const removed = await closed.remove(name, removal, NOW);
    expect(removed.ok && removed.status.passkeys.map((passkey) => passkey.name)).toEqual([`passkeys/${spare.id}`]);
    expect(audited).toEqual([{ op: 'passkey_removed', item: null, params: { label: 'phone' } }]);
    // The proof is spent, and the remaining passkey is the last one.
    expect(await closed.remove(`passkeys/${spare.id}`, removal, NOW)).toEqual({ ok: false, code: 'last_passkey' });
    expect(await closed.startAssertion({ kind: 'remove_passkey', passkey: `passkeys/${spare.id}` }, NOW)).toEqual({
      ok: false,
      code: 'last_passkey',
    });
  });

  it('refuses a proof made before another removal left one passkey', async () => {
    const { passkeys } = store();
    const first = await registered(passkeys);
    const second = await registered(passkeys);
    const removeFirst = await proofFrom(passkeys, second, { kind: 'remove_passkey', passkey: `passkeys/${first.id}` });
    const removeSecond = await proofFrom(passkeys, first, { kind: 'remove_passkey', passkey: `passkeys/${second.id}` });
    expect(await passkeys.remove(`passkeys/${first.id}`, removeFirst, NOW)).toMatchObject({ ok: true });
    expect(await passkeys.remove(`passkeys/${second.id}`, removeSecond, NOW)).toEqual({
      ok: false,
      code: 'last_passkey',
    });
    expect(passkeys.status(NOW).passkeys).toHaveLength(1);
  });

  it('voids the unused proofs of a removed passkey', async () => {
    const { passkeys, rows } = store();
    const authenticator = await registered(passkeys);
    const spare = await registered(passkeys);
    const unused = await proofFrom(passkeys, authenticator, APPROVE);
    const removal = await proofFrom(passkeys, spare, {
      kind: 'remove_passkey',
      passkey: `passkeys/${authenticator.id}`,
    });
    expect(await passkeys.remove(`passkeys/${authenticator.id}`, removal, NOW)).toMatchObject({ ok: true });
    // Its spent proof (the one that registered the spare) stays as a record; the unused one is gone.
    expect(
      rows('passkey_challenges').filter(
        (row) => row['credential_id'] === authenticator.id && row['proof_used_at'] === null,
      ),
    ).toEqual([]);
    expect(await passkeys.verifyProof(unused, APPROVE, NOW)).toBe('proof_unknown');
  });
});

describe('the IDL', () => {
  it('bounds the lists by MAX_PASSKEYS and names the same labels', () => {
    for (const field of [
      PasskeyStatusSchema.field.passkeys,
      PasskeyCreationOptionsSchema.field.excludeCredentials,
      PasskeyRequestOptionsSchema.field.allowCredentials,
    ]) {
      expect(fieldRules(field).maxItems, field.name).toBe(MAX_PASSKEYS);
    }
    expect(fieldRules(FinishPasskeyRegistrationRequestSchema.field.label).allowed).toEqual([...PASSKEY_LABELS]);
  });
});

describe('HomeState’s schema and backup', () => {
  it('creates the passkey tables, and a backup leaves them out', () => {
    for (const statement of PASSKEY_SCHEMA) expect(SCHEMA).toContain(statement);
    expect(EXCLUDED_TABLES).toEqual(expect.arrayContaining([...PASSKEY_TABLES]));
  });
});

describe('PASSKEY_REGISTRATION_UNTIL', () => {
  it('reads the instant the registration window closes', () => {
    expect(passkeyRegistrationUntil({ PASSKEY_REGISTRATION_UNTIL: '2026-12-01T13:00:00Z' })).toBe(
      Date.UTC(2026, 11, 1, 13),
    );
    const env = { PUBLIC_HOST: 'Home.Example.com', PASSKEY_REGISTRATION_UNTIL: ' 2026-12-01T13:00:00Z ' };
    expect(passkeyConfig(publicHost(env), env)).toEqual({
      host: 'home.example.com',
      registrationUntil: Date.UTC(2026, 11, 1, 13),
      recovery: false,
    });
  });

  it('is no window when unset, closed or anything else, and no host without a plain domain', () => {
    expect(passkeyRegistrationUntil({})).toBeNull();
    for (const value of ['', 'closed', 'open', '2026-12-01', '2026-12-01T13:00:00+01:00', '1764594000000']) {
      expect(passkeyRegistrationUntil({ PASSKEY_REGISTRATION_UNTIL: value }), value).toBeNull();
    }
    expect(passkeyConfig(publicHost({ PUBLIC_HOST: 'https://home.example.com' }), {})).toEqual({
      host: null,
      registrationUntil: null,
      recovery: false,
    });
  });
});

describe('PASSKEY_RECOVERY', () => {
  it('is on for exactly `reset`, and off for anything else', () => {
    expect(passkeyRecovery({ PASSKEY_RECOVERY: 'reset' })).toBe(true);
    expect(passkeyRecovery({ PASSKEY_RECOVERY: ' reset ' })).toBe(true);
    expect(passkeyConfig('home.example.com', { PASSKEY_RECOVERY: 'reset' }).recovery).toBe(true);
    for (const value of [undefined, '', 'off', 'RESET', 'on', 'true'])
      expect(passkeyRecovery(value === undefined ? {} : { PASSKEY_RECOVERY: value }), String(value)).toBe(false);
  });
});
