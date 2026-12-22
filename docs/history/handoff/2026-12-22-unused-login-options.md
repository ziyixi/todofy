# The shared login code has only the options an application uses

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `packages/edge-auth` lost three options no application used: the development bypass for `*.localhost` names, the
  choice to verify a token when the bypass flag is on elsewhere, and a loopback address as the token's issuer. The two
  bypass fields stay in the policy with their one value, because every application names them; no application changed.
- `contracts/access-admission-v2` replaces v1. Every guarantee is kept; the one about the bypass names loopback alone
  now, and `flag_never_verifies` is new: with the flag on, no token is read.

## Evidence

- The exported cases of both versions were compared: the 5,312 token cases are equal, and so are the 20 bypass cases of
  the options every application passes. The other 60 cases of v1 were those of the removed options.
- A broken verifier that still bypasses `*.localhost` or still verifies is caught by the cases, and a policy without types
  that names a removed value is refused.

## After release

- The owner's pages open with the normal login. A login that fails shows in Home as the application's own failure.
