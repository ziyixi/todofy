# py-access

`ziyixi_access` (wheel `ziyixi-access`): the Cloudflare Access assertion check the VPS's Python services run before
they read a request. It configures the maintained PyJWT library and nothing else; the Workers' owner check, with its
email match, stays in [edge-auth](../edge-auth/README.md).

## What it holds

- `AccessVerifier(issuer, audience, caller=..., client_digest=None)`: RS256 with a non-empty key ID, the team's certificates through
  PyJWT's cached, rotating JWKS client (`AccessKeys`: a download ends after 5 s in all), the exact issuer (`https://<team>.cloudflareaccess.com`) and
  audience (an application's 64-hex AUD tag), `exp`/`iat`/`nbf` with 60 s leeway, a 16 KiB cap, and the caller's
  shape:
  - `service`: an Access service token (`type=app`, a non-empty `common_name`, an empty `sub`); with `client_digest`
    (the lowercase hex SHA-256 of one token's client ID, which Access writes as `common_name`), that token only;
  - `identity`: a person's login (`type=app`, a non-empty `sub` and `email`, no `common_name`); with `client_digest`,
    that one service token too: the owner's agent ([edge-auth](../edge-auth/SPEC.md#54-per-app-parameters)).
- `verify(assertion)` raises `InvalidAccessTokenError` (not this application or caller) or
  `AccessKeysUnavailableError` (the certificates could not be fetched). Neither carries the token, a claim or the
  upstream's text.
- `policy_verifier(path, caller=...)`: the verifier of a policy file an image baked from `config/` (JSON with
  `access_issuer` and `access_audience`, optionally `access_client_digest`, at most 1 KiB), or None when it is absent
  or invalid.

No email comparison: an image is public and a host keeps no personal value. Access's own policy decides who may log
in.

## Users

- Codex gateway: `service`, from its baked `build-info.json`; the image puts `ziyixi_access` beside its sources.
- Newsletter console listener: `identity`, from its `/opt/newsletter/build-info.json`, with the owner agent's digest once
  its client ID is recorded; the image installs the wheel.

Their tests sign with the synthetic issuer in `ziyixi_access_testing` (`testing/`, `//packages/py-access:testing`; typed, so mypy follows it).

## Checks

`bazel test //packages/py-access:check`: ruff, and both callers' admitted and refused assertions (audience, issuer,
signature, algorithm, key IDs, lifetimes, shapes, size), a key outage, the JWKS fetch through PyJWT, and policy files.
