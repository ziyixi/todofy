/** Web Push encryption against RFC 8291's worked example (Appendix A), and the VAPID token Apple and others check. */
import { describe, expect, test } from 'vitest';
import {
  base64url,
  encryptPayload,
  fromBase64url,
  newVapidKeys,
  pushService,
  vapidAuthorization,
  type Ephemeral,
} from '../src/web-push.ts';

// RFC 8291 Appendix A.
const AS_PRIVATE = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
const AS_PUBLIC = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const UA_PUBLIC = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const SALT = 'DGv6ra1nlYgDCS1FRnbzlw';
const AUTH = 'BTBZMqHH6r4Tts7J_aSIgg';
const PLAINTEXT = 'When I grow up, I want to be a watermelon';
const BODY =
  'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN';

async function rfcSender(): Promise<Ephemeral> {
  const point = fromBase64url(AS_PUBLIC);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: AS_PRIVATE,
    x: base64url(point.slice(1, 33)),
    y: base64url(point.slice(33)),
    ext: true,
  };
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  return {
    pair: {
      privateKey: await crypto.subtle.importKey('jwk', jwk, curve, true, ['deriveBits']),
      publicKey: await crypto.subtle.importKey('raw', point, curve, true, []),
    },
    salt: fromBase64url(SALT),
  };
}

describe('encryptPayload', () => {
  test('makes RFC 8291 Appendix A body byte for byte', async () => {
    const body = await encryptPayload(
      new TextEncoder().encode(PLAINTEXT),
      { p256dh: UA_PUBLIC, auth: AUTH },
      await rfcSender(),
    );
    expect(base64url(body)).toBe(BODY);
  });

  test('refuses a subscription with a malformed key or secret, and a payload over one record', async () => {
    const sender = await rfcSender();
    const text = new TextEncoder().encode('x');
    await expect(encryptPayload(text, { p256dh: AUTH, auth: AUTH }, sender)).rejects.toThrow('Invalid subscription');
    await expect(encryptPayload(text, { p256dh: UA_PUBLIC, auth: UA_PUBLIC }, sender)).rejects.toThrow(
      'Invalid subscription',
    );
    await expect(encryptPayload(new Uint8Array(4080), { p256dh: UA_PUBLIC, auth: AUTH }, sender)).rejects.toThrow(
      'Payload too large',
    );
  });
});

describe('vapidAuthorization', () => {
  test('signs a 12-hour ES256 token for the endpoint origin that the public key verifies', async () => {
    const keys = await newVapidKeys();
    const now = Date.parse('2026-12-11T12:00:00Z');
    const header = await vapidAuthorization(
      'https://web.push.apple.com/QSynthetic?x=1',
      keys,
      'https://tasks.example.test',
      now,
    );
    const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, head = '', claims = '', signature = '', key = ''] = match ?? [];
    expect(key).toBe(keys.publicKey);
    expect(fromBase64url(key)).toHaveLength(65);
    expect(JSON.parse(new TextDecoder().decode(fromBase64url(head)))).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(JSON.parse(new TextDecoder().decode(fromBase64url(claims)))).toEqual({
      aud: 'https://web.push.apple.com',
      exp: now / 1000 + 12 * 3600,
      sub: 'https://tasks.example.test',
    });
    const verifier = await crypto.subtle.importKey(
      'raw',
      fromBase64url(key),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    expect(
      await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        verifier,
        fromBase64url(signature),
        new TextEncoder().encode(`${head}.${claims}`),
      ),
    ).toBe(true);
  });
});

describe('pushService', () => {
  test('accepts the known push services over HTTPS only', () => {
    expect(pushService('https://web.push.apple.com/QAbc')).toBe('web.push.apple.com');
    expect(pushService('https://fcm.googleapis.com/fcm/send/abc')).toBe('fcm.googleapis.com');
    expect(pushService('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(
      'updates.push.services.mozilla.com',
    );
    expect(pushService('https://wns2-by3p.notify.windows.com/w/?token=abc')).toBe('wns2-by3p.notify.windows.com');
    for (const endpoint of [
      'http://web.push.apple.com/QAbc',
      'https://web.push.apple.com:8443/QAbc',
      'https://user@web.push.apple.com/QAbc',
      'https://push.apple.com.example.test/QAbc',
      'https://example.test/push',
      `https://web.push.apple.com/${'a'.repeat(1024)}`,
      'not a url',
    ])
      expect(pushService(endpoint)).toBeUndefined();
  });
});
