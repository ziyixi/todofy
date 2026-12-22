# Retire Home's operations channel to the VPS

Branch: claude/project-thread-vy3bo2
Status: ready-to-merge
Updated: 2026-12-22
Area: dashboard, platform, newsletter, infra
Check: owner: say whether the channel goes

**Do not merge without the owner's own yes.** The branch removes an access path and two operations of the ops policy
that the owner approved.

## Why

Home could start two operations of the VPS applications through a signed method of the platform service. Both were
Newsletter's, both settled records of its Notion copy, and that copy is retired. Nothing else used the channel, and
Flux needs none of it.

## Done

- Home: the client, its signing key with the page and the two owner API methods, the passkey purpose, the operation
  method `platform_op` and the special rules for the two operations. HomeState drops the key's table (schema version 8;
  older backups restore as before).
- Platform: the operations listener, its ledger and that ledger's backup. The status API and the observer stay.
- Newsletter: the machine route behind the two operations.
- IDL: `platform.ops.v1` and the fields and methods that carried it are retired by name and number.
- Infra: the path's own Access application, its policy and its service token are no longer declared. The runtime host's
  own Access application stays, because Deploy waits for a release through it.
- The private half removes the two operations and their rules from the ops policy; it is pinned here.

## After the merge

1. The Access objects are deletions, so Infra auto apply stops and the gated Infra apply does it
   ([Retiring an app](../infra/README.md#retiring-an-app)). Then their addresses leave `infra_state.py` and
   `infra_guard.py`.
2. Check on Home that the ops policy is in force and its own page opens; on Fleet that the observer reports.
3. The cleanup of unused settings is in the private repository's handoff.
4. Remove the entries of `RETIRED_BINDINGS` and `RETIRED_SECRETS` in `tools/cloud-release/control.py` once a release says
   the Worker holds them no more.

## To bring it back

Revert this change and the private one, apply the Access path again, set a new token on both sides, let Home make a new
signing key and install its public part. The old key is gone. A channel is worth that only with an operation a CronJob
or a restart cannot do.
