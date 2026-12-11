/**
 * HomeState's signing key of the VPS operations method (src/platform-ops-key.ts) on HomeState's real schema in
 * node:sqlite: made once on first use and kept, its public part only in what it answers, Ed25519 signatures with known
 * answers, and a rotation only when the owner's passkey proof for exactly the stored key passes. The fixed keys are
 * synthetic: seeds of this test, never one of a deployment.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { base64url, keyIdOf, PlatformOpsKey, webCryptoKey, type KeyMaker } from '../src/platform-ops-key.ts';
import { closeStores, homeStore } from './backup-fixture.ts';

afterEach(closeStores);

const ED25519 = { name: 'Ed25519' } as const;
/** The DER of a PKCS#8 Ed25519 private key before its 32-byte seed (RFC 8410). */
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const NOW = Date.parse('2026-11-28T12:00:00Z');

function hexBytes(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
}

/** A key pair from a seed, as a KeyMaker: the PKCS#8 of the seed and its public key (WebCrypto's JWK `x`). */
function seeded(seedHex: string, counter: { made: number } = { made: 0 }): KeyMaker {
  return async () => {
    counter.made++;
    const pkcs8 = hexBytes(PKCS8_PREFIX + seedHex);
    const key = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']);
    const { x } = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
    return { public_raw: fromBase64url(x ?? ''), private_pkcs8: pkcs8 };
  };
}

/** This test's synthetic seed: the bytes 0x11 to 0x30. */
const SEED = hexOf(Uint8Array.from({ length: 32 }, (_, index) => 0x11 + index));
/** Its public key and key id, computed once with node:crypto (OpenSSL), outside this code. */
const PUBLIC_KEY = '7VSln7GsOlEjk1E2KUG4aOhaYOPXskhdgogh3Hppwnk';
const KEY_ID = 'home_5eb94e50e45a';
const NONCE = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';
/** The daemon's canonical bytes of two requests (platform.ops.v1, proto/test/platform-ops.test.ts's form) and their signatures. */
const SIGNED = {
  newsletter_notion_reconcile: [
    `{"expires_at":"2026-11-28T12:05:00Z","key_id":"${KEY_ID}","nonce":"${NONCE}","op_id":"newsletter_notion_reconcile","params":{}}`,
    'mK1WigokxRwENLQJ2Vw4dTitIHriWXZKfMGIafdo31scKaF5cTsQz-nFSl3peS-myiMKsNIy2YZ3Pai3xuhaAg',
  ],
  newsletter_notion_retry: [
    `{"expires_at":"2026-11-28T12:05:00Z","key_id":"${KEY_ID}","nonce":"${NONCE}","op_id":"newsletter_notion_retry","params":{}}`,
    '_IXIPADKsUI7KBA9pwiRcr7lU5LJB-jjo868zYPWw6BKVPZg0T8dnrjdPfcf1ir23VKCK2P0PcScFrSdu5FyDg',
  ],
} as const;

describe('Ed25519 through WebCrypto', () => {
  it('signs RFC 8032 §7.1 test 1 as published', async () => {
    const maker = seeded('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const material = await maker();
    expect(hexOf(material.public_raw)).toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const key = new PlatformOpsKey(homeStore().storage, maker);
    const { signature } = await key.sign(new Uint8Array(0), NOW);
    expect(hexOf(fromBase64url(signature))).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
  });
});

describe("HomeState's signing key", () => {
  it('is made on first use and kept: its id is a fingerprint of its public key', async () => {
    const store = homeStore();
    const counter = { made: 0 };
    const key = new PlatformOpsKey(store.storage, seeded(SEED, counter));
    expect(key.stored()).toBeNull();
    expect(await key.current(NOW)).toEqual({ key_id: KEY_ID, public_key: PUBLIC_KEY, created_at: NOW });
    expect(await keyIdOf(fromBase64url(PUBLIC_KEY))).toBe(KEY_ID);
    // Kept: a later use and another instance on the same storage (a restart) answer the same key, made once.
    expect(await key.current(NOW + 1000)).toEqual({ key_id: KEY_ID, public_key: PUBLIC_KEY, created_at: NOW });
    expect(await new PlatformOpsKey(store.storage, seeded(SEED, counter)).current(NOW + 2000)).toMatchObject({
      key_id: KEY_ID,
    });
    expect(counter.made).toBe(1);
    // What it answers never holds the private key.
    expect(Object.keys(key.stored() ?? {})).toEqual(['key_id', 'public_key', 'created_at']);
    expect(store.database.prepare('SELECT COUNT(*) AS rows FROM platform_ops_key').get()).toEqual({ rows: 1 });
  });

  it('keeps the first of two first uses at once', async () => {
    const store = homeStore();
    const first = new PlatformOpsKey(store.storage, seeded(SEED));
    const second = new PlatformOpsKey(store.storage, webCryptoKey);
    const [a, b] = await Promise.all([first.current(NOW), second.current(NOW)]);
    expect(a).toEqual(b);
    expect(store.database.prepare('SELECT COUNT(*) AS rows FROM platform_ops_key').get()).toEqual({ rows: 1 });
  });

  it('signs the daemon’s canonical bytes with known answers', async () => {
    const key = new PlatformOpsKey(homeStore().storage, seeded(SEED));
    for (const [signed, signature] of Object.values(SIGNED)) {
      expect(await key.sign(new TextEncoder().encode(signed), NOW)).toEqual({ key_id: KEY_ID, signature });
    }
  });

  it('makes a real Ed25519 key with WebCrypto whose signatures its public key verifies', async () => {
    const key = new PlatformOpsKey(homeStore().storage);
    const made = await key.current(NOW);
    expect(made.public_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.key_id).toMatch(/^home_[0-9a-f]{12}$/);
    const bytes = new TextEncoder().encode(SIGNED.newsletter_notion_retry[0]);
    const { signature } = await key.sign(bytes, NOW);
    expect(signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    const verifier = await crypto.subtle.importKey('raw', fromBase64url(made.public_key), ED25519, false, ['verify']);
    const sig = fromBase64url(signature);
    expect(await crypto.subtle.verify(ED25519, verifier, sig, bytes)).toBe(true);
    expect(
      await crypto.subtle.verify(
        ED25519,
        verifier,
        sig,
        new TextEncoder().encode(SIGNED.newsletter_notion_reconcile[0]),
      ),
    ).toBe(false);
  });

  it('rotates only when the proof for exactly the stored key passes, and then signs with the new key', async () => {
    const store = homeStore();
    // The pairs in the order they are made: the stored key's from SEED, every other from RFC 8032's first seed.
    const fromSeed = seeded(SEED);
    const fromRfc = seeded('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60');
    const order = [fromRfc, fromSeed];
    let made = 0;
    const key = new PlatformOpsKey(store.storage, () => (order[made++] ?? fromRfc)());
    // Before the first key no proof is for anything: the id it is checked against is empty.
    const asked: string[] = [];
    expect(
      await key.rotate((keyId) => {
        asked.push(keyId);
        return 'purpose_mismatch' as const;
      }, NOW),
    ).toEqual({ ok: false, code: 'purpose_mismatch' });
    expect(key.stored()).toBeNull();
    await key.current(NOW);
    // A refused proof keeps the key.
    expect(
      await key.rotate((keyId) => {
        asked.push(keyId);
        return 'proof_used' as const;
      }, NOW + 1000),
    ).toEqual({ ok: false, code: 'proof_used' });
    expect(key.stored()).toEqual({ key_id: KEY_ID, public_key: PUBLIC_KEY, created_at: NOW });
    expect(asked).toEqual(['', KEY_ID]);
    // A proof that passes replaces it in place: one row, the new pair, and the next signature is the new key's.
    const rotated = await key.rotate((keyId) => (keyId === KEY_ID ? 'ok' : 'purpose_mismatch'), NOW + 2000);
    const newId = await keyIdOf(hexBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'));
    expect(rotated).toEqual({
      ok: true,
      key: {
        key_id: newId,
        public_key: base64url(hexBytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a')),
        created_at: NOW + 2000,
      },
    });
    expect(store.database.prepare('SELECT COUNT(*) AS rows FROM platform_ops_key').get()).toEqual({ rows: 1 });
    const { key_id: signedBy, signature } = await key.sign(new Uint8Array(0), NOW + 3000);
    expect(signedBy).toBe(newId);
    expect(hexOf(fromBase64url(signature))).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
    // The old key's proof replaces nothing more.
    expect(await key.rotate((keyId) => (keyId === KEY_ID ? 'ok' : 'purpose_mismatch'), NOW + 4000)).toEqual({
      ok: false,
      code: 'purpose_mismatch',
    });
    expect(key.stored()?.key_id).toBe(newId);
  });

  it('writes unpadded base64url', () => {
    expect(base64url(Uint8Array.from([0xfb, 0xff]))).toBe('-_8');
    expect(base64url(new Uint8Array(0))).toBe('');
  });
});
