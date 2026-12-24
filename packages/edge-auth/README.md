# `@ziyixi/edge-auth`

Shared owner authentication compiled into its Worker consumers: Cloudflare Access JWT verification, same-origin JSON mutation checks and the private response
headers. It is TypeScript source with no runtime dependencies (Web Crypto only). It is not a separate
Worker: each app depends on it with `"@ziyixi/edge-auth": "workspace:*"` and its
bundler compiles it in.

[`SPEC.md`](SPEC.md) is the design: the security rules every app gets (§2), the compatibility contracts (§3), which differences between the apps are parameters and
which were unified to the stricter rule (§4), the API (§5) and each app's parameter values and failure
mapping (§5.4). Changing a value an app passes changes that app's behaviour; a new rule becomes a new
parameter reviewed against the §4 table.

```ts
import { accessRelogin, createAccessVerifier, verifyCsrf, withPrivateHeaders } from '@ziyixi/edge-auth';

const access = createAccessVerifier(); // module scope: one key cache per isolate
const result = await access.verify(request, policy); // {ok, owner, bypassed} or {ok: false, failure, detail?}
// A page load refused with missing_token or invalid_token: let Access log in again instead of a JSON error.
if (!result.ok) return accessRelogin(request, result, requestId) ?? appRefusal(result);
// After successful Access authentication, before reading a mutation body:
const mutation = await verifyCsrf(request, { allowedOrigins: ['https://app.example.com'] });
```

On the [service kit](../../docs/service-kit.md) this is the plugin `login`: `[plugins.login]` in app.toml and
`"//packages/edge-auth"` in the build file's `plugins`. The release then does not build without an owner's `[[access]]`,
`ACCESS_ISSUER` and `ACCESS_OWNER` (the release wrapper asks for `ACCESS_AUDIENCE`), and one line in the app's fault
tests runs the login against an Access that is silent, answers nonsense or signs for somebody else:

```ts
import { loginFaults } from '@ziyixi/service-test/login';

loginFaults('/api/v1/things'); // an owner's read
```

An app whose only visitor is the owner does not write a policy. It takes the owner-app preset (SPEC §5.4) and keeps only
its own answers to a refusal:

```ts
import { createOwnerAppAuth } from '@ziyixi/edge-auth';

const owner = createOwnerAppAuth<Env>((env) => env.PUBLIC_HOST || null); // module scope
const login = await owner.authenticate(request, env); // {ok, owner, bypassed} or {ok: false, failure, detail?}
if (!login.ok) return accessRelogin(request, login, requestId) ?? appRefusal(login);
await owner.checkCsrf(request, env, login.bypassed); // before a mutation body: 'ok' or 'failed'
owner.problems(env); // for the Ops status: the settings that let no owner in, e.g. ['access_audience']; [] when all is well
```

The package never reads `env`, never logs and never builds an error body. It returns a typed failure
(with `detail`, the check that refused a token, for the app's log line), and each app maps it to its own status,
code and message. The one response it builds is the page-load re-login (SPEC §5.6): a body-less redirect back
through Access, then a fixed sign-in-again page.

## Checks

```sh
bazel test //packages/edge-auth:check
bazel build //packages/edge-auth
```

Package scripts delegate to these Bazel checks. A frozen pnpm workspace install supports source development.
Consumers declare the package in their BUILD files; public `:check` and `:release` facades expose those edges to CI.
No manual consumer map is maintained.

Source rules (every app's toolchain compiles it, SPEC §6): relative imports end in `.ts`; erasable
TypeScript only (no `enum`, `namespace` or parameter properties); no DOM-only type names; no `Buffer`
and no `crypto.subtle.timingSafeEqual`; state only in objects the app creates.
