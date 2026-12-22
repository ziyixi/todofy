# A Worker's release deletes its retired secrets

Branch: claude/project-thread-vy3bo2
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Problem

Home's retired operations channel left three secrets on its Worker. No code reads them, but a deploy keeps the secrets it
does not name, so Home reports them as drift. The step that deleted retired secrets by a hand-written list belonged to
Home's own release action and went with it ([one Worker release](2026-12-22-one-worker-release.md)); since then the
table `RETIRED_SECRETS` only allowed such a secret and nothing removed it.

## Done

- `tools/cloud-release/release.py`: after a Worker's deploy and before its read-back, one `wrangler secret bulk` call
  deletes the names that `RETIRED_SECRETS` lists for that Worker. A refused call is the warning `RETIRED_SECRETS_KEPT`.
- The table's other rules stay: a retired name is in no manifest and in no `[vars]` (tested), and it is matched exactly.
- The retired service token left the lists of `infra_state.py` and `infra_guard.py` after the apply that deleted it, and
  Home's retired variable left `RETIRED_BINDINGS` after the release that dropped it.

## Merging

The commit that lands on `main` needs the trailer `Release-All: true`: the canary has no retired secret, so it does not
take the new step.

## After release

- Home's release log says `The Worker home holds none of:` with the three names, and Home's drift item closes by itself.
- The rest is done too: [the last steps](2026-12-22-vps-operations-leftovers.md).
