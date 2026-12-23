# Access admission v2

Whom an Access token admits to a Worker. Every owner host is behind Cloudflare Access, and every Worker verifies
Access's token again with the one shared verifier ([edge-auth](../../packages/edge-auth/SPEC.md) §2,
`packages/edge-auth/src/access.ts`). Once the signature holds, the token's claims and the application's policy decide
whether the request is the owner, a listed service token or nobody. Before that, the development bypass decides
whether a request skips the token at all. The rules and what they guarantee live in one Lean file,
[AccessAdmission.lean](AccessAdmission.lean). Nothing is generated from Lean: the verifier stays hand-written and its
test runs the cases Lean exports.

## Rules

- A policy is configured if it has an owner, or if it is machine-only: no owner, no aliases and at least one service
  token. Any other policy is `not_configured`, whatever the token.
- The claims are checked in this order, and the first one that fails is the answer's detail:
  1. `iss` is exact.
  2. `aud` is the application's, or an array holding it. Under `exact`, it is the only member.
  3. `exp` and `iat` are finite numbers.
  4. `exp` is after now.
  5. `iat` is less than 60 s ahead.
  6. `nbf`, when present, is finite and at most the leeway ahead.
  7. `type` is not `org`.
- A token with an `email` is an owner token. It needs a non-empty string `sub`, and an address that is the owner's or
  an alias's, in printable ASCII. Under the exact mode the address matches as written; under the case-insensitive
  mode, ASCII letters are folded.
- A token without an `email` is admitted only as a service token the policy lists (`common_name`), with `sub` absent
  or a string.
- The development bypass applies only when its flag is on and the request is local: an `http:` loopback host and no
  `cf-ray` header. With the flag on, every other request is refused. With the flag off, the token decides.

## Guarantees

Lean proofs over every policy and claim set:

- `admitted_claims_hold`, `org_never_admitted`, `exact_audience_alone`: an admitted token has the right issuer and is
  for this application (alone, under `exact`). It is unexpired, issued and valid by now, and never a team-wide `org`
  token.
- `owner_needs_owner_address`, `exact_means_exact`, `non_ascii_never_owner`: the owner is admitted only on the
  owner's or a configured alias's address, with a subject. Under the exact mode the address must be written as
  configured, and an address with a non-ASCII letter is never admitted, even when Unicode lower-casing would fold it
  onto the owner's.
- `service_token_listed`, `machine_only_admits_no_address`: a token without an address is admitted only as a listed
  service token, and a machine-only policy never admits an address.
- `cf_ray_never_bypassed`, `bypass_needs_local`, `flag_never_verifies`: a request that came through Cloudflare's edge is
  never bypassed. A bypass needs the flag, no `cf-ray` and plain-http loopback. With the flag on, no token is read, so
  what is not bypassed is refused.

## Cases

`:cases` (`cases.json`, built, not committed) holds `statement` (the SHA-256 of `AccessAdmission.lean`) and the
following cases (`cases`, then `bypass`):

- 5,312 token cases, each with its answer. They cover:
  - every configured policy (match mode, audience mode, leeway 0 or 60, who is configured) with every single-claim
    change of an owner token and of a service token;
  - pairs of failing claims, where the first check must win;
  - 400 random tokens;
  - an unconfigured policy.
- 20 bypass cases: flag, `cf-ray`, and five hosts.

`//packages/edge-auth/test:admission-contract_test` mints each token with the issuer's key and runs
`createAccessVerifier` under each case's policy. The test writes in the case's addresses, in mixed case with spaces
under the case-insensitive mode. The non-ASCII address uses U+212A KELVIN SIGN for `k`. The verifier must give the
case's answer: the canonical owner, the listed service token, or `invalid_token` with that detail. The test also runs
each bypass case without a token, and the request must be bypassed, refused or verified (`missing_token`).

Before writing the cases, the exporter checks that they have teeth. It plants 22 broken verifiers (`Flaw`), and each
must answer differently on at least one case. They cover:

- **Claims:** no issuer check; member audiences under `exact`; `exp` equal to now accepted; an inclusive `iat` skew;
  `nbf` without leeway or strict; infinite numbers accepted; `org` tokens accepted.
- **Addresses:** Unicode folding; case folding under exact; aliases ignored; `sub` optional.
- **Service tokens:** unlisted service tokens; a service token with an address; any `sub` on a service token; the
  owner admitted under a machine-only policy.
- **Check order:** audience or type checked first.
- **Bypass:** `cf-ray` ignored; `https:` loopback; a `*.localhost` name; the token verified instead of refused.

`bazel test //contracts/access-admission-v2:check` runs the proofs and the verifier's test:

- `contract_proofs`: warnings as errors, no declared axioms, and every theorem on `propext`, `Quot.sound` and
  `Classical.choice` only.

The toolchain runs on Linux and macOS, x86-64 and arm64 (`@lean_toolchain`); these targets are skipped on other
hosts.

Not covered: the token's bytes (header, encoding, signature, keys and their cache), token reading (header, cookie,
size), and the policy strings' validation beyond who is configured. The verifier's own tests in `access.test.ts` cover
these.

## Versioning

Changing a rule is a new contract version (`access-admission-v3`), with its own cases. v2 replaced v1 (2026-12-22): the
bypass lost its second host rule (`*.localhost`) and the choice to verify instead of refusing, which no application
used. The 5,312 token cases and the 20 bypass cases that are left are v1's, with v1's answers, and `flag_never_verifies`
is new.
