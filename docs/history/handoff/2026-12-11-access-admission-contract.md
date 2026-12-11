# State the Access verifier's admission rule in Lean and hold edge-auth to the cases

Branch: claude/project-thread-d2m1za
Status: merged
Archived: 2026-12-11

## Done

- `contracts/access-admission-v1`: `AccessAdmission.lean` states the shared verifier's decision once the signature
  holds (SPEC.md §2): the claim checks in order, owner and alias addresses under the exact and case-insensitive modes,
  listed service tokens, machine-only policies and the development bypass. It proves that an admitted token is the
  right issuer's, for this application (alone under `exact`), unexpired, valid by now and not an `org` token; that the
  owner is admitted only on a configured printable-ASCII address with a subject; that a token without an address is
  only a listed service token; and that a request through Cloudflare's edge is never bypassed. The exporter writes
  5,312 token cases and 80 bypass cases after checking that 23 broken verifiers each answer differently on one.
- `//packages/edge-auth/test:admission-contract_test` mints every token with the issuer's key and requires
  `createAccessVerifier` to give the case's answer, and every bypass case's request to be bypassed, refused or
  verified as the case says.

## Evidence

- Lean proofs pass `check_lean.py` (18 theorems, axiom audit); the exporter runs in about 2 s, the test in about 7 s.
- The test fails on verifiers that accept `exp` equal to now, accept `org` tokens, ignore `cf-ray`, or fold
  addresses with Unicode lower-casing.
- Local Bazel: `//packages/edge-auth/...`, `//contracts/access-admission-v1:check`, `//contracts:check`.
