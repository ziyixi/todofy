/**
 * The owner's passkeys in HomeState (docs/design.md "Passkeys"): what Home-only actions take instead of a plain Access
 * login, which an agent that operates the browser could also complete. webauthn.ts checks the ceremonies' bytes; this
 * file keeps the credentials, the challenges and the proofs, in two tables a backup leaves out (PASSKEY_TABLES).
 *
 * Registration. Only while the registration window is open: PASSKEY_REGISTRATION_UNTIL, a deployment variable holding
 * the instant the window closes (passkeyRegistrationUntil; closed by default, at most a day long). StartPasskeyRegistration issues a
 * challenge; FinishPasskeyRegistration takes the authenticator's attestation (fmt `none`, ES256, UP and UV) and stores
 * the credential: its ID, public key (an uncompressed P-256 point), sign count, label code and creation time. At most
 * MAX_PASSKEYS.
 *
 * Assertion. StartPasskeyAssertion issues a challenge bound to a purpose (PasskeyPurpose: an approval or a Home-only
 * operation of an item's plan option, by item, plan ID and fingerprint; a switch to a value; the clearing of one of the
 * guardrails' incidents; a passkey's removal).
 * VerifyPasskeyAssertion checks the authenticator's signature with a registered credential (UP, UV, a sign count that
 * never goes back) and answers a proof: 32 random bytes bound to the challenge's purpose, valid for PROOF_TTL_MS and
 * once. Whoever acts on the purpose consumes the proof (PasskeyProofs), so the action and its passkey are two requests
 * but one decision.
 *
 * Challenges and proofs are stored only as SHA-256 hashes, are single use (a challenge is spent by the first attempt
 * whose clientDataJSON names it, a refused one included, one from another origin too) and expire (CHALLENGE_TTL_MS,
 * PROOF_TTL_MS); at most MAX_CHALLENGES rows are kept. Removing a passkey takes a proof for that removal, or the
 * registration window, and voids the passkey's unused proofs.
 *
 * Nothing here logs: a refusal is a closed code (PasskeyRefusal, ProofRefusal), which api.ts answers as a reason with
 * the code in ErrorInfo's metadata.
 */
import { isCode, isId, parseItemId } from './items/schema.ts';
import { iso, isoOrNull, MINUTE_MS, parseTimestamp } from './time.ts';
import {
  CHALLENGE_BYTES,
  checkAssertion,
  fromBase64Url,
  MAX_ATTESTATION_OBJECT_BYTES,
  MAX_AUTHENTICATOR_DATA_BYTES,
  MAX_CLIENT_DATA_BYTES,
  MAX_CREDENTIAL_ID_BYTES,
  MAX_SIGNATURE_BYTES,
  MAX_USER_HANDLE_BYTES,
  PUBLIC_KEY_BYTES,
  readAttestation,
  readClientData,
  sha256,
  toBase64Url,
  type WebAuthnRefusal,
} from './webauthn.ts';

/** The tables of this file: a backup leaves them out (backup.ts EXCLUDED_TABLES), so they never make a store non-empty. */
export const PASSKEY_TABLES: readonly string[] = ['passkey_challenges', 'passkeys'];
/** Credentials kept: a phone, a computer, a security key and a spare (dashboard.ui.v1 PasskeyStatus.passkeys max_items). */
export const MAX_PASSKEYS = 4;
/** Challenges (with their proofs) kept; issuing another drops the oldest. */
export const MAX_CHALLENGES = 8;
export const CHALLENGE_TTL_MS = 3 * MINUTE_MS;
export const PROOF_TTL_MS = 2 * MINUTE_MS;
/** What the browser's ceremony may take (the `timeout` option), well inside the challenge's life. */
export const CEREMONY_TIMEOUT_MS = 2 * MINUTE_MS;
/** The owner's label of a passkey: a code the page names, never free text (dashboard.ui.v1 Passkey.label). */
export const PASSKEY_LABELS = ['phone', 'tablet', 'laptop', 'desktop', 'security_key', 'other'] as const;
export type PasskeyLabel = (typeof PASSKEY_LABELS)[number];
/**
 * WebAuthn's user handle for the one owner: fixed and not personal (WebAuthn says it must not be); the page names the
 * user `home`. An authenticator keeps one discoverable credential per RP and handle, and excludeCredentials keeps it
 * from registering twice.
 */
export const USER_HANDLE = toBase64Url(new TextEncoder().encode('home-owner'));
const REGISTER = '["register"]';
const PASSKEY_NAME = /^passkeys\/([A-Za-z0-9_-]{2,340})$/;
const FINGERPRINT = /^[0-9a-f]{16,64}$/; // as items/schema.ts checks a plan option's
const PROOF = /^[A-Za-z0-9_-]{43}$/;
const PLATFORM_OPS_KEY_ID = /^home_[0-9a-f]{12}$/; // as platform-ops-key.ts keyIdOf makes one

export const PASSKEY_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS passkeys (
    credential_id TEXT PRIMARY KEY CHECK (length(credential_id) BETWEEN 2 AND 340),
    public_key TEXT NOT NULL CHECK (length(public_key) = 87),
    sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
    label TEXT NOT NULL CHECK (length(label) <= 16),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
  // One row per challenge: issued, spent by the ceremony that names it (used_at) and, after a verified assertion, its
  // proof (proof_hash) until that is consumed (proof_used_at). Hashes are hex SHA-256 of the random bytes.
  `CREATE TABLE IF NOT EXISTS passkey_challenges (
    challenge_hash TEXT PRIMARY KEY,
    ceremony TEXT NOT NULL CHECK (ceremony IN ('register', 'assert')),
    purpose TEXT NOT NULL CHECK (length(purpose) <= 512),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    credential_id TEXT,
    proof_hash TEXT UNIQUE,
    proof_expires_at INTEGER,
    proof_used_at INTEGER
  )`,
];

/**
 * What a passkey's assertion is for: what the action that consumes its proof acts on. The wire JSON of
 * dashboard.ui.v1's PasskeyPurpose.
 */
export type PasskeyPurpose =
  /** An approval of an item's plan option on Home, or a Home-only operation of it: the item, the option's plan ID and fingerprint. */
  | {
      readonly kind: 'approve' | 'home_op';
      readonly item: string;
      readonly plan_id: string;
      readonly fingerprint: string;
    }
  /** A switch (the agent mode, the MCP command switch) to a value. */
  | { readonly kind: 'switch'; readonly setting: string; readonly value: string }
  /** The clearing of one of the guardrails' incidents (guardrails/switches.ts IncidentName). */
  | { readonly kind: 'clear_incident'; readonly incident: string }
  /** The removal of a passkey (`passkeys/<credential ID>`). */
  | { readonly kind: 'remove_passkey'; readonly passkey: string }
  /** A new VPS operations signing key in place of the one with this id (platform-ops-key.ts). */
  | { readonly kind: 'rotate_platform_ops_key'; readonly key_id: string };

export type PasskeyRefusal =
  | WebAuthnRefusal
  /** PUBLIC_HOST is not a plain domain: there is no origin or RP ID to check. */
  | 'not_configured'
  | 'registration_closed'
  | 'passkey_limit'
  | 'passkey_exists'
  /** An assertion while no passkey is registered. */
  | 'no_passkeys'
  /** A credential (or user handle) that is not a registered passkey. */
  | 'passkey_unknown'
  | 'challenge_unknown'
  | 'challenge_expired'
  | 'challenge_used'
  | 'purpose_invalid'
  | 'label_invalid'
  /** A removal outside the registration window without a proof. */
  | 'passkey_required';
export type ProofRefusal = 'proof_unknown' | 'proof_expired' | 'proof_used' | 'purpose_mismatch';
export type ProofCheck = 'ok' | ProofRefusal;
export type PasskeyOutcome<T extends object> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly code: PasskeyRefusal | ProofRefusal };

/**
 * The check of the owner's passkey by an action on Home that needs it (guardrails/gate.ts: Home's approvals, a switch
 * raised, an incident cleared; platform-ops-key.ts: a new VPS signing key): it takes the proof from its request, hashes
 * it before its transaction (hashProof: WebCrypto is asynchronous) and,
 * inside the transaction, calls consumeProof with the purpose built from what the action acts on, never from the proof.
 * `ok`, or a ProofRefusal it answers as its own refusal. A proof is spent by its first check, a mismatched one too.
 */
export interface PasskeyProofs {
  consumeProof(hash: string, purpose: PasskeyPurpose, now: number): ProofCheck;
}

/** How Home's deployment configures passkeys (passkeyConfig): its host, and when the registration window closes. */
export interface PasskeyConfig {
  /** PUBLIC_HOST: the RP ID, and `https://<host>` the only origin. Null when it is not a plain domain. */
  readonly host: string | null;
  /** The instant the registration window closes (ms), or null when there is none. */
  readonly registrationUntil: number | null;
}

/** The deployment variable the window comes from (env.ts Env). */
export interface PasskeyVars {
  readonly PASSKEY_REGISTRATION_UNTIL?: string;
}

/**
 * PASSKEY_REGISTRATION_UNTIL as epoch milliseconds: the instant the passkey registration window closes, an RFC 3339
 * UTC timestamp. `closed`, unset, empty or anything else: null, no window. deploy/deploy-vars.mjs sends `closed` or an
 * instant at most PASSKEY_WINDOW_MAX_HOURS after the deploy, so a window is never open for long.
 */
export function passkeyRegistrationUntil(env: PasskeyVars): number | null {
  return parseTimestamp((env.PASSKEY_REGISTRATION_UNTIL ?? '').trim());
}

/**
 * What the passkeys take from the deployment: Home's host, as config.ts publicHost reads it (the CSRF Origin's host
 * too), and the registration window. The caller passes the host because config.ts sits in HomeState's import cycle.
 */
export function passkeyConfig(host: string | null, env: PasskeyVars): PasskeyConfig {
  return { host, registrationUntil: passkeyRegistrationUntil(env) };
}

/** The wire JSON of dashboard.ui.v1's Passkey, PasskeyStatus and the ceremonies' answers. */
export interface PasskeyView {
  readonly name: string;
  readonly label: PasskeyLabel;
  readonly created_at: string;
  readonly last_used_at: string | null;
}
export interface PasskeyStatusView {
  readonly name: 'passkeyStatus';
  readonly registration_open_until: string | null;
  readonly max_passkeys: number;
  readonly passkeys: PasskeyView[];
}
export interface CreationOptions {
  readonly challenge: string;
  readonly rp_id: string;
  readonly user_handle: string;
  readonly timeout_ms: number;
  readonly exclude_credentials: string[];
  readonly expires_at: string;
}
export interface RequestOptions {
  readonly challenge: string;
  readonly rp_id: string;
  readonly allow_credentials: string[];
  readonly timeout_ms: number;
  readonly expires_at: string;
}
export interface ProofView {
  readonly proof: string;
  readonly purpose: PasskeyPurpose;
  readonly expires_at: string;
}

/** FinishPasskeyRegistration's fields, base64url as the browser gives them (dashboard/web/src/lib/passkey.ts). */
export interface RegistrationInput {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly attestation_object: string;
  readonly label: string;
}
/** VerifyPasskeyAssertion's fields, base64url; `user_handle` empty when the authenticator gave none. */
export interface AssertionInput {
  readonly credential_id: string;
  readonly client_data_json: string;
  readonly authenticator_data: string;
  readonly signature: string;
  readonly user_handle: string;
}

export type PasskeyStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

interface PasskeyRow extends Record<string, SqlStorageValue> {
  credential_id: string;
  public_key: string;
  sign_count: number;
  label: string;
  created_at: number;
  last_used_at: number | null;
}
interface ChallengeRow extends Record<string, SqlStorageValue> {
  challenge_hash: string;
  ceremony: string;
  purpose: string;
  expires_at: number;
  used_at: number | null;
  credential_id: string | null;
  proof_expires_at: number | null;
  proof_used_at: number | null;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const fail = (
  code: PasskeyRefusal | ProofRefusal,
): { readonly ok: false; readonly code: PasskeyRefusal | ProofRefusal } => ({ ok: false, code });

/**
 * The canonical text of a purpose, as its challenge stores it and a proof's consumer compares it; null when a field is
 * missing, extra or not of its format (an item `M-<n>`, a plan ID, a hex fingerprint, codes, a passkey's name, a key id).
 */
export function purposeKey(purpose: unknown): string | null {
  if (typeof purpose !== 'object' || purpose === null || Array.isArray(purpose)) return null;
  const fields = purpose as Record<string, unknown>;
  const exactly = (keys: readonly string[]): boolean =>
    Object.keys(fields).length === keys.length && keys.every((key) => Object.hasOwn(fields, key));
  switch (fields['kind']) {
    case 'approve':
    case 'home_op': {
      const { kind, item, plan_id: plan, fingerprint } = fields;
      if (
        !exactly(['kind', 'item', 'plan_id', 'fingerprint']) ||
        typeof item !== 'string' ||
        parseItemId(item) === null ||
        !isId(plan)
      )
        return null;
      return typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)
        ? JSON.stringify([kind, item, plan, fingerprint])
        : null;
    }
    case 'switch': {
      const { setting, value } = fields;
      return exactly(['kind', 'setting', 'value']) && isCode(setting) && isCode(value)
        ? JSON.stringify(['switch', setting, value])
        : null;
    }
    case 'clear_incident': {
      const { incident } = fields;
      return exactly(['kind', 'incident']) && isCode(incident) ? JSON.stringify(['clear_incident', incident]) : null;
    }
    case 'remove_passkey': {
      const { passkey } = fields;
      return exactly(['kind', 'passkey']) && typeof passkey === 'string' && PASSKEY_NAME.test(passkey)
        ? JSON.stringify(['remove_passkey', passkey])
        : null;
    }
    case 'rotate_platform_ops_key': {
      const { key_id: keyId } = fields;
      return exactly(['kind', 'key_id']) && typeof keyId === 'string' && PLATFORM_OPS_KEY_ID.test(keyId)
        ? JSON.stringify(['rotate_platform_ops_key', keyId])
        : null;
    }
    default:
      return null;
  }
}

/** The purpose a stored key names (purposeKey's inverse). */
function purposeOf(key: string): PasskeyPurpose {
  const [kind, a, b, c] = JSON.parse(key) as [string, string, string, string];
  if (kind === 'approve' || kind === 'home_op') return { kind, item: a, plan_id: b, fingerprint: c };
  if (kind === 'switch') return { kind, setting: a, value: b };
  if (kind === 'clear_incident') return { kind, incident: a };
  if (kind === 'rotate_platform_ops_key') return { kind, key_id: a };
  return { kind: 'remove_passkey', passkey: a };
}

/**
 * The hex SHA-256 of a proof as VerifyPasskeyAssertion answered it, or null when it cannot be one. Asynchronous
 * (WebCrypto), so an action hashes its proof before the transaction in which it calls consumeProof.
 */
export async function hashProof(proof: string): Promise<string | null> {
  const bytes = PROOF.test(proof) ? fromBase64Url(proof, CHALLENGE_BYTES) : null;
  return bytes?.length === CHALLENGE_BYTES ? hex(await sha256(bytes)) : null;
}

/** The credential ID of a passkey's name (`passkeys/<base64url>`), or null. */
export function credentialOf(name: string): string | null {
  return PASSKEY_NAME.exec(name)?.[1] ?? null;
}

/** Whether a sign count of an assertion goes back from the stored one (both 0 is a passkey without a counter). */
function regressed(count: number, stored: number): boolean {
  return (count !== 0 || stored !== 0) && count <= stored;
}

export class Passkeys implements PasskeyProofs {
  readonly #storage: PasskeyStorage;
  readonly #config: PasskeyConfig;

  constructor(storage: PasskeyStorage, config: PasskeyConfig) {
    this.#storage = storage;
    this.#config = config;
  }

  /** Whether the registration window is open at `now`. */
  registrationOpen(now: number): boolean {
    return this.#config.registrationUntil !== null && now < this.#config.registrationUntil;
  }

  /** GetPasskeyStatus: the registered passkeys, oldest first, and the window's end while it is open. */
  status(now: number): PasskeyStatusView {
    return {
      name: 'passkeyStatus',
      registration_open_until: this.registrationOpen(now) ? isoOrNull(this.#config.registrationUntil) : null,
      max_passkeys: MAX_PASSKEYS,
      passkeys: this.#rows().map(view),
    };
  }

  /** StartPasskeyRegistration: a challenge for a new credential, while the window is open and below the cap. */
  async startRegistration(now: number): Promise<PasskeyOutcome<{ readonly options: CreationOptions }>> {
    const host = this.#config.host;
    if (host === null) return fail('not_configured');
    if (!this.registrationOpen(now)) return fail('registration_closed');
    const rows = this.#rows();
    if (rows.length >= MAX_PASSKEYS) return fail('passkey_limit');
    const challenge = await this.#issue('register', REGISTER, now);
    return {
      ok: true,
      options: {
        challenge,
        rp_id: host,
        user_handle: USER_HANDLE,
        timeout_ms: CEREMONY_TIMEOUT_MS,
        exclude_credentials: rows.map((row) => row.credential_id),
        expires_at: iso(now + CHALLENGE_TTL_MS),
      },
    };
  }

  /**
   * FinishPasskeyRegistration: checks clientDataJSON, spends its challenge, checks the attestation, then stores the
   * credential (the window and the cap are checked again: the challenge may be older than a change of either).
   */
  async finishRegistration(
    input: RegistrationInput,
    now: number,
  ): Promise<PasskeyOutcome<{ readonly passkey: PasskeyView }>> {
    const host = this.#config.host;
    if (host === null) return fail('not_configured');
    if (!this.registrationOpen(now)) return fail('registration_closed');
    if (!(PASSKEY_LABELS as readonly string[]).includes(input.label)) return fail('label_invalid');
    const id = field(input.credential_id, MAX_CREDENTIAL_ID_BYTES);
    const clientData = field(input.client_data_json, MAX_CLIENT_DATA_BYTES);
    const attestation = field(input.attestation_object, MAX_ATTESTATION_OBJECT_BYTES);
    const bad = firstRefusal(id, clientData, attestation);
    if (bad !== null) return fail(bad);
    if (
      !(id instanceof Uint8Array) ||
      !(clientData instanceof Uint8Array) ||
      !(attestation instanceof Uint8Array) ||
      id.length < 2
    )
      return fail('malformed');
    const client = readClientData(clientData, 'webauthn.create', `https://${host}`);
    const spent = client.challenge === null ? null : await this.#spend(client.challenge, 'register', now);
    if (!client.ok) return fail(client.code);
    if (spent === null) return fail('malformed');
    if (spent.code !== null) return fail(spent.code);
    const attested = await readAttestation(attestation, id, host);
    if (!attested.ok) return attested;
    return this.#storage.transactionSync(() => {
      const rows = this.#rows();
      if (rows.some((row) => row.credential_id === input.credential_id)) return fail('passkey_exists');
      if (rows.length >= MAX_PASSKEYS) return fail('passkey_limit');
      const row: PasskeyRow = {
        credential_id: input.credential_id,
        public_key: toBase64Url(attested.publicKey),
        sign_count: attested.signCount,
        label: input.label,
        created_at: now,
        last_used_at: null,
      };
      this.#storage.sql.exec(
        'INSERT INTO passkeys (credential_id, public_key, sign_count, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, NULL)',
        row.credential_id,
        row.public_key,
        row.sign_count,
        row.label,
        row.created_at,
      );
      return { ok: true as const, passkey: view(row) };
    });
  }

  /** StartPasskeyAssertion: a challenge bound to `purpose`, for any registered passkey. */
  async startAssertion(purpose: unknown, now: number): Promise<PasskeyOutcome<{ readonly options: RequestOptions }>> {
    const host = this.#config.host;
    if (host === null) return fail('not_configured');
    const key = purposeKey(purpose);
    if (key === null) return fail('purpose_invalid');
    const rows = this.#rows();
    if (rows.length === 0) return fail('no_passkeys');
    const challenge = await this.#issue('assert', key, now);
    return {
      ok: true,
      options: {
        challenge,
        rp_id: host,
        allow_credentials: rows.map((row) => row.credential_id),
        timeout_ms: CEREMONY_TIMEOUT_MS,
        expires_at: iso(now + CHALLENGE_TTL_MS),
      },
    };
  }

  /**
   * VerifyPasskeyAssertion: checks clientDataJSON, spends its challenge, checks the signature of the registered
   * credential, then records its sign count and answers a proof for the challenge's purpose.
   */
  async verifyAssertion(input: AssertionInput, now: number): Promise<PasskeyOutcome<{ readonly proof: ProofView }>> {
    const host = this.#config.host;
    if (host === null) return fail('not_configured');
    const id = field(input.credential_id, MAX_CREDENTIAL_ID_BYTES);
    const clientData = field(input.client_data_json, MAX_CLIENT_DATA_BYTES);
    const authenticatorData = field(input.authenticator_data, MAX_AUTHENTICATOR_DATA_BYTES);
    const signature = field(input.signature, MAX_SIGNATURE_BYTES);
    const handle = field(input.user_handle, MAX_USER_HANDLE_BYTES);
    const bad = firstRefusal(id, clientData, authenticatorData, signature, handle);
    if (bad !== null) return fail(bad);
    if (
      !(clientData instanceof Uint8Array) ||
      !(authenticatorData instanceof Uint8Array) ||
      !(signature instanceof Uint8Array)
    )
      return fail('malformed');
    const client = readClientData(clientData, 'webauthn.get', `https://${host}`);
    const spent = client.challenge === null ? null : await this.#spend(client.challenge, 'assert', now);
    if (!client.ok) return fail(client.code);
    if (spent === null) return fail('malformed');
    if (spent.code !== null) return fail(spent.code);
    const row = this.#row(input.credential_id);
    if (row === null || (input.user_handle !== '' && input.user_handle !== USER_HANDLE)) return fail('passkey_unknown');
    const point = fromBase64Url(row.public_key, PUBLIC_KEY_BYTES);
    if (point === null) return fail('key_unsupported');
    const checked = await checkAssertion(
      { authenticatorData, clientDataJson: clientData, signature },
      point,
      row.sign_count,
      host,
    );
    if (!checked.ok) return checked;
    const proof = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
    const proofHash = hex(await sha256(proof));
    // Read again in the transaction that records the count: a removal or another assertion may have come in between.
    const recorded = this.#storage.transactionSync((): PasskeyRefusal | null => {
      const current = this.#row(row.credential_id);
      if (current === null) return 'passkey_unknown';
      if (regressed(checked.signCount, current.sign_count)) return 'counter_regression';
      this.#storage.sql.exec(
        'UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?',
        checked.signCount,
        now,
        row.credential_id,
      );
      this.#storage.sql.exec(
        'UPDATE passkey_challenges SET credential_id = ?, proof_hash = ?, proof_expires_at = ? WHERE challenge_hash = ?',
        row.credential_id,
        proofHash,
        now + PROOF_TTL_MS,
        spent.hash,
      );
      return null;
    });
    if (recorded !== null) return fail(recorded);
    return {
      ok: true,
      proof: { proof: toBase64Url(proof), purpose: purposeOf(spent.purpose), expires_at: iso(now + PROOF_TTL_MS) },
    };
  }

  /**
   * PasskeyProofs.consumeProof: whether the proof hashed `hash` (hashProof) was answered for exactly `purpose`, by a
   * passkey still registered, and is unexpired and unused. Synchronous, for the caller's transaction; any proof it finds
   * is spent, a mismatched one too.
   */
  consumeProof(hash: string, purpose: PasskeyPurpose, now: number): ProofCheck {
    const key = purposeKey(purpose);
    const row = this.#storage.sql
      .exec<ChallengeRow>('SELECT * FROM passkey_challenges WHERE proof_hash = ?', hash)
      .toArray()[0];
    if (row === undefined || row.credential_id === null || this.#row(row.credential_id) === null)
      return 'proof_unknown';
    if (row.proof_used_at !== null) return 'proof_used';
    if (row.proof_expires_at === null || row.proof_expires_at <= now) return 'proof_expired';
    this.#storage.sql.exec(
      'UPDATE passkey_challenges SET proof_used_at = ? WHERE challenge_hash = ?',
      now,
      row.challenge_hash,
    );
    return key !== null && row.purpose === key ? 'ok' : 'purpose_mismatch';
  }

  /** consumeProof for a caller outside a transaction: hashes the proof, then checks it in one. */
  async verifyProof(proof: string, purpose: PasskeyPurpose, now: number): Promise<ProofCheck> {
    const hash = await hashProof(proof);
    return hash === null ? 'proof_unknown' : this.#storage.transactionSync(() => this.consumeProof(hash, purpose, now));
  }

  /**
   * RemovePasskey: with a proof for this removal (by any registered passkey, the removed one included), or while the
   * registration window is open without one. Its unused proofs go with it.
   */
  async remove(
    name: string,
    proof: string,
    now: number,
  ): Promise<PasskeyOutcome<{ readonly status: PasskeyStatusView }>> {
    const id = credentialOf(name);
    if (id === null || this.#row(id) === null) return fail('passkey_unknown');
    const open = this.registrationOpen(now);
    if (!open && proof === '') return fail('passkey_required');
    const hash = open ? null : await hashProof(proof);
    const removed = this.#storage.transactionSync((): ProofCheck => {
      if (!open) {
        const checked =
          hash === null ? 'proof_unknown' : this.consumeProof(hash, { kind: 'remove_passkey', passkey: name }, now);
        if (checked !== 'ok') return checked;
      }
      this.#storage.sql.exec('DELETE FROM passkeys WHERE credential_id = ?', id);
      this.#storage.sql.exec('DELETE FROM passkey_challenges WHERE credential_id = ? AND proof_used_at IS NULL', id);
      return 'ok';
    });
    return removed === 'ok' ? { ok: true, status: this.status(now) } : fail(removed);
  }

  /** A new challenge of `ceremony` for `purpose`: its base64url; the table keeps its hash, within MAX_CHALLENGES rows. */
  async #issue(ceremony: 'register' | 'assert', purpose: string, now: number): Promise<string> {
    const challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
    const hash = hex(await sha256(challenge));
    this.#storage.transactionSync(() => {
      const sql = this.#storage.sql;
      sql.exec(
        'DELETE FROM passkey_challenges WHERE expires_at <= ? AND (proof_expires_at IS NULL OR proof_expires_at <= ?)',
        now,
        now,
      );
      sql.exec(
        `DELETE FROM passkey_challenges WHERE challenge_hash IN
        (SELECT challenge_hash FROM passkey_challenges ORDER BY issued_at DESC, challenge_hash LIMIT -1 OFFSET ?)`,
        MAX_CHALLENGES - 1,
      );
      sql.exec(
        'INSERT INTO passkey_challenges (challenge_hash, ceremony, purpose, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)',
        hash,
        ceremony,
        purpose,
        now,
        now + CHALLENGE_TTL_MS,
      );
    });
    return toBase64Url(challenge);
  }

  /** Spends the challenge clientDataJSON named, if it is a live one of `ceremony`: its hash and purpose, or why not. */
  async #spend(
    challenge: Uint8Array<ArrayBuffer>,
    ceremony: 'register' | 'assert',
    now: number,
  ): Promise<
    | { readonly code: null; readonly hash: string; readonly purpose: string }
    | { readonly code: 'challenge_unknown' | 'challenge_expired' | 'challenge_used' }
  > {
    const hash = hex(await sha256(challenge));
    return this.#storage.transactionSync(() => {
      const row = this.#storage.sql
        .exec<ChallengeRow>('SELECT * FROM passkey_challenges WHERE challenge_hash = ?', hash)
        .toArray()[0];
      if (row?.ceremony !== ceremony) return { code: 'challenge_unknown' as const };
      if (row.used_at !== null) return { code: 'challenge_used' as const };
      if (row.expires_at <= now) return { code: 'challenge_expired' as const };
      this.#storage.sql.exec('UPDATE passkey_challenges SET used_at = ? WHERE challenge_hash = ?', now, hash);
      return { code: null, hash, purpose: row.purpose };
    });
  }

  #rows(): PasskeyRow[] {
    return this.#storage.sql
      .exec<PasskeyRow>('SELECT * FROM passkeys ORDER BY created_at, credential_id LIMIT ?', MAX_PASSKEYS)
      .toArray();
  }

  #row(id: string): PasskeyRow | null {
    return (
      this.#storage.sql.exec<PasskeyRow>('SELECT * FROM passkeys WHERE credential_id = ?', id).toArray()[0] ?? null
    );
  }
}

function view(row: PasskeyRow): PasskeyView {
  return {
    name: `passkeys/${row.credential_id}`,
    label: row.label as PasskeyLabel,
    created_at: iso(row.created_at),
    last_used_at: isoOrNull(row.last_used_at),
  };
}

type Field = Uint8Array<ArrayBuffer> | 'input_too_large' | 'malformed';

/** A base64url field of at most `max` bytes: its bytes, or why not (longer than any such field: input_too_large). */
function field(text: string, max: number): Field {
  if (text.length > Math.ceil((max * 4) / 3)) return 'input_too_large';
  return fromBase64Url(text, max) ?? 'malformed';
}

/** The first refusal among decoded fields, input_too_large before malformed. */
function firstRefusal(...fields: readonly Field[]): 'input_too_large' | 'malformed' | null {
  if (fields.includes('input_too_large')) return 'input_too_large';
  return fields.includes('malformed') ? 'malformed' : null;
}
