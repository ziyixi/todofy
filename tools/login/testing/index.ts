/**
 * Cloudflare Access as the fault tests of an app with the owner's login see it: its key server, and logins signed with a
 * synthetic key. `loginFaults` is the ready file: an app with the plugin `login` passes it as it is.
 *
 *   import { loginFaults } from '@ziyixi/service-test/login';
 *   loginFaults('/api/v1/things');
 */
import {
  blackhole,
  expect,
  expectCall,
  garbage,
  onCall,
  reply,
  serviceTest,
  type Action,
  type HeaderMap,
  type MockMethod,
  type RawReply,
  type RawRequest,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { accessClaims, testIssuer } from '../../worker-test/jwt.mts';

const ISSUER = 'https://team.cloudflareaccess.com';
const AUDIENCE = 'a'.repeat(64);
/** The synthetic owner every `worker_faults` service has. */
export const OWNER = 'owner@example.com';
/** The client ID of the owner's agent (ACCESS_AGENT_TOKENS) every service of `fakeAccess` lists. */
const AGENT = 'agent.access';

export interface FakeAccess {
  /** The request for its keys; it answers them until a test says otherwise. */
  readonly keys: MockMethod<RawRequest, RawReply>;
  /** What `keys` does by default, for after a failure. */
  readonly serve: Action<RawRequest, RawReply>;
  /** For `start({ env })`: the real login check, against this Access. */
  readonly env: Readonly<Record<string, string>>;
  /** A request's headers once this person is signed in; `claims` changes what the login says. */
  readonly login: (email?: string, claims?: Readonly<Record<string, unknown>>) => Promise<HeaderMap>;
  /** A request's headers once a program is signed in with this service token: the owner's agent, or `clientId`. */
  readonly program: (clientId?: string) => Promise<HeaderMap>;
}

/** Access, before `start`. */
export async function fakeAccess(mockHost: ServiceTestContext['mockHost']): Promise<FakeAccess> {
  const issuer = await testIssuer();
  const keys = mockHost(ISSUER, 'GET', '/cdn-cgi/access/certs');
  const serve = reply<RawRequest, RawReply>({
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(issuer.jwks),
  });
  onCall(keys).willByDefault(serve);
  const login: FakeAccess['login'] = async (email = OWNER, claims = {}) => ({
    'cf-access-jwt-assertion': await issuer.sign({ ...accessClaims(ISSUER, AUDIENCE, email), ...claims }),
  });
  return {
    keys,
    serve,
    env: {
      DEV_AUTH_BYPASS: 'false',
      ACCESS_ISSUER: ISSUER,
      ACCESS_AUDIENCE: AUDIENCE,
      ACCESS_AGENT_TOKENS: AGENT,
    },
    login,
    // Access writes a service token's name and an empty subject, and no address.
    program: (clientId = AGENT) => login(OWNER, { email: undefined, sub: '', common_name: clientId }),
  };
}

/**
 * The tests every app with the owner's login passes. `path` is an owner's read that answers 200; without a login it is
 * 401, and 503 while Access gives no keys. An app that answers only at its own host gives the full address. `others`
 * answers what else that read calls.
 */
export function loginFaults(
  path: string,
  others: (test: ServiceTestContext) => void = () => undefined,
  ready?: (service: RunningService) => Promise<void>,
): void {
  const ask = async (service: RunningService, headers: HeaderMap = {}): Promise<number> =>
    (await service.fetch(path, { headers })).status;

  serviceTest("answers the owner, the owner's agent and nobody else", async (test) => {
    others(test);
    const { start } = test;
    const access = await fakeAccess(test.mockHost);
    const stranger = await testIssuer();
    const service = await start({ env: access.env });
    await ready?.(service);
    const now = Math.floor(Date.now() / 1000);
    expect(await ask(service, await access.login())).toBe(200);
    expect(await ask(service, await access.program())).toBe(200);
    expect(await ask(service)).toBe(401);
    for (const headers of [
      await access.login('someone@example.com'),
      await access.program('another.access'),
      await access.login(OWNER, { exp: now - 1 }),
      await access.login(OWNER, { aud: ['b'.repeat(64)] }),
      await access.login(OWNER, { iss: 'https://other.cloudflareaccess.com' }),
      { 'cf-access-jwt-assertion': await stranger.sign(accessClaims(ISSUER, AUDIENCE, OWNER)) },
      { 'cf-access-jwt-assertion': 'not.a.login' },
    ])
      expect(await ask(service, headers)).toBe(401);
  });

  serviceTest('lets the owner in as soon as Access gives its keys again', async (test) => {
    others(test);
    const { start } = test;
    const access = await fakeAccess(test.mockHost);
    expectCall(access.keys).willOnce(blackhole()).willOnce(garbage()).willRepeatedly(access.serve);
    const service = await start({ env: access.env, timeScale: 0.1 });
    await ready?.(service);
    const owner = await access.login();
    expect(await ask(service, owner)).toBe(503);
    expect(await ask(service, owner)).toBe(503);
    expect(await ask(service, owner)).toBe(200);
  });

  serviceTest('keeps the owner in while Access is silent', async (test) => {
    others(test);
    const { start } = test;
    const access = await fakeAccess(test.mockHost);
    expectCall(access.keys).willOnce(access.serve).willRepeatedly(blackhole());
    const service = await start({ env: access.env, timeScale: 0.1 });
    await ready?.(service);
    expect(await ask(service, await access.login())).toBe(200);
    expect(await ask(service, await access.login())).toBe(200);
    expect(await ask(service, await access.login('someone@example.com'))).toBe(401);
  });
}
