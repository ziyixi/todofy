# Retire Home's operations channel to the VPS

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner agreed on 2026-12-22 to give up this access path and the two operations of the ops policy.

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
- The private half removes the two operations and their rules from the ops policy; it is pinned here. It merges first,
  with `merge_ready.py --private-pr … --pin-pr … --merge`, and works with the public main as it is. It keeps the
  channel's own signal until this half is in.

## To bring it back

Revert this change and the private one, apply the Access path again, set a new token on both sides, let Home make a new
signing key and install its public part. The old key is gone. A channel is worth that only with an operation a CronJob
or a restart cannot do.

What it left behind is gone too: [the last steps](2026-12-22-vps-operations-leftovers.md).
