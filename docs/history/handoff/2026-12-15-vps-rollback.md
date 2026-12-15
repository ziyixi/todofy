# A VPS release whose images do not come up goes back to the previous ones

Branch: claude/project-thread-lzewz1
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps-release, contracts

## Goal

A VPS release that stopped (its images never verified) was continued by the daemon every `retry_seconds` forever. It
kept the daemon's only release slot, so no newer commit could be released to fix it, and production stayed on
whatever half-applied state the stop left. The Workers already go back after a failed check; the VPS units now do
too.

## Done

- `platform/intent.toml` `[release] rollback_after = 1` (1–10, `intent.py`): after that many continuations, a release
  that stopped again at `install_self`, `apply`, `self_apply` or `verify` (standalone Codex gateway or KV store:
  `apply` or `verify`) is sent back instead of continued (`Controller._roll_back`). Never while draining (it waits
  for running work) or after `activate`.
- `Store.roll_back(identity, etag, gate_key, checkpoint)` checks, in one transaction, that the release is held or
  failed, never went back, is no repair, and that all its workloads deploy one earlier source (`_accepted`, the same
  query as `accepted_targets`) that is not its own; otherwise `RELEASE_NOT_HELD` and the controller continues as
  before. It then stores those targets (each keeps the creation identity it was released with, so the previous
  daemon recognises its own build), keeps `request_id`, keeps the original body in `rolled_back_from`, and sets
  `applying` at `install_self` (standalone: `apply`) with the admission key the release began with. No schema change:
  a daemon without this code reads only `request_id` and `targets`, so the previous daemon the release installs
  first finishes it.
- `Store.create` compares a retry with the body the release was created with, so a create of a commit that went back
  answers with that release; its `error_code` reads `RELEASE_ROLLED_BACK` (`controller._error_code`, no proto field
  change, the `error_code` comment says so). `tools/vps-release/deploy.py` fails with that code at once, on create and
  on resume, so Deploy's quarantine holds that commit and the next commit that changes the unit is released.
- `contracts/release-ledger-v2` replaces v1 (moved with `git mv`): a `rollBack` call, `Release.back` and `created`;
  proofs `bodies_frozen` (only a rollback changes a body, once, keeping the created one), `created_frozen`,
  `rollBack_deployed` (only a stopped release, only to the source all its workloads deploy), the rest of v1's
  guarantees unchanged. Traces report each release's source and created source; steady traces now stop releases,
  send them back or continue them, and retry creating one that went back; seven new broken ledgers have teeth.
- Docs: platform deployment README "Convergence", `docs/ci-cd.md` "Rollback", `tools/vps-release/README.md`,
  `contracts/README.md`, the `RELEASE_NOT_HELD` comment in `errors.proto`.

## Checks

- `//contracts/release-ledger-v2:check` (proofs, warnings as errors, axioms audited; exporter teeth),
  `//platform/tests/deployment:deployment_test_release_ledger_contract` (the store replays every v2 trace),
  `deployment_test_rollback` (full rollback to ready on the previous images with the daemon replaced both ways, never
  twice, a first release and a drain only continue, the store's etag and refusals), `deployment_test_convergence`,
  `deployment_test_rollout`, the rest of `//platform/tests/deployment/...` (k3s acceptance needs Docker),
  `//tools/vps-release/tests/...`, ruff.

## After merge

- Deploy releases the platform unit with this daemon; the ledger shows `ROLLOUT_PUBLISHED` and the release reaches
  ready as before. A rollback shows only when a release stops twice: its summary then reads `RELEASE_ROLLED_BACK`
  and Deploy's VPS job fails with that code.
- A daemon image that never starts cannot send anything back (Recreate leaves no daemon); the break-glass restart
  still applies there.
