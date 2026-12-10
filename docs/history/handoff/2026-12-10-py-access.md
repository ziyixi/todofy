# Shared Access assertion check for the VPS Python services

Branch: claude/project-thread-b2kqyz
Status: in-progress
Updated: 2026-12-10

## Done

- `packages/py-access` (`ziyixi_access`, wheel `ziyixi-access`): `AccessVerifier(issuer, audience, caller=...)` over
  PyJWT (RS256 with a non-empty key ID, the team's certificates through PyJWT's cached JWKS client, exact issuer and
  64-hex audience, lifetimes with 60 s leeway, a 16 KiB cap) with two caller shapes: `service` (a service token: client
  name, empty subject) and `identity` (a login: subject and email, no client name); `policy_verifier(path, caller=...)`
  reads a baked policy file (at most 1 KiB) or gives None. Errors: `InvalidAccessTokenError`,
  `AccessKeysUnavailableError`. The synthetic issuer for tests is `ziyixi_access_testing` (`//packages/py-access:testing`).
- Codex gateway: its own `access.py` is gone; `app.py` builds the `service` verifier from `build-info.json`; the image
  puts `ziyixi_access` beside its sources; the image identity tool checks the baked audience with the shared class.
  Stricter than before in two ways that real Access never trips: the audience must be a 64-hex AUD tag and the key ID
  non-empty.
- Newsletter console: `console_access.py` keeps only the policy bake and load (`identity`); `console_api.py` uses the
  shared check; the image installs the wheel next to the model-router client; the wheel smoke, mypy and tooling
  checks know the new workspace member. Its verifier-only tests moved to the package.
- uv workspace member `packages/py-access`; `uv.lock` regenerated with uv 0.12.10 (adds only that member).
- AGENTS.md, the Codex README, the console doc and the newsletter-ui-v1 contract README name the shared check.

## Evidence

- `bazel test --build_tests_only //packages/py-access:check //newsletter/... //codex-gateway/... //tools/bazel/images/...
  //tools/bazel/python/...` minus the two docker container tests: 83 pass. The container tests (image probes that
  import the check inside each image) run on CI.

## After merge

- Newsletter and Codex gateway images release. The console still answers an owner page load; a request without
  Access is still 401.

## Next

- C2 of the shared-components review: the backup kit, with a drill entry.
